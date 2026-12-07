import type { Request, RequestHandler } from 'express';
import {
  allSourcesOf,
  config as appConfig,
  UserRepository,
} from '@aiostreams/core';
import { venaryoFreshContext, type JellyfinRequestContext } from './context.js';
import { decodeForRequest } from './items.js';
import { resolvePlayback } from './resolve.js';
import { createVenaryoHlsRouter } from './venaryo-hls-router.js';
import {
  createVenaryoRuntime,
  type VenaryoRuntime,
} from './venaryo-runtime.js';
import {
  publicVenaryoSource,
  venaryoInitialPlan,
  VENARYO_PUBLIC_CREDENTIAL_SCOPE,
} from './venaryo-native-policy.js';

interface Mounted {
  readonly origin: string;
  readonly hls: ReturnType<
    typeof createVenaryoHlsRouter<JellyfinRequestContext | undefined>
  >;
  readonly runtime: VenaryoRuntime;
}

let mounted: Mounted | undefined;

/** Call after normal DB/runtime settings startup, and never touch disabled paths. */
export function initializeVenaryoPlayback(): void {
  if (mounted || !appConfig.jellyfin.enabled) return;
  const settings = appConfig.bootstrap.venaryoPlayback;
  if (
    !settings.enabled ||
    !settings.origins.some(
      ({ credentialScope }) =>
        credentialScope === VENARYO_PUBLIC_CREDENTIAL_SCOPE
    )
  )
    return;
  const origin = URL.parse(appConfig.bootstrap.baseUrl);
  if (
    origin?.protocol !== 'https:' ||
    origin.origin !== appConfig.bootstrap.baseUrl
  )
    return;
  const runtime = createVenaryoRuntime(
    settings,
    appConfig.mediaInfo.ffprobePath
  );
  if (!runtime) return;
  const hls = createVenaryoHlsRouter({
    serverOrigin: origin.origin,
    maxSessions: settings.maxArtifacts,
    sessionTtlMs: 4 * 60 * 60 * 1000,
    authenticate: async (req) => {
      const accepted = await venaryoFreshContext(
        req,
        req.method === 'POST' &&
          /^\/Items\/[0-9a-f]{32}\/Venaryo\/Prepare$/.test(req.path)
      );
      return accepted
        ? { ...accepted, snapshot: accepted.snapshot }
        : undefined;
    },
    async prepareExactSource({ snapshot }, request, signal) {
      if (!snapshot) return undefined;
      const { itemId, sourceId } = request.target;
      const decoded = await decodeForRequest(snapshot, itemId);
      if (
        decoded?.kind !== 'descriptor' ||
        (decoded.descriptor.k !== 'movie' && decoded.descriptor.k !== 'episode')
      )
        return undefined;
      signal.throwIfAborted();
      const memo = await resolvePlayback(snapshot, decoded.descriptor, {
        all: true,
      });
      if (!memo || memo.uuid !== snapshot.uuid || memo.itemId !== itemId)
        return undefined;
      const source = ((await allSourcesOf(memo)) ?? memo.sources).find(
        (candidate) => candidate.msid === sourceId
      );
      const url = source && publicVenaryoSource(source);
      if (!url) return undefined;
      const lease = await runtime.openSource(
        {
          principalScope: snapshot.userId,
          credentialScope: VENARYO_PUBLIC_CREDENTIAL_SCOPE,
          url,
        },
        signal
      );
      const observed = await lease.observe(signal);
      const plan = venaryoInitialPlan(
        observed,
        request.deviceProfile,
        request.audioStreamIndex
      );
      if (!plan) return undefined;
      return {
        target: request.target,
        container: 'mpegts',
        start: (jobSignal) => lease.start(plan, jobSignal),
      };
    },
    isCurrent: ({ uuid, profileId, revision }) =>
      UserRepository.isAuthorizationRevisionCurrent(uuid, profileId, revision),
  });
  mounted = { origin: origin.origin, hls, runtime };
}

/** Media cookies are processed only by this router, before generic Jellyfin auth. */
export const venaryoPlaybackRouter: RequestHandler = (req, res, next) => {
  if (mounted) mounted.hls.router(req, res, next);
  else next();
};

/** Advertise only to a browser profile with an exact operator principal grant. */
export function advertisesVenaryoPlayback(req: Request): boolean {
  const current = mounted;
  const ctx = req.jf;
  const origin = req.get('Origin');
  return (
    !!current &&
    !!ctx &&
    ctx.apiKey === null &&
    ctx.client.name === 'AIOStreams Web' &&
    req.secure &&
    req.get('Sec-Fetch-Site') === 'same-origin' &&
    (origin === undefined || origin === current.origin) &&
    `https://${req.get('Host')}` === current.origin &&
    /^\/jellyfin(?:\/p\/[a-z0-9]{10,32}|\/u\/[a-z0-9][a-z0-9_-]{0,62}[a-z0-9])?$/.test(
      req.baseUrl
    ) &&
    appConfig.bootstrap.venaryoPlayback.origins.some(
      ({ principalScope, credentialScope }) =>
        principalScope === ctx.userId &&
        credentialScope === VENARYO_PUBLIC_CREDENTIAL_SCOPE
    )
  );
}

export async function revokeVenaryoViewer(
  ctx: JellyfinRequestContext
): Promise<void> {
  await mounted?.hls.revokeViewer(ctx);
}

export async function closeVenaryoPlayback(): Promise<void> {
  const current = mounted;
  mounted = undefined;
  if (!current) return;
  try {
    await current.hls.close();
  } finally {
    await current.runtime.close();
  }
}
