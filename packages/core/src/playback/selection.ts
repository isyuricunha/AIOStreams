export interface PlaybackSelectionCandidate {
  /** Stable source identity, independent of signed URL, refreshes and probe timing. */
  readonly id: string;
  /** Fresh availability evidence scoped to this playback request. Stale or absent evidence is unknown. */
  readonly availability?: 'unknown' | 'unavailable' | 'usable';
  /** Compatibility with this client and its allowed playback methods. */
  readonly compatibility?: 'unknown' | 'compatible' | 'incompatible';
}

export interface PlaybackSelectionOptions {
  /** Total distinct attempts allowed for this playback, including the first. */
  readonly maxAttempts: number;
  /** The caller's request-local history, including attempts already in flight. */
  readonly attemptedSourceIds?: ReadonlySet<string>;
  /** A manually selected or otherwise explicitly named source; never substitute. */
  readonly requestedSourceId?: string;
}

/**
 * Plan a bounded list from candidates already eligible under transport, security,
 * and user filters. Input order is the user's existing ranking; this does not
 * infer preferences from probe completion time or modify shared source lists.
 */
export function planPlaybackAttempts<T extends PlaybackSelectionCandidate>(
  candidates: readonly T[],
  options: PlaybackSelectionOptions
): T[] {
  const { maxAttempts, attemptedSourceIds, requestedSourceId } = options;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) return [];
  const remaining = maxAttempts - (attemptedSourceIds?.size ?? 0);
  if (remaining < 1) return [];

  if (requestedSourceId !== undefined) {
    if (!requestedSourceId || attemptedSourceIds?.has(requestedSourceId))
      return [];
    // Automatic observations cannot override an explicit selection. The caller
    // still handles real playback failures on the requested source.
    const requested = candidates.find(({ id }) => id === requestedSourceId);
    return requested ? [requested] : [];
  }

  const seen = new Set<string>();
  const ranked: T[] = [];

  for (const candidate of candidates) {
    const { id, availability, compatibility } = candidate;
    if (!id || seen.has(id) || attemptedSourceIds?.has(id)) continue;
    // The first ranked occurrence owns this identity, regardless of status.
    seen.add(id);
    // A known failure is not an automatic retry. A fresh plan with expired
    // evidence changed back to unknown can consider this source again.
    if (availability === 'unavailable' || compatibility === 'incompatible') {
      continue;
    }
    // Inconclusive observations are not a reason to demote a preferred source.
    ranked.push(candidate);
    if (ranked.length === remaining) break;
  }

  return ranked;
}
