import type {
  Catalog,
  MetaPreview,
  UserData,
  WatchStateRow,
} from '@aiostreams/core';
import { isBrowsable, isLiveCatalog } from '@aiostreams/core';

export interface WarmTitle {
  type: string;
  id: string;
}
const titleTypes = new Set(['movie', 'series', 'anime']);
export const warmTitle = (item: WarmTitle): boolean =>
  titleTypes.has(item.type) &&
  item.id.length > 0 &&
  item.id.length <= 512 &&
  !item.id.startsWith('aiostreamserror');

export function uniqueTitles(items: readonly WarmTitle[]): WarmTitle[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (!warmTitle(item)) return false;
    const key = `${item.type}|${item.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Expand the enabled merged shelves to the same first-page source requests
 * used by ordinary browsing. Never modify merged pagination state. */
export function warmCatalogs(
  catalogs: readonly Catalog[],
  user: Pick<UserData, 'mergedCatalogs'>,
  find: (type: string, id: string) => Catalog | undefined
): Catalog[] {
  const out: Catalog[] = [];
  const seen = new Set<string>();
  const add = (c: Catalog) => {
    const key = `${c.type}|${c.id}`;
    if (
      seen.has(key) ||
      isLiveCatalog(c) ||
      !isBrowsable(c) ||
      !titleTypes.has(c.type)
    )
      return;
    seen.add(key);
    out.push(c);
  };
  for (const catalog of catalogs) {
    if (!isBrowsable(catalog) || isLiveCatalog(catalog)) continue;
    if (!catalog.id.startsWith('aiostreams.merged.')) {
      add(catalog);
      continue;
    }
    const merged = user.mergedCatalogs?.find(
      (m) => m.id === catalog.id && m.enabled !== false
    );
    for (const encoded of merged?.catalogIds ?? []) {
      const params = new URLSearchParams(encoded);
      const type = params.get('type'),
        id = params.get('id');
      if (!type || !id) continue;
      const source = find(type, id);
      if (source) add(source);
    }
  }
  return out;
}

/** First home shelves keep priority; the tail advances on every attempted page. */
export function catalogWindow(
  catalogs: readonly Catalog[],
  offset: number,
  limit: number
) {
  const priorityCount =
    catalogs.length <= limit ? 0 : Math.min(2, Math.max(0, limit - 1));
  const priority = catalogs.slice(0, priorityCount);
  const tail = catalogs.slice(priorityCount);
  const start = tail.length ? offset % tail.length : 0;
  const count = Math.min(tail.length, limit - priority.length);
  return {
    priority,
    rotating: Array.from(
      { length: count },
      (_, i) => tail[(start + i) % tail.length]
    ),
    start,
    tailLength: tail.length,
  };
}

function releaseTime(item: MetaPreview, now: number): number {
  const date =
    typeof item.released === 'string' ? item.released : item.releaseInfo;
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:$|T)/.test(date))
    return 0;
  const timestamp = Date.parse(date);
  return Number.isFinite(timestamp) &&
    timestamp <= now &&
    now - timestamp <= 60 * 86400_000
    ? timestamp
    : 0;
}

export function pageTitles(
  page: readonly MetaPreview[],
  limit: number,
  now = Date.now()
): WarmTitle[] {
  // Sort only a copy. The native catalog's ordering never changes.
  return uniqueTitles(
    [...page].sort((a, b) => releaseTime(b, now) - releaseTime(a, now))
  ).slice(0, limit);
}

export function roundRobinTitles(pages: readonly WarmTitle[][]): WarmTitle[] {
  const out: WarmTitle[] = [];
  const length = Math.max(0, ...pages.map((page) => page.length));
  for (let index = 0; index < length; index++)
    for (const page of pages) if (page[index]) out.push(page[index]);
  return uniqueTitles(out);
}

export function watchTitles(rows: readonly WatchStateRow[]): WarmTitle[] {
  return uniqueTitles(
    rows
      .filter((row) => !row.dropped)
      .map((row) => ({ type: row.mediaType, id: row.baseId }))
  );
}
