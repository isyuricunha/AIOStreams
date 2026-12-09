import { Router, type Request, type Response } from 'express';
import {
  allSourcesOf,
  chooseReleaseFile,
  config as appConfig,
  createLogger,
  encodeItemId,
  lookupFor,
  couldHaveSegments,
  programmeTarget,
  isMemoFresh,
  isEmptyMemoReusable,
  offeredSources,
  playableSources,
  segmentsFor,
  resolveByMediaSource,
  resolveByPlaySession,
  resolveByClient,
  writeClientSession,
  writePlaybackMemo,
  type ContentDescriptor,
  type DeviceProfile,
  type MediaSourceRecord,
  type MemoPointer,
  type PlaybackMemo,
  type PlaySupport,
} from '@aiostreams/core';
import {
  bodyField,
  bodyOf,
  contextFromCredentials,
  jfOptional,
  param,
  qs,
  type JellyfinRequestContext,
} from './context.js';
import {
  decodeForRequest,
  mediaSourcesFrom,
  trackPreferences,
  nothingToPlayPath,
  placeholderSources,
} from './items.js';
import {
  readPlaybackMemo,
  applyProbedMediaInfo,
  enrichSourceSubtitles,
  maxVersionsFor,
  resolvePlayback,
  renewVenaryoSource,
} from './resolve.js';
import { playbackLogs } from './venaryo-playback-log-runtime.js';
import { distinctHttpVersions } from './venaryo-distinct-versions.js';
import { discoveryResponse } from './venaryo-discovery-progress.js';
import type { DiscoveryObserver } from '@aiostreams/core';
import { advertisesVenaryoPlayback } from './venaryo-native.js';
import {
  headerMediatedSource,
  headerMediatedId,
  projectHeaderMediatedSource,
} from './venaryo-native-policy.js';

const logger = createLogger('jellyfin');
const router: Router = Router({ mergeParams: true });

interface Located {
  ctx: JellyfinRequestContext;
  descriptor: ContentDescriptor;
  itemId: string;
  memo: PlaybackMemo | null;
  /** The source id the client named, when it is not the item id. */
  requestedMsid?: string;
}

/**
 * Finds the config and item behind a request that may carry no credential:
 * the token or path if present, else the play session or media source id
 * recorded by PlaybackInfo.
 */
async function locate(
  req: Request,
  rawItemId: string,
  opts: {
    /* Routes that carry the source id in the path rather than the query. */
    hintMsid?: string;
    /* The session's list, which the request itself may no longer select. */
    bySession?: boolean;
  } = {}
): Promise<Located | null> {
  const psid = qs(req, 'PlaySessionId');
  const bodyMsid = bodyField(req, 'MediaSourceId');
  const rawMsid =
    qs(req, 'MediaSourceId') ??
    (typeof bodyMsid === 'string' && bodyMsid ? bodyMsid : undefined) ??
    opts.hintMsid;
  const itemId = rawItemId.replace(/-/g, '').toLowerCase();
  let ctx = req.jf;
  let session: MemoPointer | undefined;
  if (psid && (!ctx || opts.bySession))
    session = await resolveByPlaySession(psid);
  else if (ctx && opts.bySession)
    session = await resolveByClient(ctx.token, itemId);

  if (!ctx) {
    const pointer =
      session ??
      (rawMsid && rawMsid.replace(/-/g, '').toLowerCase() !== itemId
        ? await resolveByMediaSource(rawMsid.replace(/-/g, '').toLowerCase())
        : undefined) ??
      (await resolveByMediaSource(itemId));
    if (!pointer) return null;
    ctx =
      (await contextFromCredentials(
        req,
        pointer.uuid,
        pointer.encryptedPassword,
        pointer.profile
      )) ?? undefined;
    if (!ctx) return null;
  }

  let decoded = await decodeForRequest(ctx, rawItemId);
  let requestedMsid: string | undefined;
  if (decoded?.kind === 'source') {
    const pointer = await resolveByMediaSource(decoded.msid);
    if (!pointer || pointer.uuid !== ctx.uuid) return null;
    requestedMsid = decoded.msid;
    decoded = await decodeForRequest(ctx, pointer.itemId);
  }
  if (!decoded || decoded.kind !== 'descriptor') return null;
  let d = decoded.descriptor;
  let playedId = itemId;
  if (d.k === 'program') {
    d = await programmeTarget(await ctx.engine(), ctx.scope(), d);
    // Live, it shares the channel's memo, so either id finds the same session.
    if (d.k !== 'episode') playedId = encodeItemId(d);
  }
  if (
    d.k !== 'movie' &&
    d.k !== 'episode' &&
    d.k !== 'series' &&
    d.k !== 'boxset' &&
    d.k !== 'season'
  )
    return null;
  if (rawMsid) {
    const norm = rawMsid.replace(/-/g, '').toLowerCase();
    if (norm !== itemId && norm !== playedId) requestedMsid = norm;
  }
  // No profile check: profiles on the same variants share a memo and its session.
  const scope =
    opts.bySession && session?.scope && session.uuid === ctx.uuid
      ? session.scope
      : ctx.scope();
  const memo = await readPlaybackMemo(ctx, playedId, scope).then(
    (m) => m ?? null
  );
  return {
    ctx,
    descriptor: d as ContentDescriptor,
    itemId: playedId,
    memo,
    requestedMsid,
  };
}

