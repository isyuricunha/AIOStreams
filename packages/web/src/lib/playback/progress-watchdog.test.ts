/* eslint-disable lingui/no-unlocalized-strings -- synthetic observation fixtures */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createProgressWatchdog,
  PROGRESS_STALL_MS,
  shouldReopenStalledSource,
} from './progress-watchdog.js';

const fixture = () => {
  const watch = createProgressWatchdog();
  let nowMs = 0;
  let positionMs = 2000;
  const sample = (
    advance = 0,
    eligible = true,
    elapsed = 1000,
    durationMs = 120_000
  ) => {
    nowMs += elapsed;
    positionMs += advance;
    return watch.sample({ nowMs, positionMs, durationMs, eligible });
  };
  return { sample, reset: watch.reset };
};
test('a real stationary media clock reports once after the full observed deadline', () => {
  const { sample } = fixture();
  assert.equal(sample(), undefined);
  for (let i = 0; i < PROGRESS_STALL_MS / 1000 - 1; i++)
    assert.equal(sample(), undefined);
  assert.equal(sample(), 'stalled');
  for (let i = 0; i < 25; i++) assert.equal(sample(), undefined);
  assert.equal(sample(300), 'resumed');
  for (let i = 0; i < 25; i++) assert.equal(sample(), undefined);
});
test('progress, even slow accumulated progress, prevents false recovery', () => {
  const { sample } = fixture();
  for (let i = 0; i < 120; i++) assert.equal(sample(40), undefined);
});
test('pause, seek, hidden page and unknown or ending duration interrupt the deadline', () => {
  for (const interruption of [
    'pause',
    'seek',
    'hidden',
    'unknown',
    'end',
    'suspend',
  ] as const) {
    const { sample, reset } = fixture();
    for (let i = 0; i < 18; i++) assert.equal(sample(), undefined);
    if (interruption === 'seek') {
      reset();
      assert.equal(sample(10_000), undefined);
    } else if (interruption === 'unknown')
      assert.equal(sample(0, true, 1000, Infinity), undefined);
    else if (interruption === 'end')
      assert.equal(sample(0, true, 1000, 2500), undefined);
    else if (interruption === 'suspend')
      assert.equal(sample(0, true, 60_000), undefined);
    else for (let i = 0; i < 30; i++) assert.equal(sample(0, false), undefined);
    for (let i = 0; i < 18; i++) assert.equal(sample(), undefined);
  }
});
test('seek or hidden-page jump cannot itself clear a reported stall', () => {
  const { sample, reset } = fixture();
  for (let i = 0; i < 20; i++) assert.equal(sample(), undefined);
  assert.equal(sample(), 'stalled');
  reset();
  assert.equal(sample(20_000), undefined);
  assert.equal(sample(200), 'resumed');
});

test('a recovery that waited for authorization cannot override a new pause, seek or recovered clock', () => {
  assert.equal(shouldReopenStalledSource(4000, 4000, 3980, false), true);
  assert.equal(shouldReopenStalledSource(4000, 4000, 4300, false), false);
  assert.equal(shouldReopenStalledSource(4000, 6000, 4000, false), false);
  assert.equal(shouldReopenStalledSource(4000, 4000, 4000, true), false);
  assert.equal(shouldReopenStalledSource(4000, 4000, NaN, false), false);
});
