function observedDurationMs(ms: number | undefined): number | undefined {
  return ms !== undefined && Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/** Jellyfin uses 10,000 100 ns ticks per millisecond. */
export function declaredVodDurationMs(ticks: number | null | undefined): number {
  return typeof ticks === 'number' && Number.isSafeInteger(ticks) && ticks > 0
    ? ticks / 10_000
    : 0;
}

/** An EVENT playlist may report Infinity while the known VOD is still packaging. */
export function vodDurationMs(
  browserDuration: number | undefined,
  lastKnownDuration: number,
  declaredTicks: number | null | undefined
): number {
  return (
    observedDurationMs(browserDuration) ??
    observedDurationMs(lastKnownDuration) ??
    declaredVodDurationMs(declaredTicks)
  );
}
