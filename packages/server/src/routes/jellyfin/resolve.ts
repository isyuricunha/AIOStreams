import type { DiscoveryObserver } from '@aiostreams/core';
import { matchesHeaderMediatedId } from './venaryo-native-policy.js';
import {
  createRenewalBudget,
  renewedSource,
  renewalUrl,
} from './venaryo-source-renewal.js';
import {
  addonSubtitleTracks,
  applyStoredMediaInfo,
  idsFromVideoId,
  config as appConfig,
  constants,
  createFormatter,
  createLogger,
  getSimpleTextHash,
  DistributedLock,
  hasProgrammeVideos,
  isChannel,
  encodeItemId,
  mediaSourceId,
  FULL_SUPPORT,
  requestLockType,
  isPlayable,
  resolveMarkerId as markerIdFor,
  newPlaySessionId,
  noticeRecordFrom,
  parseRuntimeMs,
  playableSources,
  rememberPlaybackMode,
  rememberedPlaybackMode,
  rememberShowEpisodes,
  requestTitleMetadata,
  labelFrom,
  isMemoFresh,
  resolveByItem,
  sourceIdentities,
  sourceRecordFrom,
  generateBingeGroup,
  withLivePlaybackMode,
  writeMoreSources,
  writePlaybackMemo,
  type ContentDescriptor,
  type MediaSourceRecord,
  type ParsedMeta,
  type ParsedStream,
  type PlaybackMemo,
  type SubtitleTrack,
} from '@aiostreams/core';
import type { JellyfinRequestContext } from './context.js';

const logger = createLogger('jellyfin');
const renewalBudget = createRenewalBudget();

export function getMeta(
  ctx: JellyfinRequestContext,
  type: string,
  id: string
): Promise<ParsedMeta | null> {
  const key = `${type}|${id}`;
  let pending = ctx.metas.get(key);
  if (!pending) {
    pending = fetchMeta(ctx, type, id);
    ctx.metas.set(key, pending);
  }
  return pending;
}

async function fetchMeta(
  ctx: JellyfinRequestContext,
  type: string,
  id: string
): Promise<ParsedMeta | null> {
  const engine = await ctx.engine();
  try {
    const res = await engine.getMeta(type, id);
    if (!res.data) return null;
    if (
      type !== 'movie' &&
      res.data.videos?.length &&
      !hasProgrammeVideos(res.data)
    ) {
      rememberShowEpisodes(ctx.scope(), type, id, res.data);
    }
    return res.data;
  } catch (error) {
    logger.debug(
      { type, id, err: error instanceof Error ? error.message : String(error) },
      'meta failed'
    );
    return null;
  }
}

/** Episodes, catch-up and collection children do not inherit a parent channel. */
async function liveContentEvidence(
  ctx: JellyfinRequestContext,
  d: ContentDescriptor,
  useMetadata = true
): Promise<boolean | undefined> {
  if (d.k !== 'movie' || d.p) return false;
  if (isChannel(d.t, null)) return true;
  if (!useMetadata) return undefined;
  const meta = await getMeta(ctx, d.t, d.i).catch(() => null);
  return meta ? isChannel(d.t, meta) : undefined;
}

/** Apply current playback semantics to older shared memos while keeping every pointer valid. */
export async function readPlaybackMemo(
  ctx: JellyfinRequestContext,
  itemId: string,
  scope = ctx.scope()
): Promise<PlaybackMemo | undefined> {
  const memo = await resolveByItem(ctx.uuid, scope, itemId);
  if (!memo || memo.liveContent !== undefined) return memo;
  const remembered = await rememberedPlaybackMode(memo, scope);
  // A session can hold a memo from an older configuration. Its metadata
  // must not be inferred from the client's current configuration.
  const liveContent =
    remembered ??
    (await liveContentEvidence(ctx, memo.descriptor, ctx.scope() === scope));
  // It may be a real channel identified by a hint or guide. Without metadata
  // keep the old playback behavior and let the next request try again.
  if (liveContent === undefined) return memo;
  // Never replace the playback memo or its pointers from a read.
  if (remembered === undefined)
    await rememberPlaybackMode(memo, scope, liveContent);
  return {
    ...memo,
    liveContent,
    sources: memo.sources.map((source) =>
      withLivePlaybackMode(source, liveContent)
    ),
  };
}

export interface PlayTarget {
  type: string;
  videoId: string;
  runtimeMs?: number;
  streams?: ParsedStream[];
}

