/** An in-memory action marker; never part of the playback address or history. */
export interface VenaryoAutomaticIntent {
  readonly itemId: string;
  readonly viewer: object;
  readonly prepareMediated: boolean;
  readonly expiresAt: number;
  readonly startupUntil?: number;
  readonly alternate?: {
    readonly sourceId: string;
    readonly startMs: number;
    readonly attempted: readonly string[];
  };
}

let pending: VenaryoAutomaticIntent | undefined;
const HANDOFF_MS = 2_000;
const STARTUP_BUDGET_MS = 90_000;
const MAX_STARTUP_ALTERNATES = 2;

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
    startupUntil: performance.now() + STARTUP_BUDGET_MS,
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
    matchesAutomaticStartup(previous, sourceId, startMs) &&
    !playlist
    ? previous
    : undefined;
}

/** Named alternates retain the in-memory action only through an exact handoff. */
export function matchesAutomaticStartup(
  owner: VenaryoAutomaticIntent,
  sourceId?: string,
  startMs?: number
): boolean {
  return owner.alternate
    ? owner.alternate.sourceId === sourceId &&
        owner.alternate.startMs === startMs
    : !sourceId && startMs === 0;
}

export function stageVenaryoStartupAlternate(
  owner: VenaryoAutomaticIntent,
  failedId: string,
  nextId: string,
  startMs: number
): boolean {
  const attempted = owner.alternate?.attempted ?? [];
  const now = performance.now();
  if (
    owner.startupUntil === undefined ||
    now >= owner.startupUntil ||
    attempted.length >= MAX_STARTUP_ALTERNATES ||
    !failedId ||
    !nextId ||
    failedId === nextId ||
    attempted.includes(nextId) ||
    (owner.alternate && owner.alternate.sourceId !== failedId) ||
    !Number.isFinite(startMs) ||
    startMs < 0
  )
    return false;
  pending = {
    ...owner,
    prepareMediated: false,
    expiresAt: now + HANDOFF_MS,
    alternate: {
      sourceId: nextId,
      startMs: Math.round(startMs),
      attempted: [...attempted, failedId],
    },
  };
  return true;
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
