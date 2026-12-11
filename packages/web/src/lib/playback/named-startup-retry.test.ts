/* eslint-disable lingui/no-unlocalized-strings -- synthetic identifiers */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  canRetryNamedStartup,
  canRenewRunningSource,
  createNamedStartupRetry,
} from './named-startup-retry.js';
import type { StartupDiagnostic } from './startup-diagnostic.js';

test('retry is limited to ambiguous native failures and transient network errors', () => {
  for (const diagnostic of [
    { reason: 'native-source-unusable' },
    { reason: 'native-network' },
    { reason: 'hls-network' },
    { reason: 'hls-network', httpStatus: 408 },
    { reason: 'hls-network', httpStatus: 503 },
  ] satisfies StartupDiagnostic[])
    assert(canRetryNamedStartup(diagnostic));
  for (const diagnostic of [
    { reason: 'native-decode' },
    { reason: 'native-unknown' },
    { reason: 'hls-media' },
    { reason: 'hls-lease-renewal-failed' },
    { reason: 'mediated-prepare-unavailable' },
    { reason: 'hls-network', httpStatus: 401 },
    { reason: 'hls-network', httpStatus: 403 },
    { reason: 'hls-network', httpStatus: 404 },
    { reason: 'hls-network', httpStatus: 429 },
  ] satisfies StartupDiagnostic[])
    assert(!canRetryNamedStartup(diagnostic));
  assert(!canRetryNamedStartup());
});

test('one fresh exact source and its reporting session may be accepted per play action', async () => {
  const retry = createNamedStartupRetry<{ Id: string; Path: string }>();
  let reads = 0;
  const accepted: unknown[] = [];
  const options = {
    sourceId: 'one',
    signal: new AbortController().signal,
    stillOwns: () => true,
    fetch: async () => {
      reads++;
      return {
        MediaSources: [
          { Id: 'two', Path: 'other' },
          { Id: 'one', Path: 'new' },
        ],
        PlaySessionId: 'fresh',
      };
    },
    accept: (source: unknown, session: string) => {
      accepted.push([source, session]);
      return true;
    },
  };
  assert.equal(await retry(options), true);
  assert.equal(await retry(options), false);
  assert.equal(reads, 1);
  assert.deepEqual(accepted, [[{ Id: 'one', Path: 'new' }, 'fresh']]);
});

test('missing, ambiguous, cancelled and superseded descriptors never change playback', async () => {
  for (const mode of [
    'missing',
    'duplicate',
    'no-session',
    'abort',
    'superseded',
    'error',
  ] as const) {
    const retry = createNamedStartupRetry<{ Id: string }>();
    const controller = new AbortController();
    let current = true;
    const options = {
      sourceId: 'one',
      signal: controller.signal,
      stillOwns: () => current,
      fetch: async () => {
        if (mode === 'abort') controller.abort();
        if (mode === 'superseded') current = false;
        if (mode === 'error') throw Error('fixture');
        return {
          MediaSources:
            mode === 'missing'
              ? [{ Id: 'two' }]
              : mode === 'duplicate'
                ? [{ Id: 'one' }, { Id: 'one' }]
                : [{ Id: 'one' }],
          PlaySessionId: mode === 'no-session' ? undefined : 'fresh',
        };
      },
      accept: () => assert.fail('must not change playback'),
    };
    assert.equal(await retry(options), false);
    assert.equal(await retry(options), false);
  }
});

test('running descriptor renewal recognizes transport failures but not sign-in, rate-limit or decode failures', () => {
  for (const diagnostic of [
    { reason: 'native-network' },
    { reason: 'native-source-unusable' },
    { reason: 'hls-network', httpStatus: 403 },
    { reason: 'hls-network', httpStatus: 404 },
    { reason: 'hls-network', httpStatus: 410 },
    { reason: 'hls-network', httpStatus: 503 },
  ] satisfies StartupDiagnostic[])
    assert(canRenewRunningSource(diagnostic));
  for (const diagnostic of [
    { reason: 'native-decode' },
    { reason: 'native-unknown' },
    { reason: 'hls-media' },
    { reason: 'hls-lease-renewal-failed' },
    { reason: 'mediated-prepare-unavailable' },
    { reason: 'hls-network', httpStatus: 401 },
    { reason: 'hls-network', httpStatus: 429 },
  ] satisfies StartupDiagnostic[])
    assert(!canRenewRunningSource(diagnostic));
  assert(!canRenewRunningSource());
});

test('running renewal must be explicitly confirmed by the server', async () => {
  for (const confirmed of [false, true]) {
    const retry = createNamedStartupRetry<{ Id: string; Path: string }>();
    const result = await retry({
      sourceId: 'one',
      signal: new AbortController().signal,
      requireRenewed: true,
      stillOwns: () => true,
      fetch: async () => ({
        MediaSources: [{ Id: 'one', Path: 'new' }],
        PlaySessionId: 'existing',
        ...(confirmed && { VenaryoSourceRenewed: true as const }),
      }),
      accept: () => true,
    });
    assert.equal(result, confirmed);
  }
});
