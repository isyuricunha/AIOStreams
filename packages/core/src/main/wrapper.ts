import {
  Addon,
  AddonCatalog,
  AddonCatalogResponse,
  AddonCatalogResponseSchema,
  AddonCatalogSchema,
  CatalogResponse,
  CatalogResponseSchema,
  Manifest,
  ManifestSchema,
  Meta,
  ParsedMeta,
  MetaPreview,
  MetaPreviewSchema,
  MetaResponse,
  MetaResponseSchema,
  MetaSchema,
  ParsedStream,
  Resource,
  Stream,
  StreamResponse,
  StreamResponseSchema,
  StreamSchema,
  Subtitle,
  SubtitleResponse,
  SubtitleResponseSchema,
  SubtitleSchema,
  ParsedMetaSchema,
} from '../db/schemas.js';
import {
  Cache,
  makeRequest,
  createLogger,
  constants,
  maskSensitiveInfo,
  makeUrlLogSafe,
  formatZodError,
  PossibleRecursiveRequestError,
  appConfig,
  getTimeTakenSincePoint,
  RequestOptions,
  DistributedLock,
  requestLockType,
} from '../utils/index.js';
import { Preset, PresetManager } from '../presets/index.js';
import {
  track,
  classifyAddonError,
  hmac,
  type AnalyticsResource,
  type AnalyticsErrorStage,
} from '../analytics/index.js';
import { z } from 'zod';
import {
  discoveryReuseSeconds,
  hasRetryableDiscoveryFailure,
} from './discovery-retry.js';

import { CacheWarmRun, CacheWarmSkipped, cacheWarmLead } from './cache-warm.js';

const logger = createLogger('wrappers');

/** The status, with the addon's own reason where it answers in this server's error shape. */
async function failureOf(
  res: Awaited<ReturnType<typeof makeRequest>>
): Promise<string> {
  const plain = `${res.status} - ${res.statusText}`;
  if (!res.headers.get('content-type')?.includes('json')) return plain;
  const body = (await res.json().catch(() => null)) as {
    error?: { message?: unknown };
  } | null;
  const message = body?.error?.message;
  return typeof message === 'string' && message
    ? `${res.status} - ${message}`
    : plain;
}

// `Cache.getInstance` accepts a lazy `maxSize` resolver so the per-resource
// runtime-config override is honoured without reading it at module-load
// (runtime config is not available before `initialiseConfig()` resolves).
const manifestCache = Cache.getInstance<string, Manifest>(
  'manifest',
  () => appConfig.resources.cache.manifest.maxSize
);
const catalogCache = Cache.getInstance<string, MetaPreview[]>(
  'catalog',
  () => appConfig.resources.cache.catalog.maxSize
);
const metaCache = Cache.getInstance<string, Meta>(
  'meta',
  () => appConfig.resources.cache.meta.maxSize
);
const subtitlesCache = Cache.getInstance<string, Subtitle[]>(
  'subtitles',
  () => appConfig.resources.cache.subtitle.maxSize
);
const addonCatalogCache = Cache.getInstance<string, AddonCatalog[]>(
  'addon_catalog',
  () => appConfig.resources.cache.addonCatalog.maxSize
);
type StreamDiscoveryResponse = { streams: Stream[]; incomplete?: true };
const streamsCache = Cache.getInstance<string, StreamDiscoveryResponse>(
  'streams',
  () => appConfig.resources.cache.stream.maxSize
);
// Remembers manifests that failed, so a dead addon is not re-fetched on every request.
type ManifestFailure = { message: string; status?: number };
const manifestFailureCache = Cache.getInstance<
  string,
  ManifestFailure | string
>('manifest_failure', () => appConfig.resources.cache.manifest.maxSize);

let backgroundInFlight = 0;

/**
 * Resolves TTL value from a cacheTtls map based on priority:
 * 1. presetId match
 * 2. hostname match (from manifestUrl)
 * 3. wildcard match (*)
 */
