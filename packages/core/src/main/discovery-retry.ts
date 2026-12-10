import type { AnalyticsErrorKind } from '../analytics/index.js';

/** Shorten reuse, not the lifetime of issued playback/session pointers. */
export const DISCOVERY_RETRY_SECONDS = 10;

/** Only observed transient provider failures qualify. An empty response, a
 * configured early exit, a parse failure or HTTP 4xx is not such evidence. */
export function hasRetryableDiscoveryFailure(
  dispositions: Iterable<{
    disposition: string;
    errorKind?: AnalyticsErrorKind;
    incomplete?: true;
  }>
): boolean {
  for (const result of dispositions) {
    if (result.disposition === 'merged' && result.incomplete === true)
      return true;
    if (
      result.disposition === 'error' &&
      (result.errorKind === 'timeout' ||
        result.errorKind === 'network' ||
        result.errorKind === 'http_5xx')
    )
      return true;
  }
  return false;
}

/** A manifest failure can prevent an addon from reaching the stream fetcher. */
export function hasRetryableManifestFailure(
  failures: Iterable<{
    addon: { resources?: readonly string[] } | object;
    manifestErrorKind?: AnalyticsErrorKind;
  }>
): boolean {
  for (const { addon, manifestErrorKind } of failures) {
    if (!manifestErrorKind) continue;
    if (
      'resources' in addon &&
      addon.resources?.length &&
      !addon.resources.includes('stream')
    )
      continue;
    if (
      hasRetryableDiscoveryFailure([
        { disposition: 'error', errorKind: manifestErrorKind },
      ])
    )
      return true;
  }
  return false;
}

/** Cache identity follows the actual eligible addon set, not just configuration. */
export function pipelineDiscoveryIdentity(
  userData: unknown,
  eligibleAddonIds: readonly string[],
  incompleteManifest: boolean
): string {
  return JSON.stringify([
    'discovery-v2',
    userData,
    eligibleAddonIds,
    incompleteManifest,
  ]);
}

export function discoveryReuseSeconds(
  ttl: number,
  retryable?: boolean
): number {
  return retryable === true ? Math.min(ttl, DISCOVERY_RETRY_SECONDS) : ttl;
}
