import type { StreamHealth } from '@aiostreams/core';

type Negative = Extract<StreamHealth, { verdict: 'unavailable' }>;

export interface AutomaticPreparationAuthority<Snapshot> {
  /** Proven by the native first-party HTTPS auth path, not a request field. */
  readonly viewerScope: string;
  /** Eligible operator grants for this principal, resolved on the server. */
  readonly origins: readonly {
    readonly origin: string;
    readonly credentialScope: string;
  }[];
  readonly resolvedPublic?: true;
  readonly revision: string;
  readonly snapshot: Snapshot;
}

export type AutomaticPreparationCandidate<Source> =
  | { readonly id: string; readonly delivery: 'native' }
  | {
      readonly id: string;
      readonly delivery: 'mediated';
      /** Exact representation from one server-owned, authenticated resolution. */
      readonly source: Source;
    };

type Mediated<Source> = Extract<
  AutomaticPreparationCandidate<Source>,
  { delivery: 'mediated' }
>;

type Intent =
  | { readonly mode: 'native' | 'named' | 'listing' }
  | { readonly mode: 'automatic-mediated'; readonly itemId: string };

interface Lease<Prepared> {
  /** Native prepare/worker input already tied to the opened reader, never serialized. */
  readonly prepared: Prepared;
  release(): Promise<void>;
}

type Observation<Source, Prepared> =
  | { readonly kind: 'unknown' }
  | {
      readonly kind: 'unavailable';
      readonly exact: Mediated<Source>;
      readonly health: Negative;
      /** Monotonic deadline for the observation, not an externally supplied timestamp. */
      readonly expiresAt: number;
    }
  | {
      readonly kind: 'prepared';
      readonly exact: Mediated<Source>;
      readonly lease: Lease<Prepared>;
    };

/** Supply the existing core preparePlaybackAttempts, not a second race. */
type PrepareRanked = <T extends { readonly id: string }>(
  candidates: readonly T[],
  options: {
    readonly maxAttempts: number;
    readonly parallel: number;
    readonly budgetMs: number;
    readonly signal: AbortSignal;
    probe(candidate: T, signal: AbortSignal): Promise<StreamHealth | undefined>;
  }
) => Promise<{
  readonly candidates: readonly T[];
  readonly reason: 'settled' | 'deadline' | 'cancelled';
}>;

interface Dependencies<Snapshot, Source, Prepared> {
  /** Resolve once under authority without publishing native playback memo data. */
  resolve(
    authority: AutomaticPreparationAuthority<Snapshot>,
    itemId: string,
    signal: AbortSignal
  ): Promise<readonly AutomaticPreparationCandidate<Source>[]>;
  /**
   * One authorized open of this exact candidate. Where supported attach proven
   * metadata and plan to that same reader; never probe then reopen. Unknown,
   * unsupported, ineligible and transport ambiguity are not unavailability.
   */
  open(
    authority: AutomaticPreparationAuthority<Snapshot>,
    candidate: Mediated<Source>,
    signal: AbortSignal
  ): Promise<Observation<Source, Prepared>>;
  isCurrent(
    authority: AutomaticPreparationAuthority<Snapshot>,
    signal: AbortSignal
  ): Promise<boolean>;
  prepareRanked: PrepareRanked;
}

interface Limits {
  readonly maxAttempts: number;
  readonly parallel: number;
  readonly budgetMs: number;
  readonly cleanupMs: number;
}

export interface SelectedAutomaticPreparation<
  Prepared,
> extends Lease<Prepared> {
  readonly itemId: string;
  readonly sourceId: string;
}

const idPattern = /^[0-9a-f]{32}$/;
const MAX_NEGATIVE_TTL_MS = 60_000;

function limited(value: number, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function boundedCleanup(releases: Promise<boolean>[], timeoutMs: number) {
  if (!releases.length) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    void Promise.all(releases).then((outcomes) => {
      clearTimeout(timer);
      resolve(outcomes.every(Boolean));
    });
  });
}

/**
 * Request-local server orchestration only. Do not pass it an ordinary/direct
 * browser request or use it as a preflight endpoint before named Prepare.
 * A result transfers a single already opened lease to the worker/session;
 * undefined preserves native playback with its unchanged candidate list.
 */
