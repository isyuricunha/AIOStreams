import type { JellyfinClient } from '@/lib/jellyfin/client';
import type { EngineFactory, EngineFile } from './engine';
import { deviceProfile } from './device-profile';
import { supportsManagedAacSurround } from './venaryo-audio-capabilities';
import { permitsOptionalSubtitleOmission } from './venaryo-subtitle-policy';
import { openAutomaticVenaryoHls, openVenaryoHls } from './venaryo-hls';
import { playsWithWebGpu } from './player-choice';
import { venaryoHlsFallback } from './venaryo-hls-engine';
import { canObserveMissingAudio } from './browser-media-evidence';

/* eslint-disable lingui/no-unlocalized-strings -- codec and stream type identifiers */
const NATIVE_HLS = 'application/vnd.apple.mpegurl';
const H264_AAC = 'video/mp4; codecs="avc1.640029,mp4a.40.2"';

function eligible(file: EngineFile): boolean {
  const { source } = file;
  if (!source.aiostreams?.id || source.aiostreams.id !== source.Id)
    return false;
  const tracks = source.MediaStreams ?? [];
  return (
    (!tracks.some((track) => track.Type === 'Subtitle' && !track.IsExternal) ||
      permitsOptionalSubtitleOmission(
        file.prefs.SubtitleMode,
        tracks,
        source.DefaultSubtitleStreamIndex
      )) &&
    tracks.filter((track) => track.Type === 'Audio').length <= 1
  );
}

/** Conservative synchronous capability check for listings, without delaying native playback. */
export function canOfferGrowingVod(): boolean {
  return (
    typeof MediaSource !== 'undefined' &&
    typeof SourceBuffer !== 'undefined' &&
    typeof SourceBuffer.prototype.appendBuffer === 'function' &&
    typeof SourceBuffer.prototype.remove === 'function' &&
    MediaSource.isTypeSupported(H264_AAC) &&
    MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E,mp4a.40.2"')
  );
}
export async function canLoadGrowingVod(): Promise<boolean> {
  if (
    typeof MediaSource === 'undefined' ||
    !MediaSource.isTypeSupported(H264_AAC)
  )
    return false;
  try {
    const { default: Hls } = await import('hls.js');
    return Hls.isSupported();
  } catch {
    return false;
  }
}
/* eslint-enable lingui/no-unlocalized-strings */

async function managedProfile(signal: AbortSignal) {
  const profile = deviceProfile();
  const surround = await supportsManagedAacSurround(
    navigator.mediaCapabilities,
    signal
  );
  return {
    ...profile,
    ...(surround && { VenaryoAacSurround: true }),
    TranscodingProfiles: profile.TranscodingProfiles?.map((row) => ({
      ...row,
      MaxAudioChannels: surround ? '6' : '2',
    })),
  };
}

/** Try only on a mounted built-in browser engine's original-source rejection. */
export function venaryoBrowserPlayback(
  browser: EngineFactory,
  client: JellyfinClient,
  video: () => HTMLVideoElement | null,
  attemptedMediatedSourceId?: string,
  mediatedOnlyReason?: string,
  enabled = true
): EngineFactory {
  return venaryoHlsFallback(
    browser,
    async (file, signal, onLeaseFailure, skipRelay, audioRepair) => {
      const el = video();
      if (
        !enabled ||
        !el ||
        !eligible(file) ||
        file.source.Id === attemptedMediatedSourceId ||
        file.source.IsInfiniteStream ||
        file.source.RequiresOpening ||
        signal.aborted ||
        (audioRepair && !canObserveMissingAudio(el))
      ) {
        return undefined;
      }
      const itemId = file.item.Id;
      if (!itemId) return undefined;
      // A single exact preparation chooses the least expensive supported lane.
      const canRelay = !audioRepair && !skipRelay && !!el.canPlayType(H264_AAC);
      const canConvert =
        (!audioRepair &&
          !file.source.VenaryoRequiresMediation &&
          !!el.canPlayType(NATIVE_HLS) &&
          !!el.canPlayType(H264_AAC)) ||
        // Do not fetch a renderer chunk before negotiating original bytes.
        // The video engine loads the HLS renderer only if it receives HLS.
        (canRelay ? canOfferGrowingVod() : await canLoadGrowingVod());
      if ((!canRelay && !canConvert) || signal.aborted) return undefined;
      const directRelay = canRelay ? (canConvert ? 'prefer' : true) : undefined;
      const profile = canConvert ? await managedProfile(signal) : {};
      if (signal.aborted) return undefined;
      const playback = await openVenaryoHls({
        client,
        pageUrl: window.location.href,
        enabled: true,
        itemId,
        source: file.source,
        ...(directRelay && { directRelay }),
        ...(audioRepair && { audioRepair: true }),
        deviceProfile: {
          ...profile,
          ...(!audioRepair &&
            canConvert &&
            permitsOptionalSubtitleOmission(
              file.prefs.SubtitleMode,
              file.source.MediaStreams ?? [],
              file.source.DefaultSubtitleStreamIndex
            ) && { VenaryoOptionalSubtitlesOff: true }),
          DirectPlayProfiles: canRelay
            ? [
                {
                  Type: 'Video',
                  Container: 'mp4',
                  VideoCodec: 'h264',
                  AudioCodec: 'aac',
                },
              ]
            : [],
        },
        signal,
        onLeaseFailure,
      });
      if (
        audioRepair &&
        (signal.aborted || video() !== el || !canObserveMissingAudio(el))
      ) {
        await playback?.close();
        return undefined;
      }
      return playback;
    },
    mediatedOnlyReason
  );
}

export async function prepareVenaryoBrowserAutomatically(
  client: JellyfinClient,
  itemId: string,
  signal: AbortSignal
) {
  if (signal.aborted || playsWithWebGpu() || !canOfferGrowingVod())
    return undefined;
  const profile = await managedProfile(signal);
  if (signal.aborted) return undefined;
  return openAutomaticVenaryoHls({
    client,
    pageUrl: window.location.href,
    enabled: true,
    itemId,
    // The Play action was armed only after background authenticated discovery.
    automaticCapability: true,
    // Report real direct support; automatic preparation doesn't assert a direct failure.
    deviceProfile: profile,
    signal,
  });
}