async function ensureMemo(
  loc: Located,
  /* `current` reruns a memo past its reuse window, `force` any memo. */
  opts: {
    current?: boolean;
    force?: boolean;
    all?: boolean;
    refresh?: boolean;
    observeDiscovery?: DiscoveryObserver;
  } = {}
): Promise<PlaybackMemo | null> {
  const { memo, descriptor } = loc;
  const resolvable = descriptor.k === 'movie' || descriptor.k === 'episode';
  const rerun =
    resolvable && (opts.force || (opts.current && memo && !isMemoFresh(memo)));
  if (!rerun) {
    if (memo && playableSources(memo.sources).length) return memo;
    if (!resolvable) return null;
    if (
      memo &&
      isEmptyMemoReusable(memo, opts.current === true && !loc.requestedMsid)
    )
      return memo;
  }
  return resolvePlayback(loc.ctx, descriptor, {
    force: true,
    all: opts.all,
    refresh: opts.refresh,
    ...(opts.observeDiscovery && { observeDiscovery: opts.observeDiscovery }),
  });
}

/**
 * With `AllVersions`, the versions past the version limit too, running the
 * pipeline again when they are no longer kept.
 */
async function versionsFor(
  req: Request,
  loc: Located,
  observeDiscovery?: DiscoveryObserver
): Promise<{
  memo: PlaybackMemo | null;
  sources: MediaSourceRecord[];
  all: boolean;
}> {
  const all = bodyOf(req).AllVersions === true;
  let memo = await ensureMemo(loc, {
    ...listingOptions(req, loc),
    all,
    observeDiscovery,
  });
  if (!memo || !all) return { memo, sources: memo?.sources ?? [], all };
  // A version the memo has plays without a new search.
  const named = loc.requestedMsid;
  if (named && memo.sources.some((s) => s.msid === named))
    return { memo, sources: memo.sources, all };
  let every = await allSourcesOf(memo);
  if (!every) {
    memo = (await ensureMemo({ ...loc, memo }, { force: true, all })) ?? memo;
    every = await allSourcesOf(memo);
  }
  return { memo, sources: every ?? memo.sources, all };
}

/**
 * A client that lists versions here rather than from the item page can ask
 * for a list no older than the reuse window (`Fresh`) or a new run that
 * retries failed addons (`Refresh`). A named version keeps its list.
 */
function listingOptions(req: Request, loc: Located) {
  if (!req.jf || loc.requestedMsid) return {};
  const body = bodyOf(req);
  return {
    current: body.Fresh === true,
    force: body.Refresh === true,
    refresh: body.Refresh === true,
  };
}

// These clients ask for PlaybackInfo only from their player, without IsPlayback.
const PLAY_ONLY_CLIENTS =
  /^(jellyfin for android|swiftfin|wholphin|fladder|pelagica|blink)\b/i;
// ARVIO's Android app sends IsPlayback while listing versions, then plays the
// listed URL without asking again.
const LISTING_CLIENTS = /^arvio$/i;

function isPlaying(req: Request, loc: Located): boolean {
  if (loc.requestedMsid) return true;
  if (LISTING_CLIENTS.test(loc.ctx.client.name)) return false;
  const flag = qs(req, 'IsPlayback') ?? bodyField(req, 'IsPlayback');
  if (flag !== undefined) return flag === 'true' || flag === true;
  return PLAY_ONLY_CLIENTS.test(loc.ctx.client.name);
}

