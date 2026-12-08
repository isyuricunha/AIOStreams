import type { StreamHealth } from '@aiostreams/core';
import { describe, expect, it, vi } from 'vitest';
import {
  prepareAutomaticVenaryo,
  type AutomaticPreparationCandidate,
  type AutomaticPreparationAuthority,
} from './venaryo-automatic-prepare.js';

// Use the same bounded rank/probe pipeline as the server core. The fixture
// supplies observations and leases instead of reaching any real URL.
const { preparePlaybackAttempts } = await import(
  new URL(
    '../../../../core/dist/playback/selection-executor.js',
    import.meta.url
  ).href
);

const itemId = 'a1'.repeat(16);
const authority = {
  viewerScope: 'fixture-viewer',
  origins: [
    { origin: 'https://media.example.test', credentialScope: 'public-direct' },
  ],
  revision: 'fixture-revision',
  snapshot: Object.freeze({ fixture: 'only this resolved config' }),
};
const automatic = { mode: 'automatic-mediated', itemId } as const;
const limits = {
  maxAttempts: 3,
  parallel: 2,
  budgetMs: 250,
  cleanupMs: 25,
};
const media = (part: string, generation = 1) => ({
  id: part.repeat(16),
  delivery: 'mediated' as const,
  source: Object.freeze({ generation }),
});
const bad = media('b1');
const playable = media('b2');
const alternate = media('b3');
const native = { delivery: 'native', id: 'c1'.repeat(16) } as const;
type Candidate = typeof bad;
type Observed = Extract<
  AutomaticPreparationCandidate<Candidate['source']>,
  { delivery: 'mediated' }
>;
type FixtureAuthority = AutomaticPreparationAuthority<
  typeof authority.snapshot
>;
const unknown = { kind: 'unknown' } as const;
const health = {
  verdict: 'unavailable',
  reason: 'missing',
  range: 'unknown',
  observedAt: Date.now(),
  latencyMs: 2,
} satisfies StreamHealth;
const blocked = (source: Observed, until = performance.now() + 1200) => ({
  kind: 'unavailable' as const,
  exact: source,
  health,
  expiresAt: until,
});
function prepared(source: Observed) {
  return {
    kind: 'prepared' as const,
    exact: source,
    lease: {
      prepared: source.id,
      release: vi.fn(async () => {}),
    },
  };
}
type FixtureOutcome =
  typeof unknown | ReturnType<typeof blocked> | ReturnType<typeof prepared>;
