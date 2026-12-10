import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../index.js';
import { initialiseConfig } from '../config/index.js';
import { closeDb, initDb } from '../db/db.js';
import type { Addon, ParsedStream, UserData } from '../db/schemas.js';
import { Wrapper } from '../main/wrapper.js';
import { hasRetryableDiscoveryFailure } from '../main/discovery-retry.js';
import StreamFetcher from './fetcher.js';
import type StreamFilter from './filterer.js';
import type StreamPrecompute from './precomputer.js';
import type { StreamContext } from './context.js';

const addon = (name: string): Addon => ({
  instanceId: name,
  preset: { type: 'custom', id: name, options: {} },
  manifestUrl: `https://${name}.fixture.invalid/manifest.json`,
  name,
  enabled: true,
  timeout: 1000,
});
const good = addon('healthy');
const late = addon('late');
const stream = (a: Addon): ParsedStream =>
  ({ id: a.name, type: 'http', addon: a }) as ParsedStream;
const ctx = () =>
  ({
    type: 'movie',
    id: 'tt0000001',
    queryType: 'movie',
    startAllFetches() {},
  }) as unknown as StreamContext;
const filter = {
  filter: async (s: ParsedStream[]) => s,
  filterBlocklisted: async (s: ParsedStream[]) => s,
} as unknown as StreamFilter;
const fetcher = (
  data: Partial<UserData>,
  wait: (s: ParsedStream[]) => Promise<void> = async () => {}
) =>
  new StreamFetcher(
    { remuxDb: { enabled: false }, ...data } as UserData,
    filter,
    {
      precomputeSeaDexOnly: wait,
      precomputePreferred: async () => {},
    } as unknown as StreamPrecompute
  );

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((r) => {
    release = r;
  });
  return { promise, release };
}

test('actual fetcher selectively retries partial results, isolates scope and freezes dynamic cutoff', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'venaryo-fetch-recovery-'));
  await initDb('sqlite://' + join(temp, 'fixture.sqlite'));
  await initialiseConfig();
  t.after(async () => {
    await closeDb();
    await rm(temp, { recursive: true, force: true });
  });
  const calls: [string, boolean][] = [];
  let partial = true;
  t.mock.method(
    Wrapper.prototype,
    'getStreamsWithDiscovery',
    async function (this: Wrapper, _type: string, _id: string, fresh = false) {
      const a = (this as unknown as { addon: Addon }).addon;
      calls.push([a.name, fresh]);
      return {
        streams: [stream(a)],
        ...(a.name === 'late' && partial && { incomplete: true as const }),
      };
    }
  );
  const run = (key: string, retry = false) =>
    fetcher({}).fetch([good, late], ctx(), undefined, undefined, {
      key,
      retry,
    });
  const initial = await run('scope-a');
  assert.equal(
    hasRetryableDiscoveryFailure(initial.dispositions.values()),
    true
  );
  assert.equal(initial.streams.length, 2);
  partial = false;
  calls.length = 0;
  const recovered = await run('scope-a', true);
  assert.deepEqual(calls, [['late', true]]);
  assert.deepEqual(
    recovered.streams.map((s) => s.id),
    ['healthy', 'late']
  );
  assert.equal(
    hasRetryableDiscoveryFailure(recovered.dispositions.values()),
    false
  );
  calls.length = 0;
  await run('scope-a', true);
  assert.equal(calls.length, 2, 'snapshot is one-shot');
  partial = true;
  await run('scope-a');
  calls.length = 0;
  await run('scope-b', true);
  assert.equal(calls.length, 2, 'another scope must not reuse');
  const entered = deferred();
  const release = deferred();
  const finished = deferred();
  const dynamic = fetcher(
    {
      dynamicAddonFetching: {
        enabled: true,
        condition: 'count(totalStreams) >= 1',
      },
    },
    async (rows) => {
      if (rows[0]?.id === 'late') {
        entered.release();
        await release.promise;
        finished.release();
      } else await entered.promise;
    }
  );
  try {
    const result = await dynamic.fetch([good, late], ctx());
    assert.deepEqual(
      result.streams.map((s) => s.id),
      ['healthy']
    );
    assert.equal(
      result.dispositions.get(late.manifestUrl)?.disposition,
      'cut_off'
    );
    assert.equal(
      hasRetryableDiscoveryFailure(result.dispositions.values()),
      false
    );
    release.release();
    await finished.promise;
    await new Promise((r) => setImmediate(r));
    assert.equal(
      result.dispositions.get(late.manifestUrl)?.disposition,
      'cut_off'
    );
  } finally {
    release.release();
  }
});
