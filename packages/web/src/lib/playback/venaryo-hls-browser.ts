import type { JellyfinClient } from '@/lib/jellyfin/client';
import type { EngineFactory, EngineFile } from './engine';
import { deviceProfile } from './device-profile';
import { openAutomaticVenaryoHls, openVenaryoHls } from './venaryo-hls';
import { playsWithWebGpu } from './player-choice';
import { venaryoHlsFallback } from './venaryo-hls-engine';

/* eslint-disable lingui/no-unlocalized-strings -- codec and stream type identifiers */
const NATIVE_HLS = 'application/vnd.apple.mpegurl';
const H264_AAC = 'video/mp4; codecs="avc1.640029,mp4a.40.2"';

function eligible(file: EngineFile): boolean {
  const { source } = file;
  if (!source.aiostreams?.id || source.aiostreams.id !== source.Id)
    return false;
  const tracks = source.MediaStreams ?? [];
  return (
    !tracks.some((track) => track.Type === 'Subtitle' && !track.IsExternal) &&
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
    const { default: Hls } = await import('hls.js/light');
    return Hls.isSupported();
  } catch {
    return false;
  }
}
/* eslint-enable lingui/no-unlocalized-strings */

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
    async (file, signal, onLeaseFailure, skipRelay) => {
      const el = video();
      if (
        !enabled ||
        !el ||
        !eligible(file) ||
        file.source.Id === attemptedMediatedSourceId ||
        file.source.IsInfiniteStream ||
        file.source.RequiresOpening ||
        signal.aborted
      ) {
        return undefined;
      }
      const itemId = file.item.Id;
      if (!itemId) return undefined;
      // Prefer original bytes over container/codec conversion, independent
      // of HLS support. Only advertise an actual browser MP4 codec check.
      if (!skipRelay && el.canPlayType(H264_AAC) && !signal.aborted) {
        const relay = await openVenaryoHls({
          client,
          pageUrl: window.location.href,
          enabled: true,
          itemId,
          source: file.source,
          directRelay: true,
          deviceProfile: {
            DirectPlayProfiles: [
              {
                Type: 'Video',
                Container: 'mp4',
                VideoCodec: 'h264',
                AudioCodec: 'aac',
              },
            ],
          },
          signal,
          onLeaseFailure,
        });
        if (relay) return relay;
      }
      // Preserve the legacy native-first lane for exact/named playback.
      if (
        ((file.source.VenaryoRequiresMediation ||
          !(el.canPlayType(NATIVE_HLS) && el.canPlayType(H264_AAC))) &&
          !(await canLoadGrowingVod())) ||
        signal.aborted
      )
        return undefined;
      return openVenaryoHls({
        client,
        pageUrl: window.location.href,
        enabled: true,
        itemId,
        source: file.source,
        // For this exact source and this HTML engine only, native playback
        // actually failed. Don't reuse the earlier broad WebGPU direct profile.
        deviceProfile: { ...deviceProfile(), DirectPlayProfiles: [] },
        signal,
        onLeaseFailure,
      });
    },
    mediatedOnlyReason
  );
}

export async function prepareVenaryoBrowserAutomatically(
  client: JellyfinClient,
  itemId: string,
  signal: AbortSignal
) {
  if (signal.aborted || playsWithWebGpu()) return undefined;
  return openAutomaticVenaryoHls({
    client,
    pageUrl: window.location.href,
    enabled: true,
    itemId,
    // The Play action was armed only after background authenticated discovery.
    automaticCapability: true,
    // Report real direct support; automatic preparation doesn't assert a direct failure.
    deviceProfile: deviceProfile(),
    signal,
  });
}
