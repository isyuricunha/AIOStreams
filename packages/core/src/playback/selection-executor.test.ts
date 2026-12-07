import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StreamHealthEngine, type StreamHealth } from './health.js';
import { preparePlaybackAttempts } from './selection-executor.js';

const reachable = Object.freeze({
  verdict: 'reachable-media-candidate',
  reason: 'media-prefix',
  medium: 'iso-bmff',
  range: 'supported',
  observedAt: 0,
  latencyMs: 1,
} satisfies StreamHealth);
const unavailable = Object.freeze({
  verdict: 'unavailable',
  reason: 'access-denied',
  range: 'unknown',
  observedAt: 0,
  latencyMs: 1,
} satisfies StreamHealth);
const timeout = Object.freeze({
  verdict: 'inconclusive',
  reason: 'timeout',
  range: 'unknown',
  observedAt: 0,
  latencyMs: 1,
} satisfies StreamHealth);

const bounds = { maxAttempts: 3, parallel: 2, budgetMs: 10_000 };

function preparedProbes() {
  const started = new Map<
    string,
    {
      signal: AbortSignal;
      finish: (result: StreamHealth | undefined) => void;
    }
  >();
  return {
    started,
    probe(candidate: { id: string }, signal: AbortSignal) {
      assert.ok(!started.has(candidate.id));
      return new Promise<StreamHealth | undefined>((finish) => {
        started.set(candidate.id, { signal, finish });
        signal.addEventListener('abort', () => finish(undefined), {
          once: true,
        });
      });
    },
  };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test('manual sources and known-eligible first choice do not invoke a probe', async () => {
  const probe = async () => assert.fail('unexpected probe');
  const first = { id: 'first', availability: 'usable' } as const;
  const manual = { id: 'manual', availability: 'unavailable' } as const;
  const ranked = [first, manual];
  assert.deepEqual(
    await preparePlaybackAttempts(ranked, {
      ...bounds,
      requestedSourceId: 'manual',
      probe,
    }),
    { candidates: [manual], reason: 'settled', probeCount: 0 }
  );
  assert.deepEqual(
    await preparePlaybackAttempts(ranked, {
      ...bounds,
      requestedSourceId: 'missing',
      probe,
    }),
    { candidates: [], reason: 'settled', probeCount: 0 }
  );
  assert.deepEqual(
    await preparePlaybackAttempts(ranked, { ...bounds, probe }),
    {
      candidates: [first],
      reason: 'settled',
      probeCount: 0,
    }
  );
});

test('a faster lower-ranked reachable result never preempts a preferred source', async () => {
  const { started, probe } = preparedProbes();
  const ranked = Object.freeze([
    Object.freeze({ id: 'pt-br-4k' }),
    Object.freeze({ id: 'en-720p' }),
    Object.freeze({ id: 'alternate' }),
  ]);
  let completed = false;
  const result = preparePlaybackAttempts(ranked, { ...bounds, probe }).then(
    (value) => {
      completed = true;
      return value;
    }
  );
  await tick();
  started.get('en-720p')!.finish(reachable);
  await tick();
  assert.equal(completed, false);
  assert.equal(started.has('alternate'), false);

  started.get('pt-br-4k')!.finish(reachable);
  assert.deepEqual(await result, {
    candidates: ranked,
    reason: 'settled',
    probeCount: 2,
  });
});

test('speculation never refills beyond the incomplete preferred rank window', async () => {
  const { started, probe } = preparedProbes();
  const ranked = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const result = preparePlaybackAttempts(ranked, { ...bounds, probe });

  await tick();
  started.get('b')!.finish(unavailable);
  await tick();
  assert.equal(started.has('c'), false);

  started.get('a')!.finish(unavailable);
  await tick();
  started.get('c')!.finish(reachable);
  assert.deepEqual(await result, {
    candidates: ranked.slice(2),
    reason: 'settled',
    probeCount: 3,
  });
});

test('only a consecutive prefix of unavailable sources is suppressed', async () => {
  const { started, probe } = preparedProbes();
  const ranked = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'outside' }];
  const result = preparePlaybackAttempts(ranked, {
    ...bounds,
    parallel: 3,
    probe,
  });
  await tick();
  started.get('c')!.finish(unavailable);
  started.get('b')!.finish(timeout);
  await tick();
  assert.equal(started.has('outside'), false);

  started.get('a')!.finish(unavailable);
  assert.deepEqual(await result, {
    candidates: ranked.slice(1),
    reason: 'settled',
    probeCount: 3,
  });
});

test('proves fresh URL failure without guessing it expired or attempting a refresh', async () => {
  const previous = { id: 'same', generation: 'expired' };
  const replacement = { id: 'same', generation: 'other' };
  const alternate = { id: 'backup', generation: 'original' };
  const probed: string[] = [];
  const result = await preparePlaybackAttempts(
    [previous, replacement, alternate],
    {
      ...bounds,
      parallel: 1,
      probe: async ({ generation }) => {
        probed.push(generation);
        return generation === 'expired' ? unavailable : reachable;
      },
    }
  );
  assert.deepEqual(result.candidates, [alternate]);
  assert.deepEqual(probed, ['expired', 'original']);
});

test('a proven unavailable source does not consume the only playback attempt', async () => {
  const ranked = [
    { id: 'preferred' },
    { id: 'backup', availability: 'usable' as const },
  ];
  const probed: string[] = [];
  const result = await preparePlaybackAttempts(ranked, {
    ...bounds,
    maxAttempts: 1,
    probe: async ({ id }) => {
      probed.push(id);
      return unavailable;
    },
  });
  assert.deepEqual(result, {
    candidates: ranked.slice(1),
    reason: 'settled',
    probeCount: 1,
  });
  assert.deepEqual(probed, ['preferred']);
});

