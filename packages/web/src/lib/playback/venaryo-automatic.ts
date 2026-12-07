/** An in-memory action marker; never part of the playback address or history. */
export interface VenaryoAutomaticIntent {
  readonly itemId: string;
  readonly viewer: object;
  readonly expiresAt: number;
}

let pending: VenaryoAutomaticIntent | undefined;
export interface VenaryoNativeContinuation {
  readonly itemId: string;
  readonly sourceId: string;
  readonly startMs: number;
  readonly viewer: object;
}
let continuing:
  (VenaryoNativeContinuation & { readonly expiresAt: number }) | undefined;
const HANDOFF_MS = 2_000;

export function stageVenaryoAutomaticIntent(itemId: string, viewer: object) {
  continuing = undefined;
  pending = { itemId, viewer, expiresAt: performance.now() + HANDOFF_MS };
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

/** Carry only an internal same-source retry into its keyed native player. */
export function stageVenaryoNativeContinuation(
  next: VenaryoNativeContinuation
) {
  pending = undefined;
  continuing = {
    ...next,
    startMs: Math.round(next.startMs),
    expiresAt: performance.now() + HANDOFF_MS,
  };
}

export function takeVenaryoNativeContinuation({
  itemId,
  sourceId,
  startMs,
  playlist,
}: {
  itemId?: string;
  sourceId?: string;
  startMs?: number;
  playlist?: string;
}): VenaryoNativeContinuation | undefined {
  const next = continuing;
  continuing = undefined;
  return next &&
    next.expiresAt > performance.now() &&
    !playlist &&
    next.itemId === itemId &&
    next.sourceId === sourceId &&
    next.startMs === startMs
    ? next
    : undefined;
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
