/** An in-memory action marker; never part of the playback address or history. */
export interface VenaryoAutomaticIntent {
  readonly itemId: string;
  readonly viewer: object;
  readonly expiresAt: number;
}

let pending: VenaryoAutomaticIntent | undefined;
const HANDOFF_MS = 2_000;

export function stageVenaryoAutomaticIntent(itemId: string, viewer: object) {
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
