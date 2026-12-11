import { CacheWarmRun, CacheWarmSkipped } from './cache-warm.js';
import { Wrapper } from './wrapper.js';
import type { DiscoveryObserver } from './discovery-progress.js';
import { config as appConfig } from '../config/index.js';
import {
  Addon,
  Manifest,
  StrictManifestResource,
  UserData,
} from '../db/index.js';
import {
  Cache,
  createLogger,
  ExtrasParser,
  IdParser,
  userScopeKey,
} from '../utils/index.js';
import { withVariantSelector } from '../variants/runtime.js';
import Proxifier from '../streams/proxifier.js';
import StreamLimiter from '../streams/limiter.js';
import {
  StreamFetcher as Fetcher,
  StreamFilterer as Filterer,
  StreamSorter as Sorter,
  StreamDeduplicator as Deduplicator,
  StreamPrecomputer as Precomputer,
  StreamContext,
} from '../streams/index.js';
import type { AIOStreamsContext, AIOStreamsOptions } from './types.js';
import {
  applyPresets,
  assignPublicIps,
  fetchManifests,
  buildResources,
} from './setup.js';
import {
  resolvePlaybackSinks,
  type ResolvedPlaybackSink,
} from '../watch-state/handoff/index.js';
import { fetchRawCatalogItems, getCatalog as _getCatalog } from './catalog.js';
import {
  getStreams as _getStreams,
  getMeta as _getMeta,
  getMetaCandidates,
  getSubtitles as _getSubtitles,
  getAddonCatalog as _getAddonCatalog,
} from './resources.js';

const logger = createLogger('core');

export class AIOStreams {
  private ctx: AIOStreamsContext;

  constructor(userData: UserData, options?: AIOStreamsOptions) {
    const filterer = new Filterer(userData);
    const precomputer = new Precomputer(userData);
    this.ctx = {
      userData,
      options,
      manifestUrl: withVariantSelector(
        `${appConfig.bootstrap.baseUrl}/stremio/${userData.uuid}/${userData.encryptedPassword}`,
        '/manifest.json',
        userData.activeVariants,
        userData.variantSelectorLocation
      ),
      manifests: {},
      supportedResources: {},
      finalResources: [],
      finalCatalogs: [],
      finalAddonCatalogs: [],
      isInitialised: false,
      addons: [],
      proxifier: new Proxifier(userData),
      limiter: new StreamLimiter(userData),
      filterer,
      precomputer,
      fetcher: new Fetcher(userData, filterer, precomputer),
      deduplicator: new Deduplicator(userData),
      sorter: new Sorter(userData),
      streamContext: null,
      addonInitialisationErrors: [],
    };
  }

  public async initialise(): Promise<AIOStreams> {
    if (this.ctx.isInitialised) return this;
    await applyPresets(this.ctx);
    await assignPublicIps(this.ctx);
    await fetchManifests(this.ctx);
    buildResources(this.ctx);
    this.ctx.isInitialised = true;
    return this;
  }

  private checkInitialised() {
    if (!this.ctx.isInitialised) {
      throw new Error(
        'AIOStreams is not initialised. Call initialise() first.'
      );
    }
  }

  public async getStreams(
    id: string,
    type: string,
    preCaching: boolean = false,
    options?: {
      bypassPipelineCache?: boolean;
      observeDiscovery?: DiscoveryObserver;
      refreshAddonInstanceId?: string;
      discoveryRecoveryScope?: string;
    }
  ) {
    return _getStreams(this.ctx, id, type, preCaching, options);
  }

  public async getCatalog(type: string, id: string, extras?: string) {
    return _getCatalog(this.ctx, type, id, extras);
  }

  public async getMeta(type: string, id: string) {
    return _getMeta(this.ctx, type, id);
  }

  /** Populate only the native raw catalog cache; no poster or stream processing. */
  public async warmCatalog(
    type: string,
    id: string,
    extras: string | undefined,
    warm: CacheWarmRun
  ) {
    this.checkInitialised();
    if (warm.done || id.startsWith('aiostreams.merged.')) return undefined;
    const dot = id.indexOf('.');
    if (dot <= 0) return undefined;
    const result = await fetchRawCatalogItems(
      this.ctx,
      id.slice(0, dot),
      id.slice(dot + 1),
      type,
      new ExtrasParser(extras),
      warm
    );
    return result.success ? result.items : undefined;
  }

  /** Same candidate order as ordinary meta requests, without inline stream processing. */
  public async warmMeta(
    type: string,
    id: string,
    warm: CacheWarmRun
  ): Promise<boolean> {
    this.checkInitialised();
    for (const candidate of getMetaCandidates(this.ctx, type, id)) {
      if (warm.done) return false;
      try {
        await new Wrapper(candidate.addon).warmMeta(type, id, warm);
        return true;
      } catch (error) {
        // Disabled caches, exhausted budgets and backoff must not trigger a
        // fallback addon that the ordinary foreground path would not need.
        if (error instanceof CacheWarmSkipped) return false;
      }
    }
    return false;
  }

