import {
  privateMediaPath,
  workerMediaHeader,
  type PrivateMediaActor,
} from './venaryo-private-media-grants.js';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import {
  createHttpSourceReader,
  createLogger,
  HttpSourceError,
  type SequentialHttpReader,
  ExactSourceProber,
  type ExactSourceObservation,
  HlsWorker,
  isHlsVideoEncodeSource,
  isHlsSurroundEncodeSource,
  StreamHealthEngine,
  type bootstrap,
  type HealthSource,
  type HlsJob,
  type HlsPlaybackPlan,
  type ProgressiveHttpReader,
  type StreamHealth,
} from '@aiostreams/core';
import {
  createVenaryoSoftwarePlanner,
  type VenaryoSoftwareCandidate,
  type VenaryoSoftwareCandidateRequest,
} from './venaryo-software-planning.js';

export interface VenaryoOpenSource {
  /** Verified original-byte reader. No FFmpeg job is started. */
  relay?(): ProgressiveHttpReader;
  /** Advisory only; no route is allowed to execute it on this evidence alone. */
  softwareCandidate(
    request: VenaryoSoftwareCandidateRequest,
    signal?: AbortSignal
  ): Promise<VenaryoSoftwareCandidate | undefined>;
  /** Read metadata from the same exact authorized representation used for packaging. */
  observe(signal?: AbortSignal): Promise<ExactSourceObservation>;
  /** A successful observation is required. No caller-supplied file metadata. */
  start(
    plan: HlsPlaybackPlan,
    signal?: AbortSignal,
    lease?: { readonly expiresAt: number }
  ): HlsJob;
}

export interface VenaryoRuntime {
  /** Reachability/format hints only. Not trusted metadata or authorization for HLS. */
  probe(source: HealthSource, signal?: AbortSignal): Promise<StreamHealth>;
  /** The optional signal owns the whole source lease, not just its opening request. */
  openSource(
    source: HealthSource,
    signal?: AbortSignal,
    actor?: PrivateMediaActor
  ): Promise<VenaryoOpenSource>;
  /** Managed opt-in only: reuse the single inspected opening, never re-open it. */
  inspectSource(
    source: HealthSource,
    signal?: AbortSignal,
    actor?: PrivateMediaActor
  ): Promise<VenaryoOpenSource | undefined>;
  close(): Promise<void>;
}

export class VenaryoRuntimeError extends Error {
  constructor(
    readonly code:
      | 'closed'
      | 'cancelled'
      | 'unsupported-source'
      | 'source-size-limit'
      | 'unobserved-source'
      | 'source-in-use'
      | 'cleanup-failed'
  ) {
    super(`Venaryo runtime: ${code}`);
    this.name = 'VenaryoRuntimeError';
  }
}

function headerlessSource(source: HealthSource): HealthSource {
  // These operator grants deliberately do not authorize upstream headers. Never
  // strip required headers and then attempt to use the source without them.
  if (Object.keys(source.headers ?? {}).length !== 0)
    throw new VenaryoRuntimeError('unsupported-source');
  return {
    principalScope: source.principalScope,
    credentialScope: source.credentialScope,
    url: source.url,
  };
}

const MAX_PROBE_INPUT_BYTES = 24 * 1024 ** 2;
const MIN_PROBE_INPUT_BYTES = 4096;

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The native FFPROBE_PATH accepts the default bare name. Resolve it without a shell. */
function resolveFfprobePath(path: string): string | undefined {
  if (isAbsolute(path)) return executable(path) ? path : undefined;
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(path) || path.trim() !== path)
    return undefined;
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    // Ignore implicit current-directory entries and relative directories.
    if (!isAbsolute(entry)) continue;
    const candidate = join(entry, path);
    if (executable(candidate)) return candidate;
  }
  return undefined;
}

