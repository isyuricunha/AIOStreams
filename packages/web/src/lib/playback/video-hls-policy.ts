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

/** The worker publishes a growing, zero-based EVENT media playlist. Never
 * treat its current duration as the complete title or start beyond its edge. */
export function publishedVodPosition(
  manifest: string,
  startSeconds: number
): 'ready' | 'pending' | 'invalid' {
  if (!Number.isFinite(startSeconds) || startSeconds < 0) return 'invalid';
  const lines = manifest.trim().split(/\r?\n/);
  if (lines[0] !== '#EXTM3U') return 'invalid';
  let duration = 0;
  let pending: number | undefined;
  let ended = false;
  for (const line of lines.slice(1)) {
    if (
      line.startsWith('#EXT-X-MEDIA-SEQUENCE:') &&
      line !== '#EXT-X-MEDIA-SEQUENCE:0'
    )
      return 'invalid';
    if (line.startsWith('#EXTINF:')) {
      if (pending !== undefined || ended) return 'invalid';
      pending = Number(line.slice(8).split(',')[0]);
      if (!Number.isFinite(pending) || pending <= 0) return 'invalid';
    } else if (line === '#EXT-X-ENDLIST') {
      if (pending !== undefined) return 'invalid';
      ended = true;
    } else if (line && !line.startsWith('#')) {
      if (pending === undefined || ended) return 'invalid';
      duration += pending;
      pending = undefined;
    }
  }
  if (pending !== undefined) return 'invalid';
  return startSeconds < duration ? 'ready' : ended ? 'invalid' : 'pending';
}

/** Bound manifest-only polling; all bytes are from the already-authorized
 * same-origin worker. Cancellation releases the current fetch and timer. */
export async function waitForPublishedVodPosition(
  url: string,
  startSeconds: number,
  signal: AbortSignal,
  transport: typeof fetch = globalThis.fetch,
  timeoutMs = 90_000,
  intervalMs = 1000
): Promise<boolean> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timeout = setTimeout(cancel, timeoutMs);
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  const lifetime = controller.signal;
  try {
    while (!lifetime.aborted) {
      const response = await transport(url, {
        mode: 'same-origin',
        credentials: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        signal: lifetime,
      });
      if (!response.ok || response.redirected || !response.body) {
        await response.body?.cancel();
        return false;
      }
      const reader = response.body.getReader();
      let bytes = 0;
      let manifest = '';
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > 1024 * 1024) return false;
          manifest += decoder.decode(chunk.value, { stream: true });
        }
        manifest += decoder.decode();
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      const position = publishedVodPosition(manifest, startSeconds);
      if (position !== 'pending')
        return position === 'ready' && !lifetime.aborted;
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          lifetime.removeEventListener('abort', wake);
          resolve();
        };
        const timer = setTimeout(wake, intervalMs);
        lifetime.addEventListener('abort', wake, { once: true });
        if (lifetime.aborted) wake();
      });
    }
  } catch {
    // A failed or cancelled preparation is handled by the existing failover.
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', cancel);
  }
  return false;
}