/** Without an id, the first version every client is offered. */
function pickSource(
  memo: PlaybackMemo,
  requestedMsid?: string
): MediaSourceRecord | undefined {
  return requestedMsid
    ? memo.sources.find((s) => s.msid === requestedMsid)
    : memo.sources.find((s) => !s.needs);
}

function fieldsOf(req: Request): ReadonlySet<string> | undefined {
  const asked = qs(req, 'MediaSourceFields');
  return asked
    ? new Set(asked.split(',').map((f) => f.trim().toLowerCase()))
    : undefined;
}

function playSupportOf(req: Request): PlaySupport {
  const body = bodyOf(req);
  return {
    headers: body.EnableRequiredHttpHeaders === true,
    youtube: body.EnableYouTube === true,
    torrent: body.EnableTorrents === true,
    usenet: body.EnableUsenet === true,
  };
}

/**
 * Answers "a provider covers this kind of item", not "we have some": a client
 * that gates its segments request on the flag needs it before anything has been
 * looked up. The lookup is warmed instead, and this runs on item open as well as
 * on play, so it has usually landed by the time the player asks.
 */
function hasSegments(ctx: JellyfinRequestContext, memo: PlaybackMemo): boolean {
  if (!appConfig.jellyfin.segments.enabled) return false;
  if (ctx.userData.jellyfin?.segments === false) return false;
  const lookup = lookupFor(memo.descriptor, memo.runtimeMs);
  const credentials = { pmdbApiKey: ctx.userData.pmdbApiKey };
  if (!lookup || !couldHaveSegments(lookup, credentials)) return false;
  void segmentsFor(lookup, credentials).catch(() => undefined);
  return true;
}

function logScope(
  ctx: JellyfinRequestContext,
  rawItemId: string,
  session: string,
  sourceId: string
) {
  return {
    owner: ctx.uuid,
    profile: ctx.profile.id,
    viewer: ctx.token,
    itemId: rawItemId.replace(/-/g, '').toLowerCase(),
    session,
    sourceId,
  };
}

