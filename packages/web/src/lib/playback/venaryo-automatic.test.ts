/* eslint-disable lingui/no-unlocalized-strings -- synthetic tests, not UI copy */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  makeVenaryoNativeRetry,
  makeVenaryoStartupTransition,
  matchesAutomaticStartup,
  stageVenaryoStartupAlternate,
  nativePlaybackLookup,
  stageVenaryoAutomaticIntent,
  takeVenaryoAutomaticIntent,
} from './venaryo-automatic.js';
import { playPreparedVenaryo } from './venaryo-automatic-engine.js';
import type { EngineEvent, EngineFactory, EngineFile } from './engine.js';

const viewer = Object.freeze({});
const selection = { itemId: 'test-item', sourceId: '', startMs: 0 };

test('only a transient actual play intent is consumed exactly once', () => {
  assert.equal(takeVenaryoAutomaticIntent(selection), undefined);
  stageVenaryoAutomaticIntent(selection.itemId, viewer);
  assert.equal(takeVenaryoAutomaticIntent(selection)?.viewer, viewer);
  assert.equal(takeVenaryoAutomaticIntent(selection), undefined);
});

test('native ranked actions do not require mediated preparation', () => {
  stageVenaryoAutomaticIntent(selection.itemId, viewer, false);
  const intent = takeVenaryoAutomaticIntent(selection);
  assert.equal(intent?.viewer, viewer);
  assert.equal(intent?.prepareMediated, false);
  assert.equal(takeVenaryoAutomaticIntent(selection), undefined);
});

test('explicit named playback, resume, playlist and changed target cannot consume an automatic intent', () => {
  for (const invalid of [
    { itemId: 'different' },
    { sourceId: 'chosen' },
    { startMs: 8000 },
    { playlist: 'queue' },
  ]) {
    stageVenaryoAutomaticIntent(selection.itemId, viewer);
    assert.equal(
      takeVenaryoAutomaticIntent({ ...selection, ...invalid }),
      undefined
    );
    assert.equal(takeVenaryoAutomaticIntent(selection), undefined);
  }
});

const file: EngineFile = {
  item: { Id: 'fixture' },
  source: { Id: 'checked-source' },
  url: 'unused-original-placeholder',
  startMs: 0,
  volume: { volume: 0.8, muted: false },
  headers: { 'X-Provider': 'not forwarded' },
  prefs: {},
  subtitles: [],
  subtitleDelayMs: 0,
};
const tick = () => Promise.resolve();

function harness() {
  const lost = new AbortController();
  let claimed = false;
  let closes = 0;
  let early = 0;
  let send: (event: EngineEvent) => void = () => assert.fail('no engine');
  const loads: EngineFile[] = [];
  const events: EngineEvent[] = [];
  const retries: [number, boolean][] = [];
  const lease = {
    sourceId: file.source.Id!,
    source: file.source,
    url: 'https://fixture.example.test/safe/index.m3u8',
    lost: lost.signal,
    claim() {
      if (claimed || lost.signal.aborted) return false;
      claimed = true;
      return true;
    },
    async close() {
      closes++;
    },
  };
  const inner: EngineFactory = (emit) => {
    send = emit;
    return {
      load: (value) => loads.push(value),
      close() {},
      setPaused() {},
      seek() {},
      setVolume() {},
      setAudio() {},
      setSubtitle() {},
      setSubtitles() {},
    };
  };
  const player = playPreparedVenaryo(
    inner,
    lease,
    () => early++,
    (value, paused) => retries.push([value, paused]),
    'fixture failure'
  )((event) => events.push(event), {});
  return {
    lease,
    player,
    lost,
    loads,
    events,
    retries,
    send: (event: EngineEvent) => send(event),
    get closes() {
      return closes;
    },
    get early() {
      return early;
    },
  };
}

test('skips StrictMode style cancelled mount; actual playback adopts one credential-free exact URL', async () => {
  const h = harness();
  h.player.load(file);
  h.player.close();
  h.player.load(file);
  await tick();
  assert.deepEqual(h.loads, [
    {
      ...file,
      url: h.lease.url,
      source: { ...file.source, Container: 'ts' },
      headers: undefined,
      progressiveVodHls: true,
    },
  ]);
  h.player.close();
  assert.equal(h.closes, 1);
});

