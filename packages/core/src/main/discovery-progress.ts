/** Advisory request-local counts; no raw streams, URLs or addon identities. */
export type DiscoveryProgress = {
  phase: 'fetching' | 'processing';
  completed: number;
  total: number;
};
export type DiscoveryObserver = (progress: DiscoveryProgress) => void;

export function createDiscoveryProgress(
  total: number,
  observe?: DiscoveryObserver
) {
  let completed = 0;
  let closed = false;
  const emit = (phase: DiscoveryProgress['phase']) => {
    try {
      observe?.({ phase, completed, total });
    } catch {
      /* Observation must not affect discovery. */
    }
  };
  emit('fetching');
  return {
    settled() {
      if (closed || completed >= total) return;
      completed++;
      emit('fetching');
    },
    finish() {
      if (closed) return;
      closed = true;
      emit('processing');
    },
  };
}
