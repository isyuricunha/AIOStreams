import {
  AIOStreams,
  assertConfigAccessKey,
  buildExtras,
  CacheWarmBackoff,
  CacheWarmRun,
  config as appConfig,
  createLogger,
  decryptString,
  exposedCatalogs,
  limitedCatalog,
  prepareCacheWarmConfig,
  profilesOf,
  resolveConfigAlias,
  TaskManager,
  UserRepository,
  WatchStateRepository,
  type Catalog,
  type UserData,
} from '@aiostreams/core';
import {
  catalogWindow,
  pageTitles,
  roundRobinTitles,
  uniqueTitles,
  warmCatalogs,
  watchTitles,
  type WarmTitle,
} from './cache-warm-plan.js';

const logger = createLogger('cache-warm');
const TASK_ID = 'venaryo-cache-warm';
const backoff = new CacheWarmBackoff();
let aliasOffset = 0;
const offsets = new Map<string, { revision: string; offset: number }>();
let active:
  | {
      controller: AbortController;
      run: Promise<{ ok: boolean; message: string }>;
    }
  | undefined;

/** Resolve only existing, explicitly configured aliases. No credentials are
 * created or exported by this task; native credential handling is reused. */
async function loadTarget(alias: string) {
  const target = await resolveConfigAlias(alias);
  if (!target) return null;
  const password = decryptString(target.encryptedPassword);
  if (!password.success || !password.data) return null;
  const revision = await UserRepository.getConfigRevision(target.uuid);
  if (revision === null) return null;
  const raw = await UserRepository.getRawUser(
    target.uuid,
    password.data,
    false
  );
  if (!raw) return null;
  const parentUuid = raw.parentConfig?.uuid;
  const parentRevision = parentUuid
    ? await UserRepository.getConfigRevision(parentUuid)
    : undefined;
  if (parentUuid && parentRevision === null) return null;
  const merged = parentUuid
    ? await UserRepository.getUser(target.uuid, password.data, false)
    : raw;
  if (!merged) return null;
  const data = prepareCacheWarmConfig({
    ...merged,
    uuid: target.uuid,
    encryptedPassword: target.encryptedPassword,
    ip: undefined,
  });
  if (!data) return null;
  const current = async () => {
    if (
      !appConfig.resources.warm.enabled ||
      !appConfig.resources.warm.aliases.includes(alias)
    )
      return false;
    const found = await resolveConfigAlias(alias);
    if (
      !found ||
      found.uuid !== target.uuid ||
      found.encryptedPassword !== target.encryptedPassword
    )
      return false;
    if ((await UserRepository.getConfigRevision(target.uuid)) !== revision)
      return false;
    if (
      parentUuid &&
      (await UserRepository.getConfigRevision(parentUuid)) !== parentRevision
    )
      return false;
    try {
      assertConfigAccessKey(data);
    } catch {
      return false;
    }
    return true;
  };
  return (await current())
    ? {
        data,
        current,
        revision: JSON.stringify([
          target.uuid,
          revision,
          parentUuid,
          parentRevision,
        ]),
      }
    : null;
}

async function priorityTitles(
  data: UserData,
  signal: AbortSignal
): Promise<WarmTitle[]> {
  const scopes = new Set<string>();
  const pages: WarmTitle[][] = [];
  // Never proactively disclose watch interests of hidden or locked profiles.
  const profiles = profilesOf(data).filter(
    (p) => !p.hidden && !p.lock && !p.variants?.length
  );
  const owner = profilesOf(data)[0];
  for (const profile of profiles.slice(0, 8)) {
    if (signal.aborted) break;
    if (profile.history === 'shared' && (owner.hidden || owner.lock)) continue;
    const persona = profile.history === 'shared' ? '' : profile.id;
    if (scopes.has(persona)) continue;
    scopes.add(persona);
    const scope = { uuid: data.uuid!, profile: persona };
    const resume = await WatchStateRepository.listResume(scope, 4);
    const favorites = (await WatchStateRepository.listFavorites(scope)).slice(
      0,
      4
    );
    const recent = await WatchStateRepository.listRecentSeries(scope, 4);
    pages.push(watchTitles([...resume, ...favorites, ...recent]));
  }
  return roundRobinTitles(pages);
}