async function playbackInfo(req: Request, res: Response) {
  const loc = await locate(req, param(req, 'itemId'));
  if (!loc) {
    res
      .status(404)
      .json({ MediaSources: [], PlaySessionId: '', ErrorCode: 'NotAllowed' });
    return;
  }
  const profile = bodyOf(req).DeviceProfile as DeviceProfile | undefined;
  const support = playSupportOf(req);
  const response = discoveryResponse(
    res,
    req.method === 'POST' &&
      !!req.jf &&
      req.jf.apiKey === null &&
      !loc.requestedMsid &&
      !isPlaying(req, loc) &&
      (loc.descriptor.k === 'movie' || loc.descriptor.k === 'episode') &&
      bodyOf(req).VenaryoDiscoveryProgress === true &&
      req.get('X-AIOStreams-Purpose') !== 'download'
  );
  const {
    memo,
    sources: versions,
    all,
  } = await versionsFor(req, loc, response.observe);
  const mediated = new Map<MediaSourceRecord, string>();
  if (
    !support.headers &&
    bodyOf(req).VenaryoMediatedHeaders === true &&
    req.get('X-AIOStreams-Purpose') !== 'download' &&
    (loc.descriptor.k === 'movie' || loc.descriptor.k === 'episode') &&
    encodeItemId(loc.descriptor) === loc.itemId &&
    param(req, 'itemId').replace(/-/g, '').toLowerCase() === loc.itemId &&
    advertisesVenaryoPlayback(req)
  ) {
    for (const source of versions)
      if (
        headerMediatedSource(
          source,
          appConfig.bootstrap.baseUrl,
          loc.ctx.userId
        )
      )
        mediated.set(
          source,
          headerMediatedId(loc.ctx.userId, loc.itemId, source.msid)
        );
  }
  // Preserve the existing native order and avoid selecting an unproven
  // mediated source ahead of a version already offered to this client.
  const ordered = mediated.size
    ? [
        ...versions.filter((source) => source.needs !== 'headers'),
        ...mediated.keys(),
      ]
    : versions;
  const playing = isPlaying(req, loc);
  const candidates =
    req.jf &&
    !loc.requestedMsid &&
    !playing &&
    bodyOf(req).VenaryoDistinctHttpVersions === true &&
    req.get('X-AIOStreams-Purpose') !== 'download'
      ? distinctHttpVersions(ordered)
      : ordered;
  const effectiveSupport = mediated.size
    ? { ...support, headers: true }
    : support;
  const offered = memo
    ? offeredSources(
        candidates,
        effectiveSupport,
        all ? Infinity : maxVersionsFor(loc.ctx)
      )
    : [];
  // Additive, authenticated listing-only observation. No provider identities,
  // error bodies or retry advice are exposed to unaware/native clients.
  const discoveryStatus =
    req.jf &&
    !playing &&
    !loc.requestedMsid &&
    bodyOf(req).VenaryoDiscoveryStatus === true &&
    req.get('X-AIOStreams-Purpose') !== 'download' &&
    memo?.retryableDiscovery === true
      ? { VenaryoDiscoveryRetryable: true }
      : {};
  const logSelection =
    playing &&
    req.jf?.apiKey === null &&
    req.get('X-AIOStreams-Purpose') !== 'download';
  if (!memo || !offered.length) {
    if (logSelection)
      playbackLogs.attempt('direct', 'no-compatible-source')('unavailable');
    response.send({
      MediaSources: placeholderSources(req, loc.ctx, loc.itemId, true),
      PlaySessionId: memo?.psid ?? '',
      ErrorCode: 'NoCompatibleStream',
      ...discoveryStatus,
    });
    return;
  }
  // A named version past the limit joins the memo, which later routes read.
  // One no longer listed lends its id to none.
  const named = loc.requestedMsid
    ? offeredSources(candidates, effectiveSupport, Infinity).find(
        (s) => (mediated.get(s) ?? s.msid) === loc.requestedMsid
      )
    : undefined;
  if (named && !mediated.has(named) && !memo.sources.includes(named)) {
    memo.sources.push(named);
    await writePlaybackMemo(
      memo,
      loc.ctx.scope(),
      loc.ctx.profile.id || undefined
    );
  }
  if (req.jf)
    await writeClientSession(
      req.jf.token,
      memo,
      loc.ctx.scope(),
      loc.ctx.profile.id || undefined
    );
  const renewed =
    req.method === 'POST' &&
    bodyOf(req).VenaryoRenewSource === true &&
    bodyOf(req).SkipSubtitles === true &&
    req.get('X-AIOStreams-Purpose') !== 'download' &&
    named &&
    memo.sources.includes(named) &&
    !mediated.has(named) &&
    (loc.descriptor.k === 'movie' || loc.descriptor.k === 'episode') &&
    encodeItemId(loc.descriptor) === loc.itemId &&
    param(req, 'itemId').replace(/-/g, '').toLowerCase() === loc.itemId &&
    advertisesVenaryoPlayback(req)
      ? await renewVenaryoSource(loc.ctx, memo, named)
      : undefined;
  if (renewed) res.set('Cache-Control', 'no-store');
  const target = loc.requestedMsid ?? offered[0].msid;
  const targetMediated =
    [...mediated.values()].includes(target) ||
    (named ? mediated.has(named) : mediated.has(offered[0]));
  if (!targetMediated && bodyOf(req).SkipSubtitles !== true)
    await enrichSourceSubtitles(loc.ctx, memo, target);
  // The legacy probe does not carry provider headers. A mediated-only
  // version uses its fresh, restricted transport and exact FFprobe instead.
  if (!targetMediated && !renewed)
    await applyProbedMediaInfo(loc.ctx, memo, target, { playing });
  const records = named ? [renewed ?? named] : offered;
  const sources = mediaSourcesFrom(req, loc.ctx, memo, {
    firstId: named?.msid ?? loc.itemId,
    tracks: await trackPreferences(loc.ctx),
    offered: records,
    support,
    profile,
    hasSegments: hasSegments(loc.ctx, memo),
    fields: fieldsOf(req),
  }).map((source, i) => {
    const id = mediated.get(records[i]);
    return id ? projectHeaderMediatedSource(source, id) : source;
  });
  // PlaybackInfo can also serve version listings. Only mark explicit
  // play requests, and only a source actually returned to this signed-in client.
  const planned = named ?? (!loc.requestedMsid ? offered[0] : undefined);
  if (logSelection && req.jf) {
    if (planned && !planned.notice && !planned.needs) {
      const offer = playbackLogs.plan(
        logScope(
          req.jf,
          param(req, 'itemId'),
          memo.psid,
          named?.msid ?? loc.itemId
        ),
        { sourceId: planned.msid, addon: planned.extension.addon }
      );
      const selected = sources.find(
        (src) => src.Id === (named?.msid ?? loc.itemId)
      );
      if (offer && selected) Object.assign(selected, { VenaryoOfferId: offer });
    } else if (!planned || planned.notice) {
      playbackLogs.attempt('direct', 'no-compatible-source')('unavailable');
    }
  }
  response.send({
    MediaSources: sources,
    PlaySessionId: memo.psid,
    ...(renewed && { VenaryoSourceRenewed: true }),
    ...discoveryStatus,
  });
}

