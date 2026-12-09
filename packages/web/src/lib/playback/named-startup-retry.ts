import type { StartupDiagnostic } from './startup-diagnostic.js';

/** Error 4 is deliberately ambiguous; do not interpret it as codec proof.
 * Known access refusals, decoding failures and lease failures are not retried. */
export function canRetryNamedStartup(diagnostic?: StartupDiagnostic): boolean {
  return (
    diagnostic?.reason === 'native-source-unusable' ||
    diagnostic?.reason === 'native-network' ||
    (diagnostic?.reason === 'hls-network' &&
      (diagnostic.httpStatus === undefined ||
        diagnostic.httpStatus === 408 ||
        diagnostic.httpStatus >= 500))
  );
}

/** A running source may have lost its transport grant. Do not infer expiry
 * from the status or grant access: the server must return a new exact URL. */
export function canRenewRunningSource(diagnostic?: StartupDiagnostic): boolean {
  return (
    diagnostic?.reason === 'native-network' ||
    diagnostic?.reason === 'native-source-unusable' ||
    (diagnostic?.reason === 'hls-network' &&
      (diagnostic.httpStatus === undefined ||
        [403, 404, 408, 410].includes(diagnostic.httpStatus) ||
        diagnostic.httpStatus >= 500))
  );
}

/** A new renderer may be mounted, but the page grants at most one retry.
 * Never apply a late result to a different play action or silently change IDs. */
export function createNamedStartupRetry<T extends { Id?: string | null }>() {
  let used = false;
  return async (options: {
    sourceId: string;
    signal: AbortSignal;
    stillOwns: () => boolean;
    fetch: (signal: AbortSignal) => Promise<{
      MediaSources?: readonly T[] | null;
      PlaySessionId?: string | null;
      VenaryoSourceRenewed?: true;
    }>;
    requireRenewed?: boolean;
    accept: (source: T, session: string) => boolean;
  }): Promise<boolean> => {
    const { sourceId, signal, stillOwns, fetch, accept } = options;
    if (used || !sourceId || signal.aborted || !stillOwns()) return false;
    used = true;
    const answer = await fetch(signal).catch(() => undefined);
    if (
      !answer ||
      signal.aborted ||
      !stillOwns() ||
      !answer.PlaySessionId ||
      (options.requireRenewed && answer.VenaryoSourceRenewed !== true)
    )
      return false;
    const matches = answer.MediaSources?.filter((s) => s.Id === sourceId);
    return matches?.length === 1
      ? accept(matches[0], answer.PlaySessionId)
      : false;
  };
}