test('refills without additional probes, losing rank, or replaying rejected or attempted IDs', async () => {
  const attemptedSourceIds = new Set(['removed', 'already']);
  const ranked = [
    { id: 'already' },
    { id: 'same' },
    { id: 'same', availability: 'usable' as const },
    { id: 'unavailable', availability: 'unavailable' as const },
    { id: 'incompatible', compatibility: 'incompatible' as const },
    { id: 'unknown' },
    { id: 'lower', availability: 'usable' as const },
  ];
  const probed: string[] = [];
  const result = await preparePlaybackAttempts(ranked, {
    ...bounds,
    attemptedSourceIds,
    probe: async ({ id }) => {
      probed.push(id);
      return unavailable;
    },
  });
  assert.deepEqual(result, {
    candidates: [{ id: 'unknown' }],
    reason: 'settled',
    probeCount: 1,
  });
  assert.deepEqual(probed, ['same']);
  assert.deepEqual(attemptedSourceIds, new Set(['removed', 'already']));
});

test('aborts unnecessary lower-ranked work before the head finishes', async () => {
  const { started, probe } = preparedProbes();
  const ranked = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
  const result = preparePlaybackAttempts(ranked, {
    ...bounds,
    maxAttempts: 4,
    parallel: 3,
    probe,
  });
  await tick();
  started.get('b')!.finish(reachable);
  await tick();
  assert.equal(started.get('c')!.signal.aborted, true);
  assert.equal(started.get('a')!.signal.aborted, false);
  assert.equal(started.has('d'), false);

  started.get('a')!.finish(unavailable);
  assert.deepEqual(await result, {
    candidates: ranked.slice(1),
    reason: 'settled',
    probeCount: 3,
  });
});

test('the bounded preflight does not wait for probes that ignore the shared deadline', async () => {
  const ranked = [{ id: 'a' }, { id: 'b' }];
  let headSignal: AbortSignal | undefined;
  const result = await preparePlaybackAttempts(ranked, {
    ...bounds,
    budgetMs: 25,
    probe: async ({ id }, signal) => {
      if (id === 'b') return unavailable;
      headSignal = signal;
      return new Promise(() => {});
    },
  });
  assert.deepEqual(result, {
    candidates: ranked,
    reason: 'deadline',
    probeCount: 2,
  });
  assert.equal(headSignal?.aborted, true);
});

test('request cancellation aborts probes and does not return a playback decision', async () => {
  const { started, probe } = preparedProbes();
  const controller = new AbortController();
  const ranked = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const result = preparePlaybackAttempts(ranked, {
    ...bounds,
    probe,
    signal: controller.signal,
  });
  await tick();
  controller.abort();
  assert.deepEqual(await result, {
    candidates: [],
    reason: 'cancelled',
    probeCount: 2,
  });
  assert.deepEqual(
    [...started.values()].map(({ signal }) => signal.aborted),
    [true, true]
  );
  assert.equal(started.has('c'), false);
  assert.deepEqual(
    await preparePlaybackAttempts(ranked, {
      ...bounds,
      probe,
      signal: controller.signal,
    }),
    { candidates: [], reason: 'cancelled', probeCount: 0 }
  );
});

test('probe rejection does not skip a source or expose diagnostics', async () => {
  const ranked = [{ id: 'first' }, { id: 'backup' }];
  const result = await preparePlaybackAttempts(ranked, {
    ...bounds,
    parallel: 1,
    probe: async () => {
      throw new Error('private URL should not escape');
    },
  });
  assert.deepEqual(result, {
    candidates: ranked,
    reason: 'settled',
    probeCount: 1,
  });
});

test('checks request concurrency and deadline before firing off a probe', async () => {
  const probe = async () => assert.fail('unexpected probe');
  for (const limit of [Infinity, 1.1, 0, -1, NaN, 32_768]) {
    const ranked = [{ id: 'a' }];
    await assert.rejects(
      preparePlaybackAttempts(ranked, { ...bounds, parallel: limit, probe }),
      RangeError
    );
    await assert.rejects(
      preparePlaybackAttempts(ranked, { ...bounds, budgetMs: limit, probe }),
      RangeError
    );
  }
});

test('consumes actual health verdicts for an authorized synthetic source', async () => {
  const requestedPaths: string[] = [];
  const engine = new StreamHealthEngine(async ({ url }) => {
    requestedPaths.push(url);
    return url.endsWith('/broken')
      ? new Response('<html>unavailable</html>', {
          headers: { 'content-type': 'text/html' },
        })
      : new Response(Buffer.from('000000106674797069736F6D00000200', 'hex'));
  });
  const candidates = [
    { id: 'broken', url: 'https://fixture.invalid/broken' },
    { id: 'good', url: 'https://fixture.invalid/good' },
  ];
  const result = await preparePlaybackAttempts(candidates, {
    ...bounds,
    probe: (candidate, signal) =>
      engine.probe(
        { ...candidate, principalScope: 'viewer', credentialScope: 'policy' },
        signal
      ),
  });
  assert.deepEqual(result, {
    candidates: candidates.slice(1),
    reason: 'settled',
    probeCount: 2,
  });
  assert.deepEqual(
    requestedPaths,
    candidates.map(({ url }) => url)
  );
});
