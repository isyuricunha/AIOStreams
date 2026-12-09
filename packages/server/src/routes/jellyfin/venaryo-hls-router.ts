import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import type { ProgressiveHttpReader } from '@aiostreams/core';
import { relayRange, openRelayRange } from './venaryo-progressive-relay.js';
import { Router, type Request, type Response } from 'express';
import {
  VenaryoPlaybackSessions,
  type VenaryoWebEntitlement,
} from './venaryo-sessions.js';

type Owner = NonNullable<Parameters<VenaryoPlaybackSessions['permits']>[0]>;
type Resource = Parameters<VenaryoPlaybackSessions['permits']>[1];
type Target = Parameters<VenaryoPlaybackSessions['issue']>[1];

interface PlaybackProof<Snapshot> {
  readonly owner: Owner;
  readonly revision: string;
  /** The same fresh, authenticated snapshot that produced revision. */
  readonly snapshot: Snapshot;
}

export interface VenaryoNamedPlayRequest {
  readonly target: Target;
  readonly deviceProfile: object;
  readonly audioStreamIndex?: number;
  readonly directRelay?: true | 'prefer';
  /** A running browser observed video but no decoded audio. */
  readonly audioRepair?: true;
}

export interface VenaryoAutomaticPlayRequest {
  readonly itemId: string;
  readonly deviceProfile: object;
}

type PlayRequest =
  | { readonly kind: 'named'; readonly request: VenaryoNamedPlayRequest }
  | {
      readonly kind: 'automatic';
      readonly request: VenaryoAutomaticPlayRequest;
    };

interface Artifact {
  open(name: string): Promise<{ stream: Readable; size: number } | undefined>;
}

interface HlsJob {
  readonly ready: Promise<Artifact>;
  readonly done: Promise<void>;
  readonly lease?: {
    readonly ended: AbortSignal;
    renew(): boolean;
  };
  release(): Promise<void>;
}

export interface VenaryoAutomaticMediaSource {
  readonly Id: string;
  readonly Type: 'Default';
  readonly Container: 'ts';
  readonly RunTimeTicks: number;
  readonly MediaStreams: readonly (
    | {
        readonly Type: 'Video';
        readonly Index: number;
        readonly Codec: 'h264';
        readonly Width: number;
        readonly Height: number;
      }
    | {
        readonly Type: 'Audio';
        readonly Index: number;
        readonly Codec: 'aac';
        readonly Channels: number;
      }
  )[];
  readonly DefaultAudioStreamIndex?: number;
  readonly DefaultSubtitleStreamIndex: -1;
  readonly aiostreams: { readonly id: string };
}

export interface VenaryoPreparedSource {
  readonly target: Target;
  readonly container: 'mpegts' | 'mp4';
  readonly direct?: ProgressiveHttpReader;
  readonly automaticMediaSource?: VenaryoAutomaticMediaSource;
  /** Verified exact input duration, not title metadata. */
  readonly runtimeTicks?: number;
  start?(signal: AbortSignal, expiresAt: number): Promise<HlsJob> | HlsJob;
  /** Only needed when preparation opened scoped resources beyond the job itself. */
  release?(): Promise<void>;
}

interface Options<Snapshot> {
  readonly serverOrigin: string;
  readonly maxSessions: number;
  readonly sessionTtlMs: number;
  readonly cleanupTimeoutMs?: number;
  /** A presented header bearer, never permission; the fresh native proof must match. */
  presentedBearer(req: Request): string | undefined;
  /** Authenticates the signed token and mount against a fresh native read. */
  authenticate(req: Request): Promise<PlaybackProof<Snapshot> | undefined>;
  /** Resolves only this exact selected source under proof.snapshot. Must not launch a job. */
  prepareExactSource(
    proof: PlaybackProof<Snapshot>,
    play: VenaryoNamedPlayRequest,
    signal: AbortSignal
  ): Promise<VenaryoPreparedSource | undefined>;
  prepareAutomatic?(
    proof: PlaybackProof<Snapshot>,
    play: VenaryoAutomaticPlayRequest,
    signal: AbortSignal
  ): Promise<VenaryoPreparedSource | undefined>;
  /** No media grants or credentials are reused as diagnostic receipts. */
  observeAutomatic?(
    owner: Owner,
    target: Target
  ): { SessionId: string; OfferId: string } | undefined;
  isCurrent(entitlement: VenaryoWebEntitlement): Promise<boolean>;
}

