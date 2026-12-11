// Do not send browser error messages, media addresses or provider headers.
export interface StartupDiagnostic {
  reason:
    | 'native-network'
    | 'native-decode'
    | 'native-source-unusable'
    | 'native-unknown'
    | 'hls-network'
    | 'hls-media'
    | 'hls-other'
    | 'hls-lease-renewal-failed'
    | 'mediated-prepare-unavailable';
  httpStatus?: number;
}

export function nativeDiagnostic(code?: number): StartupDiagnostic | undefined {
  if (code === 1) return; // MEDIA_ERR_ABORTED is a cancellation.
  return {
    reason:
      code === 2
        ? 'native-network'
        : code === 3
          ? 'native-decode'
          : code === 4
            ? 'native-source-unusable'
            : 'native-unknown',
  };
}

export function hlsDiagnostic(type: string, code?: number): StartupDiagnostic {
  if (type === 'networkError')
    return {
      reason: 'hls-network',
      ...(typeof code === 'number' &&
        Number.isInteger(code) &&
        code >= 400 &&
        code <= 599 && { httpStatus: code }),
    };
  return { reason: type === 'mediaError' ? 'hls-media' : 'hls-other' };
}

// No automatic recovery is initiated by this clock. Genuine errors follow the usual engine path.
export function startupDeadline(onDelay: () => void, ms = 30_000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  const pause = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  return {
    arm() {
      if (!finished && timer === undefined)
        timer = setTimeout(() => {
          finished = true;
          timer = undefined;
          onDelay();
        }, ms);
    },
    pause,
    close() {
      finished = true;
      pause();
    },
  };
}

interface ReportScope {
  ItemId: string;
  MediaSourceId: string;
  PlaySessionId: string;
}
type Send = (
  path: string,
  body: object,
  signal: AbortSignal
) => Promise<{ AttemptId?: string } | undefined>;

export function beginStartupReport(
  send: Send,
  scope: ReportScope,
  offer: string
) {
  const post = async (path: string, fields: object) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      return await send(path, { ...scope, ...fields }, controller.signal);
    } catch {
      // Optional diagnostics do not alter playback or connectivity.
    } finally {
      clearTimeout(timer);
    }
  };
  const receipt = post('/Sessions/Playing/Attempt', { OfferId: offer }).then(
    (result) => result?.AttemptId
  );
  let tail = receipt.then(() => {});
  let warned = false,
    done = false;
  const observe = (
    event: 'delayed' | 'started' | 'closed' | 'failed' | 'fallback',
    diagnosis?: StartupDiagnostic
  ) => {
    if (done || (event === 'delayed' && warned)) return;
    if (event === 'delayed') warned = true;
    else done = true;
    tail = tail.then(async () => {
      const AttemptId = await receipt;
      if (!AttemptId) return;
      await post('/Sessions/Playing/Observation', {
        AttemptId,
        Event: event,
        ...(diagnosis && { Reason: diagnosis.reason }),
        ...(diagnosis?.httpStatus !== undefined && {
          HttpStatus: diagnosis.httpStatus,
        }),
      });
    });
  };
  return {
    delayed: () => observe('delayed'),
    started: () => observe('started'),
    closed: () => observe('closed'),
    failed: (diagnosis: StartupDiagnostic) => observe('failed', diagnosis),
    fallback: (diagnosis: StartupDiagnostic) => observe('fallback', diagnosis),
  };
}
export type BrowserStartupReport = ReturnType<typeof beginStartupReport>;