type MetaVideo = NonNullable<ParsedMeta['videos']>[number] &
  Record<string, unknown>;

/**
 * Stream requests use the root type and the video's id; a movie may name its
 * playable id in `defaultVideoId`.
 */
export async function playTargetFor(
  ctx: JellyfinRequestContext,
  d: ContentDescriptor
): Promise<PlayTarget | null> {
  if (d.k === 'episode') {
    const meta = await getMeta(ctx, d.t, d.i).catch(() => null);
    const video = meta?.videos?.find((v) => v.id === d.v) as
      MetaVideo | undefined;
    // A channel's programme runs from its start to its end.
    const aired =
      Date.parse(String(video?.endTime)) - Date.parse(String(video?.startTime));
    return {
      type: d.t,
      videoId: d.v,
      runtimeMs:
        parseRuntimeMs(video?.runtime) ??
        (aired > 0 ? aired : parseRuntimeMs(meta?.runtime)),
      streams: video?.streams ?? undefined,
    };
  }
  if (d.k === 'movie') {
    // A collection's movie is one of its parent's videos.
    const meta = await getMeta(ctx, d.t, d.p ?? d.i).catch(() => null);
    const hinted = d.p ? undefined : meta?.behaviorHints?.defaultVideoId;
    const videoId = typeof hinted === 'string' && hinted ? hinted : d.i;
    const video = meta?.videos?.find((v) => v.id === videoId) as
      MetaVideo | undefined;
    const runtimeMs =
      parseRuntimeMs(video?.runtime) ??
      (d.p
        ? parseRuntimeMs(
            (await getMeta(ctx, d.t, d.i).catch(() => null))?.runtime
          )
        : parseRuntimeMs(meta?.runtime));
    return {
      type: d.t,
      videoId,
      runtimeMs,
      streams: video?.streams ?? undefined,
    };
  }
  return null;
}

export function maxVersionsFor(ctx: JellyfinRequestContext): number {
  const cap = appConfig.jellyfin.maxVersions;
  const wanted = ctx.userData.jellyfin?.maxVersions ?? cap;
  return Math.max(1, Math.min(cap, wanted));
}

const NOTICE_TYPES: string[] = [
  constants.EXTERNAL_STREAM_TYPE,
  constants.INFO_STREAM_TYPE,
];

/**
 * Streams with nothing to play but something to say. A link that repeats a
 * stream already in the list is left out; it would only be that stream again.
 */
function noticeStreamsOf(
  all: ParsedStream[],
  playable: ParsedStream[]
): ParsedStream[] {
  const playableUrls = new Set(
    playable.map((stream) => stream.url).filter(Boolean)
  );
  return all.filter(
    (stream) =>
      !isPlayable(stream, FULL_SUPPORT) &&
      NOTICE_TYPES.includes(stream.type) &&
      !(stream.externalUrl && playableUrls.has(stream.externalUrl))
  );
}

/** Clients open this as a link, so nothing but a web page gets through. */
function webUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:' ? url : undefined;
  } catch {
    return undefined;
  }
}

function showErrors(ctx: JellyfinRequestContext): boolean {
  return (
    !ctx.userData.hideErrors &&
    !ctx.userData.hideErrorsForResources?.includes('stream')
  );
}

/**
 * Runs the stream pipeline once for an item and records everything the
 * anonymous routes need. Reuses a live memo unless `force` is set.
 *
 * Concurrent resolves of one item share a single run, across replicas when
 * there is Redis: each run writes its own source list, and a client holding
 * one list's ids must not be served from another's.
 */
