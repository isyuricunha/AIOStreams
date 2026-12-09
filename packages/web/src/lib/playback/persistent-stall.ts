import type { SourceInfo } from '../jellyfin/types.js';

/** Conservative alternate for an automatically selected, finite direct VOD.
 * Runtime and track metadata are hints, not proof of identical video bytes. */
export function persistentStallCandidate(
  ordered: readonly SourceInfo[],
  prior: SourceInfo,
  positionMs: number,
  durationMs: number
): SourceInfo | undefined {
  if (
    !prior.Id ||
    !Number.isFinite(positionMs) ||
    positionMs < 0 ||
    !Number.isFinite(durationMs) ||
    durationMs - positionMs <= 1000
  )
    return;
  const at = ordered.findIndex((source) => source.Id === prior.Id);
  if (at < 0 || ordered.filter((source) => source.Id === prior.Id).length !== 1)
    return;
  const direct = (source: SourceInfo) =>
    source.IsRemote === true &&
    source.SupportsDirectPlay === true &&
    !source.SupportsTranscoding &&
    !source.IsInfiniteStream &&
    !source.VenaryoRequiresMediation &&
    source.Type !== 'Placeholder' &&
    !source.aiostreams?.torrent &&
    !source.aiostreams?.ytId &&
    !Object.keys(source.RequiredHttpHeaders ?? {}).length &&
    /^https?:\/\//i.test(source.Path ?? '');
  const tracks = (source: SourceInfo) =>
    JSON.stringify(
      (source.MediaStreams ?? [])
        .filter((track) => track.Type === 'Audio' || track.Type === 'Subtitle')
        .map((track) => [
          track.Type,
          track.Language,
          track.Codec,
          track.Channels,
          track.IsDefault,
          track.IsForced,
          track.IsExternal,
          track.IsHearingImpaired,
          track.Title,
        ])
    );
  if (!direct(prior)) return;
  return ordered
    .slice(at + 1)
    .find(
      (source) =>
        !!source.Id &&
        source.Id !== prior.Id &&
        source.Path !== prior.Path &&
        ordered.filter((candidate) => candidate.Id === source.Id).length ===
          1 &&
        direct(source) &&
        typeof source.RunTimeTicks === 'number' &&
        Number.isFinite(source.RunTimeTicks) &&
        Math.abs(source.RunTimeTicks / 10_000 - durationMs) <= 2000 &&
        source.RunTimeTicks / 10_000 - positionMs > 1000 &&
        tracks(source) === tracks(prior)
    );
}

/** Recheck ownership after a shared lookup. Do not cancel other consumers of
 * the same query or apply its late result to another playback action. */
export async function scopedVersionLookup<T>(
  stillOwns: () => boolean,
  lookup: () => Promise<T | undefined>,
  accept: (result: T) => boolean,
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted || !stillOwns()) return false;
  const result = await lookup().catch(() => undefined);
  return result !== undefined && !signal?.aborted && stillOwns()
    ? accept(result)
    : false;
}
