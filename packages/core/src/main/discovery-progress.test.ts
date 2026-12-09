import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createDiscoveryProgress,
  type DiscoveryProgress,
} from './discovery-progress.js';

test('reports real completions and processing without inventing completed cutoffs', () => {
  const events: DiscoveryProgress[] = [];
  const progress = createDiscoveryProgress(3, (p) => events.push(p));
  progress.settled();
  progress.finish();
  progress.settled();
  progress.finish();
  assert.deepEqual(events, [
    { phase: 'fetching', completed: 0, total: 3 },
    { phase: 'fetching', completed: 1, total: 3 },
    { phase: 'processing', completed: 1, total: 3 },
  ]);
});

test('an observer failure cannot fail discovery and completions are bounded', () => {
  let calls = 0;
  const progress = createDiscoveryProgress(1, () => {
    calls++;
    throw Error('fixture');
  });
  progress.settled();
  progress.settled();
  progress.finish();
  assert.equal(calls, 3);
});
