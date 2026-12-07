/* eslint-disable lingui/no-unlocalized-strings -- synthetic tests, not UI copy */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { declaredVodDurationMs, vodDurationMs } from './vod-duration.js';

test('finite titles keep declared runtime while progressive HLS reports an open duration', () => {
  const declaredTicks = 160_000_000;
  assert.equal(declaredVodDurationMs(declaredTicks), 16_000);
  for (const unobserved of [undefined, Infinity, -Infinity, NaN, -1, 0]) {
    assert.equal(vodDurationMs(unobserved, 0, declaredTicks), 16_000);
  }
  assert.equal(vodDurationMs(16_050, 16_000, declaredTicks), 16_050);
  assert.equal(vodDurationMs(Infinity, 16_050, declaredTicks), 16_050);
});

test('missing or invalid durations remain unknown until a genuine finite measurement', () => {
  for (const declared of [
    undefined,
    null,
    Infinity,
    NaN,
    0,
    -4,
    4.5,
    Number.MAX_SAFE_INTEGER + 1,
  ])
    assert.equal(vodDurationMs(Infinity, Infinity, declared), 0);
  assert.equal(vodDurationMs(980, 0, undefined), 980);
});
