/* eslint-disable lingui/no-unlocalized-strings -- protocol and preference identifiers */
/** Named managed playback can omit optional SubRip tracks only when the
 * effective user/show preference explicitly disables subtitles. The pinned
 * server-side probe still decides whether the actual embedded tracks qualify. */
export function permitsOptionalSubtitleOmission(
  mode: string | undefined,
  tracks: readonly {
    Type?: string | null;
    IsExternal?: boolean | null;
    Codec?: string | null;
    IsDefault?: boolean | null;
    IsForced?: boolean | null;
  }[],
  defaultSubtitleIndex?: number | null
): boolean {
  return (
    mode === 'None' &&
    (defaultSubtitleIndex === undefined ||
      defaultSubtitleIndex === null ||
      defaultSubtitleIndex === -1) &&
    tracks.every(
      (track) =>
        track.Type !== 'Subtitle' ||
        track.IsExternal === true ||
        (track.Codec === 'subrip' &&
          track.IsDefault === false &&
          track.IsForced === false)
    )
  );
}
