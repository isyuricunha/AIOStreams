import type { EngineFile } from './engine.js';
import { declaredVodDurationMs } from './vod-duration.js';

export interface HlsRenderConfig {
  startPosition: number;
  liveDurationInfinity?: true;
}

type BrowserMediaRoute =
  | { kind: 'native' | 'unavailable' }
  | { kind: 'hls.js'; config: HlsRenderConfig };

/** A native HLS renderer can silently jump forward as an EVENT playlist grows. */
export function browserMediaRoute(
  file: Pick<EngineFile, 'progressiveVodHls' | 'source' | 'startMs'>,
  { playlist, nativeHls }: { playlist: boolean; nativeHls: boolean }
): BrowserMediaRoute {
  if (file.progressiveVodHls === true) {
    if (
      !playlist ||
      file.source.IsInfiniteStream ||
      !Number.isFinite(file.startMs) ||
      file.startMs < 0
    )
      return { kind: 'unavailable' };
    // MSE's temporary extent is not a movie runtime. Report the seekable
    // published region until ENDLIST gives the browser the complete duration.
    return {
      kind: 'hls.js',
      config: {
        startPosition: file.startMs / 1000,
        liveDurationInfinity: true,
      },
    };
  }
  if (!playlist || nativeHls) return { kind: 'native' };
  return {
    kind: 'hls.js',
    config: {
      startPosition: file.source.IsInfiniteStream ? -1 : file.startMs / 1000,
    },
  };
}

/** A browser's buffered edge is not proof that the finite package has ended. */
export function browserVideoTimeline(
  file: Pick<EngineFile, 'progressiveVodHls' | 'source'>
) {
  const growing = file.progressiveVodHls === true;
  const declared = growing
    ? declaredVodDurationMs(file.source.RunTimeTicks)
    : 0;
  let packageDurationMs = 0;

  return {
    durationMs(observedSeconds: number): number {
      if (growing) return declared || packageDurationMs;
      return observedSeconds * 1000 || 0;
    },
    observePlaylist(live: boolean, totalSeconds: number): void {
      if (!growing || live || packageDurationMs > 0) return;
      const finiteDurationMs = totalSeconds * 1000;
      if (Number.isFinite(finiteDurationMs) && finiteDurationMs > 0)
        packageDurationMs = finiteDurationMs;
    },
    acceptsEnd(): boolean {
      return !growing || packageDurationMs > 0;
    },
  };
}
