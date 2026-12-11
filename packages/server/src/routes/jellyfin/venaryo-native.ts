import type { Request, RequestHandler } from 'express';
import {
  config as appConfig,
  HttpSourceError,
  ExactSourceProbeError,
  preparePlaybackAttempts,
  TICKS_PER_MS,
  UserRepository,
  type HealthSource,
} from '@aiostreams/core';
import {
  venaryoFreshContext,
  venaryoRequestBearer,
  type JellyfinRequestContext,
} from './context.js';
import {
  privateMediaPath,
  privateMediaActor,
} from './venaryo-private-media-grants.js';
import { decodeForRequest } from './items.js';
import {
  resolveVenaryoLeadingSource,
  resolveVenaryoSource,
} from './resolve.js';
import {
  createVenaryoHlsRouter,
  type VenaryoAutomaticMediaSource,
  type VenaryoPreparedSource,
} from './venaryo-hls-router.js';
import { prepareAutomaticVenaryo } from './venaryo-automatic-prepare.js';
import {
  createVenaryoRuntime,
  VenaryoRuntimeError,
  type VenaryoRuntime,
  type VenaryoOpenSource,
} from './venaryo-runtime.js';
import {
  publicVenaryoSource,
  venaryoAudioOnlyRequest,
  venaryoAutomaticRemuxClient,
  venaryoAudioOnlyPlan,
  venaryoVideoEncodeRequest,
  venaryoVideoEncodePlan,
  type VenaryoAudioOnlyPlan,
  type VenaryoVideoEncodePlan,
  venaryoInitialPlan,
  venaryoDirectRelayPlan,
  VENARYO_PUBLIC_CREDENTIAL_SCOPE,
} from './venaryo-native-policy.js';
import { playbackLogs } from './venaryo-playback-log-runtime.js';
import type { PrepareStage, PlanDetail } from './venaryo-playback-logs.js';

interface Mounted {
  readonly origin: string;
  readonly automatic: boolean;
  readonly hls: ReturnType<
    typeof createVenaryoHlsRouter<JellyfinRequestContext | undefined>
  >;
  readonly runtime: VenaryoRuntime;
}

let mounted: Mounted | undefined;

/** One leading eligible representation only. An HTTP error is not proof to reorder. */
const AUTO_PREPARATION_LIMITS = {
  maxAttempts: 1,
  parallel: 1,
  budgetMs: 10_000,
  cleanupMs: 1000,
} as const;
const MAX_AUTOMATIC_DURATION_SECONDS = 7200;

