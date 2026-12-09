import type { AnalyticsErrorKind } from '../analytics/index.js';

/** Shorten reuse, not the lifetime of issued playback/session pointers. */
export const DISCOVERY_RETRY_SECONDS = 10;

/** Only observed transient provider failures qualify. An empty response, a
 * configured early exit, a parse failure or HTTP 4xx is not such evidence. */
export function hasRetryableDiscoveryFailure(
  dispositions: Iterable<{
    disposition: string;
    errorKind?: AnalyticsErrorKind;
  }>
): boolean {
  for (const result of dispositions) {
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

export function discoveryReuseSeconds(
  ttl: number,
  retryable?: boolean
): number {
  return retryable === true ? Math.min(ttl, DISCOVERY_RETRY_SECONDS) : ttl;
}
