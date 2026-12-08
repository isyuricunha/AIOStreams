import assert from 'node:assert/strict';
import { test } from 'node:test';
// Initialise the same dependency graph as the server entry point.
import '../index.js';
import type { ParsedStream } from '../db/schemas.js';
import { isChannel } from './livetv.js';
import { buildMediaSource, sourceRecordFrom } from './media.js';

const duration = 24 * 60_000;
const formatted = { name: 'Test version', description: '' };
const stream = {
  url: 'https://media.example.test/show.M3U8?key=example#part',
  type: 'live', // Base parser's legacy HLS category.
} as ParsedStream;

function source(contentIsLive: boolean, input = stream) {
  const record = sourceRecordFrom(
    'fixture-profile',
    'fixture-stream',
    input,
    formatted,
    formatted.name,
    [],
    contentIsLive
  );
  return buildMediaSource(record, {
    id: 'fixture-item',
    runtimeMs: duration,
    includeExtension: true,
  });
}

test('HLS with a query retains VOD duration without changing its legacy category', () => {
  const result = source(false);
  assert.equal(result.Container, 'm3u8');
  assert.equal(result.IsInfiniteStream, false);
  assert.equal(result.RunTimeTicks, duration * 10_000);
  assert.equal(result.aiostreams?.type, 'live');
});

test('live channel evidence does not depend on a playlist suffix', () => {
  for (const [type, meta] of [
    ['tv', null],
    ['channel', null],
    ['movie', { behaviorHints: { isLive: true } }],
    ['movie', { videos: [{ startTime: '2026-01-01T00:00:00Z' }] }],
  ] as const) {
    const live = isChannel(type, meta);
    assert.equal(live, true);
    const result = source(live, {
      ...stream,
      url: 'https://media.example.test/play',
    });
    assert.equal(result.Container, 'ts');
    assert.equal(result.IsInfiniteStream, true);
    assert.equal(result.RunTimeTicks, undefined);
  }
});

test('a playlist without channel metadata is not marked infinite', () => {
  assert.equal(isChannel('movie', null), false);
  assert.equal(
    isChannel('movie', { behaviorHints: { hasScheduledVideos: true } }),
    false
  );
  const result = source(false, {
    ...stream,
    filename: 'episode.mp4',
    url: 'https://media.example.test/play?file=.m3u8',
    duration: 7_000,
  });
  assert.equal(result.Container, 'mp4');
  assert.equal(result.RunTimeTicks, 70_000_000);
  assert.equal(result.IsInfiniteStream, false);
});
