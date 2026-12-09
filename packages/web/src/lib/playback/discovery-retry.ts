/** One scheduled retry for an empty, explicitly transient version listing.
 * Not a playback retry, polling loop, or provider blacklist. */
export function createEmptyDiscoveryRetry(delayMs = 10_000) {
  let used = false;
  return (retry: () => void): (() => void) | undefined => {
    if (used) return;
    const timer = setTimeout(() => {
      if (used) return;
      used = true;
      retry();
    }, delayMs);
    return () => clearTimeout(timer);
  };
}