/** Call after normal DB/runtime settings startup, and never touch disabled paths. */
export function initializeVenaryoPlayback(): void {
  if (mounted || !appConfig.jellyfin.enabled) return;
  const settings = appConfig.bootstrap.venaryoPlayback;
  if (!settings.enabled) return;
  const origin = URL.parse(appConfig.bootstrap.baseUrl);
  if (
    origin?.protocol !== 'https:' ||
    origin.origin !== appConfig.bootstrap.baseUrl
  )
    return;
  const privateOrigin = appConfig.bootstrap.venaryoPrivateMediaHeaders
    ? origin.origin
    : undefined;
  const eligibleOrigins = settings.origins.filter(
    ({ credentialScope, origin: grantOrigin }) =>
      credentialScope === VENARYO_PUBLIC_CREDENTIAL_SCOPE ||
      (credentialScope === 'private-sidecar' &&
        privateOrigin !== undefined &&
        grantOrigin === privateOrigin)
  );
  function sourceScope(url: string) {
    return privateOrigin && privateMediaPath(url, privateOrigin)
      ? 'private-sidecar'
      : VENARYO_PUBLIC_CREDENTIAL_SCOPE;
  }
  const runtime = createVenaryoRuntime(
    settings,
    appConfig.mediaInfo.ffprobePath,
    privateOrigin,
    origin.origin
  );
  if (!runtime) return;
  const automatic =
    appConfig.bootstrap.venaryoAutoMediatedSelectionEnabled &&
    typeof runtime.inspectSource === 'function';
  const software = appConfig.bootstrap.venaryoSoftwareTranscode;
  const allowedSoftware = new Set(software.modes);
  const softwareModes = ['audio-only', 'video-only', 'full'] as const;
  let activeSoftwareJobs = 0;
  const softwareSlots = Math.min(
    software.maxConcurrent,
    settings.maxConcurrent
  );

  function startSoftware(
    lease: VenaryoOpenSource,
    plan: VenaryoAudioOnlyPlan | VenaryoVideoEncodePlan,
    signal: AbortSignal,
    expiresAt: number
  ) {
    // Reserve only at first authorized manifest GET. The same worker still
    // applies its aggregate caps and can reject this launch.
    if (activeSoftwareJobs >= softwareSlots)
      throw new Error('Venaryo software encoding is busy');
    activeSoftwareJobs++;
    const release = () => {
      activeSoftwareJobs--;
    };
    try {
      const job = lease.start(plan, signal, { expiresAt });
      void job.done.then(release, release);
      return job;
    } catch (error) {
      release();
      throw error;
    }
  }
  const hls = createVenaryoHlsRouter<JellyfinRequestContext | undefined>({
    serverOrigin: origin.origin,
    maxSessions: settings.maxArtifacts,
    sessionTtlMs: 4 * 60 * 60 * 1000,
    presentedBearer: venaryoRequestBearer,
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
    async prepareExactSource({ snapshot, revision }, request, signal) {
      if (
        !snapshot ||
        (request.audioRepair && !allowedSoftware.has('audio-only'))
      )
        return undefined;
      const { itemId, sourceId } = request.target;
      let logSource: { sourceId: string; addon?: string } | undefined;
      let stage: PrepareStage = 'resolve';
      function unavailable(
        reason: 'mediated-source-unavailable' | 'mediated-no-plan',
        planDetail?: PlanDetail
      ) {
        playbackLogs.attempt('unknown', reason, logSource, {
          stage,
          planDetail,
        })('unavailable');
        return undefined;
      }
      try {
        const decoded = await decodeForRequest(snapshot, itemId);
        if (
          decoded?.kind !== 'descriptor' ||
          (decoded.descriptor.k !== 'movie' &&
            decoded.descriptor.k !== 'episode')
        )
          return unavailable('mediated-source-unavailable');
        signal.throwIfAborted();
        const source = await resolveVenaryoSource(
          snapshot,
          decoded.descriptor,
          itemId,
          sourceId,
          signal
        );
        signal.throwIfAborted();
        if (!source) return unavailable('mediated-source-unavailable');
        logSource = { sourceId: source.msid, addon: source.extension.addon };
        const url = publicVenaryoSource(source);
        if (
          !url ||
          (sourceScope(url) === 'private-sidecar' &&
            Object.keys(source.requestHeaders ?? {}).length !== 0)
        )
          return unavailable('mediated-source-unavailable');
        const verifiedSource = logSource;
        stage = 'open';
        const lease = await runtime.openSource(
          {
            principalScope: snapshot.userId,
            credentialScope: sourceScope(url),
            url,
            ...(source.requestHeaders && { headers: source.requestHeaders }),
          },
          signal,
          ...(privateOrigin && privateMediaPath(url, privateOrigin)
            ? ([privateMediaActor(snapshot, revision)] as const)
            : [])
        );
        stage = 'probe';
        const observed = await lease.observe(signal);
        stage = 'plan';
        // Browser counters request a repair; only the exact server observation
        // can authorize it. Never discard alternate tracks, embedded subtitles,
        // or attachments to repair an otherwise running video.
        if (
          request.audioRepair &&
          (observed.tracks.filter((track) => track.type === 'audio').length !==
            1 ||
            observed.tracks.some(
              (track) => track.type !== 'video' && track.type !== 'audio'
            ))
        )
          return unavailable('mediated-no-plan', 'audio-repair-tracks');
        const measuredTicks = Math.round(
          observed.durationSeconds * 1000 * TICKS_PER_MS
        );
        const runtimeTicks =
          Number.isSafeInteger(measuredTicks) && measuredTicks > 0
            ? measuredTicks
            : undefined;
        if (request.directRelay) {
          // Public source only. Existing protected private delivery is separate.
          if (
            sourceScope(url) === VENARYO_PUBLIC_CREDENTIAL_SCOPE &&
            lease.relay &&
            venaryoDirectRelayPlan(
              observed,
              request.deviceProfile,
              request.audioStreamIndex
            )
          ) {
            playbackLogs.attempt(
              'proxy',
              'device-compatible-relay',
              verifiedSource
            )('selected');
            return {
              target: request.target,
              container: 'mp4',
              runtimeTicks,
              direct: lease.relay(),
            };
          }
          if (request.directRelay === true)
            return unavailable('mediated-no-plan', 'relay-incompatible');
        }
        // The browser has already rejected native delivery of this exact source.
        // Only remove the advertised relay capability; retain every other limit.
        const conversionProfile =
          request.directRelay === 'prefer'
            ? { ...request.deviceProfile, DirectPlayProfiles: [] }
            : request.deviceProfile;
        const remux = request.audioRepair
          ? undefined
          : venaryoInitialPlan(
              observed,
              conversionProfile,
              request.audioStreamIndex
            );
        if (remux)
          return {
            target: request.target,
            container: 'mpegts',
            runtimeTicks,
            start: (jobSignal, expiresAt) =>
              playbackLogs.worker(
                'remux',
                'device-compatible-remux',
                verifiedSource,
                jobSignal,
                () => lease.start(remux, jobSignal, { expiresAt })
              ),
          };
        for (const mode of softwareModes) {
          // Approval is by resulting mode, not a union of independent lanes.
          if (
            !allowedSoftware.has(mode) ||
            (request.audioRepair && mode !== 'audio-only')
          )
            continue;
          const eligible =
            mode === 'audio-only'
              ? venaryoAudioOnlyRequest(
                  observed,
                  conversionProfile,
                  request.audioStreamIndex
                )
              : venaryoVideoEncodeRequest(
                  mode,
                  observed,
                  conversionProfile,
                  request.audioStreamIndex
                );
          if (!eligible) continue;
          const candidate = await lease.softwareCandidate(eligible, signal);
          signal.throwIfAborted();
          const plan =
            mode === 'audio-only'
              ? venaryoAudioOnlyPlan(eligible, candidate)
              : venaryoVideoEncodePlan(mode, eligible, candidate);
          if (!plan)
            return unavailable('mediated-no-plan', 'software-plan-unavailable');
          return {
            target: request.target,
            container: 'mpegts',
            runtimeTicks,
            start: (jobSignal, expiresAt) =>
              playbackLogs.worker(
                'transcode',
                mode === 'audio-only'
                  ? 'software-audio'
                  : mode === 'video-only'
                    ? 'software-video'
                    : 'software-full',
                verifiedSource,
                jobSignal,
                () => startSoftware(lease, plan, jobSignal, expiresAt)
              ),
          };
        }
        return unavailable('mediated-no-plan', 'no-compatible-plan');
      } catch (error) {
        const httpReason =
          error instanceof HttpSourceError
            ? error.reason
            : error instanceof ExactSourceProbeError
              ? error.httpReason
              : undefined;
        if (signal.aborted || httpReason === 'cancelled')
          playbackLogs.attempt(
            'unknown',
            'mediated-prepare-cancelled',
            logSource,
            { stage }
          )('cancelled');
        else
          playbackLogs.attempt(
            'unknown',
            httpReason
              ? `mediated-http-${httpReason === 'http-status' ? 'status' : httpReason}`
              : error instanceof VenaryoRuntimeError &&
                  error.code === 'source-size-limit'
                ? 'mediated-source-size-limit'
                : error instanceof ExactSourceProbeError &&
                    error.code === 'input-limit'
                  ? 'mediated-probe-input-limit'
                  : error instanceof ExactSourceProbeError &&
                      error.code === 'timeout'
                    ? 'mediated-probe-timeout'
                    : 'mediated-prepare-error',
            logSource,
            {
              stage,
              policyDetail:
                error instanceof HttpSourceError
                  ? error.policyDetail
                  : error instanceof ExactSourceProbeError
                    ? error.httpPolicyDetail
                    : undefined,
              probeCode:
                error instanceof ExactSourceProbeError ? error.code : undefined,
              httpStatus:
                error instanceof HttpSourceError ||
                error instanceof ExactSourceProbeError
                  ? error.httpStatus
                  : undefined,
            }
          )('failed');
        throw error;
      }
    },
    ...(automatic && {
      observeAutomatic: (owner, target) =>
        owner.apiKey === null
          ? playbackLogs.preparedOffer({
              owner: owner.uuid,
              profile: owner.profile.id,
              viewer: owner.token,
              itemId: target.itemId,
              sourceId: target.sourceId,
            })
          : undefined,
      async prepareAutomatic(
        { snapshot, owner, revision },
        request,
        signal
      ): Promise<VenaryoPreparedSource | undefined> {
        if (!snapshot || !venaryoAutomaticRemuxClient(request.deviceProfile))
          return undefined;
        const { itemId } = request;
        const origins = eligibleOrigins.filter(
          ({ principalScope }) => principalScope === snapshot.userId
        );
        const selected = await prepareAutomaticVenaryo<
          JellyfinRequestContext,
          HealthSource,
          VenaryoPreparedSource
        >(
          { mode: 'automatic-mediated', itemId },
          {
            snapshot,
            viewerScope: snapshot.userId,
            origins,
            resolvedPublic: true,
            revision,
          },
          {
            async resolve(authority, exactItemId, resolveSignal) {
              const decoded = await decodeForRequest(
                authority.snapshot,
                exactItemId
              );
              if (
                decoded?.kind !== 'descriptor' ||
                decoded.descriptor.k !== 'movie'
              )
                return [];
              resolveSignal.throwIfAborted();
              const leading = await resolveVenaryoLeadingSource(
                authority.snapshot,
                decoded.descriptor,
                exactItemId,
                resolveSignal
              );
              if (!leading) return [];
              const url = publicVenaryoSource(leading);
              // Preserve subtitle behavior and explicit authorization for private media.
              // Public sources are authorized by this exact authenticated resolution.
              if (
                !url ||
                leading.subtitles.length !== 0 ||
                leading.needs === 'headers' ||
                Object.keys(leading.requestHeaders ?? {}).length !== 0 ||
                (sourceScope(url) === 'private-sidecar' &&
                  !authority.origins.some(
                    ({ credentialScope, origin }) =>
                      credentialScope === sourceScope(url) &&
                      origin === new URL(url).origin
                  ))
              )
                return [{ id: leading.msid, delivery: 'native' }];
              return [
                {
                  id: leading.msid,
                  delivery: 'mediated',
                  source: {
                    principalScope: authority.viewerScope,
                    credentialScope: sourceScope(url),
                    url,
                  },
                },
              ];
            },
            async open(_authority, candidate, candidateSignal) {
              const owned = new AbortController();
              const leaseSignal = AbortSignal.any([
                candidateSignal,
                owned.signal,
              ]);
              let retained = false;
              try {
                // This is the actual opened/strong-validator-pinned reader,
                // not a health ping followed by reopening another resource.
                const lease = await runtime.inspectSource(
                  candidate.source,
                  leaseSignal,
                  ...(privateOrigin &&
                  privateMediaPath(candidate.source.url, privateOrigin)
                    ? ([privateMediaActor(owner, revision)] as const)
                    : [])
                );
                if (!lease) return { kind: 'unknown' };
                const observed = await lease.observe(leaseSignal);
                const runtimeTicks = Math.round(
                  observed.durationSeconds * 1000 * TICKS_PER_MS
                );
                if (
                  observed.durationSeconds > MAX_AUTOMATIC_DURATION_SECONDS ||
                  !Number.isSafeInteger(runtimeTicks) ||
                  runtimeTicks < 1
                )
                  return { kind: 'unknown' };
                const plan = venaryoInitialPlan(
                  observed,
                  request.deviceProfile
                );
                // No proactive software worker. Manual/native fallback is
                // unchanged for cases that actually require conversion.
                if (plan?.mode !== 'remux') return { kind: 'unknown' };
                const video = observed.tracks.find(
                  (track) =>
                    track.index === plan.video.index && track.type === 'video'
                );
                const audio =
                  plan.audio &&
                  observed.tracks.find(
                    (track) =>
                      track.index === plan.audio?.index &&
                      track.type === 'audio'
                  );
                if (
                  !video?.width ||
                  !video.height ||
                  (plan.audio && !audio?.channels)
                )
                  return { kind: 'unknown' };
                const media: VenaryoAutomaticMediaSource = {
                  Id: candidate.id,
                  Type: 'Default',
                  Container: 'ts',
                  RunTimeTicks: runtimeTicks,
                  MediaStreams: [
                    {
                      Type: 'Video',
                      Index: video.index,
                      Codec: 'h264',
                      Width: video.width,
                      Height: video.height,
                    },
                    ...(audio?.channels
                      ? [
                          {
                            Type: 'Audio' as const,
                            Index: audio.index,
                            Codec: 'aac' as const,
                            Channels: audio.channels,
                          },
                        ]
                      : []),
                  ],
                  ...(audio && { DefaultAudioStreamIndex: audio.index }),
                  DefaultSubtitleStreamIndex: -1,
                  aiostreams: { id: candidate.id },
                };
                leaseSignal.throwIfAborted();
                retained = true;
                return {
                  kind: 'prepared',
                  exact: candidate,
                  lease: {
                    async release() {
                      owned.abort();
                    },
                    prepared: {
                      target: { itemId, sourceId: candidate.id },
                      container: 'mpegts',
                      automaticMediaSource: media,
                      start: (jobSignal, expiresAt) =>
                        playbackLogs.worker(
                          'remux',
                          'automatic-remux',
                          { sourceId: candidate.id },
                          jobSignal,
                          () => lease.start(plan, jobSignal, { expiresAt })
                        ),
                    },
                  },
                };
              } finally {
                if (!retained) owned.abort();
              }
            },
            isCurrent: (authority) =>
              UserRepository.isAuthorizationRevisionCurrent(
                owner.uuid,
                owner.profile.id,
                authority.revision
              ),
            prepareRanked: preparePlaybackAttempts,
          },
          AUTO_PREPARATION_LIMITS,
          signal
        );
        return selected
          ? { ...selected.prepared, release: () => selected.release() }
          : undefined;
      },
    }),
    isCurrent: ({ uuid, profileId, revision }) =>
      UserRepository.isAuthorizationRevisionCurrent(uuid, profileId, revision),
  });
  mounted = { origin: origin.origin, automatic, hls, runtime };
}

/** Media cookies are processed only by this router, before generic Jellyfin auth. */
export const venaryoPlaybackRouter: RequestHandler = (req, res, next) => {
  if (mounted) mounted.hls.router(req, res, next);
  else next();
};

/** Advertise public processing only to an authenticated same-origin browser profile. */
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
    !!ctx.userId
  );
}

export function advertisesVenaryoAutomaticMediated(req: Request): boolean {
  return !!mounted?.automatic && advertisesVenaryoPlayback(req);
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
