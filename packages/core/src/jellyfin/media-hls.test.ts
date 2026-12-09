import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
// Initialise the same dependency graph as the server entry point.
import '../index.js';
import { initialiseConfig } from '../config/index.js';
import { closeDb, initDb } from '../db/db.js';
import type { ParsedStream } from '../db/schemas.js';
import { isChannel } from './livetv.js';
import {
  buildMediaSource,
  sourceRecordFrom,
  withLivePlaybackMode,
} from './media.js';
import {
  allSourcesOf,
  isMemoFresh,
  isEmptyMemoReusable,
  rememberPlaybackMode,
  rememberedPlaybackMode,
  resolveByItem,
  resolveByPlaySession,
  writeMoreSources,
  writePlaybackMemo,
} from './memo.js';
import type { PlaybackMemo } from './types.js';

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

test('a cached HLS VOD keeps its ID, URL and duration when correcting its live state', () => {
  const current = sourceRecordFrom(
    'fixture-profile',
    'fixture-stream',
    stream,
    formatted,
    formatted.name,
    [],
    false
  );
  const legacy = {
    ...current,
    live: true,
    container: 'ts',
    durationMs: duration,
  };
  const record = withLivePlaybackMode(legacy, false);
  assert.deepEqual(record, { ...legacy, live: false, container: 'm3u8' });
  assert.equal(legacy.live, true);
  const channel = withLivePlaybackMode(legacy, true);
  assert.deepEqual(channel, { ...legacy, container: 'm3u8' });
});

test('extra cached versions receive the memo playback mode without changing their stored state', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'venaryo-memo-test-'));
  t.after(async () => {
    try {
      await closeDb();
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
  await initDb(`sqlite://${join(temp, 'fixture.sqlite')}`);
  await initialiseConfig();

  const format = (identity: string, index: number) =>
    sourceRecordFrom(
      'fixture-profile',
      identity,
      stream,
      formatted,
      formatted.name,
      [],
      false,
      { index }
    );
  const main = format('listed', 0);
  const extra = { ...format('extra', 1), live: true, container: 'ts' };
  const memo: PlaybackMemo = {
    uuid: 'fixture-profile',
    encryptedPassword: 'fixture-only',
    itemId: 'fixture-item',
    psid: 'fixture-hls-overflow-session',
    descriptor: {
      k: 'episode',
      t: 'series',
      i: 'fixture-series',
      v: 'fixture-video',
      s: 1,
      e: 1,
    },
    type: 'series',
    videoId: 'fixture-video',
    liveContent: false,
    sources: [main],
    more: 1,
    addonSubtitles: [],
    createdAt: Date.now(),
  };
  await t.test(
    'transient list freshness is separate from the issued session lifetime',
    async () => {
      const partial = {
        ...memo,
        psid: 'fixture-transient-list',
        retryableDiscovery: true as const,
        createdAt: Date.now() - 11_000,
      };
      assert.equal(isMemoFresh(partial), false);
      assert.equal(isEmptyMemoReusable(partial, true), false);
      assert.equal(isEmptyMemoReusable(partial), true);
      assert.equal(
        isMemoFresh({ ...partial, retryableDiscovery: undefined }),
        true
      );
      assert.equal(isMemoFresh({ ...partial, createdAt: Date.now() }), true);
      await writePlaybackMemo(partial, 'transient-fixture-scope');
      const pointer = await resolveByPlaySession(partial.psid);
      assert.equal(pointer?.scope, 'transient-fixture-scope');
      assert.equal(pointer?.itemId, partial.itemId);
      assert.deepEqual(
        await resolveByItem(
          partial.uuid,
          'transient-fixture-scope',
          partial.itemId
        ),
        partial
      );
    }
  );
  await writeMoreSources(memo.psid, [extra]);
  assert.deepEqual(await allSourcesOf(memo), [
    main,
    { ...extra, live: false, container: 'm3u8' },
  ]);
  assert.deepEqual(await allSourcesOf({ ...memo, liveContent: undefined }), [
    main,
    extra,
  ]);

  await t.test(
    'confirmed evidence is scoped to the exact memo and does not overwrite it',
    async () => {
      const unresolved = { ...memo, liveContent: undefined };
      const scope = 'resolved-viewer-scope';
      await writePlaybackMemo(unresolved, scope);
      const before = await resolveByPlaySession(unresolved.psid);
      await rememberPlaybackMode(unresolved, scope, false);
      assert.equal(await rememberedPlaybackMode(unresolved, scope), false);
      assert.equal(
        await rememberedPlaybackMode(unresolved, 'other-scope'),
        undefined
      );
      assert.equal(
        await rememberedPlaybackMode(
          { ...unresolved, uuid: 'another-viewer' },
          scope
        ),
        undefined
      );
      assert.equal(
        await rememberedPlaybackMode(
          { ...unresolved, itemId: 'another-item' },
          scope
        ),
        undefined
      );
      assert.deepEqual(await resolveByPlaySession(unresolved.psid), before);
      assert.deepEqual(
        await resolveByItem(unresolved.uuid, scope, unresolved.itemId),
        unresolved
      );

      const refreshed = { ...unresolved, psid: 'fixture-superseding-session' };
      await writePlaybackMemo(refreshed, scope);
      await rememberPlaybackMode(unresolved, scope, true); // Delayed old reader.
      assert.equal(await rememberedPlaybackMode(unresolved, scope), true);
      assert.equal(await rememberedPlaybackMode(refreshed, scope), undefined);
      assert.equal(
        (await resolveByItem(refreshed.uuid, scope, refreshed.itemId))?.psid,
        refreshed.psid
      );
    }
  );
});
