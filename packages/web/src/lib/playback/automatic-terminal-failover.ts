type Next = (positionMs: number, signal: AbortSignal) => Promise<boolean>;

interface Offer {
  readonly allowed: boolean;
  readonly positionMs: number;
  readonly next: Next | undefined;
  readonly onDecline: () => void;
}

/**
 * An exhausted renderer did not prove why the source failed. Only an already
 * authorized automatic playback action can offer another scoped candidate.
 */
export function createAutomaticTerminalFailover(deadlineMs = 10_000) {
  let attempted = false;
  let moved = false;
  let pending:
    | { controller: AbortController; timer: ReturnType<typeof setTimeout> }
    | undefined;

  return {
    offer({ allowed, positionMs, next, onDecline }: Offer): boolean {
      if (!allowed || !next || !Number.isFinite(positionMs) || positionMs < 0)
        return false;
      if (moved || pending) return true;
      if (attempted) return false;
      attempted = true;

      const controller = new AbortController();
      const finish = (accepted: boolean) => {
        if (pending?.controller !== controller) return;
        clearTimeout(pending.timer);
        pending = undefined;
        moved = accepted;
        if (!accepted) onDecline();
      };
      const timer = setTimeout(() => {
        controller.abort();
        finish(false);
      }, deadlineMs);
      pending = { controller, timer };

      void Promise.resolve()
        .then(() =>
          controller.signal.aborted
            ? false
            : next(positionMs, controller.signal)
        )
        .then(
          (accepted) => finish(accepted === true),
          () => finish(false)
        );
      return true;
    },
    cancel() {
      if (!pending) return;
      const { controller, timer } = pending;
      pending = undefined;
      clearTimeout(timer);
      controller.abort();
    },
  };
}
