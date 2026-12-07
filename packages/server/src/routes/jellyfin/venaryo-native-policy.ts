import {
  constants,
  normalizeJellyfinPlaybackProfile,
  planPlayback,
  type ExactSourceObservation,
  type HlsPlaybackPlan,
  type MediaSourceRecord,
} from '@aiostreams/core';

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

/** Initial route supports exact TS copy with independently measured SDR and audio facts only. */
export function venaryoInitialPlan(
  observation: ExactSourceObservation,
  deviceProfile: unknown,
  audioStreamIndex?: number
): HlsPlaybackPlan | undefined {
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
  if (
    (audios.length || audioStreamIndex !== undefined) &&
    (!audio ||
      audio.codec !== 'aac' ||
      audio.profile !== 'LC' ||
      !audio.channels ||
      audio.channels > 2)
  )
    return undefined;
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
      (!audio ||
        limit === undefined ||
        (typeof limit === 'number' && audio.channels! <= limit))
    );
  });
  const plan = planPlayback(
    { container: observation.container, video, audio: audio ?? null },
    {
      direct: profile.capabilities.direct,
      hls,
    },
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
