import type { EngineEvent, EngineFactory, EngineFile } from './engine.js';
import type { StartupDiagnostic } from './startup-diagnostic.js';
import type { VenaryoHlsPlayback } from './venaryo-hls.js';

type Unsupported = Extract<EngineEvent, { type: 'unplayable' }>;
type RendererError = Extract<EngineEvent, { type: 'failed' | 'unplayable' }>;

type Prepare = (
  file: EngineFile,
  signal: AbortSignal,
  onLeaseFailure: () => void,
  skipRelay?: boolean
) => Promise<VenaryoHlsPlayback | undefined>;

interface Attempt {
  file: EngineFile;
  phase: 'original' | 'opening' | 'remux' | 'proxy' | 'failed';
  tried: boolean;
  started: boolean;
  seekRequested?: true;
  abort: AbortController;
  unsupported?: Unsupported;
  originalFailure?: Extract<EngineEvent, { type: 'failed' }>;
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
    let retirement: Promise<void> | undefined;

    function release(attempt: Attempt) {
      attempt.abort.abort();
      const grant = attempt.remux;
      attempt.remux = undefined;
      if (!grant) return;
      // Closing a grant is asynchronous. A capacity-one server must retire
      // the old slot before the replacement preparation reaches it.
      const pending = grant.close().catch(() => undefined);
      const previous = retirement;
      const done = Promise.all([previous, pending]).then(() => undefined);
      retirement = done;
      void done.then(() => {
        if (retirement === done) retirement = undefined;
      });
    }

    function handoff(
      attempt: Attempt,
      unsupported: Unsupported,
      diagnostic?: StartupDiagnostic
    ): Unsupported {
      return {
        ...unsupported,
        ...(attempt.seekRequested && { positionMs: attempt.file.startMs }),
        ...(diagnostic && { diagnostic }),
      };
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
      } else if (attempt.originalFailure) {
        emit(
          diagnostic
            ? { ...attempt.originalFailure, diagnostic }
            : attempt.originalFailure
        );
      } else if (attempt.unsupported) {
        if (attempt.file.source.VenaryoRequiresMediation)
          emit({
            type: 'failed',
            error: attempt.unsupported.reason,
            diagnostic,
          });
        else emit(handoff(attempt, attempt.unsupported, diagnostic));
      }
    }

    async function open(
      attempt: Attempt,
      unsupported: Unsupported,
      skipRelay = false
    ) {
      let playback: VenaryoHlsPlayback | undefined;
      try {
        if (retirement) await retirement;
        if (
          current !== attempt ||
          attempt.phase !== 'opening' ||
          attempt.abort.signal.aborted
        )
          return;
        const attemptSignal = attempt.abort.signal;
        playback = await prepare(
          attempt.file,
          attemptSignal,
          () => {
            if (attemptSignal.aborted) return;
            if (attempt.phase === 'proxy') {
              if (!attempt.started) {
                retryConverted(attempt);
                return;
              }
              // The controller already tracks the current playhead. Do not
              // reopen a running source using the original startup position.
              attempt.phase = 'remux';
            }
            failed(attempt, undefined, { reason: 'hls-lease-renewal-failed' });
          },
          skipRelay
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
          emit(attempt.originalFailure ?? handoff(attempt, unsupported));
        }
        return;
      }
      attempt.phase = playback.delivery === 'proxy' ? 'proxy' : 'remux';
      attempt.remux = playback;
      engine.load({
        ...attempt.file,
        url: playback.url,
        headers: undefined,
        source: {
          ...attempt.file.source,
          Container: playback.delivery === 'proxy' ? 'mp4' : 'ts',
          ...(attempt.file.source.VenaryoRequiresMediation && {
            RunTimeTicks: playback.runtimeTicks,
          }),
        },
        ...(attempt.file.source.VenaryoRequiresMediation &&
          playback.delivery !== 'proxy' && {
            progressiveVodHls: true as const,
          }),
      });
    }

    function retryConverted(attempt: Attempt, positionMs?: number) {
      if (
        current !== attempt ||
        attempt.phase !== 'proxy' ||
        !attempt.unsupported
      )
        return;
      // Release the exact previous grant and ignore events from the retired
      // renderer before requesting a new, conversion-only preparation.
      attempt.phase = 'opening';
      current = undefined;
      release(attempt);
      engine.close();
      current = attempt;
      attempt.abort = new AbortController();
      attempt.started = false;
      if (positionMs !== undefined && !attempt.seekRequested)
        attempt.file = { ...attempt.file, startMs: positionMs };
      // open() waits for the shared retirement, including if a new load
      // supersedes this attempt while its old relay is being deleted.
      void open(attempt, attempt.unsupported, true);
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
        if (attempt.phase === 'proxy') {
          if (attempt.started) {
            // Running failures follow native position-aware version recovery.
            attempt.phase = 'remux';
            return failed(attempt, event);
          }
          retryConverted(
            attempt,
            event.type === 'unplayable' ? event.positionMs : undefined
          );
          return;
        }
        if (
          !attempt.started &&
          !attempt.tried &&
          (event.type === 'unplayable' ||
            event.diagnostic?.reason === 'native-network' ||
            event.diagnostic?.reason === 'native-source-unusable')
        ) {
          const unsupported: Unsupported =
            event.type === 'unplayable'
              ? event
              : {
                  type: 'unplayable',
                  reason: event.error,
                  diagnostic: event.diagnostic,
                };
          attempt.tried = true;
          attempt.phase = 'opening';
          attempt.unsupported = unsupported;
          if (event.type === 'failed') attempt.originalFailure = event;
          if (unsupported.positionMs !== undefined && !attempt.seekRequested)
            attempt.file = { ...attempt.file, startMs: unsupported.positionMs };
          void open(attempt, unsupported);
          return;
        }
      }
      emit(event);
    }, context);

    function update(change: Partial<EngineFile>) {
      if (
        !current ||
        (current.phase !== 'opening' &&
          !(
            (current.phase === 'proxy' || current.phase === 'original') &&
            !current.started
          ))
      )
        return false;
      current.file = { ...current.file, ...change };
      return true;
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
        if (update({ startMs }) && current) current.seekRequested = true;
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
