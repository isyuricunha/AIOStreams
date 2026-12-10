/** Short-lived, process-local recovery snapshots. Never a durable stream cache. */
export function createDiscoveryRecovery<T>(
  clock = Date.now,
  ttlMs = 20_000,
  maxEntries = 16,
  maxBytes = 512 * 1024
) {
  const entries = new Map<string, { expires: number; data: string }>();
  function prune() {
    const now = clock();
    for (const [key, entry] of entries)
      if (entry.expires <= now) entries.delete(key);
  }
  return {
    remember(key: string, value: T) {
      prune();
      // Do not retain a previous generation if the new snapshot is too large.
      entries.delete(key);
      try {
        const data = JSON.stringify(value);
        if (typeof data !== 'string' || Buffer.byteLength(data) > maxBytes)
          return;
        while (entries.size >= maxEntries)
          entries.delete(entries.keys().next().value!);
        entries.set(key, { expires: clock() + ttlMs, data });
      } catch {
        /* Recovery is optional; ordinary discovery remains available. */
      }
    },
    take(key: string): T | undefined {
      prune();
      const entry = entries.get(key);
      entries.delete(key);
      return entry ? (JSON.parse(entry.data) as T) : undefined;
    },
    forget(key: string) {
      entries.delete(key);
    },
  };
}
