/* eslint-disable lingui/no-unlocalized-strings -- synthetic tests, not UI copy */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { supportsManagedAacSurround } from './venaryo-audio-capabilities.js';

const signal = new AbortController().signal;
const info = (supported: boolean, smooth: boolean) => ({
  supported,
  smooth,
  powerEfficient: false,
  keySystemAccess: null,
});

test('surround claim requires a positive six-channel AAC-LC MediaCapabilities result', async () => {
  const calls: MediaDecodingConfiguration[] = [];
  assert.equal(
    await supportsManagedAacSurround(
      {
        async decodingInfo(config) {
          calls.push(config);
          return info(true, true);
        },
      },
      signal
    ),
    true
  );
  assert.deepEqual(calls, [
    {
      type: 'media-source',
      audio: {
        contentType: 'audio/mp4; codecs="mp4a.40.2"',
        channels: '6',
        bitrate: 512_000,
        samplerate: 48_000,
      },
    },
  ]);
  assert.equal(
    await supportsManagedAacSurround(
      {
        async decodingInfo() {
          return info(true, false);
        },
      },
      signal
    ),
    false
  );
  assert.equal(
    await supportsManagedAacSurround(
      {
        async decodingInfo() {
          return info(false, true);
        },
      },
      signal
    ),
    false
  );
  assert.equal(await supportsManagedAacSurround(undefined, signal), false);
  assert.equal(
    await supportsManagedAacSurround(
      {
        async decodingInfo() {
          throw Error('unsupported');
        },
      },
      signal
    ),
    false
  );
});

test('surround capability times out and does not outlive a cancelled playback request', async () => {
  const stalled = {
    decodingInfo: () => new Promise<MediaCapabilitiesDecodingInfo>(() => {}),
  };
  assert.equal(await supportsManagedAacSurround(stalled, signal), false);
  const controller = new AbortController();
  const pending = supportsManagedAacSurround(stalled, controller.signal);
  controller.abort();
  assert.equal(await pending, false);
  assert.equal(
    await supportsManagedAacSurround(stalled, controller.signal),
    false
  );
});
