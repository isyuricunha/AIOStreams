import {
  constants,
  isHlsVideoEncodeSource,
  normalizeJellyfinPlaybackProfile,
  planPlayback,
  type ExactSourceObservation,
  type HlsPlaybackPlan,
  type MediaSourceRecord,
} from '@aiostreams/core';
import type {
  VenaryoSoftwareCandidate,
  VenaryoSoftwareCandidateRequest,
} from './venaryo-software-planning.js';

type ExactSourceTrack = ExactSourceObservation['tracks'][number];

export const VENARYO_PUBLIC_CREDENTIAL_SCOPE = 'public-direct';

/** Only an already-resolved native HTTP source, never a URL submitted by a client. */
export function publicVenaryoSource(
  source: MediaSourceRecord
): string | undefined {
  if (
    source.notice ||
    source.live ||
    source.needs ||
    Object.keys(source.requestHeaders ?? {}).length !== 0 ||
    source.extension.type !== constants.HTTP_STREAM_TYPE ||
    source.extension.proxied !== false ||
    source.extension.service ||
    source.extension.torrent ||
    source.extension.usenet ||
    source.extension.externalUrl ||
    source.extension.ytId
  )
    return undefined;
  const url = URL.parse(source.url);
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash
  )
    return undefined;
  return url.href;
}

function copiedH264(video: ExactSourceTrack): boolean {
  return (
    video.codec === 'h264' &&
    ['Baseline', 'Constrained Baseline', 'Main', 'High'].includes(
      video.profile ?? ''
    ) &&
    video.pixelFormat === 'yuv420p' &&
    video.colorTransfer === 'bt709' &&
    video.colorPrimaries === 'bt709' &&
    video.colorSpace === 'bt709' &&
    !!video.level &&
    video.level <= 41 &&
    !!video.width &&
    video.width <= 1920 &&
    !!video.height &&
    video.height <= 1080
  );
}

function selectTracks(
  observation: ExactSourceObservation,
  audioStreamIndex?: number
) {
  if (
    observation.tracks.some(
      (track) => track.type !== 'video' && track.type !== 'audio'
    )
  )
    return undefined;
  const videos = observation.tracks.filter((track) => track.type === 'video');
  const video = videos[0];
  if (videos.length !== 1 || !video || video.attachedPic) return undefined;
  const audios = observation.tracks.filter((track) => track.type === 'audio');
  const audio =
    audioStreamIndex !== undefined
      ? audios.find((track) => track.index === audioStreamIndex)
      : audios.length === 1
        ? audios[0]
        : undefined;
  if ((audios.length || audioStreamIndex !== undefined) && !audio)
    return undefined;
  return { video, audio: audio ?? null };
}

function tsPlaybackCapabilities(deviceProfile: unknown, channels?: number) {
  const profile = normalizeJellyfinPlaybackProfile(deviceProfile);
  if (
    profile.hasUnresolvedConstraints ||
    profile.maxStaticBitrate !== undefined ||
    profile.maxStreamingBitrate !== undefined
  )
    return undefined;
  const hls = profile.capabilities.hls?.filter((row) => {
    const limit = 'maxAudioChannels' in row ? row.maxAudioChannels : undefined;
    return (
      row.container === 'mpegts' &&
      (channels === undefined ||
        limit === undefined ||
        (typeof limit === 'number' && channels <= limit))
    );
  });
  return { direct: profile.capabilities.direct, hls };
}

/** Screen a genuine client profile before any optional private resolution. */
export function venaryoAutomaticRemuxClient(deviceProfile: unknown): boolean {
  const client = tsPlaybackCapabilities(deviceProfile);
  if (!client?.direct || !client.hls) return false;
  return (
    client.direct.every(
      ({ container, video, audio }) =>
        !!container &&
        !!video &&
        !!audio &&
        !(container === '*' && video === '*' && audio === '*')
    ) &&
    client.hls.some(
      ({ video, audio }) =>
        !!video?.includes('h264') && !!audio?.includes('aac')
    )
  );
}

function copiedAac(audio: ExactSourceTrack): boolean {
  return (
    audio.codec === 'aac' &&
    audio.profile === 'LC' &&
    (audio.channels === 1 || audio.channels === 2)
  );
}

function transcodableAudio(audio: ExactSourceTrack): boolean {
  return (
    (audio.codec === 'ac3' || audio.codec === 'eac3') &&
    (audio.channels === 1 || audio.channels === 2)
  );
}

/** Initial route supports exact TS copy with independently measured SDR and audio facts only. */
export function venaryoInitialPlan(
  observation: ExactSourceObservation,
  deviceProfile: unknown,
  audioStreamIndex?: number
): HlsPlaybackPlan | undefined {
  const tracks = selectTracks(observation, audioStreamIndex);
  if (!tracks) return undefined;
  const { video, audio } = tracks;
  if (!copiedH264(video) || (audio && !copiedAac(audio))) return undefined;
  const client = tsPlaybackCapabilities(deviceProfile, audio?.channels);
  if (!client) return undefined;
  const plan = planPlayback(
    { container: observation.container, video, audio },
    client,
    {
      mpegts: {
        videoCopy: ['h264'],
        audioCopy: ['aac'],
        videoEncode: [],
        audioEncode: [],
      },
    }
  );
  return plan.mode === 'remux' && plan.container === 'mpegts'
    ? plan
    : undefined;
}