function resolveTtl(
  ttlMap: Record<string, number>,
  presetId?: string,
  manifestUrl?: string
): number {
  let resolvedTtl = undefined;
  let hostname: string | undefined;
  try {
    if (manifestUrl) {
      hostname = new URL(manifestUrl).hostname;
    }
  } catch {}

  if (presetId && ttlMap[presetId] !== undefined) {
    resolvedTtl = ttlMap[presetId];
  }

  if (resolvedTtl === undefined && hostname && ttlMap[hostname] !== undefined) {
    resolvedTtl = ttlMap[hostname];
  }

  if (resolvedTtl === undefined && ttlMap['*'] !== undefined) {
    resolvedTtl = ttlMap['*'];
  }
  return resolvedTtl !== undefined ? resolvedTtl : -1;
}

/**
 * Builtins that keep their own caches, under any configured TTLs: caching
 * their answers again only holds copies and serves them stale.
 */
const SELF_CACHED: Record<string, number> = { xtream: -1, m3u: -1 };

type ResourceParams = {
  type: string;
  id: string;
  extras?: string;
};

export class Wrapper {
  private readonly baseUrl: string;
  private readonly addon: Addon;
  private readonly manifestUrl: string;
  private readonly preset: typeof Preset;

  constructor(addon: Addon) {
    this.addon = addon;
    this.manifestUrl = this.addon.manifestUrl.replace('stremio://', 'https://');
    this.baseUrl = this.manifestUrl.split('/').slice(0, -1).join('/');
    this.preset = PresetManager.fromId(this.addon.preset.type);
  }

  /**
   * Validates an array of items against a schema, filtering out invalid ones
   * @param data The data to validate
   * @param schema The Zod schema to validate against
   * @param resourceName Name of the resource for error messages
   * @returns Array of validated items
   * @throws Error if all items are invalid
   */
  private validateArray<T>(
    data: unknown,
    schema: z.ZodSchema<T>,
    resourceName: string
  ): T[] {
    if (!Array.isArray(data)) {
      throw new Error(`${resourceName} is not an array`);
    }

    if (data.length === 0) {
      // empty array is valid
      return [];
    }

    const validItems = data
      .map((item) => {
        const parsed = schema.safeParse(item);
        if (!parsed.success) {
          logger.error(
            { resourceName, err: formatZodError(parsed.error) },
            'invalid item in response, filtering it out'
          );
          return null;
        }
        return parsed.data;
      })
      .filter((item): item is T => item !== null);

    if (validItems.length === 0) {
      throw new Error(`No valid ${resourceName} found`);
    }

    return validItems;
  }

