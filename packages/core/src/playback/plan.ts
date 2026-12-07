/** Canonical FFmpeg HLS segment formats, not formats for original-file delivery. */
export type HlsContainer = 'mpegts' | 'fmp4';
export type CodecSupport = '*' | readonly string[];

export interface DirectPlayCapability {
  /** A canonical single container, or an explicitly established wildcard. */
  container?: string;
  video?: CodecSupport;
  audio?: CodecSupport;
}

export interface HlsPlaybackCapability {
  container: HlsContainer;
  video?: readonly string[];
  audio?: readonly string[];
}

export interface PlaybackCapabilities {
  /** Missing means unknown. An explicitly empty list means not supported. */
  direct?: readonly DirectPlayCapability[];
  hls?: readonly HlsPlaybackCapability[];
}

export interface ObservedTrack {
  /** Source stream index across all track types, not a type-relative ordinal. */
  index: number;
  codec?: string;
}

export interface ObservedPlaybackMedia {
  /** A verified, single container identifier, not an FFprobe demuxer alias list. */
  container?: string;
  video?: ObservedTrack;
  /** null means no selected audio stream; missing means not established. */
  audio?: ObservedTrack | null;
}

export interface HlsOutputSupport {
  /** Codecs that the available backend can actually multiplex or encode. */
  videoCopy: readonly string[];
  videoEncode: readonly string[];
  audioCopy: readonly string[];
  audioEncode: readonly string[];
}

export interface PlaybackRequest {
  /** Requiring an HLS format rules out original-file delivery. Unrecognized values do not fall back. */
  requestedOutputContainer?: string;
  /** Set false when original delivery cannot honor selection or other requirements. */
  allowDirect?: boolean;
  /** Set false only when a known requirement rules out copying that lane. */
  allowVideoCopy?: boolean;
  allowAudioCopy?: boolean;
}

type TrackOperation<Action extends 'copy' | 'encode'> = {
  action: Action;
  index: number;
  /** Original codec for copy, destination codec for encode, never a raw FFmpeg option. */
  codec: string;
};

type Copy = TrackOperation<'copy'>;
type Encode = TrackOperation<'encode'>;

type HlsPlan = { container: HlsContainer } & (
  | { mode: 'remux'; video: Copy; audio: Copy | null }
  | { mode: 'audio-only'; video: Copy; audio: Encode }
  | { mode: 'video-only'; video: Encode; audio: Copy | null }
  | { mode: 'full'; video: Encode; audio: Encode }
);

type InconclusiveReason =
  | 'unknown-source'
  | 'unknown-client'
  | 'unsupported-output'
  | 'no-compatible-codecs';

export type PlaybackPlan =
  | { mode: 'direct'; container: string; video: Copy; audio: Copy | null }
  | HlsPlan
  | { mode: 'inconclusive'; reason: InconclusiveReason };

type Match = boolean | undefined;

/** Adapters own aliases; do not guess from multi-valued demuxer names or arbitrary strings. */
function token(value: string | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized && /^[a-z0-9][a-z0-9_-]*$/.test(normalized)
    ? normalized
    : undefined;
}

function observed(track: ObservedTrack | undefined): Copy | undefined {
  if (!track || !Number.isSafeInteger(track.index) || track.index < 0) return;
  const codec = token(track.codec);
  if (codec) return { action: 'copy', index: track.index, codec };
}

function supports(codecs: CodecSupport | undefined, codec: string): Match {
  return codecs === '*'
    ? true
    : codecs?.some((value) => token(value) === codec);
}

function directMatch(
  profiles: PlaybackCapabilities['direct'],
  container: string,
  video: Copy,
  audio: Copy | null
): Match {
  if (!profiles) return;
  let uncertain = false;
  for (const profile of profiles) {
    const checks = [
      profile.container === '*'
        ? true
        : profile.container === undefined
          ? undefined
          : token(profile.container) === container,
      supports(profile.video, video.codec),
      audio === null ? true : supports(profile.audio, audio.codec),
    ];
    if (checks.every((check) => check === true)) return true;
    if (!checks.includes(false)) uncertain = true;
  }
  return uncertain ? undefined : false;
}

