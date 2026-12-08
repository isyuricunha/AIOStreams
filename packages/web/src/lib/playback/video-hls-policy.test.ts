import {
  beginStartupReport,
  hlsDiagnostic,
  nativeDiagnostic,
  startupDeadline,
} from './startup-diagnostic.js';
/* eslint-disable lingui/no-unlocalized-strings -- synthetic tests, not UI copy */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  browserMediaRoute,
  browserVideoTimeline,
  publishedVodPosition,
  waitForPublishedVodPosition,
} from './video-hls-policy.js';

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

test('classifies observable errors without inferring status or treating abort as a failure', () => {
  assert.equal(nativeDiagnostic(1), undefined);
  assert.deepEqual(nativeDiagnostic(2), { reason: 'native-network' });
  assert.deepEqual(nativeDiagnostic(3), { reason: 'native-decode' });
  assert.deepEqual(nativeDiagnostic(4), { reason: 'native-source-unusable' });
  assert.deepEqual(hlsDiagnostic('networkError', 503), {
    reason: 'hls-network',
    httpStatus: 503,
  });
  assert.deepEqual(hlsDiagnostic('networkError', 206), {
    reason: 'hls-network',
  });
  assert.deepEqual(hlsDiagnostic('mediaError', 503), { reason: 'hls-media' });
});
test('slow startup only observes once; pausing and closing disarm an outstanding deadline', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let delayed = 0;
  const clock = startupDeadline(() => delayed++);
  clock.arm();
  t.mock.timers.tick(29000);
  clock.pause();
  t.mock.timers.tick(60000);
  assert.equal(delayed, 0);
  clock.arm();
  t.mock.timers.tick(30_000);
  assert.equal(delayed, 1);
  clock.arm();
  t.mock.timers.tick(30_000);
  assert.equal(delayed, 1);
  const next = startupDeadline(() => delayed++);
  next.arm();
  next.close();
  t.mock.timers.tick(30_000);
  assert.equal(delayed, 1);
});
test('delayed offer acknowledgement preserves exactly one delay and one truthful outcome', async () => {
  const reports: object[] = [];
  const deferred = Promise.withResolvers<{ AttemptId: string }>();
  const r = beginStartupReport(
    async (path, body) => {
      if (path === '/Sessions/Playing/Attempt') return deferred.promise;
      reports.push(body);
    },
    { ItemId: 'item', MediaSourceId: 'source', PlaySessionId: 'session' },
    'offer'
  );
  r.delayed();
  r.delayed();
  r.started();
  r.closed();
  deferred.resolve({ AttemptId: 'receipt' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(
    reports.map((report) => [
      Object.getOwnPropertyDescriptor(report, 'AttemptId')?.value,
      Object.getOwnPropertyDescriptor(report, 'Event')?.value,
    ]),
    [
      ['receipt', 'delayed'],
      ['receipt', 'started'],
    ]
  );
});

test('resume waits for the requested segment rather than an earlier EVENT edge', async () => {
  const early = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2,\n0.ts\n';
  const grown = early + '#EXTINF:2,\n1.ts\n#EXTINF:2,\n2.ts\n';
  assert.equal(publishedVodPosition(early, 4), 'pending');
  assert.equal(publishedVodPosition(grown, 4), 'ready');
  assert.equal(publishedVodPosition(early + '#EXT-X-ENDLIST\n', 4), 'invalid');
  assert.equal(
    publishedVodPosition(early.replace('SEQUENCE:0', 'SEQUENCE:1'), 1),
    'invalid'
  );
  let calls = 0;
  const result = await waitForPublishedVodPosition(
    'https://fixture.test/manifest.m3u8',
    4,
    new AbortController().signal,
    async (_url, init) => {
      assert.equal(init?.redirect, 'error');
      assert.equal(init?.credentials, 'same-origin');
      return new Response(++calls === 1 ? early : grown);
    },
    1000,
    1
  );
  assert.equal(result, true);
  assert.equal(calls, 2);
});
test('published position polling aborts without another request', async () => {
  const controller = new AbortController();
  let calls = 0;
  const ready = await waitForPublishedVodPosition(
    'https://fixture.test/manifest.m3u8',
    4,
    controller.signal,
    async () => {
      calls++;
      controller.abort();
      return new Response('#EXTM3U\n#EXTINF:2,\n0.ts\n');
    },
    1000,
    1
  );
  assert.equal(ready, false);
  assert.equal(calls, 1);
});
