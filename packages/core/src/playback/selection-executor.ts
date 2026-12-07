import type { StreamHealth } from './health.js';
import {
  planPlaybackAttempts,
  type PlaybackSelectionCandidate,
  type PlaybackSelectionOptions,
} from './selection.js';

export interface PreparePlaybackOptions<T> extends PlaybackSelectionOptions {
  /** An authorized, abort-aware preflight for the actual delivery path. */
  readonly probe: (
    candidate: T,
    signal: AbortSignal
  ) => Promise<StreamHealth | undefined>;
  /** Maximum preflight calls in flight within this request. */
  readonly parallel: number;
  /** Shared wall-clock budget, not a separate timeout per candidate. */
  readonly budgetMs: number;
  readonly signal?: AbortSignal;
}

export interface PreparedPlaybackAttempts<T> {
  readonly candidates: readonly T[];
  readonly reason: 'settled' | 'deadline' | 'cancelled';
  /** Preflight calls made, not playback attempts or additional history. */
  readonly probeCount: number;
}

/**
 * Screen the already eligible native ranking, without opening playback or racing
 * actual streams. The probe must supply fresh evidence for this exact source and
 * delivery path, or undefined if it cannot (including non-HTTP sources).
 *
 * Suppress only the consecutive prefix of proven failures. Once a preferred
 * candidate remains eligible, discard speculative observations about lower
 * ranks: they are still available to the normal playback failover. An HTTP
 * error doesn't prove URL expiry; refreshing (if supported) belongs to the
 * authorized source resolver. An inconclusive/late probe isn't a failure.
 * Removed candidates leave actual playback slots open for unprobed alternatives.
 */
export async function preparePlaybackAttempts<
  T extends PlaybackSelectionCandidate,
>(
  candidates: readonly T[],
  options: PreparePlaybackOptions<T>
): Promise<PreparedPlaybackAttempts<T>> {
  const { probe, parallel, budgetMs, signal, requestedSourceId } = options;
  if (signal?.aborted)
    return { candidates: [], reason: 'cancelled', probeCount: 0 };

  const ranked = planPlaybackAttempts(candidates, options);
  if (!ranked.length || requestedSourceId !== undefined) {
    return { candidates: ranked, reason: 'settled', probeCount: 0 };
  }

  if (!Number.isSafeInteger(parallel) || parallel < 1 || parallel > 32) {
    throw new RangeError('Invalid playback preflight concurrency');
  }
  if (!Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > 10_000) {
    throw new RangeError('Invalid playback preflight deadline');
  }

  // A caller's fresh positive observation needs no new probe, and lower ranks
  // can never affect this choice. Inconclusive preceding sources still win.
  let stopBefore = ranked.findIndex(
    (candidate) => candidate.availability === 'usable'
  );
  if (stopBefore < 0) stopBefore = ranked.length;
  if (stopBefore === 0) {
    return { candidates: ranked, reason: 'settled', probeCount: 0 };
  }

  const deadline = performance.now() + budgetMs;
  return new Promise((resolve) => {
    let finished = false;
    let head = 0;
    let next = 0;
    let probeCount = 0;
    const unavailable = new Set<number>();
    const active = new Map<number, AbortController>();
    const timer = setTimeout(() => finish('deadline'), budgetMs);

    function finish(reason: PreparedPlaybackAttempts<T>['reason']) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      for (const controller of active.values()) controller.abort();
      active.clear();
      resolve({
        candidates: reason === 'cancelled' ? [] : remainingCandidates(),
        reason,
        probeCount,
      });
    }

    function remainingCandidates(): T[] {
      if (head === 0) return ranked;
      // Preflight failures didn't open playback. Refill from the native rank
      // without charging the playback budget or launching any more probes.
      const rejected = new Set(ranked.slice(0, head).map(({ id }) => id));
      return planPlaybackAttempts(
        candidates.filter(({ id }) => !rejected.has(id)),
        options
      );
    }

    function abort() {
      finish('cancelled');
    }

    function complete(index: number, observation?: StreamHealth) {
      if (!active.delete(index) || finished) return;
      if (performance.now() >= deadline) return finish('deadline');
      if (observation?.verdict === 'unavailable') {
        unavailable.add(index);
        while (unavailable.delete(head)) head++;
      } else if (index < stopBefore) {
        stopBefore = index;
        for (const [rank, controller] of active) {
          if (rank > index) {
            active.delete(rank);
            controller.abort();
          }
        }
      }
      advance();
    }

    function advance() {
      if (head >= stopBefore) return finish('settled');
      // Keep speculation near the preferred source. A lower rank finishing
      // first must not run through the entire retry budget while the head stalls.
      const end = Math.min(stopBefore, head + parallel);
      while (next < end) {
        const index = next++;
        const controller = new AbortController();
        active.set(index, controller);
        void Promise.resolve()
          .then(() => {
            if (controller.signal.aborted || performance.now() >= deadline)
              return undefined;
            probeCount++;
            return probe(ranked[index], controller.signal);
          })
          .then(
            (observation) => complete(index, observation),
            () => complete(index)
          );
      }
    }

    signal?.addEventListener('abort', abort, { once: true });
    advance();
  });
}
