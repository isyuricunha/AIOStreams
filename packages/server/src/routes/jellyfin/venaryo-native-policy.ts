import { createHash } from 'node:crypto';
import {
  constants,
  canUseResolvedPublicHttpSource,
  isHlsVideoEncodeSource,
  isHlsSurroundEncodeSource,
  normalizeJellyfinPlaybackProfile,
  planPlayback,
  type ExactSourceObservation,
  type HlsPlaybackPlan,
  type MediaSourceRecord,
  type JellyfinMediaSource,
} from '@aiostreams/core';
import type {
  VenaryoSoftwareCandidate,
  VenaryoSoftwareCandidateRequest,
} from './venaryo-software-planning.js';

type ExactSourceTrack = ExactSourceObservation['tracks'][number];

export const VENARYO_PUBLIC_CREDENTIAL_SCOPE = 'public-direct';

/** Only an already-resolved native HTTP source, never a URL submitted by a client. */
export function publicVenaryoSource(
  source: MediaSourceRecord,
  // Only descriptor renewal may inspect a playlist locator; the byte
  // processing, relay and probe lanes must never admit playlists here.
  allowHlsLocator = false
): string | undefined {
  if (
    source.notice ||
    source.live ||
    source.requiresResponseHeaders ||
    (source.needs && source.needs !== 'headers') ||
    (source.needs === 'headers' &&
      !Object.keys(source.requestHeaders ?? {}).length) ||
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
  let pathname: string;
  try {
    pathname = decodeURIComponent(url?.pathname ?? '');
  } catch {
    return undefined;
  }
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    (Object.keys(source.requestHeaders ?? {}).length !== 0 &&
      url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.hash ||
    /\.mpd$/i.test(pathname) ||
    (!allowHlsLocator && /\.m3u8?$/i.test(pathname))
  )
    return undefined;
  return url.href;
}

/**
 * The browser-only alias is never published as a legacy memo pointer.
 * It is not a credential; exact preparation still reauthenticates the viewer
 * and recomputes this ID from the freshly resolved source.
 */
export function headerMediatedId(
  viewerScope: string,
  itemId: string,
  sourceId: string
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'venaryo-header-mediated-v1',
        viewerScope,
        itemId,
        sourceId,
      ])
    )
    .digest('hex')
    .slice(0, 32);
}

/** Public header-dependent candidates are a separate browser-only delivery lane. */
export function headerMediatedSource(
  source: MediaSourceRecord,
  playerOrigin: string,
  viewerScope: string
): boolean {
  if (
    source.needs !== 'headers' ||
    source.subtitles.length !== 0 ||
    source.requiresResponseHeaders !== false
  )
    return false;
  const parsed = source.parsedFile;
  const labels = (values: string[] | undefined) =>
    (values ?? []).filter(
      (value) =>
        value &&
        !['Unknown', 'Dual Audio', 'Dubbed', 'Multi', 'Original'].includes(
          value
        )
    );
  const surround = (value: string | undefined) =>
    !!value && /^[3-9]\.\d$/.test(value);
  if (
    (parsed?.audioTracks?.length ?? 0) > 1 ||
    (parsed?.subtitleTracks?.length ?? 0) > 0 ||
    parsed?.audioTracks?.some((track) => surround(track.channels)) ||
    (parsed?.mediaInfoQuality &&
      parsed.audioChannels?.length &&
      parsed.audioChannels.every(surround)) ||
    (parsed?.mediaInfoQuality &&
      ((!parsed.audioTracks?.length && labels(parsed.languages).length > 1) ||
        labels(parsed.subtitles).length > 0))
  )
    return false;
  const url = publicVenaryoSource(source);
  return (
    !!url &&
    canUseResolvedPublicHttpSource(
      {
        principalScope: viewerScope,
        credentialScope: VENARYO_PUBLIC_CREDENTIAL_SCOPE,
        url,
        headers: source.requestHeaders,
      },
      playerOrigin
    )
  );
}

/** Resolve an alias only in the fresh, authenticated source set, never through a legacy pointer. */
export function matchesHeaderMediatedId(
  source: MediaSourceRecord,
  playerOrigin: string,
  viewerScope: string,
  itemId: string,
  id: string
): boolean {
  return (
    source.needs === 'headers' &&
    headerMediatedId(viewerScope, itemId, source.msid) === id &&
    headerMediatedSource(source, playerOrigin, viewerScope)
  );
}

/** Do not project the original legacy ID, URL, provider credentials or subtitle URL. */
export function projectHeaderMediatedSource(
  source: JellyfinMediaSource,
  id: string
): JellyfinMediaSource {
  const extension = source.aiostreams as Record<string, unknown> | undefined;
  return {
    ...source,
    Id: id,
    ETag: id,
    Path: '',
    RequiredHttpHeaders: {},
    ...(extension && { aiostreams: { ...extension, id } }),
    ...(source.MediaStreams && {
      MediaStreams: source.MediaStreams.filter((track) => !track.IsExternal),
    }),
    SupportsDirectPlay: false,
    SupportsDirectStream: false,
    SupportsTranscoding: false,
    VenaryoRequiresMediation: true,
  };
}

