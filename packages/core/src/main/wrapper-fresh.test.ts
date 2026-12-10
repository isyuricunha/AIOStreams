import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import '../index.js';
import { initialiseConfig, config } from '../config/index.js';
import { closeDb, initDb } from '../db/db.js';
import type { Addon } from '../db/schemas.js';
import { Wrapper } from './wrapper.js';
import { DistributedLock } from '../utils/distributed-lock.js';

test('a named fresh addon request bypasses the stream cache and never accepts stale data on failure', async (t) => {
  // Isolated synthetic HTTP server only; production policy is unchanged.
  process.env.ALLOW_PRIVATE_URLS = 'true';
  process.env.STREAM_CACHE_TTL = '60';
  const temp = await mkdtemp(join(tmpdir(), 'venaryo-fresh-addon-'));
  let requests = 0;
  let generation = 'one';
  let failure = false;
  let incomplete = false;
  const server = createServer((req, res) => {
    requests++;
    assert.equal(req.url, '/stream/movie/tt0000001.json');
    res.setHeader('Content-Type', 'application/json');
    if (failure) {
      res.statusCode = 503;
      res.end('{"error":{"message":"fixture unavailable"}}');
      return;
    }
    res.end(
      JSON.stringify({
        ...(incomplete && { venaryoDiscoveryIncomplete: true }),
        streams: [
          {
            name: 'Fixture',
            description: 'Fixture',
            url: 'https://media.example.test/fixture.mp4?ticket=' + generation,
            behaviorHints: { filename: 'Fixture.mp4' },
          },
        ],
      })
    );
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await closeDb();
    await rm(temp, { recursive: true, force: true });
  });
  await initDb('sqlite://' + join(temp, 'fixture.sqlite'));
  await initialiseConfig();
  assert.equal(config.resources.cache.stream.ttl['*'], 60);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addon: Addon = {
    instanceId: 'fixture-instance',
    preset: { type: 'custom', id: 'fixture', options: {} },
    manifestUrl:
      'http://127.0.0.1:' +
      (server.address() as AddressInfo).port +
      '/manifest.json',
    name: 'Fixture',
    enabled: true,
    timeout: 2000,
  };
  const wrapper = new Wrapper(addon);
  const get = (fresh = false) =>
    wrapper.getStreams('movie', 'tt0000001', fresh);
  assert.match((await get())[0].url!, /ticket=one$/);
  generation = 'two';
  assert.match((await get())[0].url!, /ticket=one$/);
  assert.equal(requests, 1);
  assert.match((await get(true))[0].url!, /ticket=two$/);
  assert.equal(requests, 2);
  failure = true;
  await assert.rejects(get(true));
  assert.equal(requests, 3);
  assert.match((await get())[0].url!, /ticket=two$/);
  assert.equal(requests, 3);

  failure = false;
  generation = 'partial';
  incomplete = true;
  const partial = await wrapper.getStreamsWithDiscovery(
    'movie',
    'tt0000001',
    true
  );
  assert.equal(partial.incomplete, true);
  assert.match(partial.streams[0].url!, /ticket=partial$/);
  // An incomplete response must not replace a previously complete cache entry.
  assert.match((await get())[0].url!, /ticket=two$/);
  incomplete = false;
  generation = 'recovered';
  const recovered = await wrapper.getStreamsWithDiscovery(
    'movie',
    'tt0000001',
    true
  );
  assert.equal(recovered.incomplete, undefined);
  assert.match(recovered.streams[0].url!, /ticket=recovered$/);
  assert.match((await get())[0].url!, /ticket=recovered$/);

  const locks = DistributedLock.getInstance();
  const key = 'fixture-completed-refresh';
  const options = { type: 'memory' as const, timeout: 6000, ttl: 7000 };
  await locks.withLock(key, async () => 'old', options);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const refreshing = locks.withLock(
    key,
    async () => {
      entered();
      await held;
      return 'fresh';
    },
    { ...options, reuseCompleted: false }
  );
  await started;
  let duplicates = 0;
  try {
    // The previous owner's delayed release must not erase this active lock.
    await new Promise((resolve) => setTimeout(resolve, 2100));
    const joined = locks.withLock(
      key,
      async () => {
        duplicates++;
        return 'duplicate';
      },
      { ...options, reuseCompleted: false }
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    assert.deepEqual(await refreshing, { result: 'fresh', cached: false });
    assert.deepEqual(await joined, { result: 'fresh', cached: true });
    assert.equal(duplicates, 0);
  } finally {
    release();
  }
});