export async function resolvePlayback(
  ctx: JellyfinRequestContext,
  d: ContentDescriptor,
  /* `all` keeps the versions past the version limit too, for a while. */
  opts: {
    force?: boolean;
    all?: boolean;
    refresh?: boolean;
    observeDiscovery?: DiscoveryObserver;
  } = {}
): Promise<PlaybackMemo | null> {
  const itemId = encodeItemId(d);
  const scope = ctx.scope();
  if (!opts.force) {
    // An empty result is cached too, so a title with nothing available is not
    // re-resolved on every open; the TTL is what retries it.
    const existing = await readPlaybackMemo(ctx, itemId, scope);
    if (existing && isMemoFresh(existing)) return existing;
  }

  let ran = false;
  let resolved: PlaybackMemo | null = null;
  const run = async () => {
    ran = true;
    resolved = await resolveUncached(
      ctx,
      d,
      itemId,
      scope,
      !!opts.all,
      undefined,
      opts.refresh === true,
      opts.observeDiscovery
    );
    return true;
  };
  const wait = appConfig.userLimits.timeouts.maxTimeout + 10_000;
  try {
    // Apart, so a run that keeps every version is never handed one cut short.
    const { cached } = await DistributedLock.getInstance().withLock(
      `jellyfin-resolve:${ctx.uuid}|${scope}|${itemId}${opts.all ? '|all' : ''}`,
      run,
      { type: requestLockType(), timeout: wait, ttl: wait }
    );
    if (!cached) return resolved;
  } catch (error) {
    if (ran) throw error;
    // The shared run failed or never reported back, so try it here.
    return resolveUncached(
      ctx,
      d,
      itemId,
      scope,
      !!opts.all,
      undefined,
      opts.refresh === true,
      opts.observeDiscovery
    );
  }
  // The memo, not the lock, carries the result, so it is never published.
  return (await readPlaybackMemo(ctx, itemId, scope)) ?? null;
}

/** Resolve a selected version in the authenticated snapshot, without publishing legacy pointers. */
export async function resolveVenaryoSource(
  ctx: JellyfinRequestContext,
  descriptor: ContentDescriptor,
  itemId: string,
  sourceId: string,
  signal: AbortSignal
): Promise<MediaSourceRecord | undefined> {
  signal.throwIfAborted();
  if (encodeItemId(descriptor) !== itemId) return undefined;
  const resolved = await resolveUncached(
    ctx,
    descriptor,
    itemId,
    undefined,
    true
  );
  signal.throwIfAborted();
  return resolved?.sources.find(
    (source) =>
      !source.notice &&
      (source.msid === sourceId ||
        (source.needs === 'headers' &&
          matchesHeaderMediatedId(
            source,
            appConfig.bootstrap.baseUrl,
            ctx.userId,
            itemId,
            sourceId
          )))
  );
}

/** Refresh only the selected provider's descriptor cache, then apply the
 * complete existing pipeline before comparing an exact native representation.
 * Never publish a replacement memo or alter other sessions. */
export async function renewVenaryoSource(
  ctx: JellyfinRequestContext,
  memo: PlaybackMemo,
  prior: MediaSourceRecord
): Promise<MediaSourceRecord | undefined> {
  if (
    !prior.renewalAddonInstanceId ||
    !renewalUrl(prior, appConfig.bootstrap.baseUrl, ctx.userId) ||
    memo.uuid !== ctx.uuid ||
    encodeItemId(memo.descriptor) !== memo.itemId
  )
    return;
  return renewalBudget(
    [ctx.uuid, ctx.scope(), memo.itemId, prior.renewalAddonInstanceId],
    async () => {
      const target = await playTargetFor(ctx, memo.descriptor);
      if (
        !target ||
        target.type !== memo.type ||
        target.videoId !== memo.videoId ||
        target.streams?.some((s) => isPlayable(s as ParsedStream, FULL_SUPPORT))
      )
        return;
      const fresh = await resolveUncached(
        ctx,
        memo.descriptor,
        memo.itemId,
        undefined,
        true,
        target,
        false,
        undefined,
        prior.renewalAddonInstanceId
      );
      if (!fresh) return;
      const current = await resolveByItem(ctx.uuid, ctx.scope(), memo.itemId);
      if (
        !current ||
        current.psid !== memo.psid ||
        !current.sources.some(
          (s) => s.msid === prior.msid && s.url === prior.url
        )
      )
        return;
      return renewedSource(
        prior,
        fresh.sources,
        appConfig.bootstrap.baseUrl,
        ctx.userId
      );
    }
  ).catch(() => undefined);
}

/**
 * Resolve the leading private auto candidate in native rank order. Any non-notice
 * record can be preferred even if it cannot use the mediated delivery lane.
 */
