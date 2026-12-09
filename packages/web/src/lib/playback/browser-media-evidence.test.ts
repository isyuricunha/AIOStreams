/* eslint-disable lingui/no-unlocalized-strings -- synthetic tests, not UI copy */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createAudioDecodeWatchdog,
  decodedAudioEvidence,
} from './browser-media-evidence.js';

test('never treats an unloaded resource or missing browser counter as silent', () => {
  for (const value of [undefined, null, NaN, Infinity, -1, 0.5, '0'])
    assert.deepEqual(decodedAudioEvidence(true, value), {
      state: 'unavailable',
    });
  for (const value of [undefined, 0, 1200])
    assert.deepEqual(decodedAudioEvidence(false, value), { state: 'pending' });
});

test('distinguishes zero decoded bytes from positive evidence without asserting audibility', () => {
  assert.deepEqual(decodedAudioEvidence(true, 0), {
    state: 'not-observed',
    bytes: 0,
  });
  assert.deepEqual(decodedAudioEvidence(true, 65536), {
    state: 'observed',
    bytes: 65536,
  });
});

test('requests one advisory repair after sustained advancing video with zero decoded audio', () => {
  const watchdog = createAudioDecodeWatchdog();
  const sample = (second: number, decodedBytes: unknown = 0, eligible = true) =>
    watchdog.sample({
      eligible,
      nowMs: second * 1000,
      positionMs: second * 1000,
      durationMs: 120_000,
      frames: 30 * (second + 1),
      decodedBytes,
    });
  for (let i = 0; i < 6; i++) assert.equal(sample(i), false);
  assert.equal(sample(6), true);
  assert.equal(sample(7), false);
  watchdog.reset();
  assert.equal(sample(8), false);
});

test('does not repair missing counters, decoded silence, pause, seek or stationary video', () => {
  for (const decodedBytes of [undefined, 1, NaN]) {
    const w = createAudioDecodeWatchdog();
    for (let i = 0; i < 10; i++)
      assert.equal(
        w.sample({
          eligible: true,
          nowMs: i * 1000,
          positionMs: i * 1000,
          durationMs: 120_000,
          frames: i + 1,
          decodedBytes,
        }),
        false
      );
  }
  for (const kind of ['paused', 'seek', 'stalled'] as const) {
    const w = createAudioDecodeWatchdog();
    for (let i = 0; i < 10; i++)
      assert.equal(
        w.sample({
          eligible: kind !== 'paused',
          nowMs: i * 1000,
          positionMs:
            kind === 'seek' ? i * 5000 : kind === 'stalled' ? 0 : i * 1000,
          durationMs: 120_000,
          frames: i + 1,
          decodedBytes: 0,
        }),
        false
      );
  }
});
