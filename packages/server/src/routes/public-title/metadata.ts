export type TitleKind = 'movie' | 'series';
export interface TitleKey {
  kind: TitleKind;
  id: string;
}
export interface PublicEpisode {
  season: number;
  episode: number;
  title: string;
}
export interface PublicTitle {
  key: TitleKey;
  title: string;
  description?: string;
  year?: string;
  runtime?: string;
  rating?: string;
  certification?: string;
  genres: string[];
  cast: string[];
  poster?: string;
  background?: string;
  episodes: PublicEpisode[];
  truncated: boolean;
}

export function titleKey(kind: unknown, id: unknown): TitleKey | undefined {
  if (
    (kind !== 'movie' && kind !== 'series') ||
    typeof id !== 'string' ||
    !/^tt(?:[0-9]{7}|[1-9][0-9]{7,9})$/.test(id)
  )
    return;
  return { kind, id };
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function text(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  const result = String(value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, limit);
  return result || undefined;
}
function names(value: unknown, limit: number): string[] {
  return Array.isArray(value)
    ? value.slice(0, limit).flatMap((v) => {
        const name = typeof v === 'string' ? text(v, 100) : undefined;
        return name ? [name] : [];
      })
    : [];
}
// Never proxy artwork or load arbitrary provider URLs. Metahub's canonical
// public poster/background paths are the only permitted external images.
function artwork(
  value: unknown,
  key: TitleKey,
  kind: 'poster' | 'background'
): string | undefined {
  if (typeof value !== 'string' || value.length > 250) return;
  try {
    const url = new URL(value);
    if (
      url.origin !== 'https://images.metahub.space' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !['small', 'medium', 'large'].some(
        (size) =>
          url.pathname === '/' + kind + '/' + size + '/' + key.id + '/img'
      )
    )
      return;
    return url.href;
  } catch {
    return;
  }
}
export function projectTitle(
  payload: unknown,
  key: TitleKey
): PublicTitle | undefined {
  const m = object(object(payload).meta);
  const title = typeof m.name === 'string' ? text(m.name, 200) : undefined;
  if (m.id !== key.id || m.type !== key.kind || !title) return;
  const episodes: PublicEpisode[] = [];
  const seen = new Set<string>();
  const videos =
    key.kind === 'series' && Array.isArray(m.videos) ? m.videos : [];
  let truncated = false;
  for (const value of videos) {
    const video = object(value);
    const { season, episode } = video;
    if (
      typeof season !== 'number' ||
      typeof episode !== 'number' ||
      !Number.isInteger(season) ||
      !Number.isInteger(episode) ||
      season < 0 ||
      season > 999 ||
      episode < 1 ||
      episode > 9999
    )
      continue;
    const identity = season + ':' + episode;
    if (seen.has(identity)) continue;
    if (episodes.length >= 500) {
      truncated = true;
      break;
    }
    seen.add(identity);
    episodes.push({
      season,
      episode,
      title: text(video.title ?? video.name, 200) ?? '',
    });
  }
  episodes.sort((a, b) => a.season - b.season || a.episode - b.episode);
  const score = Number(m.imdbRating);
  const certification =
    typeof m.certification === 'string' &&
    /^[A-Za-z0-9+ -]{1,16}$/.test(m.certification)
      ? m.certification
      : undefined;
  return {
    key,
    title,
    description:
      typeof m.description === 'string' ? text(m.description, 2000) : undefined,
    year: text(m.releaseInfo ?? m.year, 30),
    runtime: text(m.runtime, 50),
    rating:
      Number.isFinite(score) && score > 0 && score <= 10
        ? score.toFixed(1)
        : undefined,
    certification,
    genres: names(m.genres, 10),
    cast: names(m.cast, 16),
    poster: artwork(m.poster, key, 'poster'),
    background: artwork(m.background, key, 'background'),
    episodes,
    truncated,
  };
}

export class MetadataUnavailable extends Error {}
export class MetadataBusy extends Error {}

const MAX_BYTES = 1024 * 1024;
const TTL_MS = 5 * 60_000;
const NEGATIVE_TTL_MS = 30_000;
const MAX_ENTRIES = 256;
const MAX_IN_FLIGHT = 4;

/** Dedicated public boundary: never forwards request headers, credentials or
 * arbitrary URLs; only a fixed metadata endpoint, no redirects, bounded read. */
export async function fetchTitle(
  key: TitleKey,
  request: typeof fetch = fetch
): Promise<PublicTitle | undefined> {
  if (!titleKey(key.kind, key.id)) throw new MetadataUnavailable();
  const response = await request(
    'https://v3-cinemeta.strem.io/meta/' + key.kind + '/' + key.id + '.json',
    {
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: { Accept: 'application/json' },
    }
  );
  if (response.status === 404) {
    await response.body?.cancel();
    return;
  }
  if (
    !response.ok ||
    !response.body ||
    !/^application\/json(?:;|$)/i.test(
      response.headers.get('content-type') ?? ''
    ) ||
    Number(response.headers.get('content-length')) > MAX_BYTES
  ) {
    await response.body?.cancel();
    throw new MetadataUnavailable();
  }
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) throw new MetadataUnavailable();
      parts.push(value);
    }
    const payload: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts))
    );
    return projectTitle(payload, key);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function createTitleLookup(load = fetchTitle, now = Date.now) {
  const cache = new Map<
    string,
    { expires: number; value: PublicTitle | undefined }
  >();
  const pending = new Map<string, Promise<PublicTitle | undefined>>();
  return async (key: TitleKey): Promise<PublicTitle | undefined> => {
    const id = key.kind + ':' + key.id;
    const cached = cache.get(id);
    if (cached && cached.expires > now()) return cached.value;
    cache.delete(id);
    const existing = pending.get(id);
    if (existing) return existing;
    if (pending.size >= MAX_IN_FLIGHT) throw new MetadataBusy();
    const work = Promise.resolve()
      .then(() => load(key))
      .then((value) => {
        cache.set(id, {
          value,
          expires: now() + (value ? TTL_MS : NEGATIVE_TTL_MS),
        });
        while (cache.size > MAX_ENTRIES)
          cache.delete(cache.keys().next().value!);
        return value;
      })
      .finally(() => pending.delete(id));
    pending.set(id, work);
    return work;
  };
}