  async getManifest(options?: {
    timeout?: number;
    bypassCache?: boolean;
    warm?: CacheWarmRun;
  }): Promise<Manifest> {
    const cacheKey =
      this.preset.getCacheKey({
        resource: 'manifest',
        type: 'manifest',
        id: 'manifest',
        headers: this.addon.headers,
        options: this.addon.preset.options,
      }) || this.manifestUrl;

    const fetchManifest = async (
      signal: AbortSignal,
      fetchTimeout: number
    ): Promise<Manifest> => {
      logger.debug(
        { addon: this.addon.name, url: makeUrlLogSafe(this.manifestUrl) },
        'fetching manifest'
      );
      try {
        const res = await makeRequest(this.manifestUrl, {
          timeout: fetchTimeout,
          signal: AbortSignal.any([signal, AbortSignal.timeout(fetchTimeout)]),
          headers: this.addon.headers,
          forwardIp: this.addon.ip,
        });
        if (!res.ok) {
          throw Object.assign(new Error(await failureOf(res)), {
            status: res.status,
          });
        }
        const data = await res.json();
        const manifest = ManifestSchema.safeParse(data);
        if (!manifest.success) {
          logger.error(
            {
              addon: this.getAddonName(this.addon),
              err: formatZodError(manifest.error),
            },
            'manifest response could not be parsed'
          );
          throw new Error(
            `Manifest response could not be parsed: ${formatZodError(manifest.error)}`
          );
        }

        manifestFailureCache.delete(cacheKey).catch(() => undefined);
        return manifest.data;
      } catch (error: any) {
        if (!(error instanceof PossibleRecursiveRequestError)) {
          logger.error(
            { addon: this.getAddonName(this.addon), err: error.message },
            'failed to fetch manifest'
          );
        }
        if (error instanceof PossibleRecursiveRequestError) {
          throw error;
        }
        throw Object.assign(
          new Error(
            `Failed to fetch manifest for ${this.getAddonName(this.addon)}: ${error.message}`
          ),
          { status: error.status ?? error.statusCode }
        );
      }
    };

    const backgroundTimeout =
      appConfig.resources.background.timeout ??
      appConfig.userLimits.timeouts.maxTimeout;
    const foregroundTimeout =
      options?.timeout ?? appConfig.resources.timeouts.manifest;
    const requestFn = (signal: AbortSignal) =>
      fetchManifest(
        signal,
        appConfig.resources.background.enabled
          ? backgroundTimeout
          : foregroundTimeout
      );

    const ttl = resolveTtl(
      appConfig.resources.cache.manifest.ttl,
      this.addon.preset.type,
      this.manifestUrl
    );
    const cacheTtl = ttl > 0 ? ttl + ttl : ttl;
    if (options?.warm) {
      return this.warmResource({
        cache: manifestCache,
        key: cacheKey,
        ttl: cacheTtl,
        warm: options.warm,
        request: (signal, timeout) => fetchManifest(signal, timeout),
        // Manifest entries have a native stale window of one original TTL.
        lead: ttl,
        requestTimeout: foregroundTimeout,
      });
    }
    const failureTtl = appConfig.resources.cache.manifest.failureTtl;
    const recordFailure = async (error: unknown) => {
      if (failureTtl > 0 && !(error instanceof PossibleRecursiveRequestError)) {
        const retryable = hasRetryableDiscoveryFailure([
          {
            disposition: 'error',
            errorKind: classifyAddonError('manifest', error).error_kind,
          },
        ]);
        await manifestFailureCache
          .set(
            cacheKey,
            {
              message: error instanceof Error ? error.message : String(error),
              status: (error as { status?: number })?.status,
            },
            discoveryReuseSeconds(failureTtl, retryable)
          )
          .catch(() => undefined);
      }
    };

    const fetchNow = async (): Promise<Manifest> => {
      if (failureTtl > 0 && !options?.bypassCache) {
        const failure = await manifestFailureCache.get(cacheKey);
        if (failure) {
          // Legacy persistent entries may still contain only the message.
          throw typeof failure === 'string'
            ? new Error(failure)
            : Object.assign(new Error(failure.message), {
                status: failure.status,
              });
        }
      }
      try {
        return await this._request({
          requestFn,
          timeout: foregroundTimeout,
          resourceName: 'manifest',
          cacher: manifestCache,
          cacheKey,
          cacheTtl,
          bypassCache: options?.bypassCache,
        });
      } catch (error) {
        await recordFailure(error);
        throw error;
      }
    };

    const refresh = async (): Promise<void> => {
      if (failureTtl > 0 && (await manifestFailureCache.get(cacheKey))) return;
      if (backgroundInFlight >= appConfig.resources.background.maxConcurrent)
        return;
      backgroundInFlight++;
      try {
        await DistributedLock.getInstance().withLock(
          cacheKey,
          async () => {
            const manifest = await fetchManifest(
              AbortSignal.timeout(backgroundTimeout),
              backgroundTimeout
            );
            await manifestCache.set(cacheKey, manifest, cacheTtl);
            return manifest;
          },
          {
            timeout: backgroundTimeout,
            ttl: backgroundTimeout + 1000,
            type: requestLockType(),
          }
        );
      } catch (error) {
        await recordFailure(error);
      } finally {
        backgroundInFlight--;
      }
    };

    if (ttl <= 0 || options?.bypassCache) return fetchNow();
    return manifestCache.getOrRevalidate(cacheKey, fetchNow, refresh, ttl);
  }

