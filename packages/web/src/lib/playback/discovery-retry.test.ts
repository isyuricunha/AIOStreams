/* eslint-disable lingui/no-unlocalized-strings -- test names */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEmptyDiscoveryRetry } from './discovery-retry.js';

test('an empty transient listing schedules at most one automatic recovery', async () => {
  const schedule = createEmptyDiscoveryRetry(5);
  let retries = 0;
  schedule(() => retries++);
  schedule(() => retries++);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(retries, 1);
  assert.equal(
    schedule(() => retries++),
    undefined
  );
});

test('closing the listing before the delay prevents the recovery request', async () => {
  const schedule = createEmptyDiscoveryRetry(5);
  let retries = 0;
  const cancel = schedule(() => retries++);
  assert(cancel);
  cancel();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(retries, 0);
  schedule(() => retries++);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(retries, 1);
});
