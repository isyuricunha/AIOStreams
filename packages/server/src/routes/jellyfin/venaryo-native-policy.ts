import {
  constants,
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

export const VENARYO_PUBLIC_CREDENTIAL_SCOPE = 'public-direct';

/** Only an already-resolved native HTTP source, never a URL submitted by a client. */
export function publicVenaryoSource(
  source: MediaSourceRecord
): string | undefined {
  if (
    source.notice ||
    source.live ||
    source.needs ||
    Object.keys(source.requestHeaders ?? {}).length ||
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
    url?.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return undefined;
  return url.href;
}

/** Both lanes preserve the one positively compatible, exactly measured SDR video. */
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
  if (
    videos.length !== 1 ||
    !video ||
    video.attachedPic ||
    video.codec !== 'h264' ||
    !['Baseline', 'Constrained Baseline', 'Main', 'High'].includes(
      video.profile ?? ''
    ) ||
    video.pixelFormat !== 'yuv420p' ||
    video.colorTransfer !== 'bt709' ||
    video.colorPrimaries !== 'bt709' ||
    video.colorSpace !== 'bt709' ||
    !video.level ||
    video.level > 41 ||
    !video.width ||
    video.width > 1920 ||
    !video.height ||
    video.height > 1080
  )
    return undefined;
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

/** Initial route supports exact TS copy with independently measured SDR and audio facts only. */
export function venaryoInitialPlan(
  observation: ExactSourceObservation,
  deviceProfile: unknown,
  audioStreamIndex?: number
): HlsPlaybackPlan | undefined {
  const tracks = selectTracks(observation, audioStreamIndex);
  if (!tracks) return undefined;
  const { video, audio } = tracks;
  if (
    audio &&
    (audio.codec !== 'aac' ||
      audio.profile !== 'LC' ||
      !audio.channels ||
      audio.channels > 2)
  )
    return undefined;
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
  if (
    !audio ||
    (audio.codec !== 'ac3' && audio.codec !== 'eac3') ||
    (audio.channels !== 1 && audio.channels !== 2)
  )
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