  async getStreams(
    type: string,
    id: string,
    fresh = false
  ): Promise<ParsedStream[]> {
    return (await this.getStreamsWithDiscovery(type, id, fresh)).streams;
  }

  async getStreamsWithDiscovery(
    type: string,
    id: string,
    fresh = false
  ): Promise<{ streams: ParsedStream[]; incomplete?: true }> {
    const validator = (data: any): StreamDiscoveryResponse => ({
      streams: this.validateArray(data.streams, StreamSchema, 'streams'),
      ...(data.venaryoDiscoveryIncomplete === true && {
        incomplete: true as const,
      }),
    });
    // Version the internal cache representation, leaving legacy entries to expire.
    const cacheKey =
      'discovery-v1:' +
      (this.preset.getCacheKey({
        resource: 'stream',
        type,
        id,
        options: this.addon.preset.options,
        headers: this.addon.headers,
      }) || this.buildResourceUrl('stream', type, id));
    const streamTtl = resolveTtl(
      appConfig.resources.cache.stream.ttl,
      this.addon.preset.type,
      this.manifestUrl
    );
    const response = await this.makeResourceRequest(
      'stream',
      { type, id },
      this.addon.timeout,
      validator,
      streamTtl != -1 ? streamsCache : undefined,
      streamTtl,
      cacheKey,
      undefined,
      fresh,
      (data) => data.incomplete !== true && data.streams.length > 0
    );
    const streams = response.streams;
    const start = Date.now();
    const parser = new (this.preset.getParser())(this.addon);
    let invalidateCache: boolean = false;
    try {
      const parsedStreams = streams
        .flatMap((stream: Stream) => parser.parse(stream))
        .filter((stream: any) => !stream.skip);
      if (parsedStreams.every((stream) => 'skip' in stream || stream.error)) {
        invalidateCache = true;
      }
      logger.debug(
        {
          addon: this.getAddonName(this.addon),
          count: parsedStreams.length,
          took: getTimeTakenSincePoint(start),
        },
        'parsed streams'
      );
      return {
        streams: parsedStreams as ParsedStream[],
        ...(response.incomplete && { incomplete: true as const }),
      };
    } catch (error) {
      invalidateCache = true;
      throw error;
    } finally {
      if (invalidateCache) {
        logger.debug(
          { addon: this.getAddonName(this.addon) },
          'invalidating stream cache entry'
        );
        streamsCache
          .delete(cacheKey)
          .catch((error) =>
            logger.error(
              { err: error instanceof Error ? error.message : error },
              'failed to invalidate stream cache entry'
            )
          );
      }
    }
  }

  async getCatalog(
    type: string,
    id: string,
    extras?: string,
    warm?: CacheWarmRun
  ): Promise<MetaPreview[]> {
    const validator = (data: any): MetaPreview[] => {
      // A guide catalog asked for a date answers with whole metas, programmes included.
      return this.validateArray(
        data.metasDetailed ?? data.metas,
        MetaPreviewSchema,
        'catalog items'
      );
    };

    const catalogTtl = resolveTtl(
      { ...SELF_CACHED, ...appConfig.resources.cache.catalog.ttl },
      this.addon.preset.type,
      this.manifestUrl
    );
    return await this.makeResourceRequest(
      'catalog',
      { type, id, extras },
      appConfig.resources.timeouts.catalog,
      validator,
      catalogTtl != -1 ? catalogCache : undefined,
      catalogTtl,
      this.preset.getCacheKey({
        resource: 'catalog',
        type,
        id,
        options: this.addon.preset.options,
        headers: this.addon.headers,
        extras,
      }),
      undefined,
      false,
      undefined,
      warm
    );
  }