export async function resolveVenaryoLeadingSource(
  ctx: JellyfinRequestContext,
  descriptor: Extract<ContentDescriptor, { k: 'movie' }>,
  itemId: string,
  signal: AbortSignal
): Promise<MediaSourceRecord | undefined> {
  signal.throwIfAborted();
  if (encodeItemId(descriptor) !== itemId) return undefined;
  const target = await playTargetFor(ctx, descriptor);
  if (!target) return undefined;
  signal.throwIfAborted();
  const engine = await ctx.engine();
  signal.throwIfAborted();
  // The managed projection cannot do ordinary late subtitle enrichment.
  // Use the resolved playback id, which may differ from the item descriptor.
  // Merged resource manifests can overmatch; any such uncertainty stays native.
  if (
    engine
      .getResources()
      .some(
        (resource) =>
          resource.name === constants.SUBTITLES_RESOURCE &&
          resource.types.includes(target.type) &&
          (!resource.idPrefixes?.length ||
            resource.idPrefixes.some((prefix) =>
              target.videoId.startsWith(prefix)
            ))
      ) ||
    engine
      .getFailedAddons()
      .some(
        (addon) =>
          !addon.resources?.length ||
          addon.resources.includes(constants.SUBTITLES_RESOURCE)
      )
  )
    return undefined;
  const resolved = await resolveUncached(
    ctx,
    descriptor,
    itemId,
    undefined,
    true,
    target
  );
  signal.throwIfAborted();
  return resolved?.sources.find((source) => !source.notice);
}

/**
 * A version kept by a new run keeps the subtitles a lookup for its file added:
 * a player still showing it asks for them by their position in that list.
 */
function keepEnrichedSubtitles(
  memo: PlaybackMemo,
  previous: PlaybackMemo | null | undefined
): void {
  const enriched = new Map(
    (previous?.sources ?? [])
      .filter((s) => s.subtitlesEnriched)
      .map((s) => [s.msid, s])
  );
  for (const source of memo.sources) {
    const before = enriched.get(source.msid);
    if (!before) continue;
    source.subtitles = before.subtitles;
    source.subtitlesEnriched = true;
  }
}

