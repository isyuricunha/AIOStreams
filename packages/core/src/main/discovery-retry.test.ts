import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  discoveryReuseSeconds,
  hasRetryableDiscoveryFailure,
  hasRetryableManifestFailure,
  pipelineDiscoveryIdentity,
} from './discovery-retry.js';

test('transient discovery failure shortens cache reuse but never raises its TTL', () => {
  for (const errorKind of ['timeout', 'network', 'http_5xx'] as const) {
    assert.equal(
      hasRetryableDiscoveryFailure([{ disposition: 'error', errorKind }]),
      true
    );
  }
  assert.equal(discoveryReuseSeconds(180, true), 10);
  assert.equal(discoveryReuseSeconds(30, true), 10);
  assert.equal(discoveryReuseSeconds(5, true), 5);
  assert.equal(discoveryReuseSeconds(0, true), 0);
  assert.equal(discoveryReuseSeconds(180, false), 180);
  assert.equal(discoveryReuseSeconds(180), 180);
});

test('empty, intentional cutoffs, refusal, parse failures and unknown failures do not trigger shorter reuse', () => {
  assert.equal(hasRetryableDiscoveryFailure([]), false);
  for (const outcome of [
    { disposition: 'merged' },
    { disposition: 'cut_off', errorKind: 'timeout' },
    { disposition: 'not_started' },
    { disposition: 'error', errorKind: 'http_4xx' },
    { disposition: 'error', errorKind: 'parse' },
    { disposition: 'error', errorKind: 'empty' },
    { disposition: 'error' },
  ] as const) {
    assert.equal(hasRetryableDiscoveryFailure([outcome]), false);
  }
});

test('transient manifest failures mark discovery incomplete before stream fetching', () => {
  for (const manifestErrorKind of ['timeout', 'network', 'http_5xx'] as const) {
    assert.equal(
      hasRetryableManifestFailure([{ addon: {}, manifestErrorKind }]),
      true
    );
    assert.equal(
      hasRetryableManifestFailure([
        { addon: { resources: ['stream'] }, manifestErrorKind },
      ]),
      true
    );
    assert.equal(
      hasRetryableManifestFailure([
        { addon: { resources: ['catalog'] }, manifestErrorKind },
      ]),
      false
    );
  }
  for (const manifestErrorKind of ['http_4xx', 'parse', undefined] as const) {
    assert.equal(
      hasRetryableManifestFailure([{ addon: {}, manifestErrorKind }]),
      false
    );
  }
});

test('a recovered manifest misses the incomplete aggregate cache without changing account scope', () => {
  const config = { presets: ['a', 'b'] };
  const incomplete = pipelineDiscoveryIdentity(config, ['a'], true);
  const recovered = pipelineDiscoveryIdentity(config, ['a', 'b'], false);
  assert.notEqual(incomplete, recovered);
  assert.notEqual(incomplete, pipelineDiscoveryIdentity(config, ['a'], false));
  assert.equal(recovered, pipelineDiscoveryIdentity(config, ['a', 'b'], false));
  assert.notEqual(
    recovered,
    pipelineDiscoveryIdentity(config, ['b', 'a'], false)
  );
  assert.notEqual(
    recovered,
    pipelineDiscoveryIdentity({ presets: ['other'] }, ['a', 'b'], false)
  );
});

test('a merged partial response is retryable, not an intentional cutoff', () => {
  assert.equal(
    hasRetryableDiscoveryFailure([{ disposition: 'merged', incomplete: true }]),
    true
  );
  assert.equal(
    hasRetryableDiscoveryFailure([
      { disposition: 'cut_off', incomplete: true },
    ]),
    false
  );
  assert.equal(
    hasRetryableDiscoveryFailure([{ disposition: 'merged' }]),
    false
  );
});