function fixture(
  inventory: readonly AutomaticPreparationCandidate<Candidate['source']>[] = [
    bad,
    playable,
    alternate,
  ],
  open: (
    source: Observed,
    signal: AbortSignal
  ) => Promise<FixtureOutcome> = async (source) =>
    source.id === bad.id ? blocked(source) : prepared(source)
) {
  return {
    resolve: vi.fn(
      async (current: FixtureAuthority, item: string, _signal: AbortSignal) => {
        expect(current).toBe(authority);
        expect(item).toBe(itemId);
        return inventory;
      }
    ),
    open: vi.fn(
      async (
        current: FixtureAuthority,
        source: Observed,
        signal: AbortSignal
      ) => {
        expect(current).toBe(authority);
        return open(source, signal);
      }
    ),
    isCurrent: vi.fn(async () => true),
    prepareRanked: preparePlaybackAttempts,
  };
}
const signal = () => new AbortController().signal;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('Venaryo automatic mediated preparation', () => {
  it('does no authorized lookup or media work for named native or listing calls, or missing auth', async () => {
    const deps = fixture();
    for (const mode of ['named', 'native', 'listing'] as const)
      expect(
        await prepareAutomaticVenaryo(
          { mode },
          authority,
          deps,
          limits,
          signal()
        )
      ).toBeUndefined();
    for (const proof of [undefined, { ...authority, origins: [] }])
      expect(
        await prepareAutomaticVenaryo(automatic, proof, deps, limits, signal())
      ).toBeUndefined();
    expect(
      await prepareAutomaticVenaryo(
        automatic,
        authority,
        deps,
        limits,
        AbortSignal.abort()
      )
    ).toBeUndefined();
    expect(deps.resolve).not.toHaveBeenCalled();
    expect(deps.open).not.toHaveBeenCalled();
  });

  it('resolves once, skips a fresh exact failure and transfers the original winner lease only once', async () => {
    const winner = prepared(playable);
    const deps = fixture([bad, playable], async (source) =>
      source === bad ? blocked(bad) : winner
    );
    const result = await prepareAutomaticVenaryo(
      automatic,
      authority,
      deps,
      limits,
      signal()
    );
    expect(deps.resolve).toHaveBeenCalledOnce();
    expect(deps.open.mock.calls.map(([, candidate]) => candidate)).toEqual([
      bad,
      playable,
    ]);
    expect(result).toMatchObject({
      itemId,
      sourceId: playable.id,
      prepared: winner.lease.prepared,
    });
    expect(winner.lease.release).not.toHaveBeenCalled();
    await result!.release();
    await result!.release();
    expect(winner.lease.release).toHaveBeenCalledOnce();
  });

  it('does not probe below a higher native delivery or automatically turn it into an HLS candidate', async () => {
    const first = fixture([native, bad, playable]);
    expect(
      await prepareAutomaticVenaryo(
        automatic,
        authority,
        first,
        limits,
        signal()
      )
    ).toBeUndefined();
    expect(first.open).not.toHaveBeenCalled();
    const middle = fixture([bad, native, playable]);
    expect(
      await prepareAutomaticVenaryo(
        automatic,
        authority,
        middle,
        limits,
        signal()
      )
    ).toBeUndefined();
    expect(middle.open.mock.calls.map(([, candidate]) => candidate)).toEqual([
      bad,
    ]);
  });

  it('gives the preferred unknown priority over a ready lower rank and retires the unused lease', async () => {
    const preferredProbe = Promise.withResolvers<typeof unknown>();
    const runnerUp = prepared(playable);
    const deps = fixture([bad, playable, alternate], async (source) =>
      source === bad ? preferredProbe.promise : runnerUp
    );
    const result = prepareAutomaticVenaryo(
      automatic,
      authority,
      deps,
      limits,
      signal()
    );
    await tick();
    preferredProbe.resolve(unknown);
    expect(await result).toBeUndefined();
    expect(deps.open.mock.calls.map(([, candidate]) => candidate)).toEqual([
      bad,
      playable,
    ]);
    expect(runnerUp.lease.release).toHaveBeenCalledOnce();
  });

  it('does not inherit an unavailable observation from another representation of the same stable ID', async () => {
    const refreshed = media('b1', 2);
    const runnerUp = prepared(playable);
    const deps = fixture([refreshed, playable], async (source) =>
      source === refreshed ? blocked(bad) : runnerUp
    );
    expect(
      await prepareAutomaticVenaryo(
        automatic,
        authority,
        deps,
        limits,
        signal()
      )
    ).toBeUndefined();
    expect(runnerUp.lease.release).toHaveBeenCalledOnce();
  });

  it('never opens duplicate stable IDs and retires a candidate that returned the wrong prepared lease', async () => {
    const duplicate = media('b1', 2);
    const misrouted = prepared(alternate);
    const deps = fixture([bad, duplicate, playable], async (source) =>
      source === bad ? blocked(bad) : misrouted
    );
    expect(
      await prepareAutomaticVenaryo(
        automatic,
        authority,
        deps,
        limits,
        signal()
      )
    ).toBeUndefined();
    expect(deps.open.mock.calls.map(([, candidate]) => candidate)).toEqual([
      bad,
      playable,
    ]);
    expect(misrouted.lease.release).toHaveBeenCalledOnce();
  });

  it('rechecks authority and refuses an authorization revision changed during selection', async () => {
    const winner = prepared(playable);
    const deps = fixture([playable], async () => winner);
    deps.isCurrent.mockResolvedValue(false);
    expect(
      await prepareAutomaticVenaryo(
        automatic,
        authority,
        deps,
        limits,
        signal()
      )
    ).toBeUndefined();
    expect(deps.isCurrent).toHaveBeenCalledOnce();
    expect(winner.lease.release).toHaveBeenCalledOnce();
  });

  it('closes a late lease after the deadline rather than handing it off or opening another source', async () => {
    const delayed = Promise.withResolvers<ReturnType<typeof prepared>>();
    const winner = prepared(playable);
    const deps = fixture([playable], async () => delayed.promise);
    const result = await prepareAutomaticVenaryo(
      automatic,
      authority,
      deps,
      { ...limits, budgetMs: 15 },
      signal()
    );
    expect(result).toBeUndefined();
    expect(deps.open.mock.calls[0][2].aborted).toBe(true);
    delayed.resolve(winner);
    await tick();
    expect(winner.lease.release).toHaveBeenCalledOnce();
  });

  it('fails closed if a speculative loser will not complete bounded teardown', async () => {
    const delayedLoser = Promise.withResolvers<ReturnType<typeof prepared>>();
    const winner = prepared(playable);
    const loser = prepared(alternate);
    const deps = fixture([playable, alternate], async (source) =>
      source === playable ? winner : delayedLoser.promise
    );
    const result = await prepareAutomaticVenaryo(
      automatic,
      authority,
      deps,
      { ...limits, cleanupMs: 10 },
      signal()
    );
    expect(result).toBeUndefined();
    expect(deps.open.mock.calls[1][2].aborted).toBe(true);
    expect(winner.lease.release).toHaveBeenCalledOnce();
    delayedLoser.resolve(loser);
    await tick();
    expect(loser.lease.release).toHaveBeenCalledOnce();
  });

  it('cannot hand off a lower source after the preferred exclusion expires', async () => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const winner = prepared(playable);
      const deps = fixture([bad, playable], async (source) =>
        source === bad ? blocked(bad, 25) : winner
      );
      deps.isCurrent.mockImplementation(async () => {
        now = 25;
        return true;
      });
      expect(
        await prepareAutomaticVenaryo(
          automatic,
          authority,
          deps,
          limits,
          signal()
        )
      ).toBeUndefined();
      expect(winner.lease.release).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  });

  it('ties retained lease to the current request/session signal', async () => {
    const owner = new AbortController();
    const winner = prepared(playable);
    const deps = fixture([playable], async () => winner);
    const result = await prepareAutomaticVenaryo(
      automatic,
      authority,
      deps,
      limits,
      owner.signal
    );
    expect(result?.sourceId).toBe(playable.id);
    owner.abort();
    await tick();
    expect(deps.open.mock.calls[0][2].aborted).toBe(true);
    expect(winner.lease.release).toHaveBeenCalledOnce();
    await result!.release();
    expect(winner.lease.release).toHaveBeenCalledOnce();
  });
});
