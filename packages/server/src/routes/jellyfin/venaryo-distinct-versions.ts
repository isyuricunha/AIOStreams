import type { MediaSourceRecord } from '@aiostreams/core';

/** Canonicalize JSON object order, not URL syntax, headers, arrays or values. */
function exactJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(exactJson).join(',')}]`;
  return `{${Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${exactJson(v)}`)
    .join(',')}}`;
}

/** Only collapse exact equivalent direct HTTP records in an opted-in list.
 * Never rewrite signed URLs, infer equivalence from filename/quality, discard
 * mirrors, or invalidate memo IDs used by other clients or active sessions. */
export function distinctHttpVersions<T extends MediaSourceRecord>(
  versions: T[]
): T[] {
  const seen = new Set<string>();
  return versions.filter((record) => {
    if (
      record.notice ||
      record.live ||
      record.needs ||
      record.requiresResponseHeaders ||
      record.extension.type !== 'http' ||
      record.extension.proxied ||
      !/^https?:\/\//i.test(record.url)
    )
      return true;
    const { msid: _msid, extension, ...facts } = record;
    const { id: _id, index: _index, ...metadata } = extension;
    const key = exactJson({ ...facts, extension: metadata });
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
