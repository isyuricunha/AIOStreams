import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDiscoveryRecovery } from './discovery-recovery.js';

test('recovery is scoped, detached, one-shot, and expires without renewal', () => {
  let now = 100;
  const cache = createDiscoveryRecovery<{ rows: string[] }>(
    () => now,
    20,
    2,
    100
  );
  const input = { rows: ['healthy'] };
  cache.remember('account:profile:revision:title', input);
  input.rows.push('mutated');
  assert.equal(cache.take('other-profile'), undefined);
  assert.equal(cache.take('other-revision'), undefined);
  assert.deepEqual(cache.take('account:profile:revision:title'), {
    rows: ['healthy'],
  });
  assert.equal(cache.take('account:profile:revision:title'), undefined);
  cache.remember('expired', input);
  now += 20;
  assert.equal(cache.take('expired'), undefined);
});

test('recovery retains only bounded snapshots and drops an oversized replacement', () => {
  const cache = createDiscoveryRecovery<string>(() => 0, 20, 2, 20);
  cache.remember('a', 'a');
  cache.remember('b', 'b');
  cache.remember('c', 'c');
  assert.equal(cache.take('a'), undefined);
  assert.equal(cache.take('b'), 'b');
  cache.remember('c', 'x'.repeat(30));
  assert.equal(cache.take('c'), undefined);
  cache.remember('d', 'd');
  cache.forget('d');
  assert.equal(cache.take('d'), undefined);
});