/** Untagged 8-bit progressive AVC can be copied without inventing color facts.
 * Partial or conflicting color descriptions, HDR and transforms stay excluded. */
function copiedH264Color(video: ExactSourceTrack): boolean {
  if (
    video.colorTransfer === 'bt709' &&
    video.colorPrimaries === 'bt709' &&
    video.colorSpace === 'bt709'
  )
    return true;
  const side = video.reportedVideoSideData;
  return (
    video.colorTransfer === undefined &&
    video.colorPrimaries === undefined &&
    video.colorSpace === undefined &&
    video.colorRange === undefined &&
    video.fieldOrder === 'progressive' &&
    video.bitDepth === 8 &&
    video.chromaSubsampling === '420' &&
    video.attachedPic === false &&
    !!side &&
    side.displayMatrixReported === false &&
    side.rotateTagReported === false &&
    side.rotationDegrees === undefined &&
    side.hdrMarkers.length === 0 &&
    side.types.every((type) => type.toLowerCase() === 'cpb properties')
  );
}

function copiedH264(video: ExactSourceTrack): boolean {
  return (
    video.codec === 'h264' &&
    ['Baseline', 'Constrained Baseline', 'Main', 'High'].includes(
      video.profile ?? ''
    ) &&
    video.pixelFormat === 'yuv420p' &&
    copiedH264Color(video) &&
    !!video.level &&
    video.level <= 41 &&
    !!video.width &&
    video.width <= 1920 &&
    !!video.height &&
    video.height <= 1080
  );
}

/** An opt-in to omit only positively optional SubRip tracks for a named
 * managed session. This is not support for rendering embedded subtitles. */
function optionalSubtitlesOff(deviceProfile: unknown): boolean {
  return (
    !!deviceProfile &&
    typeof deviceProfile === 'object' &&
    Object.hasOwn(deviceProfile, 'VenaryoOptionalSubtitlesOff') &&
    (deviceProfile as Record<string, unknown>).VenaryoOptionalSubtitlesOff ===
      true
  );
}

function selectTracks(
  observation: ExactSourceObservation,
  audioStreamIndex?: number,
  omitOptionalSubtitles = false
) {
  if (
    observation.tracks.some(
      (track) =>
        track.type !== 'video' &&
        track.type !== 'audio' &&
        !(
          omitOptionalSubtitles &&
          observation.format === 'matroska' &&
          observation.container === 'mkv' &&
          track.type === 'subtitle' &&
          track.codec === 'subrip' &&
          track.default === false &&
          track.forced === false
        )
    )
  )
    return undefined;
  const videos = observation.tracks.filter((track) => track.type === 'video');
  const video = videos[0];
  if (videos.length !== 1 || !video || video.attachedPic) return undefined;
  const audios = observation.tracks.filter((track) => track.type === 'audio');
  const defaults = audios.filter((track) => track.default === true);
  // A declared unique default is source evidence, not a language guess. Never
  // substitute a compatible alternate track for an explicit or default choice.
  const audio =
    audioStreamIndex !== undefined
      ? audios.find((track) => track.index === audioStreamIndex)
      : audios.length === 1
        ? audios[0]
        : defaults.length === 1 &&
            audios.every((track) => typeof track.default === 'boolean')
          ? defaults[0]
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
        (limit === undefined && channels <= 2) ||
        (typeof limit === 'number' && channels <= limit))
    );
  });
  return { direct: profile.capabilities.direct, hls };
}