router.get('/Items/:itemId/PlaybackInfo', jfOptional(playbackInfo));
router.post('/Items/:itemId/PlaybackInfo', jfOptional(playbackInfo));
router.get('/Items/:itemId/MediaSources', jfOptional(playbackInfo));

async function chooseFile(req: Request, res: Response) {
  const loc = await locate(req, param(req, 'itemId'));
  const files = bodyOf(req).Files;
  const memo = loc && Array.isArray(files) ? await ensureMemo(loc) : null;
  if (!loc || !memo || !Array.isArray(files)) {
    res.status(404).json({ Message: 'Item not found' });
    return;
  }
  const source = pickSource(memo, loc.requestedMsid);
  const index = await chooseReleaseFile(
    source?.filename ?? source?.extension.folderName ?? '',
    files.map((f: { Name?: unknown; Size?: unknown }) => ({
      name: String(f.Name ?? ''),
      size: Number(f.Size) || 0,
    })),
    memo.titleMetadata
  );
  res.json({ Index: index ?? null });
}

router.post('/Items/:itemId/ChooseFile', jfOptional(chooseFile));

async function streamHandler(req: Request, res: Response, isPlayback = false) {
  const log = isPlayback && req.method === 'GET';
  let authenticated = !!req.jf;
  try {
    const loc = await locate(req, param(req, 'itemId'), { bySession: true });
    if (!loc) {
      if (log && authenticated)
        playbackLogs.attempt('direct', 'no-compatible-source')('unavailable');
      res.status(404).json({ Message: 'Item not found' });
      return;
    }
    authenticated = true;
    const memo = await ensureMemo(loc);
    const source = memo ? pickSource(memo, loc.requestedMsid) : undefined;
    if (!source) {
      if (log)
        playbackLogs.attempt('direct', 'no-compatible-source')('unavailable');
      res.status(404).json({ Message: 'No playable stream' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(
      302,
      source.notice ? nothingToPlayPath(req, loc.ctx) : source.url
    );
    if (log) {
      playbackLogs.redirected(
        { sourceId: source.msid, addon: source.extension.addon },
        !!source.notice,
        req.jf?.apiKey === null && memo
          ? logScope(
              req.jf,
              param(req, 'itemId'),
              memo.psid,
              loc.requestedMsid ?? loc.itemId
            )
          : undefined,
        req.get('Range') !== undefined
      );
    }
  } catch (error) {
    if (!log) throw error;
    if (authenticated)
      playbackLogs.attempt('direct', 'direct-delivery-error')('failed');
    // This path may have obtained a signed URL. Do not send this error to the
    // general wrapper, which logs raw request paths and exception messages.
    if (!res.headersSent)
      res.status(500).json({ Message: 'Playback delivery failed' });
    else res.end();
  }
}

const STREAM_PATHS = [
  '/Videos/:itemId/stream',
  '/Videos/:itemId/stream.:ext',
  '/Videos/:itemId/stream/:filename',
  '/Videos/:itemId/original',
  '/Videos/:itemId/original.:ext',
];
const DOWNLOAD_PATHS = ['/Items/:itemId/Download', '/Items/:itemId/File'];
router.get(
  STREAM_PATHS,
  jfOptional((req, res) => streamHandler(req, res, true))
);
router.head(
  STREAM_PATHS,
  jfOptional((req, res) => streamHandler(req, res))
);
router.get(
  DOWNLOAD_PATHS,
  jfOptional((req, res) => streamHandler(req, res))
);
router.head(
  DOWNLOAD_PATHS,
  jfOptional((req, res) => streamHandler(req, res))
);

router.get(
  [
    '/Videos/:itemId/master.m3u8',
    '/Videos/:itemId/main.m3u8',
    '/Videos/:itemId/live.m3u8',
    '/Videos/:itemId/hls1/{*rest}',
    '/Videos/:itemId/hls/{*rest}',
  ],
  (_req, res) => {
    res.status(501).json({
      Message: 'Transcoding is not available; this server only direct plays.',
    });
  }
);

export { locate, ensureMemo, pickSource };
export default router;
