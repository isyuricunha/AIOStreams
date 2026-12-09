/** Browser counters are optional, implementation-specific observations. A zero
 * count is not proof that the upstream file has no audio, and a positive count
 * is not proof of audible output. Only request an exact server observation. */
export function decodedAudioEvidence(ready: boolean, value: unknown) {
  if (!ready) return { state: 'pending' } as const;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    return { state: 'unavailable' } as const;
  return {
    state: value === 0 ? 'not-observed' : 'observed',
    bytes: value,
  } as const;
}

interface AudioDecodeSample {
  eligible: boolean;
  nowMs: number;
  positionMs: number;
  durationMs: number;
  decodedBytes: unknown;
  frames: number;
}

/** Require sustained advancing video without a single decoded audio byte.
 * Absence of browser evidence never proves an incompatible audio track.
 * This watchdog makes at most one advisory request per original load. */
export function createAudioDecodeWatchdog() {
  let previous: AudioDecodeSample | undefined;
  let elapsed = 0;
  let offered = false;
  const reset = () => {
    previous = undefined;
    elapsed = 0;
  };
  return {
    reset,
    sample(next: AudioDecodeSample): boolean {
      if (offered) return false;
      if (
        !next.eligible ||
        next.decodedBytes !== 0 ||
        !Number.isFinite(next.nowMs) ||
        !Number.isFinite(next.positionMs) ||
        !Number.isFinite(next.durationMs) ||
        next.positionMs < 0 ||
        next.durationMs - next.positionMs < 15_000 ||
        !Number.isSafeInteger(next.frames) ||
        next.frames <= 0
      ) {
        reset();
        return false;
      }
      const last = previous;
      previous = next;
      if (!last) return false;
      const wall = next.nowMs - last.nowMs;
      const advance = next.positionMs - last.positionMs;
      if (
        wall <= 0 ||
        wall > 3500 ||
        advance < 100 ||
        advance > wall * 1.5 + 250 ||
        next.frames <= last.frames
      ) {
        elapsed = 0;
        return false;
      }
      elapsed += Math.min(wall, advance);
      if (elapsed < 6000) return false;
      offered = true;
      return true;
    },
  };
}

/** Recheck immediately before replacing the original renderer. */
export function canObserveMissingAudio(el: HTMLVideoElement): boolean {
  const audio = el as HTMLVideoElement & {
    audioTracks?: ArrayLike<{ enabled: boolean }>;
    webkitAudioDecodedByteCount?: number;
  };
  const tracks = audio.audioTracks;
  return (
    audio.webkitAudioDecodedByteCount === 0 &&
    el.readyState >= 3 &&
    el.videoWidth > 0 &&
    el.videoHeight > 0 &&
    !el.paused &&
    !el.seeking &&
    !el.ended &&
    !el.error &&
    !el.muted &&
    el.volume > 0 &&
    el.playbackRate === 1 &&
    Number.isFinite(el.duration) &&
    el.duration - el.currentTime >= 15 &&
    (!tracks ||
      tracks.length === 0 ||
      (tracks.length === 1 && tracks[0]?.enabled === true)) &&
    document.visibilityState === 'visible'
  );
}
