/** Short-lived observations, never a permanent blacklist or provider verdict. */
export function createVersionFailureCache(now = Date.now, ttlMs = 60_000) {
  const items = new Map<string, Map<string, number>>();
  const maxItems = 128;
  const maxVersions = 128;
  function prune() {
    const time = now();
    for (const [item, versions] of items) {
      for (const [id, until] of versions)
        if (until <= time) versions.delete(id);
      if (!versions.size) items.delete(item);
    }
  }
  return {
    note(item: string, id: string) {
      if (!item || !id) return;
      prune();
      const versions = items.get(item) ?? new Map<string, number>();
      versions.delete(id);
      versions.set(id, now() + ttlMs);
      while (versions.size > maxVersions)
        versions.delete(versions.keys().next().value!);
      items.delete(item);
      items.set(item, versions);
      while (items.size > maxItems) items.delete(items.keys().next().value!);
    },
    clear(item: string) {
      items.delete(item);
    },
    has(item: string, id: string) {
      prune();
      return items.get(item)?.has(id) ?? false;
    },
  };
}