/** Site policy, not evidence that the configured encoder is available. */
export function venaryoAudioOnlyRequest(
  observation: ExactSourceObservation,
  deviceProfile: unknown,
  audioStreamIndex?: number
): VenaryoSoftwareCandidateRequest | undefined {
  const tracks = selectTracks(observation, audioStreamIndex);
  if (!tracks) return undefined;
  const { video, audio } = tracks;
  // Only the independently verified initial codec families. Do not downmix
  // surround sound, infer channel counts, or choose a different audio track.
  if (!copiedH264(video) || !audio || !transcodableAudio(audio))
    return undefined;
  const client = tsPlaybackCapabilities(deviceProfile, audio.channels);
  if (!client) return undefined;
  // Ask the same planner about Direct Play and unknown client capabilities
  // before requesting native backend support. No chosen output format here:
  // that option would bypass the Direct Play check.
  const eligible = planPlayback(
    { container: observation.container, video, audio },
    client,
    {
      mpegts: {
        videoCopy: ['h264'],
        audioCopy: [],
        audioEncode: ['aac'],
        videoEncode: [],
      },
    }
  );
  if (eligible.mode !== 'audio-only') return undefined;
  return {
    videoStreamIndex: video.index,
    audioStreamIndex: audio.index,
    client,
    output: 'mpegts',
    allowVideoCopy: true,
    allowAudioCopy: false,
    allowVideoEncode: false,
    allowAudioEncode: true,
  };
}

export type VenaryoAudioOnlyPlan = Extract<
  HlsPlaybackPlan,
  { mode: 'audio-only' }
>;

/** Enforce the exact authorized lanes even after the local FFmpeg discovery. */
export function venaryoAudioOnlyPlan(
  request: VenaryoSoftwareCandidateRequest,
  candidate: VenaryoSoftwareCandidate | undefined
): VenaryoAudioOnlyPlan | undefined {
  if (candidate?.evidence !== 'ffmpeg-software-listing') return undefined;
  const { plan } = candidate;
  return plan.mode === 'audio-only' &&
    plan.container === 'mpegts' &&
    plan.video.action === 'copy' &&
    plan.video.index === request.videoStreamIndex &&
    plan.video.codec === 'h264' &&
    plan.audio.action === 'encode' &&
    plan.audio.index === request.audioStreamIndex &&
    plan.audio.codec === 'aac'
    ? plan
    : undefined;
}

export type VenaryoVideoEncodeMode = 'video-only' | 'full';
export type VenaryoVideoEncodePlan = Extract<
  HlsPlaybackPlan,
  { mode: VenaryoVideoEncodeMode }
>;

/** This is intentionally not a generic HEVC/HDR conversion policy. */
export function venaryoVideoEncodeRequest(
  mode: VenaryoVideoEncodeMode,
  observation: ExactSourceObservation,
  deviceProfile: unknown,
  audioStreamIndex?: number
): VenaryoSoftwareCandidateRequest | undefined {
  const tracks = selectTracks(observation, audioStreamIndex);
  if (!tracks || observation.container !== 'mpegts') return undefined;
  const { video, audio } = tracks;
  const encodeAudio = mode === 'full';
  if (
    !isHlsVideoEncodeSource(video, observation.format, video.index) ||
    !audio ||
    (encodeAudio ? !transcodableAudio(audio) : !copiedAac(audio))
  )
    return undefined;
  const client = tsPlaybackCapabilities(deviceProfile, audio.channels);
  if (!client) return undefined;
  // Check Direct Play first. This is just eligibility; the selected binary's
  // native input decoder, software encoder and TS muxer are still required.
  const eligible = planPlayback(
    { container: observation.container, video, audio },
    client,
    {
      mpegts: {
        videoCopy: [],
        videoEncode: ['h264'],
        audioCopy: encodeAudio ? [] : ['aac'],
        audioEncode: encodeAudio ? ['aac'] : [],
      },
    }
  );
  if (eligible.mode !== mode) return undefined;
  return {
    videoStreamIndex: video.index,
    audioStreamIndex: audio.index,
    client,
    output: 'mpegts',
    allowVideoCopy: false,
    allowAudioCopy: !encodeAudio,
    allowVideoEncode: true,
    allowAudioEncode: encodeAudio,
  };
}

export function venaryoVideoEncodePlan(
  mode: VenaryoVideoEncodeMode,
  request: VenaryoSoftwareCandidateRequest,
  candidate: VenaryoSoftwareCandidate | undefined
): VenaryoVideoEncodePlan | undefined {
  if (candidate?.evidence !== 'ffmpeg-software-listing') return undefined;
  const { plan } = candidate;
  return plan.mode === mode &&
    plan.container === 'mpegts' &&
    plan.video.action === 'encode' &&
    plan.video.index === request.videoStreamIndex &&
    plan.video.codec === 'h264' &&
    plan.audio?.action === (mode === 'full' ? 'encode' : 'copy') &&
    plan.audio.index === request.audioStreamIndex &&
    plan.audio.codec === 'aac'
    ? plan
    : undefined;
}
