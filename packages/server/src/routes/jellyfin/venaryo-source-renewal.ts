import { createHash } from 'node:crypto';
import type { MediaSourceRecord } from '@aiostreams/core';
import { canUseResolvedPublicHttpSource } from '@aiostreams/core';
import {
  publicVenaryoSource,
  VENARYO_PUBLIC_CREDENTIAL_SCOPE,
} from './venaryo-native-policy.js';

/** Only a previously offered plain, finite direct representation. The caller
 * never supplies an addon ID, a URL, or provider credentials. */
export function renewalUrl(
  source: MediaSourceRecord,
  origin: string,
  viewer: string
): URL | undefined {
  if (
    !source.renewalAddonInstanceId ||
    source.needs ||
    Object.keys(source.requestHeaders ?? {}).length
  )
    return;
  const value = publicVenaryoSource(source, true);
  if (
    !value ||
    !canUseResolvedPublicHttpSource(
      {
        url: value,
        principalScope: viewer,
        credentialScope: VENARYO_PUBLIC_CREDENTIAL_SCOPE,
      },
      origin
    )
  )
    return;
  const url = new URL(value);
  if (url.protocol !== 'https:') return;
  const playlist =
    source.container === 'm3u8' ||
    /\.m3u8?$/i.test(decodeURIComponent(url.pathname));
  if (playlist) {
    // An arbitrary changing playlist is not a file identity. Only accept an
    // explicitly versioned S3 object signed for this exact locator. This
    // refreshes a descriptor, not its segments or access permissions.
    const version = url.searchParams.getAll('versionId');
    return version.length === 1 &&
      version[0] &&
      version[0] !== 'null' &&
      s3Resource(url)
      ? url
      : undefined;
  }
  return s3Resource(url) || declaredFile(source) ? url : undefined;
}

const signatureFields = new Set([
  'X-Amz-Algorithm',
  'X-Amz-Credential',
  'X-Amz-Date',
  'X-Amz-Expires',
  'X-Amz-SignedHeaders',
  'X-Amz-Signature',
  'X-Amz-Security-Token',
]);

/** Recognize the documented S3 query-signature fields, not arbitrary tokens.
 * This is a resource-identity comparison, never a URL rewrite or signing API. */
function isS3(url: URL): boolean {
  return /(?:^|\.)s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(url.hostname);
}
function declaredFile(source: MediaSourceRecord): boolean {
  return (
    !!source.filename &&
    typeof source.videoHash === 'string' &&
    /^[0-9a-f]{16}$/i.test(source.videoHash) &&
    Number.isSafeInteger(source.size) &&
    source.size! > 0
  );
}
function s3Resource(url: URL): string | undefined {
  if (!isS3(url)) return;
  const p = url.searchParams;
  for (const key of signatureFields) if (p.getAll(key).length > 1) return;
  if (
    p.get('X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256' ||
    p.get('X-Amz-SignedHeaders') !== 'host' ||
    !/^[0-9a-f]{64}$/i.test(p.get('X-Amz-Signature') ?? '') ||
    !/^\d{8}T\d{6}Z$/.test(p.get('X-Amz-Date') ?? '') ||
    !/^[^/]+\/\d{8}\/[a-z0-9-]+\/s3\/aws4_request$/.test(
      p.get('X-Amz-Credential') ?? ''
    ) ||
    !/^\d{1,6}$/.test(p.get('X-Amz-Expires') ?? '') ||
    Number(p.get('X-Amz-Expires')) < 1 ||
    Number(p.get('X-Amz-Expires')) > 604800
  )
    return;
  return JSON.stringify([
    url.origin,
    url.pathname,
    [...p].filter(([key]) => !signatureFields.has(key)),
  ]);
}

export function renewedSource(
  prior: MediaSourceRecord,
  candidates: readonly MediaSourceRecord[],
  origin: string,
  viewer: string
): MediaSourceRecord | undefined {
  const before = renewalUrl(prior, origin, viewer);
  if (!before) return;
  const matches = candidates.filter((candidate) => {
    if (
      candidate.renewalAddonInstanceId !== prior.renewalAddonInstanceId ||
      candidate.container !== prior.container ||
      candidate.filename !== prior.filename ||
      candidate.size !== prior.size ||
      candidate.videoHash !== prior.videoHash ||
      JSON.stringify(
        candidate.subtitles.filter((t) => t.source === 'stream')
      ) !== JSON.stringify(prior.subtitles.filter((t) => t.source === 'stream'))
    )
      return false;
    const after = renewalUrl(candidate, origin, viewer);
    if (!after || before.origin !== after.origin) return false;
    if (before.href === after.href) return true;
    const resource = s3Resource(before);
    if (isS3(before)) return !!resource && resource === s3Resource(after);
    // The provider must explicitly identify the same file; a filename or a
    // similarly shaped URL alone is insufficient. Keep the origin and path.
    return declaredFile(prior) && before.pathname === after.pathname;
  });
  if (matches.length !== 1 || matches[0].url === prior.url) return;
  // Existing tracks, identifiers, session pointers and user preferences remain
  // intact. The fresh descriptor is returned only to this direct browser retry.
  return { ...prior, url: matches[0].url };
}

export function createRenewalBudget(now = Date.now) {
  const attempts = new Map<string, number>();
  let active = 0;
  return async <T>(
    identity: readonly string[],
    work: () => Promise<T>
  ): Promise<T | undefined> => {
    const time = now();
    for (const [key, until] of attempts)
      if (until <= time) attempts.delete(key);
    const key = createHash('sha256')
      .update(JSON.stringify(identity))
      .digest('hex');
    if (active >= 2 || attempts.size >= 256 || attempts.has(key)) return;
    attempts.set(key, Infinity);
    active++;
    try {
      return await work();
    } finally {
      active--;
      attempts.set(key, now() + 30_000);
    }
  };
}