/** Screen a genuine client profile before any optional private resolution. */
export function venaryoAutomaticRemuxClient(deviceProfile: unknown): boolean {
  if (optionalSubtitlesOff(deviceProfile)) return false;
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

function claimsAacSurround(deviceProfile: unknown): boolean {
  return (
    !!deviceProfile &&
    typeof deviceProfile === 'object' &&
    Object.hasOwn(deviceProfile, 'VenaryoAacSurround') &&
    (deviceProfile as Record<string, unknown>).VenaryoAacSurround === true
  );
}

/** Copy only positively identified 48 kHz 5.1 AAC with a measured client claim.
 * MP4 edit-list priming is not representable in this TS copy lane. */
function copiedAacForRemux(
  audio: ExactSourceTrack,
  observation: ExactSourceObservation,
  deviceProfile: unknown
): boolean {
  if (copiedAac(audio)) return true;
  return (
    audio.codec === 'aac' &&
    audio.profile === 'LC' &&
    audio.channels === 6 &&
    audio.channelLayout === '5.1' &&
    audio.sampleRate === 48000 &&
    ((observation.container === 'mkv' && observation.format === 'matroska') ||
      (observation.container === 'mpegts' &&
        observation.format === 'mpegts')) &&
    claimsAacSurround(deviceProfile)
  );
}

function transcodableAudio(audio: ExactSourceTrack): boolean {
  return (
    (audio.codec === 'ac3' || audio.codec === 'eac3') &&
    (audio.channels === 1 || audio.channels === 2)
  );
}

/** Extend audio-only conversion without broadening the full video-encode lane. */
function transcodableAudioOnly(audio: ExactSourceTrack): boolean {
  return (
    transcodableAudio(audio) ||
    (['flac', 'mp3', 'opus'].includes(audio.codec ?? '') &&
      (audio.channels === 1 || audio.channels === 2))
  );
}

/** Original-byte relay is deliberately narrower than the client's general codec
 * advertisement: an actual progressive MP4, one H.264 video, zero or one AAC
 * audio track. It never rewrites, drops, or changes a track. The browser remains
 * the final authority for decoding; the next attempt may request HLS instead. */
export function venaryoDirectRelayPlan(
  observation: ExactSourceObservation,
  deviceProfile: unknown,
  audioStreamIndex?: number
): 'mp4' | undefined {
  if (observation.container !== 'mp4') return;
  const tracks = selectTracks(observation, audioStreamIndex);
  if (
    !tracks ||
    observation.tracks.filter((track) => track.type === 'audio').length > 1
  )
    return;
  const { video, audio } = tracks;
  if (
    video.codec !== 'h264' ||
    video.pixelFormat !== 'yuv420p' ||
    (audio && !copiedAac(audio))
  )
    return;
  const profile = normalizeJellyfinPlaybackProfile(deviceProfile);
  if (
    profile.hasUnresolvedConstraints ||
    profile.maxStaticBitrate !== undefined ||
    profile.maxStreamingBitrate !== undefined ||
    !profile.capabilities.direct
  )
    return;
  const direct = profile.capabilities.direct.filter(
    (row) => row.container === 'mp4' && row.video !== '*' && row.audio !== '*'
  );
  const plan = planPlayback(
    { container: observation.container, video, audio },
    { direct },
    {}
  );
  return plan.mode === 'direct' ? 'mp4' : undefined;
}

/** Initial route supports exact TS copy with independently measured SDR and audio facts only. */
export function venaryoInitialPlan(
  observation: ExactSourceObservation,
  deviceProfile: unknown,
  audioStreamIndex?: number
): HlsPlaybackPlan | undefined {
  const tracks = selectTracks(
    observation,
    audioStreamIndex,
    optionalSubtitlesOff(deviceProfile)
  );
  if (!tracks) return undefined;
  const { video, audio } = tracks;
  if (
    !copiedH264(video) ||
    (audio && !copiedAacForRemux(audio, observation, deviceProfile))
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
  const tracks = selectTracks(
    observation,
    audioStreamIndex,
    optionalSubtitlesOff(deviceProfile)
  );
  if (!tracks) return undefined;
  const { video, audio } = tracks;
  // Only the independently verified initial codec families. Do not downmix
  // surround sound, infer channel counts, or choose a different audio track.
  if (
    !copiedH264(video) ||
    !audio ||
    !(
      transcodableAudioOnly(audio) ||
      (claimsAacSurround(deviceProfile) &&
        ((observation.container === 'mkv' &&
          observation.format === 'matroska') ||
          (observation.container === 'mpegts' &&
            observation.format === 'mpegts') ||
          (observation.container === 'mp4' && observation.format === 'mov')) &&
        isHlsSurroundEncodeSource(audio, observation.format, audio.index))
    )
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

export type VenaryoVideoEncodeMode = 'video-only' | 'full';
export type VenaryoVideoEncodePlan = Extract<
  HlsPlaybackPlan,
  { mode: VenaryoVideoEncodeMode }
>;

/** Explicit SDR-only encode lanes; no generic HEVC/HDR conversion. */
export function venaryoVideoEncodeRequest(
  mode: VenaryoVideoEncodeMode,
  observation: ExactSourceObservation,
  deviceProfile: unknown,
  audioStreamIndex?: number
): VenaryoSoftwareCandidateRequest | undefined {
  const tracks = selectTracks(
    observation,
    audioStreamIndex,
    optionalSubtitlesOff(deviceProfile)
  );
  if (!tracks) return undefined;
  const { video, audio } = tracks;
  const allowedInput =
    (video.codec === 'mpeg2video' &&
      observation.container === 'mpegts' &&
      observation.format === 'mpegts') ||
    (video.codec === 'hevc' &&
      ((observation.container === 'mkv' && observation.format === 'matroska') ||
        (observation.container === 'mp4' && observation.format === 'mov')));
  if (!allowedInput) return undefined;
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
