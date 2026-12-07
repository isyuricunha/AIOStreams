/** Jellyfin uses 10,000 100 ns ticks per millisecond. */
export function declaredVodDurationMs(
  ticks: number | null | undefined
): number {
  return typeof ticks === 'number' && Number.isSafeInteger(ticks) && ticks > 0
    ? ticks / 10_000
    : 0;
}