  public async getSubtitles(type: string, id: string, extras?: string) {
    return _getSubtitles(this.ctx, type, id, extras);
  }

  public async getAddonCatalog(type: string, id: string) {
    return _getAddonCatalog(this.ctx, type, id);
  }

  public getStreamContext(): StreamContext | null {
    return this.ctx.streamContext;
  }

  public getUserData(): UserData {
    return this.ctx.userData;
  }

  public getResources(): StrictManifestResource[] {
    this.checkInitialised();
    return this.ctx.finalResources;
  }

  /** Whether any addon in this configuration could answer a meta request. */
  public canGetMeta(type: string, id: string): boolean {
    this.checkInitialised();
    return getMetaCandidates(this.ctx, type, id).length > 0;
  }

  public getCatalogs(): Manifest['catalogs'] {
    this.checkInitialised();
    return this.ctx.finalCatalogs;
  }

  /** A catalog an addon declares, whether or not this configuration lists it. */
  public findAddonCatalog(
    type: string,
    id: string
  ): Manifest['catalogs'][number] | undefined {
    this.checkInitialised();
    const instanceId = id.split('.', 1)[0];
    const catalog = this.ctx.manifests[instanceId]?.catalogs?.find(
      (c) => `${instanceId}.${c.id}` === id && c.type === type
    );
    return catalog ? { ...catalog, id } : undefined;
  }

  /** An addon's catalogs answer the `date` extra with each channel's programmes. */
  public isEpgProvider(): boolean {
    this.checkInitialised();
    return Object.values(this.ctx.manifests).some(
      (manifest) => manifest?.behaviorHints?.epgProvider === true
    );
  }

  /** The longest catch-up an addon declares for its channels. */
  public catchupDays(): number {
    this.checkInitialised();
    return Math.max(
      0,
      ...Object.values(this.ctx.manifests).map(
        (manifest) => manifest?.behaviorHints?.catchupDays ?? 0
      )
    );
  }

  public getAddonCatalogs(): Manifest['addonCatalogs'] {
    this.checkInitialised();
    return this.ctx.finalAddonCatalogs;
  }

  public getAddon(instanceId: string): Addon | undefined {
    return this.ctx.addons.find((a) => a.instanceId === instanceId);
  }

  public getPlaybackSinks(): ResolvedPlaybackSink[] {
    this.checkInitialised();
    return resolvePlaybackSinks(this.ctx);
  }

  /** Addons whose manifest failed to load. */
  public getFailedAddons(): Addon[] {
    return this.ctx.addonInitialisationErrors.flatMap(({ addon }) =>
      'preset' in addon ? [addon] : []
    );
  }

  public async shouldStopAutoPlay(type: string, id: string) {
    if (
      !this.ctx.userData.areYouStillThere?.enabled ||
      !this.ctx.userData.uuid ||
      type !== 'series'
    ) {
      return false;
    }
    logger.debug({ type, id }, 'checking if autoplay should be stopped');
    let disableAutoplay = false;
    const cfg = this.ctx.userData.areYouStillThere;
    const threshold = cfg.episodesBeforeCheck ?? 3;
    const cooldownMs = (cfg.cooldownMinutes ?? 60) * 60 * 1000;
    const cache = Cache.getInstance<string, { count: number; lastAt: number }>(
      'ays',
      10000,
      appConfig.bootstrap.redisUri ? undefined : 'sql'
    );
    const parsed = IdParser.parse(id, type);
    const baseSeriesKey = parsed
      ? `${parsed.type}:${parsed.value}`
      : id.split(':')[0] || id;
    const key = `${userScopeKey(this.ctx.userData)}:${baseSeriesKey}`;
    logger.trace({ key }, 'formed ays cache key');
    const now = Date.now();
    const prev = (await cache.get(key)) || { count: 0, lastAt: 0 };
    const withinWindow = now - prev.lastAt <= cooldownMs;
    const nextCount = withinWindow ? prev.count + 1 : 1;
    if (nextCount >= threshold) {
      disableAutoplay = true;
      await cache.set(
        key,
        { count: 0, lastAt: now },
        Math.ceil(cooldownMs / 1000)
      );
    } else {
      await cache.set(
        key,
        { count: nextCount, lastAt: now },
        Math.ceil(cooldownMs / 1000)
      );
    }
    logger.debug(
      { disableAutoplay, count: nextCount, withinWindow },
      'autoplay disable check result'
    );
    return disableAutoplay;
  }
}

export type {
  DiscoveryObserver,
  DiscoveryProgress,
} from './discovery-progress.js';