export async function prepareAutomaticVenaryo<Snapshot, Source, Prepared>(
  intent: Intent,
  authority: AutomaticPreparationAuthority<Snapshot> | undefined,
  deps: Dependencies<Snapshot, Source, Prepared>,
  limits: Limits,
  signal: AbortSignal
): Promise<SelectedAutomaticPreparation<Prepared> | undefined> {
  if (
    intent.mode !== 'automatic-mediated' ||
    !authority?.viewerScope ||
    (!authority.resolvedPublic && !authority.origins.length) ||
    !authority.revision ||
    !idPattern.test(intent.itemId) ||
    signal.aborted
  ) {
    return undefined;
  }
  if (
    !limited(limits.maxAttempts, 1, 8) ||
    !limited(limits.parallel, 1, 4) ||
    !limited(limits.budgetMs, 1, 10_000) ||
    !limited(limits.cleanupMs, 1, 1_000)
  ) {
    throw new RangeError('Invalid Venaryo automatic playback limits');
  }

  const { itemId } = intent;
  const proof = authority;
  const ready = new Map<
    Mediated<Source>,
    { readonly lease: Lease<Prepared>; retire(): Promise<boolean> }
  >();
  const releases: Promise<boolean>[] = [];
  const pending = new Set<Promise<boolean>>();
  const unavailable = new Map<Mediated<Source>, number>();
  const boundedPrefix: Mediated<Source>[] = [];
  let accepting = true;
  let incompleteCleanup = false;

  function probe(
    candidate: Mediated<Source>,
    rankSignal: AbortSignal
  ): Promise<StreamHealth | undefined> {
    const task = openCandidate(candidate, rankSignal);
    const settled = task.then(
      () => !incompleteCleanup,
      () => !incompleteCleanup
    );
    pending.add(settled);
    void settled.then(() => pending.delete(settled));
    return task;
  }

  async function openCandidate(
    candidate: Mediated<Source>,
    rankSignal: AbortSignal
  ): Promise<StreamHealth | undefined> {
    if (!accepting || signal.aborted || rankSignal.aborted) return undefined;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    rankSignal.addEventListener('abort', cancel, { once: true });
    const lifetime = AbortSignal.any([signal, controller.signal]);
    let retained = false;
    try {
      const observation = await deps.open(proof, candidate, lifetime);
      if (observation.kind === 'prepared') {
        const { lease } = observation;
        let closing: Promise<boolean> | undefined;
        const retire = () => {
          if (closing) return closing;
          closing = Promise.resolve()
            .then(() => lease.release())
            .then(
              () => true,
              () => false
            );
          cancel();
          return closing;
        };
        if (
          !accepting ||
          lifetime.aborted ||
          rankSignal.aborted ||
          observation.exact !== candidate
        ) {
          if (!(await retire())) incompleteCleanup = true;
        } else {
          ready.set(candidate, { lease, retire });
          retained = true;
        }
        // Prepared or unknown preserves this candidate's position. The rank
        // helper only needs to know about proven unavailability.
        return undefined;
      }
      if (
        accepting &&
        !lifetime.aborted &&
        !rankSignal.aborted &&
        observation.kind === 'unavailable' &&
        observation.exact === candidate
      ) {
        const remainingMs = observation.expiresAt - performance.now();
        if (remainingMs > 0 && remainingMs <= MAX_NEGATIVE_TTL_MS) {
          unavailable.set(candidate, observation.expiresAt);
          return observation.health;
        }
      }
      return undefined;
    } finally {
      rankSignal.removeEventListener('abort', cancel);
      if (!retained) cancel();
    }
  }

  let first: Mediated<Source> | undefined;
  try {
    const ranked = await deps.resolve(proof, itemId, signal);
    if (signal.aborted || !ranked.length) return undefined;

    // A native/unknown delivery is itself a preferred candidate, not a cue
    // to open lower-ranked managed sources. Never probe across that boundary.
    const seen = new Set<string>();
    for (const candidate of ranked) {
      if (
        candidate.delivery !== 'mediated' ||
        !idPattern.test(candidate.id) ||
        candidate.id === itemId
      )
        break;
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      boundedPrefix.push(candidate);
      if (boundedPrefix.length === limits.maxAttempts) break;
    }
    if (!boundedPrefix.length) return undefined;

    const plan = await deps.prepareRanked(boundedPrefix, {
      maxAttempts: limits.maxAttempts,
      parallel: limits.parallel,
      budgetMs: limits.budgetMs,
      signal,
      probe,
    });
    if (plan.reason === 'settled' && !signal.aborted)
      first = plan.candidates[0];
  } catch {
    // Source or route unavailability is optional. Do not expose internal errors.
  } finally {
    accepting = false;
  }

  const winner = first && ready.get(first);
  for (const [candidate, lease] of ready)
    if (candidate !== first) releases.push(lease.retire());

  const cleanup = [...releases, ...pending];
  if (!first || !winner) {
    await boundedCleanup(cleanup, limits.cleanupMs);
    return undefined;
  }
  try {
    if (
      (await boundedCleanup(cleanup, limits.cleanupMs)) &&
      !incompleteCleanup &&
      !signal.aborted &&
      (await deps.isCurrent(proof, signal)) &&
      !signal.aborted &&
      boundedPrefix
        .slice(0, boundedPrefix.indexOf(first))
        .every(
          (candidate) => (unavailable.get(candidate) ?? 0) > performance.now()
        )
    ) {
      const cancel = () => void winner.retire();
      signal.addEventListener('abort', cancel, { once: true });
      return {
        itemId,
        sourceId: first.id,
        prepared: winner.lease.prepared,
        async release() {
          signal.removeEventListener('abort', cancel);
          if (!(await winner.retire()))
            throw new Error(
              'Venaryo automatic playback cleanup did not finish'
            );
        },
      };
    }
  } catch {
    // Unverified authorization does not hand off a lease.
  }
  await boundedCleanup([winner.retire()], limits.cleanupMs);
  return undefined;
}