function operation(
  source: Copy,
  advertised: readonly string[],
  copy: readonly string[],
  encode: readonly string[],
  allowCopy: boolean
): Copy | Encode | undefined {
  if (
    allowCopy &&
    supports(advertised, source.codec) &&
    supports(copy, source.codec)
  ) {
    return source;
  }
  for (const value of advertised) {
    const codec = token(value);
    if (codec && supports(encode, codec)) {
      return { action: 'encode', index: source.index, codec };
    }
  }
}

function hlsPlan(
  container: HlsContainer,
  video: Copy | Encode,
  audio: Copy | Encode | null
): HlsPlan {
  if (video.action === 'copy') {
    return audio?.action === 'encode'
      ? { mode: 'audio-only', container, video, audio }
      : { mode: 'remux', container, video, audio };
  }
  return audio?.action === 'encode'
    ? { mode: 'full', container, video, audio }
    : { mode: 'video-only', container, video, audio };
}

const cost: Record<HlsPlan['mode'], number> = {
  remux: 0,
  'audio-only': 1,
  'video-only': 2,
  full: 3,
};

/**
 * Select the least expensive proven container/codec plan. The caller must resolve
 * lane indices, track/profile constraints (such as channel or bitrate limits) and
 * subtitle requirements before allowing the corresponding modes. This is not
 * execution eligibility or a promise that actual playback works.
 */
export function planPlayback(
  media: ObservedPlaybackMedia,
  client: PlaybackCapabilities,
  outputs: Readonly<Partial<Record<HlsContainer, HlsOutputSupport>>>,
  request: PlaybackRequest = {}
): PlaybackPlan {
  const requested = token(request.requestedOutputContainer);
  if (
    request.requestedOutputContainer !== undefined &&
    requested !== 'mpegts' &&
    requested !== 'fmp4'
  ) {
    return { mode: 'inconclusive', reason: 'unsupported-output' };
  }

  const container = token(media.container);
  const video = observed(media.video);
  const audio = media.audio === null ? null : observed(media.audio);
  if (
    !container ||
    !video ||
    audio === undefined ||
    video.index === audio?.index
  )
    return { mode: 'inconclusive', reason: 'unknown-source' };

  const allowVideoCopy = request.allowVideoCopy !== false;
  const allowAudioCopy = request.allowAudioCopy !== false;
  if (
    requested === undefined &&
    request.allowDirect !== false &&
    allowVideoCopy &&
    (audio === null || allowAudioCopy)
  ) {
    const direct = directMatch(client.direct, container, video, audio);
    if (direct === true) return { mode: 'direct', container, video, audio };
    // Missing evidence for native delivery is not a reason to transcode.
    if (direct === undefined)
      return { mode: 'inconclusive', reason: 'unknown-client' };
  }

  if (!client.hls) return { mode: 'inconclusive', reason: 'unknown-client' };
  let best: HlsPlan | undefined;
  let hasOutput = false;
  let uncertain = false;

  for (const profile of client.hls) {
    if (requested !== undefined && requested !== profile.container) continue;
    const output = outputs[profile.container];
    if (!output) continue;
    hasOutput = true;
    if (
      profile.video === undefined ||
      (audio !== null && profile.audio === undefined)
    ) {
      uncertain = true;
      continue;
    }

    const videoOp = operation(
      video,
      profile.video,
      output.videoCopy,
      output.videoEncode,
      allowVideoCopy
    );
    if (!videoOp) continue;
    const audioOp = audio
      ? operation(
          audio,
          profile.audio ?? [],
          output.audioCopy,
          output.audioEncode,
          allowAudioCopy
        )
      : null;
    if (audioOp === undefined) continue;
    const candidate = hlsPlan(profile.container, videoOp, audioOp);
    if (!best || cost[candidate.mode] < cost[best.mode]) best = candidate;
  }

  // An inconclusive result never means direct playback has been proven. A caller
  // may keep its existing path only where that path was already permissible.
  return (
    best ?? {
      mode: 'inconclusive',
      reason: uncertain
        ? 'unknown-client'
        : hasOutput
          ? 'no-compatible-codecs'
          : 'unsupported-output',
    }
  );
}
