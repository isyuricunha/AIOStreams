/* eslint-disable lingui/no-unlocalized-strings -- synthetic tests, not UI copy */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodedAudioEvidence } from './browser-media-evidence.js';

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