async function run(
  signal: AbortSignal
): Promise<{ ok: boolean; message: string }> {
  const cfg = appConfig.resources.warm;
  const aliases = [...new Set(cfg.aliases)];
  if (!cfg.enabled || !aliases.length || !appConfig.jellyfin.enabled)
    return {
      ok: true,
      message: 'cache warming is disabled or has no selected aliases',
    };
  for (const key of offsets.keys())
    if (!aliases.includes(key)) offsets.delete(key);
  const alias = aliases[aliasOffset++ % aliases.length];
  const started = Date.now();
  let warmRun: CacheWarmRun | undefined;
  try {
    const target = await loadTarget(alias);
    if (!target || signal.aborted)
      return {
        ok: true,
        message:
          'selected configuration is unavailable or requires request-specific context',
      };
    const remaining = cfg.budgetSeconds * 1000 - (Date.now() - started);
    if (remaining <= 0)
      return {
        ok: true,
        message: 'configuration load consumed the request budget',
      };
    const warm = (warmRun = new CacheWarmRun(
      cfg.maxRequests,
      remaining,
      cfg.refreshBeforeSeconds,
      cfg.requestTimeoutMs,
      backoff,
      signal,
      target.current
    ));
    const engine = await new AIOStreams(target.data, {
      path: 'jellyfin',
      skipFailedAddons: true,
      cacheWarm: warm,
    }).initialise();
    const catalogs = warmCatalogs(
      exposedCatalogs(engine),
      target.data,
      (type, id) => engine.findAddonCatalog(type, id)
    );
    const prior = offsets.get(alias);
    const window = catalogWindow(
      catalogs,
      prior?.revision === target.revision ? prior.offset : 0,
      cfg.catalogsPerRun
    );
    const seen = new Set<string>();
    let metas = 0,
      pages = 0,
      next = window.start;
    const visitTitle = async (title: WarmTitle) => {
      const key = `${title.type}|${title.id}`;
      if (
        warm.done ||
        metas >= cfg.metadataPerRun ||
        seen.has(key) ||
        !engine.canGetMeta(title.type, title.id)
      )
        return;
      seen.add(key);
      metas++;
      await limitedCatalog(
        target.data.uuid!,
        () => engine.warmMeta(title.type, title.id, warm),
        true,
        warm.signal
      );
    };
    const shelfTitles: WarmTitle[][] = [];
    const visitCatalog = async (catalog: Catalog) => {
      const page = await limitedCatalog(
        target.data.uuid!,
        () =>
          engine.warmCatalog(
            catalog.type,
            catalog.id,
            buildExtras(catalog, {}),
            warm
          ),
        true,
        warm.signal
      );
      pages++;
      if (page) shelfTitles.push(pageTitles(page, cfg.titlesPerCatalog));
    };
    // A few foreground-relevant titles first; reserve the rest for shelves.
    if (cfg.includeWatchState && !warm.done) {
      const titles = await priorityTitles(target.data, warm.signal);
      for (const title of titles.slice(
        0,
        Math.min(8, Math.max(1, Math.floor(cfg.metadataPerRun / 4)))
      )) {
        if (warm.done || !(await target.current())) break;
        await visitTitle(title);
      }
    }
    for (const catalog of window.priority) {
      if (warm.done || !(await target.current())) break;
      await visitCatalog(catalog);
    }
    for (const catalog of window.rotating) {
      if (warm.done || !(await target.current())) break;
      await visitCatalog(catalog);
      next = (next + 1) % Math.max(1, window.tailLength);
      offsets.set(alias, { revision: target.revision, offset: next });
    }
    for (const title of uniqueTitles(roundRobinTitles(shelfTitles))) {
      if (warm.done || metas >= cfg.metadataPerRun || !(await target.current()))
        break;
      await visitTitle(title);
    }
    const { requested, refreshed, reused, failed, skipped } = warm.stats;
    const message = `checked ${pages} catalog page(s), ${metas} title(s); ${requested} upstream requests, ${refreshed} refreshed, ${reused} reused, ${failed} failed, ${skipped} skipped`;
    logger.info(
      { pages, metas, requested, refreshed, reused, failed, skipped },
      'cache warm pass complete'
    );
    return { ok: true, message };
  } catch {
    // Never include aliases, credentials, addon URLs, titles or personal watch state in task logs.
    if (signal.aborted) return { ok: true, message: 'cache warming cancelled' };
    if (warmRun?.signal.aborted)
      return { ok: true, message: 'cache warming reached its request budget' };
    logger.warn('cache warm pass did not complete');
    return {
      ok: false,
      message: 'cache warming interrupted; will resume on next scheduled pass',
    };
  }
}

export function registerCacheWarmTask(): void {
  TaskManager.register({
    id: TASK_ID,
    label: 'Warm catalog and metadata caches',
    description:
      'Refreshes first pages and selected title metadata for explicitly enabled aliases, using native caches and a bounded serial request budget. Never fetches streams.',
    category: 'cache',
    kind: 'scheduled',
    intervalMs: appConfig.resources.warm.intervalSeconds * 1000,
    enabled: appConfig.resources.warm.enabled,
    destructive: false,
    multiReplica: appConfig.bootstrap.redisUri ? 'single' : 'all',
    run: async () => {
      const controller = new AbortController();
      const pending = run(controller.signal);
      active = { controller, run: pending };
      try {
        return await pending;
      } finally {
        if (active?.run === pending) active = undefined;
      }
    },
  });
}

export function startCacheWarmTask(): void {
  if (appConfig.resources.warm.enabled)
    void TaskManager.runNow(TASK_ID).catch(() => undefined);
}

export async function stopCacheWarmTask(): Promise<void> {
  const running = active;
  if (!running) return;
  running.controller.abort();
  // The native Redis driver or database may be shutting down. Bound the wait.
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      running.run,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
