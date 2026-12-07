import {
  discoverLocalFfmpegCapabilities,
  localFfmpegOutputs,
  planPlayback,
  type ExactSourceObservation,
  type HlsPlaybackPlan,
  type LocalFfmpegCapabilities,
} from '@aiostreams/core';

export interface VenaryoSoftwareCandidateRequest {
  readonly videoStreamIndex: number;
  /** Null means the observed file has no selected audio. No silent track drops. */
  readonly audioStreamIndex: number | null;
  /** Normalized capabilities with client constraints already enforced, never raw JSON. */
  readonly client: Parameters<typeof planPlayback>[1];
  readonly output?: 'mpegts' | 'fmp4';
  readonly allowVideoCopy?: boolean;
  readonly allowAudioCopy?: boolean;
  /** Trusted caller policy; resource-intensive lanes are opt-in. */
  readonly allowVideoEncode?: boolean;
  readonly allowAudioEncode?: boolean;
}

/** Native FFmpeg lists are a ceiling, not authorization or proof of playback. */
export interface VenaryoSoftwareCandidate {
  readonly evidence: 'ffmpeg-software-listing';
  readonly plan: HlsPlaybackPlan;
}

const MAX_WAITERS = 8;
const DISCOVERY_TIMEOUT_MS = 5000;

type Listener = (capabilities: LocalFfmpegCapabilities | undefined) => void;

/** One lazy bounded attempt per configured server lifetime, including failures. */
export function createVenaryoSoftwarePlanner(
  ffmpegPath: string,
  lifetime: AbortSignal,
  maxArtifacts: number
) {
  const waiters = new Set<Listener>();
  const maxWaiters =
    Number.isSafeInteger(maxArtifacts) && maxArtifacts > 0
      ? Math.min(MAX_WAITERS, maxArtifacts)
      : 0;
  let initialized = false;
  let snapshot: LocalFfmpegCapabilities | undefined;
  let discovering: Promise<void> | undefined;

  function finished(capability: LocalFfmpegCapabilities | undefined) {
    snapshot = capability;
    initialized = true;
    for (const notify of waiters) notify(capability);
  }

  function capabilities(signal: AbortSignal) {
    if (lifetime.aborted || signal.aborted) return Promise.resolve(undefined);
    if (initialized) return Promise.resolve(snapshot);
    if (waiters.size >= maxWaiters) return Promise.resolve(undefined);

    return new Promise<LocalFfmpegCapabilities | undefined>((resolve) => {
      const activeSignal = AbortSignal.any([signal, lifetime]);
      function cancel() {
        notify(undefined);
      }
      function notify(capability: LocalFfmpegCapabilities | undefined) {
        waiters.delete(notify);
        activeSignal.removeEventListener('abort', cancel);
        resolve(capability);
      }
      waiters.add(notify);
      activeSignal.addEventListener('abort', cancel, { once: true });
      if (activeSignal.aborted) return cancel();
      // Waiters do not own the shared child. The server lifetime does, so one
      // cancelled browser does not cancel another viewer's discovery.
      discovering ??= Promise.resolve()
        .then(() =>
          discoverLocalFfmpegCapabilities({
            ffmpegPath,
            timeoutMs: DISCOVERY_TIMEOUT_MS,
            signal: lifetime,
          })
        )
        .then(finished, () => finished(undefined));
    });
  }

  return {
    async candidate(
      observation: ExactSourceObservation,
      request: VenaryoSoftwareCandidateRequest,
      signal: AbortSignal
    ): Promise<VenaryoSoftwareCandidate | undefined> {
      if (lifetime.aborted || signal.aborted) return undefined;
      const {
        videoStreamIndex,
        audioStreamIndex,
        allowAudioEncode,
        allowVideoEncode,
        allowVideoCopy,
        allowAudioCopy,
        output,
      } = request;
      const hls = request.client.hls?.map((row) => ({
        container: row.container,
        video: row.video?.slice(),
        audio: row.audio?.slice(),
      }));
      if (!hls?.length) return undefined;
      const video = observation.tracks.find(
        (track) =>
          track.index === videoStreamIndex &&
          track.type === 'video' &&
          !track.attachedPic
      );
      const audio =
        audioStreamIndex === null
          ? null
          : observation.tracks.find(
              (track) =>
                track.index === audioStreamIndex && track.type === 'audio'
            );
      if (
        !video?.codec ||
        (audio === null
          ? observation.tracks.some((track) => track.type === 'audio')
          : !audio?.codec) ||
        video.index === audio?.index
      )
        return undefined;
      const backend = await capabilities(signal);
      if (!backend || lifetime.aborted || signal.aborted) return undefined;
      const observedOutputs = localFfmpegOutputs(backend, {
        format: observation.format,
        videoCodec: video.codec,
        audioCodec: audio === null ? null : audio?.codec,
      });
      const outputs = { ...observedOutputs };
      for (const container of ['mpegts', 'fmp4'] as const) {
        const lane = observedOutputs[container];
        if (!lane) continue;
        outputs[container] = {
          ...lane,
          audioEncode: allowAudioEncode === true ? lane.audioEncode : [],
          videoEncode: allowVideoEncode === true ? lane.videoEncode : [],
        };
      }
      const plan = planPlayback(
        { container: observation.container, video, audio },
        { hls },
        outputs,
        {
          allowDirect: false,
          allowAudioCopy,
          allowVideoCopy,
          requestedOutputContainer: output,
        }
      );
      return plan.mode === 'inconclusive' || plan.mode === 'direct'
        ? undefined
        : { evidence: 'ffmpeg-software-listing', plan };
    },
    /** The owner aborts lifetime first, then waits for the native child to exit. */
    async settle() {
      await discovering;
    },
  };
}
