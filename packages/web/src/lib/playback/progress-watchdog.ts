export const PROGRESS_STALL_MS = 20_000;
const MAX_SAMPLE_GAP_MS = 3_500;
const MIN_ADVANCE_MS = 100;
const END_GUARD_MS = 1_000;

interface Sample {
  nowMs: number;
  positionMs: number;
  durationMs: number;
  eligible: boolean;
}

/** Measures an observed playback clock, not network traffic or a waiting event.
 * Long scheduling gaps, user actions and unknown timelines break observation. */
export function createProgressWatchdog() {
  let lastSample: number | undefined;
  let anchor = 0;
  let stationaryMs = 0;
  let reported = false;
  let recovered = false;
  const reset = () => {
    lastSample = undefined;
    stationaryMs = 0;
  };
  return {
    reset,
    sample({
      nowMs,
      positionMs,
      durationMs,
      eligible,
    }: Sample): 'stalled' | 'resumed' | undefined {
      if (recovered) return;
      if (
        !eligible ||
        !Number.isFinite(nowMs) ||
        !Number.isFinite(positionMs) ||
        !Number.isFinite(durationMs) ||
        positionMs < 0 ||
        durationMs - positionMs <= END_GUARD_MS
      ) {
        reset();
        return;
      }
      const elapsed = lastSample === undefined ? 0 : nowMs - lastSample;
      const advanced =
        lastSample !== undefined &&
        elapsed > 0 &&
        elapsed <= MAX_SAMPLE_GAP_MS &&
        positionMs - anchor >= MIN_ADVANCE_MS;
      if (reported && advanced) {
        recovered = true;
        return 'resumed';
      }
      const discontinuity =
        lastSample === undefined ||
        elapsed <= 0 ||
        elapsed > MAX_SAMPLE_GAP_MS ||
        positionMs < anchor ||
        positionMs - anchor >= MIN_ADVANCE_MS;
      lastSample = nowMs;
      if (discontinuity) {
        anchor = positionMs;
        stationaryMs = 0;
        return;
      }
      stationaryMs += elapsed;
      if (reported || stationaryMs < PROGRESS_STALL_MS) return;
      reported = true;
      return 'stalled';
    },
  };
}

/** Recheck user intent and media progress after any asynchronous access gate. */
export function shouldReopenStalledSource(
  observedMs: number,
  requestedMs: number,
  currentMs: number,
  paused: boolean
): boolean {
  return (
    !paused &&
    Number.isFinite(currentMs) &&
    currentMs >= 0 &&
    requestedMs === observedMs &&
    Math.abs(currentMs - observedMs) < 250
  );
}
