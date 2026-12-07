import { createHmac, randomBytes, randomUUID } from 'node:crypto';

export type PlaybackMode = 'direct' | 'remux' | 'transcode';
export type PlaybackReason =
  | 'direct-plan'
  | 'direct-request'
  | 'no-compatible-source'
  | 'placeholder'
  | 'direct-delivery-error'
  | 'device-compatible-remux'
  | 'automatic-remux'
  | 'software-audio'
  | 'software-video'
  | 'software-full';
export type PlaybackResult =
  | 'selected'
  | 'redirected'
  | 'unavailable'
  | 'attempted'
  | 'playlist-ready'
  | 'packaged'
  | 'failed'
  | 'cancelled'
  | 'client-reported-start';

export interface PlaybackLog {
  event: 'playback_attempt';
  attemptId: string;
  source: string | null;
  addon?: string;
  mode: PlaybackMode;
  reason: PlaybackReason;
  result: PlaybackResult;
  workerCode?: string;
}

interface SourceRef {
  sourceId: string;
  addon?: string;
}
interface PlanKey {
  owner: string;
  profile: string;
  viewer: string;
  itemId: string;
  session: string;
  sourceId: string;
}
interface HlsLifecycle {
  ready: Promise<unknown>;
  done: Promise<void>;
}
interface PlaybackLogOptions {
  key?: Buffer;
  now?: () => number;
  id?: () => string;
  maxPlans?: number;
  ttlMs?: number;
}
const WORKER_CODES = new Set([
  'invalid-options',
  'invalid-input',
  'unsupported-plan',
  'busy',
  'closed',
  'cancelled',
  'input-read',
  'input-cleanup-timeout',
  'input-limit',
  'output-invalid',
  'output-limit',
  'startup-timeout',
  'timeout',
  'backend-unavailable',
  'backend-failed',
  'storage-failed',
]);

/**
 * Log only fields selected here. Source/add-on identifiers are process-local
 * HMACs: even a private id or a credential as an add-on name cannot be emitted.
 */
export function createPlaybackLogs(
  sink: (record: PlaybackLog) => void,
  {
    key = randomBytes(32),
    now = Date.now,
    id = randomUUID,
    maxPlans = 512,
    ttlMs = 5 * 60_000,
  }: PlaybackLogOptions = {}
) {
  if (
    !Number.isSafeInteger(maxPlans) ||
    maxPlans < 1 ||
    !Number.isSafeInteger(ttlMs) ||
    ttlMs < 1
  )
    throw new RangeError('Invalid playback log cache limits');
  const digest = (kind: string, ...parts: string[]) =>
    createHmac('sha256', key)
      .update(JSON.stringify([kind, ...parts]))
      .digest('hex');
  const sourceLabel = (id: string) => digest('source', id).slice(0, 16);
  const planKey = (scope: PlanKey) =>
    // The incoming report can be fabricated. Match only a bounded, exact
    // server selection for this signed-in viewer, never log the supplied ids.
    // The owner profile has the native id "", unlike other profiles.
    scope.profile.length <= 1024 &&
    [
      scope.owner,
      scope.viewer,
      scope.itemId,
      scope.session,
      scope.sourceId,
    ].every((v) => v.length > 0 && v.length <= 1024)
      ? digest(
          'plan',
          scope.owner,
          scope.profile,
          scope.viewer,
          scope.itemId,
          scope.session,
          scope.sourceId
        )
      : undefined;
  const emit = (record: PlaybackLog) => {
    try {
      sink(record);
    } catch {
      // A broken diagnostics sink must not alter playback.
    }
  };
  function attempt(
    mode: PlaybackMode,
    reason: PlaybackReason,
    source?: SourceRef
  ) {
    const base = {
      event: 'playback_attempt' as const,
      attemptId: id(),
      source: source?.sourceId ? sourceLabel(source.sourceId) : null,
      ...(source?.addon && {
        addon: digest('addon', source.addon).slice(0, 16),
      }),
      mode,
      reason,
    };
    return (result: PlaybackResult, workerCode?: string) =>
      emit({
        ...base,
        result,
        ...(workerCode && WORKER_CODES.has(workerCode) && { workerCode }),
      });
  }

  // One first-play report per matching, server-issued selection, not proof that
  // the backing URL delivered or that a client rendered a frame.
  const plans = new Map<
    string,
    {
      expiresAt: number;
      reported: boolean;
      delivered: boolean;
      source: string;
      log: ReturnType<typeof attempt>;
    }
  >();
  function plan(scope: PlanKey, source: SourceRef) {
    const k = planKey(scope);
    if (!k) return;
    const current = now();
    const label = sourceLabel(source.sourceId);
    const previous = plans.get(k);
    if (previous && previous.expiresAt > current && previous.source === label)
      return;
    plans.delete(k);
    for (const [stored, value] of plans) {
      if (value.expiresAt <= current) plans.delete(stored);
    }
    if (plans.size >= maxPlans) {
      const first = plans.keys().next();
      if (!first.done) plans.delete(first.value);
    }
    const log = attempt('direct', 'direct-plan', source);
    plans.set(k, {
      expiresAt: current + ttlMs,
      reported: false,
      delivered: false,
      source: label,
      log,
    });
    log('selected');
  }
  function pending(scope: PlanKey) {
    const k = planKey(scope);
    if (!k) return;
    const entry = plans.get(k);
    if (!entry) return;
    if (entry.expiresAt <= now()) {
      plans.delete(k);
      return;
    }
    return entry;
  }
  function reported(scope: PlanKey) {
    const entry = pending(scope);
    if (!entry || entry.reported) return;
    entry.reported = true;
    entry.log('client-reported-start');
  }
  function redirected(
    source: SourceRef,
    placeholder: boolean,
    scope?: PlanKey
  ) {
    const matching = scope && !placeholder ? pending(scope) : undefined;
    if (matching?.source === sourceLabel(source.sourceId)) {
      if (!matching.delivered) {
        matching.delivered = true;
        matching.log('redirected');
      }
      return;
    }
    attempt(
      'direct',
      placeholder ? 'placeholder' : 'direct-request',
      source
    )('redirected');
  }
  function worker<T extends HlsLifecycle>(
    mode: 'remux' | 'transcode',
    reason: PlaybackReason,
    source: SourceRef,
    signal: AbortSignal,
    start: () => T
  ): T {
    const log = attempt(mode, reason, source);
    let ended = false;
    const failed = (error: unknown) => {
      if (ended) return;
      ended = true;
      const code =
        error instanceof Error && error.name === 'HlsWorkerError'
          ? (error as { code?: unknown }).code
          : undefined;
      const knownCode =
        typeof code === 'string' && WORKER_CODES.has(code) ? code : undefined;
      // The HTTP layer aborts its grant during cleanup even for backend errors
      // that first rejected ready. A known worker error remains a failure.
      log(
        knownCode === 'cancelled' || (!knownCode && signal.aborted)
          ? 'cancelled'
          : 'failed',
        knownCode
      );
    };
    log('attempted');
    try {
      const job = start();
      void job.ready.then(
        () => {
          if (!ended) log('playlist-ready');
        },
        () => {
          // done is authoritative about termination and drains the worker.
        }
      );
      void job.done.then(() => {
        if (ended) return;
        ended = true;
        log('packaged');
      }, failed);
      return job;
    } catch (error) {
      failed(error);
      throw error;
    }
  }
  return { attempt, plan, reported, redirected, worker };
}
