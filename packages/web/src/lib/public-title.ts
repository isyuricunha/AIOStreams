/** A public share URL contains a canonical public IMDb identity only. */
export function publicTitleUrl(
  origin: string | null | undefined,
  item: {
    Type?: string | null;
    ProviderIds?: Record<string, string | null> | null;
  }
): string | undefined {
  const kind =
    item.Type === 'Movie'
      ? 'movie'
      : item.Type === 'Series'
        ? 'series'
        : undefined;
  const id = item.ProviderIds?.Imdb;
  if (!kind || !id || !/^tt(?:[0-9]{7}|[1-9][0-9]{7,9})$/.test(id) || !origin)
    return;
  try {
    const url = new URL(origin);
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    )
      return;
    return url.origin + '/title/' + kind + '/' + id;
  } catch {
    return;
  }
}

/** Accept only a canonical packed IMDb movie/series ID, never a redirect,
 * account identifier, arbitrary path, or play command. */
export function sharedTitleTarget(search: string): string | undefined {
  const values = new URLSearchParams(search).getAll('venaryoTitle');
  if (values.length !== 1) return;
  const id = values[0];
  return /^a1(?:1101|2102)[0-9a-f]{12}ffff(?:ffff)000000$/.test(id)
    ? id
    : undefined;
}