/** Owned by one server instance, with no route, process hook, or work on import. */
export function createVenaryoRuntime(
  config: typeof bootstrap.venaryoPlayback,
  ffprobePath: string,
  privateOrigin?: string,
  resolvedPublicOrigin?: string
): VenaryoRuntime | undefined {
  if (!config.enabled || (!resolvedPublicOrigin && config.origins.length === 0))
    return undefined;

  // Do not advertise the optional path if either executable is absent. This
  // checks availability only; it does not claim that a runtime can encode.
  const maxSourceBytes = config.maxInputBytes;
  const maxProbeBytes = Math.min(maxSourceBytes, MAX_PROBE_INPUT_BYTES);
  if (
    maxProbeBytes < MIN_PROBE_INPUT_BYTES ||
    !isAbsolute(config.ffmpegPath) ||
    !executable(config.ffmpegPath)
  )
    return undefined;
  const exactProbePath = resolveFfprobePath(ffprobePath);
  if (!exactProbePath) return undefined;
  const exactProbeOptions = {
    ffprobePath: exactProbePath,
    maxInputBytes: maxProbeBytes,
    maxConcurrent: Math.min(2, config.maxConcurrent),
    timeoutMs: 8000,
    maxRanges: 64,
  };

  // Select explicit grant fields; no stored extras can grant private addresses.
  // The separate resolved-source lane enforces public DNS and scoped headers.
  const worker = new HlsWorker({
    ffmpegPath: config.ffmpegPath,
    maxConcurrent: config.maxConcurrent,
    maxArtifacts: config.maxArtifacts,
    maxInputBytes: maxSourceBytes,
    maxOutputBytes: config.maxOutputBytes,
  });
  const lastTlsWarning = new Map<string, number>();
  const onTlsCompatibility = (reason: string) => {
    const now = Date.now();
    if (now - (lastTlsWarning.get(reason) ?? 0) < 60_000) return;
    lastTlsWarning.set(reason, now);
    createLogger('playback').warn(
      { event: 'media_tls_compatibility_retry', reason },
      'Retrying public media without verified origin identity'
    );
  };
  const transport = createHttpSourceReader(
    config.origins
      .filter((g) => g.credentialScope !== 'private-sidecar')
      .map(({ principalScope, credentialScope, origin, tlsCa }) => ({
        principalScope,
        credentialScope,
        origin,
        ...(tlsCa && { tlsCa }),
      })),
    resolvedPublicOrigin
      ? {
          resolvedPublic: {
            excludedOrigin: resolvedPublicOrigin,
            tlsCompatibility: config.tlsCompatibility,
            ...(config.tlsCompatibility && { onTlsCompatibility }),
          },
        }
      : undefined
  );
  // Only the authenticated resolver supplies source headers to the public lane.
  // The separate reader only serves an operator-granted, canonical HTTPS asset,
  // with a grant minted for this exact path and the authenticated viewer.
  const privateTransport = privateOrigin
    ? createHttpSourceReader(
        config.origins
          .filter(
            (g) =>
              g.origin === privateOrigin &&
              g.credentialScope === 'private-sidecar'
          )
          .map(({ principalScope, credentialScope, origin }) => ({
            principalScope,
            credentialScope,
            origin,
            headers: ['authorization'],
          })),
        { rejectRedirects: true }
      )
    : undefined;
  function selectTransport(input: HealthSource, actor?: PrivateMediaActor) {
    const path = privateOrigin && privateMediaPath(input.url, privateOrigin);
    const source =
      resolvedPublicOrigin && input.credentialScope === 'public-direct' && !path
        ? input
        : headerlessSource(input);
    if (!path || !privateTransport) return { reader: transport, source };
    if (
      !actor ||
      !path.endsWith('.mp4') ||
      source.credentialScope !== 'private-sidecar' ||
      !config.origins.some(
        (g) =>
          g.origin === privateOrigin &&
          g.credentialScope === source.credentialScope &&
          g.principalScope === source.principalScope
      )
    )
      throw new VenaryoRuntimeError('unsupported-source');
    return {
      reader: privateTransport,
      source: {
        ...source,
        headers: { authorization: workerMediaHeader(path, actor) },
      },
    };
  }
  const health = new StreamHealthEngine(transport.probeTransport);
  const lifetime = new AbortController();
  const software = createVenaryoSoftwarePlanner(
    config.ffmpegPath,
    lifetime.signal,
    config.maxArtifacts
  );
  let closing: Promise<void> | undefined;
  let prober: ExactSourceProber | undefined;
  const probes = new Set<Promise<ExactSourceObservation>>();

  function exactProber() {
    return (prober ??= new ExactSourceProber(exactProbeOptions));
  }

  function assertOpen(signal?: AbortSignal) {
    if (closing || lifetime.signal.aborted)
      throw new VenaryoRuntimeError('closed');
    if (signal?.aborted) throw new VenaryoRuntimeError('cancelled');
  }

  function scopedSignal(signal?: AbortSignal) {
    return signal
      ? AbortSignal.any([lifetime.signal, signal])
      : lifetime.signal;
  }

  function sourceLease(
    input: ProgressiveHttpReader,
    sourceSignal: AbortSignal,
    sequential?: SequentialHttpReader
  ): VenaryoOpenSource {
    if (!Number.isSafeInteger(input.size) || input.size < 1)
      throw new VenaryoRuntimeError('unsupported-source');
    if (input.size > maxSourceBytes)
      throw new VenaryoRuntimeError('source-size-limit');
    function assertLeaseOpen(next?: AbortSignal) {
      assertOpen(next);
      if (sourceSignal.aborted) throw new VenaryoRuntimeError('cancelled');
    }
    function leaseSignal(next?: AbortSignal) {
      return next ? AbortSignal.any([sourceSignal, next]) : sourceSignal;
    }
    // The transport keeps its final URL and representation validator private.
    // The worker gets only the bounded range abstraction, never source metadata.
    const reader: ProgressiveHttpReader = Object.freeze({
      size: input.size,
      async open(start: number, end: number, rangeSignal: AbortSignal) {
        assertLeaseOpen(rangeSignal);
        return input.open(start, end, leaseSignal(rangeSignal));
      },
    });
    let started = false;
    let observation: ExactSourceObservation | undefined;
    let observing = false;
    return {
      async softwareCandidate(request, plannerSignal) {
        assertLeaseOpen(plannerSignal);
        if (started) throw new VenaryoRuntimeError('source-in-use');
        if (!observation) throw new VenaryoRuntimeError('unobserved-source');
        const candidate = await software.candidate(
          observation,
          request,
          leaseSignal(plannerSignal)
        );
        assertLeaseOpen(plannerSignal);
        if (started) return undefined;
        return candidate;
      },
      async observe(probeSignal) {
        assertLeaseOpen(probeSignal);
        if (started || observing)
          throw new VenaryoRuntimeError('source-in-use');
        if (observation) return observation;
        const task = exactProber().probe(reader, leaseSignal(probeSignal));
        observing = true;
        probes.add(task);
        try {
          const observed = await task;
          assertLeaseOpen(probeSignal);
          observation = observed;
          return observed;
        } finally {
          observing = false;
          probes.delete(task);
        }
      },
      relay() {
        assertLeaseOpen();
        if (started || observing)
          throw new VenaryoRuntimeError('source-in-use');
        if (!observation) throw new VenaryoRuntimeError('unobserved-source');
        started = true;
        // A sequential response remains bounded by its lease and is unlocked
        // only when the first authorized media request actually arrives.
        return Object.freeze({
          size: reader.size,
          async open(start: number, end: number, signal: AbortSignal) {
            assertLeaseOpen(signal);
            sequential?.enablePlayback();
            return reader.open(start, end, signal);
          },
        });
      },
      start(plan, jobSignal, lease) {
        assertLeaseOpen(jobSignal);
        if (started) throw new VenaryoRuntimeError('source-in-use');
        if (!observation) throw new VenaryoRuntimeError('unobserved-source');
        const { format, durationSeconds, tracks } = observation;
        let videoEncodeSource:
          ExactSourceObservation['tracks'][number] | undefined;
        if (plan.video.action === 'encode') {
          // Only the selected video on this same exact reader is evidence.
          // Never use the target codec, client metadata, or another stream's facts.
          videoEncodeSource = tracks.find(
            (track) =>
              track.index === plan.video.index && track.type === 'video'
          );
          if (
            !videoEncodeSource ||
            !isHlsVideoEncodeSource(videoEncodeSource, format, plan.video.index)
          )
            throw new VenaryoRuntimeError('unsupported-source');
        }
        const selectedAudio =
          plan.audio?.action === 'encode'
            ? tracks.find(
                (track) =>
                  track.index === plan.audio?.index && track.type === 'audio'
              )
            : undefined;
        const surroundEncodeSource =
          selectedAudio && selectedAudio.channels === 6
            ? selectedAudio
            : undefined;
        if (
          surroundEncodeSource &&
          (plan.mode !== 'audio-only' ||
            plan.container !== 'mpegts' ||
            !isHlsSurroundEncodeSource(
              surroundEncodeSource,
              format,
              plan.audio.index
            ))
        )
          throw new VenaryoRuntimeError('unsupported-source');
        sequential?.enablePlayback();
        const job = worker.start(
          {
            reader,
            format,
            durationSeconds,
            ...(videoEncodeSource && { videoEncodeSource }),
            ...(surroundEncodeSource && { surroundEncodeSource }),
          },
          plan,
          leaseSignal(jobSignal),
          lease
        );
        started = true;
        if (sequential)
          void job.done
            .then(
              () => sequential.close(),
              () => sequential.close()
            )
            .catch(() => {});
        return job;
      },
    };
  }

  return {
    async probe(source, signal) {
      assertOpen(signal);
      if (privateOrigin && privateMediaPath(source.url, privateOrigin))
        throw new VenaryoRuntimeError('unsupported-source');
      const selected = selectTransport(source);
      return health.probe(selected.source, scopedSignal(signal));
    },
    async openSource(source, signal, actor) {
      assertOpen(signal);
      const sourceSignal = scopedSignal(signal);
      const selected = selectTransport(source, actor);
      try {
        const input = await selected.reader.openProgressiveReader(
          selected.source,
          sourceSignal
        );
        assertOpen(signal);
        return sourceLease(input, sourceSignal);
      } catch (error) {
        if (
          selected.reader !== transport ||
          !resolvedPublicOrigin ||
          selected.source.credentialScope !== 'public-direct' ||
          !(error instanceof HttpSourceError) ||
          (error.reason !== 'range-ignored' &&
            error.reason !== 'missing-validator')
        )
          throw error;
        // Named playback only. Never materialize a source for automatic
        // ranking/preflight. Probe and FFmpeg share the same single response.
        const input = await transport.openSequentialReader(selected.source, {
          signal: sourceSignal,
          maxBytes: maxSourceBytes,
          probeBytes: maxProbeBytes,
          reservedOutputBytes: config.maxOutputBytes * config.maxArtifacts,
        });
        try {
          assertOpen(signal);
          return sourceLease(input, sourceSignal, input);
        } catch (failure) {
          await input.close();
          throw failure;
        }
      }
    },
    async inspectSource(source, signal, actor) {
      assertOpen(signal);
      const sourceSignal = scopedSignal(signal);
      const selected = selectTransport(source, actor);
      const admission = await selected.reader.inspectProgressiveOpening(
        selected.source,
        { signal: sourceSignal, leaseSignal: sourceSignal }
      );
      assertOpen(signal);
      return admission.kind === 'opened'
        ? sourceLease(admission.reader, sourceSignal)
        : undefined;
    },
    close() {
      if (closing) return closing;
      closing = Promise.resolve().then(async () => {
        lifetime.abort(new VenaryoRuntimeError('closed'));
        // Both owners must close even if one rejects. Abort first so a worker
        // awaiting an origin read does not keep shutdown stuck on that read.
        const [results] = await Promise.all([
          Promise.allSettled([
            Promise.resolve().then(() => worker.close()),
            Promise.resolve().then(() => transport.close()),
            Promise.resolve().then(() => privateTransport?.close()),
          ]),
          Promise.allSettled([...probes]),
          software.settle(),
        ]);
        if (results.some(({ status }) => status === 'rejected'))
          throw new VenaryoRuntimeError('cleanup-failed');
      });
      return closing;
    },
  };
}
