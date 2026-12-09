/** An in-memory action marker; never part of the playback address or history. */
export interface VenaryoAutomaticIntent {
  readonly itemId: string;
  readonly viewer: object;
  readonly prepareMediated: boolean;
  readonly expiresAt: number;
}

let pending: VenaryoAutomaticIntent | undefined;
const HANDOFF_MS = 2_000;

export function stageVenaryoAutomaticIntent(
  itemId: string,
  viewer: object,
  prepareMediated = true
) {
  pending = {
    itemId,
    viewer,
    prepareMediated,
    expiresAt: performance.now() + HANDOFF_MS,
  };
}

export function takeVenaryoAutomaticIntent({
  itemId,
  sourceId,
  startMs,
  playlist,
}: {
  itemId?: string;
  sourceId?: string;
  startMs?: number;
  playlist?: string;
}): VenaryoAutomaticIntent | undefined {
  const previous = pending;
  pending = undefined;
  return previous?.itemId === itemId &&
    previous &&
    previous.expiresAt > performance.now() &&
    !sourceId &&
    startMs === 0 &&
    !playlist
    ? previous
    : undefined;
}

/**
 * An accepted lease can resume once in its existing player. The owner is the
 * actual Play action object, not a playback URL, elapsed time, or item tuple.
 */
export function makeVenaryoNativeRetry(
  owner: VenaryoAutomaticIntent,
  sourceId: string,
  currentOwner: () => VenaryoAutomaticIntent | undefined,
  retry: (
    id: string,
    startMs: number,
    paused: boolean,
    recovery?: import('./recovery-preferences.js').RecoveryPreferences
  ) => void
) {
  let used = false;
  return (
    startMs: number,
    paused = false,
    recovery?: import('./recovery-preferences.js').RecoveryPreferences
  ): boolean => {
    if (
      used ||
      currentOwner() !== owner ||
      !Number.isFinite(startMs) ||
      startMs < 0
    )
      return false;
    used = true;
    retry(sourceId, startMs, paused, recovery);
    return true;
  };
}

/** An in-page exact override is named playback even without a source in the URL. */
export function nativePlaybackLookup(sourceId: string, instead?: string) {
  const explicit = instead || sourceId || undefined;
  return { explicit, useRankedList: !explicit };
}

/** One ordered native transition on terminal startup failure, not a health observation. */
export function makeVenaryoStartupTransition(
  stillOwnsPlayback: () => boolean,
  nextVersion: () => Promise<string | undefined>,
  play: (id: string, startMs: number) => boolean
) {
  let exhausted = false;
  return async (startMs: number, signal: AbortSignal): Promise<boolean> => {
    if (
      exhausted ||
      signal.aborted ||
      !Number.isFinite(startMs) ||
      startMs < 0 ||
      !stillOwnsPlayback()
    )
      return false;
    exhausted = true;
    const next = await nextVersion().catch(() => undefined);
    return next && !signal.aborted && stillOwnsPlayback()
      ? play(next, startMs)
      : false;
  };
}
