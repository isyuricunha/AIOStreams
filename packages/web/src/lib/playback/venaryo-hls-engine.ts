import type { EngineEvent, EngineFactory, EngineFile } from './engine.js';
import type { StartupDiagnostic } from './startup-diagnostic.js';
import type { VenaryoHlsPlayback } from './venaryo-hls.js';

type Unsupported = Extract<EngineEvent, { type: 'unplayable' }>;
type RendererError = Extract<EngineEvent, { type: 'failed' | 'unplayable' }>;

type Prepare = (
  file: EngineFile,
  signal: AbortSignal,
  onLeaseFailure: () => void,
  skipRelay?: boolean,
  audioRepair?: boolean
) => Promise<VenaryoHlsPlayback | undefined>;

interface Attempt {
  file: EngineFile;
  phase:
    'original' | 'opening' | 'audio-opening' | 'remux' | 'proxy' | 'failed';
  audioTried?: true;
  audioRestore?: true;
  subtitle?: string | null;
  tracksUnsafe?: boolean;
  rate?: number;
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
      if (attempt.audioRestore && !attempt.started) {
        // A failed optional repair must not strand a previously playing video.
        attempt.audioRestore = undefined;
        attempt.phase = 'original';
        attempt.started = true;
        attempt.abort = new AbortController();
        engine.load(attempt.file);
        if (attempt.rate !== undefined) engine.setRate?.(attempt.rate);
        return;
      }
      if (attempt.started) {
        // Native failover can use the last reported position; preflight never
        // advances to another source of its own.
        if (event?.type === 'failed') emit(event);
        else if (attempt.unsupported)
          emit({
            type: 'failed',
            error: attempt.unsupported.reason,
            ...(diagnostic && { diagnostic }),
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
          emit({
            type: 'failed',
            error: unsupported.reason,
            diagnostic: { reason: 'mediated-prepare-unavailable' },
          });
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

    function cancelAudio(attempt: Attempt) {
      if (attempt.phase !== 'audio-opening') return;
      attempt.phase = 'original';
      release(attempt);
      attempt.abort = new AbortController();
    }

    async function repairAudio(attempt: Attempt) {
      const signal = attempt.abort.signal;
      let playback: VenaryoHlsPlayback | undefined;
      try {
        if (retirement) await retirement;
        if (current !== attempt || signal.aborted) return;
        playback = await prepare(
          attempt.file,
          signal,
          () => {
            if (signal.aborted) return;
            if (attempt.phase === 'audio-opening') cancelAudio(attempt);
            else
              failed(attempt, undefined, {
                reason: 'hls-lease-renewal-failed',
              });
          },
          true,
          true
        );
      } catch {
        // Advisory repair failure keeps the original renderer.
      }
      if (
        current !== attempt ||
        attempt.phase !== 'audio-opening' ||
        signal.aborted
      ) {
        void playback?.close();
        return;
      }
      if (
        !playback ||
        playback.delivery === 'proxy' ||
        !playback.runtimeTicks
      ) {
        void playback?.close();
        cancelAudio(attempt);
        return;
      }
      attempt.phase = 'remux';
      attempt.audioRestore = true;
      attempt.started = false;
      attempt.remux = playback;
      // The original may have advanced during preparation. Start from the
      // latest reported position, not the initial observation.
      attempt.unsupported = {
        type: 'unplayable',
        reason: 'audio-decode-unobserved',
        positionMs: attempt.file.startMs,
      };
      engine.load({
        ...attempt.file,
        paused: false,
        url: playback.url,
        headers: undefined,
        progressiveVodHls: true,
        source: {
          ...attempt.file.source,
          Container: 'ts',
          RunTimeTicks: playback.runtimeTicks,
        },
      });
    }

    const engine = inner((event) => {
      const attempt = current;
      if (!attempt || attempt.phase === 'failed') return;
      if (event.type === 'audio-decode-unobserved') {
        if (
          attempt.phase === 'original' &&
          attempt.started &&
          !attempt.audioTried &&
          !attempt.file.paused &&
          !attempt.file.source.IsInfiniteStream &&
          !attempt.file.source.VenaryoRequiresMediation &&
          !attempt.file.progressiveVodHls &&
          !attempt.tracksUnsafe &&
          !attempt.subtitle &&
          attempt.file.subtitles.length === 0 &&
          (attempt.rate ?? 1) === 1 &&
          attempt.file.volume?.muted === false &&
          attempt.file.volume.volume > 0 &&
          Number.isFinite(event.positionMs) &&
          event.positionMs >= 0
        ) {
          attempt.audioTried = true;
          attempt.phase = 'audio-opening';
          attempt.file = { ...attempt.file, startMs: event.positionMs };
          void repairAudio(attempt);
        }
        return;
      }
      if (event.type === 'tracks') {
        attempt.tracksUnsafe =
          event.tracks.filter((track) => track.type === 'audio').length > 1 ||
          event.tracks.some((track) => track.type === 'subtitle');
        if (attempt.tracksUnsafe) cancelAudio(attempt);
      }
      if (event.type === 'position' && event.positionMs !== undefined) {
        if (attempt.phase === 'audio-opening')
          attempt.file = { ...attempt.file, startMs: event.positionMs };
      }
      if (event.type === 'state') {
        const { paused, muted, volume, rate, subtitle } = event.state;
        if (paused !== undefined) attempt.file = { ...attempt.file, paused };
        if (
          attempt.file.volume &&
          (muted !== undefined || volume !== undefined)
        )
          attempt.file = {
            ...attempt.file,
            volume: {
              muted: muted ?? attempt.file.volume.muted,
              volume: volume ?? attempt.file.volume.volume,
            },
          };
        if (rate !== undefined) attempt.rate = rate;
        if (subtitle !== undefined) attempt.subtitle = subtitle;
        if (
          paused ||
          muted ||
          volume === 0 ||
          (rate !== undefined && rate !== 1) ||
          subtitle
        )
          cancelAudio(attempt);
      }
      if (event.type === 'ended') cancelAudio(attempt);
      if (event.type === 'state' && event.state.started) {
        attempt.started = true;
        attempt.audioRestore = undefined;
        if (attempt.phase === 'opening') {
          attempt.phase = 'original';
          release(attempt);
        }
      }
      if (event.type === 'unplayable' || event.type === 'failed') {
        cancelAudio(attempt);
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
        if (current) cancelAudio(current);
        if (current) current.file = { ...current.file, paused };
        engine.setPaused(paused);
      },
      seek(startMs, snapMs) {
        if (current) cancelAudio(current);
        if (current?.audioRestore) current.file = { ...current.file, startMs };
        if (update({ startMs }) && current) current.seekRequested = true;
        engine.seek(startMs, snapMs);
      },
      setSubtitles(subtitles) {
        if (current) cancelAudio(current);
        if (current) current.file = { ...current.file, subtitles };
        engine.setSubtitles(subtitles);
      },
      setVolume(volume, muted) {
        if (current) cancelAudio(current);
        if (current?.file.volume)
          current.file = { ...current.file, volume: { volume, muted } };
        engine.setVolume(volume, muted);
      },
      setAudio(id) {
        if (current) cancelAudio(current);
        engine.setAudio(id);
      },
      setSubtitle(id) {
        if (current) {
          cancelAudio(current);
          current.subtitle = id;
        }
        engine.setSubtitle(id);
      },
      setRate(rate) {
        if (current) {
          cancelAudio(current);
          current.rate = rate;
        }
        engine.setRate?.(rate);
      },
      setSubtitleDelay(subtitleDelayMs) {
        if (current) current.file = { ...current.file, subtitleDelayMs };
        engine.setSubtitleDelay?.(subtitleDelayMs);
      },
    };
  };
}