  private async fetchMeta(type: string, id: string, warm?: CacheWarmRun) {
    const validator = (data: any): Meta => {
      const parsed = MetaSchema.safeParse(data.meta);
      if (!parsed.success) {
        logger.error(
          {
            addon: this.getAddonName(this.addon),
            err: formatZodError(parsed.error),
          },
          'failed to parse meta'
        );
        throw new Error(
          `Failed to parse meta for ${this.getAddonName(this.addon)}`
        );
      }
      return parsed.data;
    };
    const metaTtl = resolveTtl(
      { ...SELF_CACHED, ...appConfig.resources.cache.meta.ttl },
      this.addon.preset.type,
      this.manifestUrl
    );
    const hit = { fromCache: false };
    const meta: Meta = await this.makeResourceRequest(
      'meta',
      { type, id },
      appConfig.resources.timeouts.meta,
      validator,
      metaTtl != -1 ? metaCache : undefined,
      metaTtl,
      this.preset.getCacheKey({
        resource: 'meta',
        type,
        id,
        headers: this.addon.headers,
        options: this.addon.preset.options,
      }),
      hit,
      false,
      undefined,
      warm
    );
    return { meta, hit };
  }

  async warmMeta(type: string, id: string, warm: CacheWarmRun): Promise<void> {
    await this.fetchMeta(type, id, warm);
  }

  async getMeta(type: string, id: string): Promise<ParsedMeta> {
    const { meta, hit } = await this.fetchMeta(type, id);
    /*
     * A cached meta was validated on the way in, so the schema is not re-run
     * over every episode. Metas carrying per-video streams still take the full
     * path: those streams are cached unparsed.
     */
    if (hit.fromCache && !meta.videos?.some((v) => v.streams?.length)) {
      return meta as ParsedMeta;
    }
    // parse streams in meta.videos.streams if present
    const parser = new (this.preset.getParser())(this.addon);
    if (meta.videos) {
      meta.videos = meta.videos.map((video) => {
        const parsedStreams = video.streams
          ?.map((stream) => parser.parse(stream))
          .filter((stream) => ('skip' in stream ? !stream.skip : true));
        if (parsedStreams) {
          video.streams = parsedStreams as ParsedStream[];
        }
        return video;
      });
    }
    return ParsedMetaSchema.parse(meta);
  }

  async getSubtitles(
    type: string,
    id: string,
    extras?: string
  ): Promise<Subtitle[]> {
    const validator = (data: any): Subtitle[] => {
      return this.validateArray(data.subtitles, SubtitleSchema, 'subtitles');
    };

    const subtitleTtl = resolveTtl(
      appConfig.resources.cache.subtitle.ttl,
      this.addon.preset.type,
      this.manifestUrl
    );
    return await this.makeResourceRequest(
      'subtitles',
      { type, id, extras },
      this.addon.timeout,
      validator,
      subtitleTtl != -1 ? subtitlesCache : undefined,
      subtitleTtl,
      this.preset.getCacheKey({
        resource: 'subtitles',
        type,
        id,
        headers: this.addon.headers,
        options: this.addon.preset.options,
        extras,
      })
    );
  }

  async getAddonCatalog(type: string, id: string): Promise<AddonCatalog[]> {
    const validator = (data: any): AddonCatalog[] => {
      return this.validateArray(
        data.addons,
        AddonCatalogSchema,
        'addon catalog items'
      );
    };

    const addonCatalogTtl = resolveTtl(
      appConfig.resources.cache.addonCatalog.ttl,
      this.addon.preset.type,
      this.manifestUrl
    );
    return await this.makeResourceRequest(
      'addon_catalog',
      { type, id },
      appConfig.resources.timeouts.catalog,
      validator,
      addonCatalogTtl != -1 ? addonCatalogCache : undefined,
      addonCatalogTtl,
      this.preset.getCacheKey({
        resource: 'addon_catalog',
        type,
        id,
        options: this.addon.preset.options,
        headers: this.addon.headers,
      })
    );
  }

  async makeRequest(url: string, options: RequestOptions) {
    return await makeRequest(url, {
      headers: this.addon.headers,
      forwardIp: this.addon.ip,
      ...options,
    });
  }

