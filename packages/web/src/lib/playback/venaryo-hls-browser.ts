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

async function canLoadGrowingVod(): Promise<boolean> {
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
  attemptedMediatedSourceId?: string
): EngineFactory {
  return venaryoHlsFallback(browser, async (file, signal, onLeaseFailure) => {
    const el = video();
    if (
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
    const progressiveVodHls = await canLoadGrowingVod();
    if (
      signal.aborted ||
      (!progressiveVodHls &&
        (!el.canPlayType(NATIVE_HLS) || !el.canPlayType(H264_AAC)))
    )
      return undefined;
    const lease = await openVenaryoHls({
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
    // The existing exact/named fallback also works on a native-only browser.
    // Neither this legacy lane nor its scope depends on automatic selection.
    return (
      lease &&
      (progressiveVodHls ? { ...lease, progressiveVodHls: true } : lease)
    );
  });
}

export async function prepareVenaryoBrowserAutomatically(
  client: JellyfinClient,
  itemId: string,
  signal: AbortSignal
) {
  if (
    signal.aborted ||
    playsWithWebGpu() ||
    !(await canLoadGrowingVod()) ||
    signal.aborted
  )
    return undefined;
  return openAutomaticVenaryoHls({
    client,
    pageUrl: window.location.href,
    enabled: true,
    itemId,
    // Report real direct support; opting in doesn't assert a direct failure.
    deviceProfile: deviceProfile(),
    signal,
  });
}