test('invalid or revoked grant before the first frame preserves existing initial choice', async () => {
  const wrongSource = harness();
  wrongSource.player.load({ ...file, source: { Id: 'unselected' } });
  await tick();
  assert.equal(wrongSource.early, 1);
  assert.deepEqual(wrongSource.loads, []);
  const expired = harness();
  expired.player.load(file);
  await tick();
  expired.lost.abort();
  assert.equal(expired.early, 1);
  assert.equal(expired.closes, 1);
  assert.deepEqual(expired.events, [
    {
      type: 'startup-fallback',
      diagnostic: { reason: 'hls-lease-renewal-failed' },
    },
  ]);
});

test('an active lease failure reports natively and retry neither reopens the old grant nor changes source itself', async () => {
  const h = harness();
  h.player.load(file);
  await tick();
  h.send({ type: 'state', state: { started: true } });
  h.lost.abort();
  assert.equal(h.early, 0);
  assert.equal(h.closes, 1);
  assert.equal(h.events.at(-1)?.type, 'failed');
  h.player.load({ ...file, startMs: 30_000, paused: true });
  await tick();
  assert.deepEqual(h.retries, [[30_000, true]]);
  assert.equal(h.loads.length, 1);
});

test('a terminal startup transition can search and move at most once', async () => {
  const deferred = Promise.withResolvers<string | undefined>();
  const lifetime = new AbortController();
  let calls = 0;
  const played: [string, number][] = [];
  const go = makeVenaryoStartupTransition(
    () => true,
    () => {
      calls++;
      return deferred.promise;
    },
    (id, at) => {
      played.push([id, at]);
      return true;
    }
  );
  const first = go(0, lifetime.signal);
  assert.equal(await go(0, lifetime.signal), false);
  deferred.resolve('next-native-source');
  assert.equal(await first, true);
  assert.equal(await go(0, lifetime.signal), false);
  assert.equal(calls, 1);
  assert.deepEqual(played, [['next-native-source', 0]]);
});

test('terminal navigation cannot outlive the visible action or player signal', async () => {
  for (const change of ['owner', 'abort', 'no next', 'error']) {
    const deferred = Promise.withResolvers<string | undefined>();
    const lifetime = new AbortController();
    let same = true;
    const go = makeVenaryoStartupTransition(
      () => same,
      () => deferred.promise,
      () => assert.fail('navigation lost its authority')
    );
    const done = go(0, lifetime.signal);
    if (change === 'owner') same = false;
    if (change === 'abort') lifetime.abort();
    if (change === 'error')
      deferred.reject(new Error('native list not available'));
    else deferred.resolve(change === 'no next' ? undefined : 'other-source');
    assert.equal(await done, false);
  }
});

test('unowned, expired and invalid starts never ask for candidates', async () => {
  const alive = new AbortController();
  const expired = new AbortController();
  expired.abort();
  const go = makeVenaryoStartupTransition(
    () => true,
    () => assert.fail('should not have fetched'),
    () => assert.fail('should not have played')
  );
  assert.equal(await go(Infinity, alive.signal), false);
  assert.equal(await go(-1, alive.signal), false);
  assert.equal(await go(0, expired.signal), false);
  assert.equal(
    await makeVenaryoStartupTransition(
      () => false,
      () => assert.fail('action unowned'),
      () => assert.fail('should not have played')
    )(0, alive.signal),
    false
  );
});

test('a valid late same-player retry uses the exact source and position once', () => {
  // The original entry handoff expired long ago. The accepted action owns
  // this retry for as long as this exact player still has that action.
  const prior = {
    itemId: selection.itemId,
    viewer,
    prepareMediated: true,
    expiresAt: -10_000,
  };
  const resumes: [string, number, boolean][] = [];
  const retry = makeVenaryoNativeRetry(
    prior,
    'prepared',
    () => prior,
    (id, at, paused) => {
      resumes.push([id, at, paused]);
    }
  );
  assert.equal(retry(12_345.6, true), true);
  assert.equal(retry(30_000), false);
  assert.deepEqual(resumes, [['prepared', 12_345.6, true]]);
});