  /**
   * Keeps an abandoned request running so its result still populates the cache,
   * unless too many are already in flight, in which case it is cancelled. Also
   * owns the promise's rejection, which nothing else is waiting on any more.
   */
  private trackBackgroundRequest(
    requestPromise: Promise<unknown>,
    controller: AbortController,
    resourceName: string
  ): void {
    const overBudget =
      backgroundInFlight >= appConfig.resources.background.maxConcurrent;

    if (overBudget) {
      controller.abort();
      logger.warn(
        {
          addon: this.getAddonName(this.addon),
          resource: resourceName,
          inFlight: backgroundInFlight,
        },
        'request timed out and the background budget is exhausted, cancelling'
      );
    } else {
      backgroundInFlight++;
      logger.warn(
        { addon: this.getAddonName(this.addon), resource: resourceName },
        'request timed out, continuing in background'
      );
    }

    requestPromise
      .catch((bgError) => {
        logger.warn(
          {
            addon: this.getAddonName(this.addon),
            resource: resourceName,
            err: bgError?.message,
          },
          'background request failed'
        );
      })
      .finally(() => {
        if (!overBudget) {
          backgroundInFlight--;
        }
      });
  }

  private async _request<T>(options: {
    requestFn: (signal: AbortSignal) => Promise<T>;
    timeout: number;
    resourceName: string;
    cacher?: Cache<string, T>;
    cacheKey: string;
    cacheTtl: number;
    shouldCache?: (data: T) => boolean;
    bypassCache?: boolean;
    strictFresh?: boolean;
    /** Set to true when the value came from the cache rather than upstream. */
    hit?: { fromCache: boolean };
  }): Promise<T> {
    const {
      requestFn,
      timeout,
      resourceName,
      cacher,
      cacheKey,
      cacheTtl,
      shouldCache,
      bypassCache,
      strictFresh,
      hit,
    } = options;

    let doBackground =
      !strictFresh && appConfig.resources.background.enabled && cacher;

    let cached = null;

    if (cacher) {
      cached = await cacher.get(cacheKey);
      if (cached && !bypassCache) {
        logger.debug(
          { addon: this.getAddonName(this.addon), resource: resourceName },
          'returning cached resource'
        );
        if (hit) hit.fromCache = true;
        return cached;
      }
    }

    const controller = new AbortController();
    const processRequest = async () => {
      const result = await requestFn(controller.signal);
      const doCache = shouldCache ? shouldCache(result) : true;
      // bypass cache only skips retrieving from cache, it still caches the result
      if (cacher && doCache) {
        await cacher.set(cacheKey, result, cacheTtl, strictFresh === true);
      }
      return result;
    };

    const maxRequestDuration = doBackground
      ? (appConfig.resources.background.timeout ??
        appConfig.userLimits.timeouts.maxTimeout)
      : timeout;
    const requestPromise = DistributedLock.getInstance()
      .withLock(cacheKey, processRequest, {
        timeout,
        ttl: maxRequestDuration + 1000,
        type: requestLockType(),
        ...(strictFresh && { reuseCompleted: false }),
      })
      .then(({ result }) => result);

    if (!doBackground) {
      return await requestPromise;
    }

    let timeoutHandle: NodeJS.Timeout | undefined;
    const timeoutPromise: Promise<T> = new Promise<T>((_, reject) => {
      timeoutHandle = setTimeout(
        () =>
          reject(
            new Error(
              `Request for ${resourceName} for ${this.getAddonName(this.addon)} timed out after ${timeout}ms`
            )
          ),
        timeout
      );
    });

    try {
      return await Promise.race([requestPromise, timeoutPromise]);
    } catch (error: any) {
      // Registered before the stale-cache return so a timed-out request is
      // still accounted for (and its rejection owned) on that path too.
      if (error.message.includes('timed out')) {
        this.trackBackgroundRequest(requestPromise, controller, resourceName);
      }
      if (cached) {
        logger.warn(
          {
            addon: this.getAddonName(this.addon),
            resource: resourceName,
            err: error.message,
          },
          'returning stale cache after request failure'
        );
        return cached;
      }
      throw error;
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  /** Share the precise native key, validator, TTL and request lock with reads.
   * Re-check freshness after taking the lock; failed refreshes leave old data
   * untouched. No detached background request is created by the warmer. */
  private async warmResource<T>(options: {
    cache?: Cache<string, T>;
    key: string;
    ttl: number;
    warm: CacheWarmRun;
    request: (signal: AbortSignal, timeout: number) => Promise<T>;
    lead?: number;
    requestTimeout: number;
  }): Promise<T> {
    const { cache, key, ttl, warm, request } = options;
    if (!cache || ttl <= 0 || warm.signal.aborted) {
      warm.stats.skipped++;
      throw new CacheWarmSkipped();
    }
    const origin = new URL(this.manifestUrl).origin;
    const lead = options.lead ?? cacheWarmLead(ttl, warm.refreshBeforeSeconds);
    const read = async () => {
      const remaining = await cache.getTTL(key);
      const cached = remaining > 0 ? await cache.get(key) : undefined;
      return { remaining, cached };
    };
    const initial = await read();
    const reuse = (value: T) => {
      warm.stats.reused++;
      return value;
    };
    if (initial.cached !== undefined && initial.remaining > lead)
      return reuse(initial.cached);
    if (!warm.canRequest(origin)) {
      warm.stats.skipped++;
      if (initial.cached !== undefined) return reuse(initial.cached);
      throw new CacheWarmSkipped();
    }
    const requestTimeout = () =>
      Math.max(
        1,
        Math.min(warm.timeout(), options.requestTimeout, this.addon.timeout)
      );
    const timeout = requestTimeout();
    const result = await DistributedLock.getInstance().withLock(
      key,
      async () => {
        const current = await read();
        if (current.cached !== undefined && current.remaining > lead)
          return reuse(current.cached);
        if (!(await warm.authorized()) || !warm.take(origin)) {
          warm.stats.skipped++;
          if (current.cached !== undefined) return reuse(current.cached);
          throw new CacheWarmSkipped();
        }
        try {
          const timeout = requestTimeout();
          const signal = AbortSignal.any([
            warm.signal,
            AbortSignal.timeout(timeout),
          ]);
          const data = await request(signal, timeout);
          signal.throwIfAborted();
          // A temporarily empty catalog must not erase an available first page.
          if (
            Array.isArray(current.cached) &&
            current.cached.length &&
            Array.isArray(data) &&
            !data.length
          ) {
            warm.failed(origin);
            return current.cached;
          }
          // A configuration may have changed while the addon was responding.
          if (!(await warm.authorized())) {
            warm.stats.skipped++;
            throw new CacheWarmSkipped();
          }
          signal.throwIfAborted();
          await cache.set(key, data, ttl, true);
          // The backend can decline oversized entries or fail to persist a write.
          if ((await cache.getTTL(key)) > lead) warm.refreshed(origin);
          else warm.stats.skipped++;
          return data;
        } catch (error) {
          if (error instanceof CacheWarmSkipped) throw error;
          warm.failed(origin);
          if (current.cached !== undefined) return current.cached;
          throw error;
        }
      },
      {
        type: requestLockType(),
        timeout,
        ttl: timeout * 2 + 1000,
        reuseCompleted: false,
      }
    );
    return result.result;
  }

  private async makeResourceRequest<T>(
    resource: Resource,
    params: ResourceParams,
    timeout: number,
    validator: (data: unknown) => T,
    cacher: Cache<string, T> | undefined,
    cacheTtl: number,
    cacheKey?: string,
    hit?: { fromCache: boolean },
    strictFresh = false,
    shouldCacheResponse?: (data: T) => boolean,
    warm?: CacheWarmRun
  ) {
    const { type, id, extras } = params;
    const url = this.buildResourceUrl(resource, type, id, extras);
    const effectiveCacheKey = cacheKey || url;
    if (warm) {
      return this.warmResource({
        cache: cacher,
        key: effectiveCacheKey,
        ttl: cacheTtl,
        warm,
        requestTimeout: timeout,
        request: async (signal, timeout) => {
          const res = await makeRequest(url, {
            timeout,
            signal,
            headers: this.addon.headers,
            forwardIp: this.addon.ip,
          });
          if (!res.ok)
            throw Object.assign(new Error(await failureOf(res)), {
              status: res.status,
            });
          return validator(await res.json());
        },
      });
    }
    let doBackground =
      !strictFresh && appConfig.resources.background.enabled && cacher;

    logger.debug(
      {
        addon: this.getAddonName(this.addon),
        resource,
        type,
        id,
        url: makeUrlLogSafe(url),
      },
      'fetching resource'
    );

    const requestFn = async (signal: AbortSignal): Promise<T> => {
      const timeout = doBackground
        ? (appConfig.resources.background.timeout ??
          appConfig.userLimits.timeouts.maxTimeout)
        : this.addon.timeout;
      const res = await makeRequest(url, {
        timeout,
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
        headers: this.addon.headers,
        forwardIp: this.addon.ip,
      });

      if (!res.ok) {
        throw Object.assign(new Error(await failureOf(res)), {
          status: res.status,
        });
      }

      const data: unknown = await res.json();
      return validator(data);
    };

    const started = Date.now();
    try {
      const data = await this._request({
        requestFn,
        timeout,
        resourceName: resource,
        cacher,
        cacheKey: effectiveCacheKey,
        cacheTtl,
        shouldCache:
          shouldCacheResponse ??
          ((data: T) =>
            resource !== 'stream' || (Array.isArray(data) && data.length > 0)),
        hit,
        ...(strictFresh && { bypassCache: true, strictFresh: true }),
      });
      const count = this.resultCountOf(data);
      track({
        event_type: 'addon_request',
        resource: resource as AnalyticsResource,
        preset_id: this.addon.preset.type,
        url_overridden: this.isUrlOverridden(),
        addon_instance_hash: hmac(this.manifestUrl),
        status: count === 0 ? 'empty' : 'ok',
        latency_ms: Date.now() - started,
        result_count: count,
      });
      return data;
    } catch (error) {
      const { error_stage, error_kind } = classifyAddonError(
        resource as AnalyticsErrorStage,
        error
      );
      track({
        event_type: 'addon_request',
        resource: resource as AnalyticsResource,
        preset_id: this.addon.preset.type,
        url_overridden: this.isUrlOverridden(),
        addon_instance_hash: hmac(this.manifestUrl),
        status: 'error',
        error_stage,
        error_kind,
        latency_ms: Date.now() - started,
      });
      throw error;
    }
  }

  /** Result count for analytics (arrays + {streams|metas|subtitles} shapes). */
  private resultCountOf(data: unknown): number | null {
    if (Array.isArray(data)) return data.length;
    if (data && typeof data === 'object') {
      for (const k of ['streams', 'metas', 'subtitles', 'catalogs']) {
        const v = (data as Record<string, unknown>)[k];
        if (Array.isArray(v)) return v.length;
      }
    }
    return null;
  }

  /**
   * True if the resolved manifest URL is not one of the preset's known
   * marketplace default URLs (a custom / full-manifest override). Used so
   * addon stats are only attributed to the named addon when trustworthy.
   */
  private isUrlOverridden(): boolean {
    try {
      const known: string[] =
        ((this.preset as unknown as typeof Preset).METADATA?.URL as
          string[] | undefined) ?? [];
      if (known.length === 0) return false;
      const norm = (u: string) => u.replace(/\/+$/, '').toLowerCase();
      const m = norm(this.manifestUrl);
      return !known.some((k) => k && m.startsWith(norm(k)));
    } catch {
      return false;
    }
  }

  private buildResourceUrl(
    resource: Resource,
    type: string,
    id: string,
    extras?: string
  ): string {
    const extrasPath = extras ? `/${extras}` : '';
    const queryParams = new URL(this.manifestUrl).search;
    return `${this.baseUrl}/${resource}/${type}/${encodeURIComponent(id)}${extrasPath}.json${queryParams ? `?${queryParams.slice(1)}` : ''}`;
  }

  private getAddonName(addon: Addon): string {
    return `${addon.name}${addon.displayIdentifier || addon.identifier ? ` ${addon.displayIdentifier || addon.identifier}` : ''}`;
  }
}
