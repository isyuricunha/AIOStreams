import type { EngineEvent, EngineFactory } from './engine.js';
import type { AutomaticVenaryoHlsPlayback } from './venaryo-hls.js';

/** Adopt one existing preparation. Never reopen it or run an extra source race. */
export function playPreparedVenaryo(
  inner: EngineFactory,
  lease: AutomaticVenaryoHlsPlayback,
  onStartupFailure: () => void,
  onNativeRetry: (startMs: number) => void,
  stoppedError: string
): EngineFactory {
  return (emit, options) => {
    let generation = 0;
    let held = false;
    let started = false;
    let dropping = false;
    const abandon = () => {
      if (!held) return;
      held = false;
      lease.lost.removeEventListener('abort', lost);
      void lease.close();
    };
    function reportStartFailure(event?: EngineEvent) {
      if (!held) return;
      abandon();
      dropping = true;
      engine.close();
      dropping = false;
      if (!started) onStartupFailure();
      else
        emit(
          event?.type === 'failed'
            ? event
            : { type: 'failed', error: stoppedError }
        );
    }
    const lost = () => reportStartFailure();
    const engine = inner((event) => {
      if (dropping) return;
      if (held) {
        if (event.type === 'state' && event.state.started) started = true;
        if (event.type === 'failed' || event.type === 'unplayable')
          return reportStartFailure(event);
      }
      emit(event);
    }, options);

    return {
      ...engine,
      load(file) {
        const at = ++generation;
        abandon();
        void Promise.resolve().then(() => {
          if (at !== generation) return;
          if (file.source.Id === lease.sourceId && lease.claim()) {
            held = true;
            started = false;
            lease.lost.addEventListener('abort', lost, { once: true });
            engine.load({
              ...file,
              url: lease.url,
              headers: undefined,
              progressiveVodHls: true,
              source: { ...file.source, Container: 'ts' },
            });
          } else if (started) onNativeRetry(file.startMs);
          else onStartupFailure();
        });
      },
      close() {
        generation++;
        abandon();
        engine.close();
      },
    };
  };
}