test('coincident manual or later automatic playback cannot consume an old same-player retry', () => {
  const prior = {
    itemId: selection.itemId,
    viewer,
    prepareMediated: true,
    expiresAt: -10_000,
  };
  const retryFrom = (current: typeof prior | undefined) =>
    makeVenaryoNativeRetry(
      prior,
      'prepared',
      () => current,
      () => assert.fail('Another action cannot inherit the prepared player.')
    );
  assert.equal(retryFrom(undefined)(12_345), false);
  assert.equal(retryFrom({ ...prior })(12_345), false);
  assert.equal(retryFrom(prior)(Infinity), false);
  assert.equal(retryFrom(prior)(-1), false);
});

test('only an unnamed native entry consults the ranked list', () => {
  assert.deepEqual(nativePlaybackLookup(''), {
    explicit: undefined,
    useRankedList: true,
  });
  assert.deepEqual(nativePlaybackLookup('url-source'), {
    explicit: 'url-source',
    useRankedList: false,
  });
  assert.deepEqual(nativePlaybackLookup('', 'already-selected'), {
    explicit: 'already-selected',
    useRankedList: false,
  });
  assert.deepEqual(nativePlaybackLookup('url-source', 'local-override'), {
    explicit: 'local-override',
    useRankedList: false,
  });
});

test('a prepared renderer fallback preserves its real error and does not classify a user close', async () => {
  const a = harness();
  a.player.load(file);
  await tick();
  const diagnosed = { reason: 'hls-network', httpStatus: 503 } as const;
  a.send({
    type: 'failed',
    error: 'private fixture error',
    diagnostic: diagnosed,
  });
  assert.deepEqual(a.events, [
    { type: 'startup-fallback', diagnostic: diagnosed },
  ]);
  assert.equal(a.early, 1);
  const b = harness();
  b.player.load(file);
  await tick();
  b.player.close();
  b.lost.abort();
  assert.deepEqual(b.events, []);
  assert.equal(b.early, 0);
});

test('ranked startup can hand off twice, never revisit an earlier source or restart mediated preparation', () => {
  stageVenaryoAutomaticIntent(selection.itemId, viewer);
  const first = takeVenaryoAutomaticIntent(selection)!;
  assert.equal(stageVenaryoStartupAlternate(first, 'first', 'second', 0), true);
  const second = takeVenaryoAutomaticIntent({
    ...selection,
    sourceId: 'second',
  })!;
  assert.equal(second.prepareMediated, false);
  assert.equal(matchesAutomaticStartup(second, 'second', 0), true);
  assert.equal(
    stageVenaryoStartupAlternate(second, 'second', 'first', 0),
    false
  );
  assert.equal(
    stageVenaryoStartupAlternate(second, 'second', 'third', 0),
    true
  );
  const third = takeVenaryoAutomaticIntent({
    ...selection,
    sourceId: 'third',
  })!;
  assert.deepEqual(third.alternate?.attempted, ['first', 'second']);
  assert.equal(
    stageVenaryoStartupAlternate(third, 'third', 'fourth', 0),
    false
  );
  assert.equal(
    takeVenaryoAutomaticIntent({ ...selection, sourceId: 'fourth' }),
    undefined
  );
});

test('alternate handoff is single-use and bound to target, position, deadline and item', () => {
  for (const mismatch of [
    { sourceId: 'wrong' },
    { startMs: 42 },
    { itemId: 'wrong' },
    { playlist: 'queue' },
  ]) {
    stageVenaryoAutomaticIntent(selection.itemId, viewer);
    const initial = takeVenaryoAutomaticIntent(selection)!;
    assert.equal(stageVenaryoStartupAlternate(initial, 'one', 'two', 0), true);
    assert.equal(
      takeVenaryoAutomaticIntent({
        ...selection,
        sourceId: 'two',
        ...mismatch,
      }),
      undefined
    );
    assert.equal(
      takeVenaryoAutomaticIntent({ ...selection, sourceId: 'two' }),
      undefined
    );
  }
  stageVenaryoAutomaticIntent(selection.itemId, viewer);
  const initial = takeVenaryoAutomaticIntent(selection)!;
  assert.equal(
    stageVenaryoStartupAlternate(
      { ...initial, startupUntil: -1 },
      'one',
      'two',
      0
    ),
    false
  );
});