async function resolveUncached(
  ctx: JellyfinRequestContext,
  d: ContentDescriptor,
  itemId: string,
  /** Only legacy resolution supplies a scope and publishes its playback memo. */
  scope: string | undefined,
  everyVersion: boolean,
  resolvedTarget?: PlayTarget,
  refresh = false,
  observeDiscovery?: DiscoveryObserver,
  refreshAddonInstanceId?: string
): Promise<PlaybackMemo | null> {
  const target = resolvedTarget ?? (await playTargetFor(ctx, d));
  if (!target) return null;

  const engine = await ctx.engine();
  // During a metadata outage, reuse the last known mode if this is the
  // shared resolver. The private resolver never reads those playback memos.
  const evidence = await liveContentEvidence(ctx, d);
  const previous =
    evidence === undefined && scope !== undefined
      ? await resolveByItem(ctx.uuid, scope, itemId)
      : undefined;
  const liveContent =
    evidence ??
    (previous && scope !== undefined
      ? await rememberedPlaybackMode(previous, scope)
      : undefined);
  const previousModes = new Map(
    previous?.sources.map((source) => [source.msid, source.live])
  );
  // Keep the legacy formatter classification without changing the cached stream.
  const asLive = (stream: ParsedStream): ParsedStream =>
    liveContent && stream.type !== 'live'
      ? { ...stream, type: constants.LIVE_STREAM_TYPE }
      : stream;
  const inline = (target.streams ?? []) as ParsedStream[];
  const ownPlayable = inline.filter((s) => isPlayable(s, FULL_SUPPORT));
  const streamsRes = ownPlayable.length
    ? undefined
    : refresh || observeDiscovery || refreshAddonInstanceId
      ? await engine.getStreams(target.videoId, target.type, false, {
          ...(refresh && { bypassPipelineCache: true }),
          ...(observeDiscovery && { observeDiscovery }),
          ...(scope !== undefined &&
            observeDiscovery &&
            !refreshAddonInstanceId && {
              discoveryRecoveryScope: getSimpleTextHash(
                JSON.stringify([scope, ctx.profile.id ?? '', ctx.token])
              ),
            }),
          ...(refreshAddonInstanceId && { refreshAddonInstanceId }),
        })
      : await engine.getStreams(target.videoId, target.type);
  const all = (
    ownPlayable.length ? inline : (streamsRes?.data?.streams ?? [])
  ) as ParsedStream[];
  const playable = all.filter((s) => isPlayable(s, FULL_SUPPORT));
  const addonSubtitles: SubtitleTrack[] = [];

  const streamContext = engine.getStreamContext();
  const formatter = streamContext
    ? createFormatter(streamContext.toFormatterContext(playable))
    : null;
  const format = async (stream: ParsedStream) => {
    const fallback = {
      name: stream.originalName || stream.addon.name,
      description: stream.originalDescription || '',
    };
    if (!formatter || stream.addon.formatPassthrough) return fallback;
    try {
      return await formatter.format(stream);
    } catch {
      return fallback;
    }
  };
  // A client that plays only plain URLs is offered its own first `max`.
  const max = maxVersionsFor(ctx);
  const plain = new Set(all.filter((s) => isPlayable(s)).slice(0, max));
  const top = playable.filter((s, i) => i < max || plain.has(s));
  const kept = new Set(top);
  const rest = playable
    .slice(0, appConfig.jellyfin.maxAppVersions)
    .filter((s) => !kept.has(s));
  // After `top`, so its ids are the same whether or not the rest is listed.
  const listed = everyVersion ? [...top, ...rest] : top;
  const identities = sourceIdentities(itemId, listed);

  const errors = showErrors(ctx) ? (streamsRes?.errors ?? []) : [];
  const statistics = (streamsRes?.data?.statistics ?? []).filter(
    (s) => s.forced || ctx.userData.statistics?.enabled
  );
  // As the Stremio list orders them.
  const statisticsFirst = ctx.userData.statistics?.position === 'top';
  const streamsAt = statisticsFirst ? statistics.length : 0;
  const errorsAt = streamsAt + all.length;
  const statisticsAt = statisticsFirst ? 0 : errorsAt + errors.length;
  const placeOf = new Map(all.map((stream, i) => [stream, streamsAt + i]));

  const sources: MediaSourceRecord[] = [];
  const moreSources: MediaSourceRecord[] = [];
  for (const [index, raw] of listed.entries()) {
    const stream = asLive(raw);
    const formatted = await format(stream);
    // Preserve an exact version's previous behavior where possible. The
    // legacy source category is only provisional without channel evidence.
    const live =
      liveContent ??
      previousModes.get(mediaSourceId(ctx.uuid, identities[index])) ??
      raw.type === 'live';
    (index < top.length ? sources : moreSources).push(
      sourceRecordFrom(
        ctx.uuid,
        identities[index],
        stream,
        formatted,
        labelFrom(formatted, stream),
        addonSubtitles,
        live,
        {
          bingeGroup: generateBingeGroup(stream, index, ctx.userData),
          index: placeOf.get(raw),
        }
      )
    );
  }

  /* Last and outside the version cap: the first source is what a client plays
   * when it is given no choice. */
  const notice = (
    label: string,
    type: string,
    text: { name: string; description: string },
    extra: { index: number; addon?: string; externalUrl?: string }
  ) =>
    sources.push(
      noticeRecordFrom(ctx.uuid, `notice|${itemId}|${sources.length}`, label, {
        ...text,
        addon: extra.addon ?? '',
        externalUrl: extra.externalUrl,
        type,
        index: extra.index,
      })
    );

  for (const stream of noticeStreamsOf(all, playable)) {
    const formatted = await format(stream);
    notice(labelFrom(formatted, stream), stream.type, formatted, {
      index: placeOf.get(stream)!,
      addon: stream.addon?.name ?? '',
      externalUrl: webUrl(stream.externalUrl),
    });
  }
  for (const [i, error] of errors.entries()) {
    const text = {
      name: error.title || appConfig.branding.addonName,
      description: error.description || 'Unknown error',
    };
    notice(labelFrom(text), constants.ERROR_STREAM_TYPE, text, {
      index: errorsAt + i,
    });
  }
  for (const [i, statistic] of statistics.entries()) {
    const text = {
      name: statistic.title,
      description: statistic.description,
    };
    notice(labelFrom(text), constants.STATISTIC_STREAM_TYPE, text, {
      index: statisticsAt + i,
    });
  }

  const memo: PlaybackMemo = {
    uuid: ctx.uuid,
    encryptedPassword: ctx.encryptedPassword,
    itemId,
    descriptor: d,
    type: target.type,
    videoId: target.videoId,
    psid: newPlaySessionId(),
    liveContent,
    ...(streamsRes?.retryableDiscovery === true && {
      retryableDiscovery: true as const,
    }),
    sources: scope === undefined ? [...sources, ...moreSources] : sources,
    more: scope === undefined ? undefined : rest.length || undefined,
    addonSubtitles,
    titleMetadata:
      scope !== undefined && streamContext
        ? await requestTitleMetadata(streamContext).catch(() => undefined)
        : undefined,
    runtimeMs: target.runtimeMs,
    createdAt: Date.now(),
  };
  // The strict opt-in caller needs only the exact source in local memory. It
  // must not read shared playback state or publish item, session or msid keys.
  if (scope === undefined) return memo;
  // While this refresh was waiting for sources, another request could have
  // confirmed the mode for the previous session. Use that evidence before
  // making the new session visible, including the versions beyond its limit.
  const latestForMode =
    evidence === undefined
      ? await resolveByItem(ctx.uuid, scope, itemId)
      : undefined;
  const confirmedMode = latestForMode
    ? await rememberedPlaybackMode(latestForMode, scope)
    : undefined;
  if (confirmedMode !== undefined && confirmedMode !== memo.liveContent) {
    memo.liveContent = confirmedMode;
    memo.sources = memo.sources.map((source) =>
      withLivePlaybackMode(source, confirmedMode)
    );
  }
  if (moreSources.length) {
    await writeMoreSources(
      memo.psid,
      confirmedMode === undefined
        ? moreSources
        : moreSources.map((source) =>
            withLivePlaybackMode(source, confirmedMode)
          )
    );
  }
  // A client may have enriched tracks while this refresh was awaiting streams.
  keepEnrichedSubtitles(
    memo,
    evidence === undefined && !moreSources.length
      ? latestForMode
      : await resolveByItem(ctx.uuid, scope, itemId)
  );
  await writePlaybackMemo(memo, scope, ctx.profile.id || undefined);
  if (!playableSources(sources).length) {
    const reason = (streamsRes?.errors ?? [])
      .map((e) => [e.title, e.description].filter(Boolean).join(': '))
      .join('; ');
    logger.info(
      {
        uuid: ctx.uuid,
        itemId,
        type: target.type,
        videoId: target.videoId,
        reason,
      },
      'no playable streams'
    );
  }
  return memo;
}

