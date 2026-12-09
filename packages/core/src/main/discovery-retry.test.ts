import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  discoveryReuseSeconds,
  hasRetryableDiscoveryFailure,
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
