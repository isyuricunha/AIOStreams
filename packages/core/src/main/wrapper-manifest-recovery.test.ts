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
import type { AIOStreamsContext } from './types.js';
import { fetchManifests } from './setup.js';
import { Cache } from '../utils/cache.js';
import { hasRetryableManifestFailure } from './discovery-retry.js';

test('failed manifests keep HTTP classification through negative caching and recover without restart', async (t) => {
  process.env.ALLOW_PRIVATE_URLS = 'true';
  process.env.MANIFEST_FAILURE_CACHE_TTL = '60';
  const temp = await mkdtemp(join(tmpdir(), 'venaryo-manifest-recovery-'));
  let unavailable = true;
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    res.setHeader('Content-Type', 'application/json');
    if (unavailable) {
      res.statusCode = req.url?.startsWith('/denied/') ? 403 : 503;
      res.end('{"error":{"message":"fixture unavailable"}}');
      return;
    }
    res.end(
      JSON.stringify({
        id: 'fixture.manifest',
        name: 'Fixture',
        version: '1.0.0',
        types: ['movie'],
        resources: ['stream'],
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
  assert.equal(config.resources.cache.manifest.failureTtl, 60);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addon = (name: string): Addon => ({
    instanceId: name,
    preset: { type: 'custom', id: name, options: {} },
    manifestUrl:
      'http://127.0.0.1:' +
      (server.address() as AddressInfo).port +
      '/' +
      name +
      '/manifest.json',
    name,
    enabled: true,
    timeout: 2000,
  });
  const discover = async (name: string) => {
    const ctx = {
      userData: {},
      options: { skipFailedAddons: true },
      addons: [addon(name)],
      manifests: {},
      addonInitialisationErrors: [],
    } as unknown as AIOStreamsContext;
    await fetchManifests(ctx);
    return ctx;
  };
  for (const [name, expected] of [
    ['temporary', 'http_5xx'],
    ['denied', 'http_4xx'],
  ] as const) {
    const before = requests;
    for (let attempt = 0; attempt < 2; attempt++) {
      const ctx = await discover(name);
      assert.equal(ctx.manifests[name], null);
      assert.equal(
        ctx.addonInitialisationErrors[0]?.manifestErrorKind,
        expected
      );
      assert.equal(
        hasRetryableManifestFailure(ctx.addonInitialisationErrors),
        name === 'temporary'
      );
    }
    assert.equal(requests, before + 1, 'negative cache bounds retries');
  }
  const failures = Cache.getInstance<string, unknown>('manifest_failure');
  const temporaryTtl = await failures.getTTL(addon('temporary').manifestUrl);
  const deniedTtl = await failures.getTTL(addon('denied').manifestUrl);
  assert.ok(temporaryTtl > 0 && temporaryTtl <= 10);
  assert.ok(deniedTtl > 50 && deniedTtl <= 60);
  unavailable = false;
  await new Promise((resolve) => setTimeout(resolve, 10100));
  const deadline = Date.now() + 5000;
  let recovered = await discover('temporary');
  while (!recovered.manifests.temporary && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    recovered = await discover('temporary');
  }
  assert.equal(recovered.manifests.temporary?.id, 'fixture.manifest');
  assert.deepEqual(recovered.addonInitialisationErrors, []);
  const beforeDenied = requests;
  assert.equal(
    (await discover('denied')).addonInitialisationErrors[0]?.manifestErrorKind,
    'http_4xx'
  );
  assert.equal(requests, beforeDenied, 'non-transient backoff is preserved');
  assert.equal(
    hasRetryableManifestFailure(recovered.addonInitialisationErrors),
    false
  );
});