function fileExtrasFor(record: MediaSourceRecord): string {
  const parts: string[] = [];
  if (record.videoHash) parts.push(`videoHash=${record.videoHash}`);
  if (record.size) parts.push(`videoSize=${record.size}`);
  if (record.filename)
    parts.push(`filename=${encodeURIComponent(record.filename)}`);
  return parts.join('&');
}

export async function enrichSourceSubtitles(
  ctx: JellyfinRequestContext,
  memo: PlaybackMemo,
  msid?: string
): Promise<void> {
  const record = msid
    ? memo.sources.find((s) => s.msid === msid)
    : memo.sources[0];
  if (!record || record.notice || record.subtitlesEnriched) return;
  const extras = fileExtrasFor(record);

  const engine = await ctx.engine();
  const res = await engine
    .getSubtitles(memo.type, memo.videoId, extras || undefined)
    .catch((error) => {
      logger.debug(
        {
          itemId: memo.itemId,
          msid: record.msid,
          err: error instanceof Error ? error.message : String(error),
        },
        'file-matched subtitle request failed'
      );
      return null;
    });
  if (!res) return;

  const seen = new Set(record.subtitles.map((t) => t.url));
  let added = 0;
  for (const track of addonSubtitleTracks(res.data ?? [])) {
    if (!track.url || seen.has(track.url)) continue;
    seen.add(track.url);
    record.subtitles.push(track);
    added++;
  }
  record.subtitlesEnriched = true;
  logger.debug(
    { itemId: memo.itemId, msid: record.msid, added },
    'file-matched subtitles merged'
  );
  await writePlaybackMemo(memo, ctx.scope(), ctx.profile.id || undefined);
}

export async function applyProbedMediaInfo(
  ctx: JellyfinRequestContext,
  memo: PlaybackMemo,
  msid?: string,
  /* A play, rather than a listing, may wait for its version's probe. */
  opts: { playing?: boolean } = {}
): Promise<void> {
  const record = msid
    ? memo.sources.find((s) => s.msid === msid)
    : memo.sources[0];
  if (!record) return;
  const applied = await applyStoredMediaInfo(record, memo.titleMetadata, {
    waitMs: opts.playing
      ? (ctx.userData.jellyfin?.playWait ?? appConfig.mediaInfo.playWait) * 1000
      : 0,
    clientIp: ctx.userData.ip,
    ids: idsFromVideoId(memo.videoId),
  }).catch(() => false);
  if (!applied) return;
  logger.debug(
    { itemId: memo.itemId, msid: record.msid },
    'stored media info applied on play'
  );
  await writePlaybackMemo(memo, ctx.scope(), ctx.profile.id || undefined);
}

export function resolveMarkerId(
  ctx: JellyfinRequestContext,
  itemId: string
): string {
  return markerIdFor(ctx.uuid, itemId);
}
