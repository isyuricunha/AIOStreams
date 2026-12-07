/* eslint-disable lingui/no-unlocalized-strings -- synthetic tests, not UI copy */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { declaredVodDurationMs } from './vod-duration.js';

test('protected playback can use a positive exact declared title runtime in milliseconds', () => {
  assert.equal(declaredVodDurationMs(160_000_000), 16_000);
  assert.equal(declaredVodDurationMs(160_001_250), 16_000.125);
});

test('invalid or missing declared title runtimes stay unknown', () => {
  for (const declared of [
    undefined,
    null,
    Infinity,
    -Infinity,
    NaN,
    0,
    -4,
    4.5,
    Number.MAX_SAFE_INTEGER + 1,
  ])
    assert.equal(declaredVodDurationMs(declared), 0);
});
