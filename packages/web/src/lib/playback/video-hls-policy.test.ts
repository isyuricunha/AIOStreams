/* eslint-disable lingui/no-unlocalized-strings -- synthetic tests, not UI copy */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserMediaRoute, browserVideoTimeline } from './video-hls-policy.js';

const hls = { playlist: true, nativeHls: true };
const mse = { playlist: true, nativeHls: false };
const other = { playlist: false, nativeHls: false };
const vod = { source: { IsInfiniteStream: false }, startMs: 2200 };
const live = { source: { IsInfiniteStream: true }, startMs: 2200 };
const growing = { ...vod, progressiveVodHls: true as const };

test('first-party growing VOD starts at the authored position even when native HLS is available', () => {
  assert.deepEqual(browserMediaRoute({ ...growing, startMs: 0 }, hls), {
    kind: 'hls.js',
    config: { startPosition: 0, liveDurationInfinity: true },
  });
  assert.deepEqual(browserMediaRoute(growing, mse), {
    kind: 'hls.js',
    config: { startPosition: 2.2, liveDurationInfinity: true },
  });
});

test('a growing VOD cannot fall back to a native stream or accept an invalid start', () => {
  assert.deepEqual(browserMediaRoute(growing, other), { kind: 'unavailable' });
  assert.deepEqual(browserMediaRoute({ ...growing, ...live }, hls), {
    kind: 'unavailable',
  });
  for (const startMs of [-1, Infinity, NaN])
    assert.deepEqual(browserMediaRoute({ ...growing, startMs }, hls), {
      kind: 'unavailable',
    });
});

test('legacy Direct Play, ordinary HLS and live-edge handling do not change', () => {
  assert.deepEqual(browserMediaRoute(vod, other), { kind: 'native' });
  assert.deepEqual(browserMediaRoute(vod, hls), { kind: 'native' });
  assert.deepEqual(browserMediaRoute(live, hls), { kind: 'native' });
  assert.deepEqual(browserMediaRoute(vod, mse), {
    kind: 'hls.js',
    config: { startPosition: 2.2 },
  });
  assert.deepEqual(browserMediaRoute(live, mse), {
    kind: 'hls.js',
    config: { startPosition: -1 },
  });
});

test('a finite media edge cannot shorten the known VOD or complete growing playback', () => {
  const timeline = browserVideoTimeline({
    ...growing,
    source: { ...growing.source, RunTimeTicks: 900_000_000 },
  });
  assert.equal(timeline.durationMs(2), 90_000);
  assert.equal(timeline.durationMs(Infinity), 90_000);
  timeline.observePlaylist(true, 16);
  assert.equal(timeline.acceptsEnd(), false);
  timeline.observePlaylist(false, Infinity);
  assert.equal(timeline.acceptsEnd(), false);
  timeline.observePlaylist(false, 90.01);
  assert.equal(timeline.durationMs(90.01), 90_000);
  assert.equal(timeline.acceptsEnd(), true);
});

test('only a completed package supplies an unknown VOD duration; other media stay unchanged', () => {
  const timeline = browserVideoTimeline(growing);
  assert.equal(timeline.durationMs(2), 0);
  assert.equal(timeline.durationMs(Infinity), 0);
  timeline.observePlaylist(false, 0);
  assert.equal(timeline.acceptsEnd(), false);
  timeline.observePlaylist(false, 16.125);
  assert.equal(timeline.durationMs(2), 16_125);
  assert.equal(timeline.acceptsEnd(), true);

  const standard = browserVideoTimeline({
    ...vod,
    source: { ...vod.source, RunTimeTicks: 900_000_000 },
  });
  assert.equal(standard.durationMs(2), 2_000);
  assert.equal(standard.durationMs(0), 0);
  assert.equal(standard.durationMs(Infinity), Infinity);
  assert.equal(standard.durationMs(NaN), 0);
  assert.equal(standard.acceptsEnd(), true);
  assert.equal(browserVideoTimeline(live).durationMs(Infinity), Infinity);
});