interface Entry {
  readonly resource: Resource;
  readonly retireGrant: () => boolean;
  readonly prepared: VenaryoPreparedSource;
  readonly mountPath: string;
  readonly revision: string;
  readonly entitlement: VenaryoWebEntitlement;
  readonly controller: AbortController;
  readonly expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  job?: Promise<HlsJob>;
  workerLease?: NonNullable<HlsJob['lease']>;
  artifact?: Artifact;
  activeRelayReads?: number;
  relayStarted?: true;
}

const ID = /^[0-9a-f]{32}$/;
const TS_ASSET = /^(?:index\.m3u8|segment-\d{6}\.ts)$/;
const DIRECT_ASSET = 'source.mp4';
const PREPARED_IDLE_MS = 120_000;
// Cover arrivals still in request parsing without changing native token lifetime.
const LOGOUT_HANDOFF_MS = 120_000;
const MAX_RECENT_LOGOUTS = 1024;
// Shutdown joins cooperative work, without letting a dependency that ignores
// cancellation hold the server open indefinitely.
const DEFAULT_CLEANUP_TIMEOUT_MS = 5000;
const FIRST_PARTY_MOUNT =
  /^\/jellyfin(?:\/p\/[a-z0-9]{10,32}|\/u\/[a-z0-9][a-z0-9_-]{0,62}[a-z0-9])?$/;
const PREPARE_FIELDS = new Set([
  'IsPlayback',
  'VenaryoWebHls',
  'VenaryoAutomaticMediated',
  'VenaryoDirectRelay',
  'VenaryoAudioRepair',
  'MediaSourceId',
  'DeviceProfile',
  'AudioStreamIndex',
  'SubtitleStreamIndex',
]);

class VenaryoCleanupError extends Error {
  readonly code = 'cleanup-incomplete';

  constructor() {
    super('Venaryo playback cleanup did not finish');
  }
}

function readPlayRequest(req: Request): PlayRequest | undefined {
  const itemId = req.params.itemId;
  const body = req.body;
  if (
    typeof itemId !== 'string' ||
    !ID.test(itemId) ||
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).some((field) => !PREPARE_FIELDS.has(field)) ||
    body.IsPlayback !== true ||
    body.VenaryoWebHls !== true ||
    !body.DeviceProfile ||
    typeof body.DeviceProfile !== 'object' ||
    Array.isArray(body.DeviceProfile) ||
    body.SubtitleStreamIndex !== -1
  )
    return undefined;
  if (Object.hasOwn(body, 'VenaryoAutomaticMediated')) {
    if (
      body.VenaryoAutomaticMediated !== true ||
      Object.hasOwn(body, 'MediaSourceId') ||
      Object.hasOwn(body, 'AudioStreamIndex') ||
      Object.hasOwn(body, 'VenaryoDirectRelay') ||
      Object.hasOwn(body, 'VenaryoAudioRepair')
    )
      return undefined;
    return {
      kind: 'automatic',
      request: { itemId, deviceProfile: body.DeviceProfile },
    };
  }
  if (
    typeof body.MediaSourceId !== 'string' ||
    !ID.test(body.MediaSourceId) ||
    body.MediaSourceId === itemId ||
    (Object.hasOwn(body, 'VenaryoDirectRelay') &&
      body.VenaryoDirectRelay !== true &&
      body.VenaryoDirectRelay !== 'prefer') ||
    (Object.hasOwn(body, 'VenaryoAudioRepair') &&
      (body.VenaryoAudioRepair !== true ||
        Object.hasOwn(body, 'VenaryoDirectRelay') ||
        Object.hasOwn(body, 'AudioStreamIndex'))) ||
    (body.AudioStreamIndex !== undefined &&
      (!Number.isSafeInteger(body.AudioStreamIndex) ||
        body.AudioStreamIndex < 0))
  )
    return undefined;
  return {
    kind: 'named',
    request: {
      target: { itemId, sourceId: body.MediaSourceId },
      deviceProfile: body.DeviceProfile,
      audioStreamIndex: body.AudioStreamIndex,
      ...(body.VenaryoAudioRepair === true && { audioRepair: true }),
      ...(body.VenaryoDirectRelay && {
        directRelay: body.VenaryoDirectRelay as true | 'prefer',
      }),
    },
  };
}

