import { createHmac, randomBytes, randomUUID } from 'node:crypto';

export type PlaybackMode = 'direct' | 'remux' | 'transcode' | 'unknown';
export type PlaybackReason =
  | 'direct-plan'
  | 'direct-request'
  | 'client-report-unverified'
  | 'mediated-source-unavailable'
  | 'mediated-no-plan'
  | 'mediated-prepare-error'
  | 'mediated-prepare-cancelled'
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
  offerTtlMs?: number;
  memoTtlMs: number;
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
    offerTtlMs = 5 * 60_000,
    memoTtlMs,
  }: PlaybackLogOptions
) {
  if (
    !Number.isSafeInteger(maxPlans) ||
    maxPlans < 1 ||
    !Number.isSafeInteger(offerTtlMs) ||
    offerTtlMs < 1 ||
    !Number.isSafeInteger(memoTtlMs) ||
    memoTtlMs < 1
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
  const sourceLabels = (source?: SourceRef) => ({
    source: source?.sourceId ? sourceLabel(source.sourceId) : null,
    ...(source?.addon && { addon: digest('addon', source.addon).slice(0, 16) }),
  });
  function makeAttempt(
    mode: PlaybackMode,
    reason: PlaybackReason,
    labels: ReturnType<typeof sourceLabels>
  ) {
    const base = {
      event: 'playback_attempt' as const,
      attemptId: id(),
      ...labels,
      mode,
      reason,
    };
    return {
      redirect() {
        emit({
          ...base,
          mode: 'direct',
          reason: reason === 'direct-plan' ? reason : 'direct-request',
          result: 'redirected',
        });
      },
      log(result: PlaybackResult, workerCode?: string) {
        emit({
          ...base,
          result,
          ...(workerCode && WORKER_CODES.has(workerCode) && { workerCode }),
        });
      },
      reportStart() {
        // A native memo and source ID can survive an in-browser HLS fallback.
        // Even a preceding direct redirect does not prove what played.
        emit({
          ...base,
          mode: 'unknown',
          reason: 'client-report-unverified',
          result: 'client-reported-start',
        });
      },
    };
  }
  function attempt(
    mode: PlaybackMode,
    reason: PlaybackReason,
    source?: SourceRef
  ) {
    return makeAttempt(mode, reason, sourceLabels(source)).log;
  }

  // Match a report only to an exact recent offer or redirect for this viewer.
  // Retain the opaque reference after Stop because the client may reuse a
  // cached PlaybackInfo without ever fetching its external URL here again.
  interface Plan {
    expiresAt: number;
    state: 'offered' | 'active' | 'stopped';
    reported: boolean;
    delivered: boolean;
    labels: ReturnType<typeof sourceLabels>;
    attempt: ReturnType<typeof makeAttempt>;
  }
  const plans = new Map<string, Plan>();
  function keep(k: string, entry: Plan) {
    // Only unconfirmed offers have a short deadline. Active delivery and stop
    // markers follow the memo's sliding validity on verified server activity.
    entry.expiresAt =
      now() +
      (entry.state === 'offered' ? Math.min(offerTtlMs, memoTtlMs) : memoTtlMs);
    plans.delete(k);
    plans.set(k, entry);
  }
  function add(
    k: string,
    labels: Plan['labels'],
    reason: 'direct-plan' | 'direct-request'
  ) {
    const current = now();
    plans.delete(k);
    for (const [stored, value] of plans) {
      if (value.expiresAt <= current) plans.delete(stored);
    }
    if (plans.size >= maxPlans) {
      // Prefer evicting an unconfirmed offer; otherwise evict the least
      // recently renewed entry. All three states share one hard entry cap.
      const first = plans.keys().next();
      if (!first.done) {
        let victim = first.value;
        for (const [stored, value] of plans) {
          if (value.state === 'offered') {
            victim = stored;
            break;
          }
        }
        plans.delete(victim);
      }
    }
    const entry: Plan = {
      expiresAt: current,
      state: reason === 'direct-plan' ? 'offered' : 'active',
      reported: false,
      delivered: false,
      labels,
      attempt: makeAttempt('direct', reason, labels),
    };
    keep(k, entry);
    return entry;
  }
  function lookup(k: string | undefined) {
    if (!k) return;
    const entry = plans.get(k);
    if (!entry) return;
    if (entry.expiresAt <= now()) {
      plans.delete(k);
      return;
    }
    return entry;
  }
  function plan(scope: PlanKey, source: SourceRef) {
    const k = planKey(scope);
    if (!k) return;
    const labels = sourceLabels(source);
    const previous = lookup(k);
    if (
      previous &&
      previous.state !== 'stopped' &&
      previous.labels.source === labels.source
    ) {
      if (previous.state === 'active') keep(k, previous);
      return;
    }
    add(k, labels, 'direct-plan').attempt.log('selected');
  }
  function reported(scope: PlanKey) {
    const k = planKey(scope);
    const entry = lookup(k);
    if (!k || !entry || (entry.state === 'active' && entry.reported)) return;
    if (entry.state === 'stopped') {
      // Replays through a cached direct URL are only known by the client report.
      // Give them a new attempt ID, without inventing selection or delivery.
      entry.attempt = makeAttempt(
        'unknown',
        'client-report-unverified',
        entry.labels
      );
      entry.delivered = false;
    }
    entry.state = 'active';
    entry.reported = true;
    keep(k, entry);
    entry.attempt.reportStart();
  }
  function progress(scope: PlanKey) {
    const k = planKey(scope);
    const entry = lookup(k);
    // Progress can renew an active binding, not create or reactivate one.
    if (k && entry?.state === 'active') keep(k, entry);
  }
  function stopped(scope: PlanKey) {
    const k = planKey(scope);
    const entry = lookup(k);
    if (!k || !entry || entry.state === 'stopped') return;
    entry.state = 'stopped';
    keep(k, entry);
  }
  function redirected(
    source: SourceRef,
    placeholder: boolean,
    scope?: PlanKey,
    range = false
  ) {
    const k = scope && !placeholder ? planKey(scope) : undefined;
    const matching = lookup(k);
    const labels = sourceLabels(source);
    const entry =
      matching?.labels.source === labels.source
        ? matching
        : k && !matching
          ? add(k, labels, 'direct-request')
          : undefined;
    if (k && entry) {
      if (entry.state === 'offered') entry.state = 'active';
      keep(k, entry);
      if (entry.state !== 'stopped' && !entry.delivered) {
        entry.delivered = true;
        // On a cached replay the first observed redirect is direct, even
        // though the preceding client report could not assert the transport.
        entry.attempt.redirect();
      }
      return;
    }
    // A byte range without a matched signed selection can be a seek or retry.
    if (!range)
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
  return { attempt, plan, reported, progress, stopped, redirected, worker };
}
