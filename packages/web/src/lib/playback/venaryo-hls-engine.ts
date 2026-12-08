import type { EngineEvent, EngineFactory, EngineFile } from './engine.js';
import type { StartupDiagnostic } from './startup-diagnostic.js';
import type { VenaryoHlsPlayback } from './venaryo-hls.js';

type Unsupported = Extract<EngineEvent, { type: 'unplayable' }>;
type RendererError = Extract<EngineEvent, { type: 'failed' | 'unplayable' }>;

type Prepare = (
  file: EngineFile,
  signal: AbortSignal,
  onLeaseFailure: () => void
) => Promise<VenaryoHlsPlayback | undefined>;

interface Attempt {
  file: EngineFile;
  phase: 'original' | 'opening' | 'remux' | 'failed';
  tried: boolean;
  started: boolean;
  abort: AbortController;
  unsupported?: Unsupported;
  remux?: VenaryoHlsPlayback;
}

/** Local fallback inside the existing browser engine, after original delivery
 * rejects this exact source. The engine chain and version failover stay native. */
export function venaryoHlsFallback(
  inner: EngineFactory,
  prepare: Prepare,
  mediatedOnlyReason?: string
): EngineFactory {
  return (emit, context) => {
    let current: Attempt | undefined;

    function release(attempt: Attempt) {
      attempt.abort.abort();
      void attempt.remux?.close();
    }

    function failed(
      attempt: Attempt,
      event?: RendererError,
      diagnostic: StartupDiagnostic | undefined = event?.diagnostic
    ) {
      if (current !== attempt || attempt.phase !== 'remux') return;
      attempt.phase = 'failed';
      engine.close();
      release(attempt);
      if (attempt.started) {
        // Native failover can use the last reported position; preflight never
        // advances to another source of its own.
        if (event?.type === 'failed') emit(event);
        else if (attempt.unsupported)
          emit({
            type: 'failed',
            error: attempt.unsupported.reason,
          });
      } else if (attempt.unsupported) {
        if (attempt.file.source.VenaryoRequiresMediation)
          emit({
            type: 'failed',
            error: attempt.unsupported.reason,
            diagnostic,
          });
        else
          emit(
            diagnostic
              ? { ...attempt.unsupported, diagnostic }
              : attempt.unsupported
          );
      }
    }

    async function open(attempt: Attempt, unsupported: Unsupported) {
      let playback: VenaryoHlsPlayback | undefined;
      try {
        playback = await prepare(attempt.file, attempt.abort.signal, () =>
          // Classify only the renderer that actually lost its lease. Keep the
          // original user-facing error and existing engine/version recovery.
          failed(attempt, undefined, { reason: 'hls-lease-renewal-failed' })
        );
      } catch {
        // The existing unsupported result remains authoritative.
      }
      if (
        current !== attempt ||
        attempt.phase !== 'opening' ||
        attempt.abort.signal.aborted
      ) {
        void playback?.close();
        return;
      }
      if (!playback) {
        if (attempt.file.source.VenaryoRequiresMediation) {
          attempt.phase = 'failed';
          release(attempt);
          // No native renderer can open a redacted source. Let the normal
          // version-failover controller handle a failed mediated attempt.
          emit({ type: 'failed', error: unsupported.reason });
        } else {
          attempt.phase = 'original';
          emit(unsupported);
        }
        return;
      }
      attempt.phase = 'remux';
      attempt.remux = playback;
      engine.load({
        ...attempt.file,
        url: playback.url,
        headers: undefined,
        source: {
          ...attempt.file.source,
          Container: 'ts',
          ...(attempt.file.source.VenaryoRequiresMediation && {
            RunTimeTicks: playback.runtimeTicks,
          }),
        },
        ...(attempt.file.source.VenaryoRequiresMediation && {
          progressiveVodHls: true as const,
        }),
      });
    }

    const engine = inner((event) => {
      const attempt = current;
      if (!attempt || attempt.phase === 'failed') return;
      if (event.type === 'state' && event.state.started) {
        attempt.started = true;
        if (attempt.phase === 'opening') {
          attempt.phase = 'original';
          release(attempt);
        }
      }
      if (event.type === 'unplayable' || event.type === 'failed') {
        if (attempt.phase === 'opening') return;
        if (attempt.phase === 'remux') return failed(attempt, event);
        if (event.type === 'unplayable' && !attempt.started && !attempt.tried) {
          attempt.tried = true;
          attempt.phase = 'opening';
          attempt.unsupported = event;
          if (event.positionMs !== undefined)
            attempt.file = { ...attempt.file, startMs: event.positionMs };
          void open(attempt, event);
          return;
        }
      }
      emit(event);
    }, context);

    function update(change: Partial<EngineFile>) {
      if (current?.phase !== 'opening') return;
      current.file = { ...current.file, ...change };
    }

    return {
      ...engine,
      load(file) {
        const prior = current;
        current = undefined;
        if (prior) {
          release(prior);
          if (file.source.VenaryoRequiresMediation) engine.close();
        }
        current = {
          file,
          phase: 'original',
          tried: false,
          started: false,
          abort: new AbortController(),
        };
        if (file.source.VenaryoRequiresMediation) {
          const attempt = current;
          attempt.tried = true;
          attempt.phase = 'opening';
          const unsupported: Unsupported = {
            type: 'unplayable',
            reason: mediatedOnlyReason ?? 'native-source-unusable',
            positionMs: file.startMs,
          };
          attempt.unsupported = unsupported;
          // A microtask also avoids synchronous reentrant engine events.
          void Promise.resolve().then(() => {
            if (current === attempt && !attempt.abort.signal.aborted)
              void open(attempt, unsupported);
          });
        } else engine.load(file);
      },
      close() {
        const held = current;
        current = undefined;
        engine.close();
        if (held) release(held);
      },
      setPaused(paused) {
        update({ paused });
        engine.setPaused(paused);
      },
      seek(startMs, snapMs) {
        update({ startMs });
        engine.seek(startMs, snapMs);
      },
      setSubtitles(subtitles) {
        update({ subtitles });
        engine.setSubtitles(subtitles);
      },
      setVolume(volume, muted) {
        if (current?.file.volume) update({ volume: { volume, muted } });
        engine.setVolume(volume, muted);
      },
      setSubtitleDelay(subtitleDelayMs) {
        update({ subtitleDelayMs });
        engine.setSubtitleDelay?.(subtitleDelayMs);
      },
    };
  };
}