function resourceOf(req: Request): Resource | undefined {
  const { itemId, sourceId, playSessionId } = req.params;
  if (
    typeof itemId !== 'string' ||
    !ID.test(itemId) ||
    typeof sourceId !== 'string' ||
    !ID.test(sourceId) ||
    typeof playSessionId !== 'string' ||
    !ID.test(playSessionId)
  )
    return undefined;
  return { itemId, sourceId, playSessionId };
}

function sentAuthorization(req: Request): boolean {
  return [
    'Authorization',
    'X-Emby-Authorization',
    'X-Emby-Token',
    'X-MediaBrowser-Token',
  ].some((name) => req.get(name) !== undefined);
}

function bearerKey(token?: string): string | undefined {
  return token ? createHash('sha256').update(token).digest('hex') : undefined;
}

function controllerFor(res: Response): AbortController {
  const controller = new AbortController();
  if (res.destroyed) controller.abort();
  else
    res.once('close', () => {
      if (!res.writableFinished) controller.abort();
    });
  return controller;
}

/**
 * Private TS-only HTTP adapter. Mount only when exact-source probing, fresh
 * Jellyfin auth, and the first-party browser integration are available. Use its
 * shutdown and logout hooks; leave the ordinary Jellyfin routes unchanged.
 */
export function createVenaryoHlsRouter<Snapshot>(options: Options<Snapshot>): {
  router: Router;
  revokeViewer(owner: Owner): Promise<void>;
  close(): Promise<void>;
} {
  const origin = URL.parse(options.serverOrigin);
  if (origin?.protocol !== 'https:' || origin.origin !== options.serverOrigin)
    throw new TypeError('Venaryo requires a configured HTTPS origin');
  const router = Router({
    mergeParams: true,
    caseSensitive: true,
    strict: true,
  });
  const sessions = new VenaryoPlaybackSessions({
    maxSessions: options.maxSessions,
    ttlMs: options.sessionTtlMs,
  });
  const cleanupTimeoutMs =
    options.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
  if (
    !Number.isSafeInteger(cleanupTimeoutMs) ||
    cleanupTimeoutMs < 1 ||
    cleanupTimeoutMs > DEFAULT_CLEANUP_TIMEOUT_MS
  )
    throw new RangeError('Invalid Venaryo cleanup deadline');
  const entries = new Map<string, Entry>();
  const prepares = new Map<
    AbortController,
    { viewer: string; settled: Promise<void> }
  >();
  const loggedOut = new Map<string, number>();
  const retirements = new Set<Promise<void>>();
  let incompleteCleanup = false;
  let closed = false;
  let closePromise: Promise<void> | undefined;

  function transport(req: Request) {
    return {
      serverOrigin: options.serverOrigin,
      mountPath: req.baseUrl,
      secure: req.secure && req.get('Host') === origin!.host,
      originHeader: req.get('Origin'),
      fetchSite: req.get('Sec-Fetch-Site'),
    };
  }

  function firstParty(req: Request, post = false): boolean {
    const web = transport(req);
    return (
      !closed &&
      web.secure &&
      web.fetchSite === 'same-origin' &&
      FIRST_PARTY_MOUNT.test(web.mountPath) &&
      !req.originalUrl.includes('?') &&
      (post || web.originHeader !== undefined
        ? web.originHeader === options.serverOrigin
        : true)
    );
  }

  async function proof(
    req: Request
  ): Promise<PlaybackProof<Snapshot> | undefined> {
    if (!sentAuthorization(req)) return undefined;
    try {
      const value = await options.authenticate(req);
      return value?.owner.apiKey === null && value.owner.token && value.revision
        ? value
        : undefined;
    } catch {
      return undefined;
    }
  }

  async function releasePrepared(prepared?: VenaryoPreparedSource) {
    try {
      await prepared?.release?.();
    } catch {
      incompleteCleanup = true;
    }
  }

  async function remove(entry: Entry): Promise<void> {
    if (entries.get(entry.resource.playSessionId) !== entry) return;
    entries.delete(entry.resource.playSessionId);
    entry.retireGrant();
    clearTimeout(entry.timer);
    const settled = Promise.withResolvers<void>();
    retirements.add(settled.promise);
    try {
      entry.controller.abort();
      const released = await Promise.allSettled([
        releasePrepared(entry.prepared),
        entry.job?.then(
          (job) => job.release(),
          () => undefined
        ),
      ]);
      if (released.some(({ status }) => status === 'rejected'))
        incompleteCleanup = true;
    } catch {
      incompleteCleanup = true;
    } finally {
      retirements.delete(settled.promise);
      settled.resolve();
    }
  }

  const preparePath = '/Items/:itemId/Venaryo/Prepare';
  const sessionPath = '/Videos/:itemId/Venaryo/:sourceId/:playSessionId';
  router.post(preparePath, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const play = firstParty(req, true) && readPlayRequest(req);
    if (
      !play ||
      (play.kind === 'automatic' && !options.prepareAutomatic) ||
      !sentAuthorization(req)
    ) {
      res.status(404).end();
      return;
    }
    const viewer = bearerKey(options.presentedBearer(req));
    if (!viewer || (loggedOut.get(viewer) ?? 0) > performance.now()) {
      res.status(404).end();
      return;
    }
    if (
      entries.size + prepares.size + retirements.size >=
      options.maxSessions
    ) {
      res.status(503).end();
      return;
    }
    const controller = controllerFor(res);
    const settled = Promise.withResolvers<void>();
    prepares.set(controller, { viewer, settled: settled.promise });
    let retained: Entry | undefined;
    let prepared: VenaryoPreparedSource | undefined;
    try {
      const verified = await proof(req);
      if (
        !verified ||
        bearerKey(verified.owner.token) !== viewer ||
        closed ||
        controller.signal.aborted
      ) {
        res.status(404).end();
        return;
      }
      prepared =
        play.kind === 'named'
          ? await options.prepareExactSource(
              verified,
              play.request,
              controller.signal
            )
          : await options.prepareAutomatic?.(
              verified,
              play.request,
              controller.signal
            );
      if (
        !prepared ||
        (prepared.container === 'mp4'
          ? play.kind !== 'named' ||
            !play.request.directRelay ||
            !prepared.direct ||
            prepared.start !== undefined ||
            !Number.isSafeInteger(prepared.direct.size) ||
            prepared.direct.size < 1
          : prepared.container !== 'mpegts' ||
            !prepared.start ||
            prepared.direct !== undefined ||
            (play.kind === 'named' && play.request.directRelay === true)) ||
        (play.kind === 'named'
          ? prepared.target.itemId !== play.request.target.itemId ||
            prepared.target.sourceId !== play.request.target.sourceId
          : prepared.target.itemId !== play.request.itemId ||
            !ID.test(prepared.target.sourceId) ||
            prepared.target.sourceId === play.request.itemId ||
            prepared.automaticMediaSource?.Id !== prepared.target.sourceId ||
            prepared.automaticMediaSource.aiostreams.id !==
              prepared.target.sourceId) ||
        closed ||
        controller.signal.aborted
      ) {
        res.status(404).end();
        return;
      }
      if (
        (await options.isCurrent({
          uuid: verified.owner.uuid,
          profileId: verified.owner.profile.id,
          revision: verified.revision,
        })) !== true ||
        closed ||
        controller.signal.aborted
      ) {
        res.status(404).end();
        return;
      }
      const resource = sessions.issue(
        verified.owner,
        prepared.target,
        verified.revision
      );
      if (!resource) {
        res.status(503).end();
        return;
      }
      const web = sessions.issueWebAccess(
        verified.owner,
        resource,
        {
          ...transport(req),
          optedIn: true,
        },
        verified.revision
      );
      if (!web) {
        resource.retire();
        res.status(404).end();
        return;
      }
      const entry: Entry = {
        resource,
        retireGrant: resource.retire,
        prepared,
        mountPath: req.baseUrl,
        revision: verified.revision,
        entitlement: {
          uuid: verified.owner.uuid,
          profileId: verified.owner.profile.id,
          revision: verified.revision,
        },
        controller,
        expiresAt: performance.now() + options.sessionTtlMs,
        timer: setTimeout(
          () => void remove(entry),
          Math.min(PREPARED_IDLE_MS, options.sessionTtlMs)
        ).unref(),
      };
      entries.set(resource.playSessionId, entry);
      retained = entry;
      controller.signal.addEventListener('abort', () => void remove(entry), {
        once: true,
      });
      let observation;
      if (play.kind === 'automatic') {
        try {
          observation = options.observeAutomatic?.(
            verified.owner,
            prepared.target
          );
        } catch {
          // Telemetry does not veto an otherwise valid grant.
        }
      }
      res.append('Set-Cookie', web.setCookie).json({
        ...(prepared.container === 'mp4'
          ? {
              VenaryoDirectUrl: resource.manifestPath.replace(
                /index\.m3u8$/,
                DIRECT_ASSET
              ),
            }
          : { TranscodingUrl: resource.manifestPath }),
        PlaySessionId: resource.playSessionId,
        ...(play.kind === 'named' &&
          Number.isSafeInteger(prepared.runtimeTicks) &&
          (prepared.runtimeTicks ?? 0) > 0 && {
            VenaryoRuntimeTicks: prepared.runtimeTicks,
          }),
        ...(play.kind === 'automatic' && {
          MediaSourceId: resource.sourceId,
          MediaSource: prepared.automaticMediaSource,
          VenaryoObservation: observation,
        }),
      });
    } catch {
      if (retained) await remove(retained);
      if (!res.headersSent) res.status(503).end();
      else res.destroy();
    } finally {
      if (!retained) {
        controller.abort();
        await releasePrepared(prepared);
      }
      prepares.delete(controller);
      settled.resolve();
    }
  });

  function touchRelay(entry: Entry) {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(
      () => void remove(entry),
      Math.min(
        PREPARED_IDLE_MS,
        Math.max(0, entry.expiresAt - performance.now())
      )
    ).unref();
  }

  router.post(`${sessionPath}/Lease`, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const resource = firstParty(req, true) && resourceOf(req);
    const entry = resource && entries.get(resource.playSessionId);
    if (!resource || !entry || entry.mountPath !== req.baseUrl) {
      res.status(404).end();
      return;
    }
    const verified = await proof(req);
    if (
      !verified ||
      verified.revision !== entry.revision ||
      !sessions.permits(verified.owner, resource)
    ) {
      res.status(404).end();
      return;
    }
    try {
      const current = await options.isCurrent({
        uuid: verified.owner.uuid,
        profileId: verified.owner.profile.id,
        revision: entry.revision,
      });
      if (current !== true || entries.get(resource.playSessionId) !== entry) {
        res.status(404).end();
        return;
      }
      // Renewing access to a prepared grant is never permission to start a job.
      const job = entry.job ? await entry.job : undefined;
      if (job && (!job.lease || !job.lease.renew())) {
        await remove(entry);
        res.status(404).end();
        return;
      }
    } catch {
      res.status(404).end();
      return;
    }
    const web =
      entries.get(resource.playSessionId) === entry &&
      sessions.issueWebAccess(
        verified.owner,
        resource,
        {
          ...transport(req),
          optedIn: true,
        },
        verified.revision
      );
    if (!web) {
      res.status(404).end();
      return;
    }
    if (entry.prepared.container === 'mp4' && entry.relayStarted)
      touchRelay(entry);
    res.append('Set-Cookie', web.setCookie).status(204).end();
  });

  router.delete(sessionPath, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const resource = firstParty(req, true) && resourceOf(req);
    const entry = resource && entries.get(resource.playSessionId);
    const verified =
      entry && entry.mountPath === req.baseUrl ? await proof(req) : undefined;
    if (
      !resource ||
      !entry ||
      !verified ||
      !sessions.revoke(verified.owner, resource)
    ) {
      res.status(404).end();
      return;
    }
    await remove(entry);
    res.status(204).end();
  });

  async function serveAsset(req: Request, res: Response): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    const resource = firstParty(req) && resourceOf(req);
    const asset = req.params.asset;
    const entry = resource && entries.get(resource.playSessionId);
    if (
      !resource ||
      !entry ||
      typeof asset !== 'string' ||
      (entry.prepared.container === 'mp4'
        ? asset !== DIRECT_ASSET
        : !TS_ASSET.test(asset))
    ) {
      res.status(404).end();
      return;
    }
    const existingAuth = sentAuthorization(req)
      ? ((await proof(req))?.owner ?? null)
      : undefined;
    const allowed = () =>
      sessions.permitsWebAsset(
        resource,
        {
          ...transport(req),
          method: req.method,
          pathname: req.originalUrl,
          asset,
          cookieHeader: req.get('Cookie'),
          headerAuth: existingAuth,
        },
        (entitlement) => options.isCurrent(entitlement)
      );
    if (!(await allowed()) || entry.controller.signal.aborted) {
      res.status(404).end();
      return;
    }
    if (entry.prepared.container === 'mp4') {
      const reader = entry.prepared.direct!;
      // If-Range needs a representation validator advertised to this browser.
      // We intentionally advertise no validator, so ignore that conditional range.
      const range = relayRange(
        reader.size,
        req.method === 'HEAD' || req.get('If-Range')
          ? undefined
          : req.get('Range')
      );
      res.setHeader('Accept-Ranges', 'bytes');
      if (!range) {
        res.setHeader('Content-Range', `bytes */${reader.size}`);
        res.status(416).end();
        return;
      }
      const length = range.end - range.start;
      if ((entry.activeRelayReads ?? 0) >= 2) {
        res.status(503).end();
        return;
      }
      entry.activeRelayReads = (entry.activeRelayReads ?? 0) + 1;
      const requestController = controllerFor(res);
      const signal = AbortSignal.any([
        entry.controller.signal,
        requestController.signal,
      ]);
      let stream: Readable | undefined;
      try {
        if (req.method !== 'HEAD') {
          stream = await openRelayRange(reader, range, signal, async () => {
            const current =
              !signal.aborted &&
              entries.get(resource.playSessionId) === entry &&
              performance.now() < entry.expiresAt &&
              (await options.isCurrent(entry.entitlement)) === true;
            if (!current && !requestController.signal.aborted)
              void remove(entry);
            return current && !signal.aborted;
          });
          if (!(await allowed()) || signal.aborted) {
            stream.destroy();
            res.status(404).end();
            return;
          }
          entry.relayStarted = true;
          touchRelay(entry);
        }
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Content-Disposition', 'inline');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        res.setHeader('Content-Length', length);
        if (range.partial) {
          res.status(206);
          res.setHeader(
            'Content-Range',
            `bytes ${range.start}-${range.end - 1}/${reader.size}`
          );
        }
        if (stream) await pipeline(stream, res);
        else res.end();
      } catch {
        if (res.headersSent) res.destroy();
        else res.status(503).end();
      } finally {
        stream?.destroy();
        entry.activeRelayReads--;
      }
      return;
    }
    try {
      if (!entry.artifact) {
        if (!entry.job && req.method === 'GET' && asset === 'index.m3u8') {
          clearTimeout(entry.timer);
          entry.timer = setTimeout(
            () => void remove(entry),
            Math.max(0, entry.expiresAt - performance.now())
          ).unref();
          entry.job = Promise.resolve().then(async () => {
            if (entry.controller.signal.aborted)
              throw new Error('Playback ended');
            const job = await entry.prepared.start!(
              entry.controller.signal,
              entry.expiresAt
            );
            const lease = job.lease;
            if (
              !lease ||
              lease.ended.aborted ||
              entry.controller.signal.aborted
            ) {
              // Every prepared route job must carry the worker-side hard cap.
              void job.ready.catch(() => {});
              void job.done.catch(() => {});
              await job.release();
              throw new Error('Playback lease unavailable');
            }
            entry.workerLease = lease;
            lease.ended.addEventListener('abort', () => void remove(entry), {
              once: true,
            });
            return job;
          });
          void entry.job
            .then((job) => {
              void job.ready.catch(() => remove(entry));
              return job.done;
            })
            .catch(() => remove(entry));
        }
        if (!entry.job || asset !== 'index.m3u8' || req.method !== 'GET') {
          res.status(404).end();
          return;
        }
        const job = await entry.job;
        const artifact = await job.ready;
        if (!(await allowed()) || entry.controller.signal.aborted) {
          res.status(404).end();
          return;
        }
        entry.artifact = artifact;
      }
      const file = await entry.artifact.open(asset);
      if (
        !file ||
        !Number.isSafeInteger(file.size) ||
        file.size < 1 ||
        entry.controller.signal.aborted ||
        !entry.workerLease ||
        entry.workerLease.ended.aborted
      ) {
        file?.stream.destroy();
        res.status(404).end();
        return;
      }
      if (req.method !== 'HEAD' && !entry.workerLease.renew()) {
        file.stream.destroy();
        await remove(entry);
        res.status(404).end();
        return;
      }
      res.setHeader(
        'Content-Type',
        asset === 'index.m3u8' ? 'application/vnd.apple.mpegurl' : 'video/mp2t'
      );
      res.setHeader('Content-Length', file.size);
      if (req.method === 'HEAD') {
        file.stream.destroy();
        res.end();
        return;
      }
      await pipeline(file.stream, res);
    } catch {
      if (res.headersSent) res.destroy();
      else res.status(503).end();
    }
  }

  router.get(`${sessionPath}/:asset`, serveAsset);
  router.head(`${sessionPath}/:asset`, serveAsset);
  return {
    router,
    async revokeViewer(owner: Owner): Promise<void> {
      const viewer = owner.apiKey === null ? bearerKey(owner.token) : undefined;
      if (!viewer) return;
      const now = performance.now();
      // Scope revocation only to this sign-in. Active controllers retain an
      // irreversible abort even after a bounded handoff tombstone is removed.
      for (const [key, until] of loggedOut) {
        if (until <= now || key === viewer) loggedOut.delete(key);
      }
      if (loggedOut.size >= MAX_RECENT_LOGOUTS)
        loggedOut.delete(loggedOut.keys().next().value!);
      loggedOut.set(viewer, now + LOGOUT_HANDOFF_MS);
      for (const [controller, pending] of prepares) {
        if (pending.viewer === viewer) controller.abort();
      }
      const owned = [...entries.values()].filter((entry) =>
        sessions.permits(owner, entry.resource)
      );
      sessions.revokeViewer(owner);
      await Promise.all(owned.map(remove));
    },
    close(): Promise<void> {
      if (closePromise) return closePromise;
      closed = true;
      const pending = [
        ...Array.from(prepares.values(), ({ settled }) => settled),
        ...retirements,
      ];
      for (const prepare of prepares.keys()) prepare.abort();
      const drained = Promise.all([
        ...pending,
        ...[...entries.values()].map(remove),
      ]);
      let timer: ReturnType<typeof setTimeout>;
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new VenaryoCleanupError()),
          cleanupTimeoutMs
        );
      });
      closePromise = Promise.race([drained, deadline])
        .then(() => {
          if (incompleteCleanup) throw new VenaryoCleanupError();
        })
        .finally(() => clearTimeout(timer));
      return closePromise;
    },
  };
}
