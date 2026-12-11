/* eslint-disable lingui/no-unlocalized-strings -- synthetic tests, not UI copy */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EngineEvent, EngineFactory, EngineFile } from './engine.js';
import type { VenaryoHlsPlayback } from './venaryo-hls.js';
import { venaryoHlsFallback } from './venaryo-hls-engine.js';

const file: EngineFile = {
  item: { Id: 'title' },
  source: { Id: 'chosen', Container: 'mkv' },
  prefs: { AudioLanguagePreference: 'por' },
  url: 'https://provider.example.test/example.mkv',
  headers: { 'X-Fixture': 'provider-only' },
  startMs: 5_000,
  subtitleDelayMs: 350,
  volume: { volume: 0.8, muted: false },
  subtitles: [],
};
const unsupported = {
  type: 'unplayable',
  reason: 'original source cannot play here',
} as const;
const start = { type: 'state', state: { started: true } } as const;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function harness() {
  const events: EngineEvent[] = [];
  const loads: EngineFile[] = [];
  let send: (event: EngineEvent) => void = () => assert.fail('not booted');
  let closed = 0;
  let leaseFailure: () => void = () => assert.fail('no session');
  let latestSignal: AbortSignal | undefined;
  let preparations = 0;
  let requestedRepair = false;
  let released = 0;
  const lease = Promise.withResolvers<VenaryoHlsPlayback | undefined>();
  const converted = {
    url: 'https://video.example.test/jellyfin/Videos/chosen/index.m3u8',
    async close() {
      released++;
    },
  };
  const inner: EngineFactory = (emit) => {
    send = emit;
    return {
      load: (next) => loads.push(next),
      close: () => {
        closed++;
      },
      setPaused() {},
      seek() {},
      setVolume() {},
      setAudio() {},
      setSubtitle() {},
      setSubtitles() {},
    };
  };
  const engine = venaryoHlsFallback(
    inner,
    (selected, signal, onLeaseFailure, _skipRelay, audioRepair) => {
      requestedRepair = !!audioRepair;
      assert.equal(selected.source.Id, file.source.Id);
      latestSignal = signal;
      leaseFailure = onLeaseFailure;
      preparations++;
      return lease.promise;
    }
  )((event) => events.push(event), {});
  return {
    engine,
    events,
    loads,
    converted,
    lease,
    send: (event: EngineEvent) => send(event),
    get closed() {
      return closed;
    },
    get released() {
      return released;
    },
    get requestedRepair() {
      return requestedRepair;
    },
    get preparations() {
      return preparations;
    },
    get signal() {
      return latestSignal;
    },
    revoke() {
      leaseFailure();
    },
  };
}

test('opens original immediately and never negotiates after direct playback works', async () => {
  const h = harness();
  h.engine.load(file);
  h.send(start);
  h.send(unsupported);
  await tick();
  assert.deepEqual(h.events, [start, unsupported]);
  assert.deepEqual(h.loads, [file]);
  assert.equal(h.preparations, 0);
});

test('uses exactly the same item and saved position, and does not forward provider headers to HLS', async () => {
  const h = harness();
  h.engine.load(file);
  h.send(unsupported);
  h.send(unsupported);
  h.engine.setPaused(true);
  h.engine.setSubtitleDelay?.(500);
  h.engine.seek(7_000);
  h.engine.setVolume(0.5, true);
  h.lease.resolve(h.converted);
  await tick();
  assert.deepEqual(h.events, []);
  assert.equal(h.preparations, 1);
  assert.deepEqual(h.loads, [
    file,
    {
      ...file,
      source: { ...file.source, Container: 'ts' },
      url: h.converted.url,
      headers: undefined,
      paused: true,
      startMs: 7_000,
      subtitleDelayMs: 500,
      volume: { volume: 0.5, muted: true },
    },
  ]);
  h.send(start);
  assert.deepEqual(h.events, [start]);
  h.engine.close();
  assert.equal(h.released, 1);
});

test('a denied optional prepare is exactly the original native event', async () => {
  const h = harness();
  h.engine.load(file);
  h.send(unsupported);
  h.lease.resolve(undefined);
  await tick();
  assert.deepEqual(h.events, [unsupported]);
  assert.deepEqual(h.loads, [file]);
});

test('teardown does not adopt a late grant and releases it instead', async () => {
  const h = harness();
  h.engine.load(file);
  h.send(unsupported);
  h.engine.close();
  h.lease.resolve(h.converted);
  await tick();
  assert.equal(h.signal?.aborted, true);
  assert.deepEqual(h.loads, [file]);
  assert.deepEqual(h.events, []);
  assert.equal(h.released, 1);
});

test('original playback recovering during negotiation keeps the original', async () => {
  const h = harness();
  h.engine.load(file);
  h.send(unsupported);
  h.send(start);
  h.lease.resolve(h.converted);
  await tick();
  assert.equal(h.signal?.aborted, true);
  assert.deepEqual(h.loads, [file]);
  assert.deepEqual(h.events, [start]);
  assert.equal(h.released, 1);
});

test('a remux failing before start goes through the original native error', async () => {
  const h = harness();
  h.engine.load(file);
  h.send(unsupported);
  h.lease.resolve(h.converted);
  await tick();
  h.send({ type: 'failed', error: 'HLS was rejected' });
  assert.deepEqual(h.events, [unsupported]);
  assert.equal(h.released, 1);
  assert.equal(h.closed, 1);
});

test('a running remux lease failure releases media and invokes native failover without another source request', async () => {
  const h = harness();
  h.engine.load(file);
  h.send(unsupported);
  h.lease.resolve(h.converted);
  await tick();
  h.send(start);
  const position = { type: 'position', positionMs: 9000 } as const;
  h.send(position);
  h.revoke();
  assert.deepEqual(h.events, [
    start,
    position,
    {
      type: 'failed',
      error: unsupported.reason,
      diagnostic: { reason: 'hls-lease-renewal-failed' },
    },
  ]);
  assert.equal(h.preparations, 1);
  assert.equal(h.released, 1);
  assert.equal(h.closed, 1);
});

test('a legacy native-only prepared lease does not force the MSE-only VOD lane', async () => {
  const h = harness();
  h.engine.load(file);
  h.send(unsupported);
  h.lease.resolve({ url: h.converted.url, close: h.converted.close });
  await tick();
  assert.equal(h.preparations, 1);
  assert.equal(h.loads[1]?.url, h.converted.url);
  assert.equal(h.loads[1]?.progressiveVodHls, undefined);
  assert.equal(h.loads[1]?.startMs, file.startMs);
});

test('the slow warning does not preempt a later genuine fallback or log its first failed attempt', async () => {
  const h = harness();
  const delay = { type: 'startup-delay' } as const;
  h.engine.load(file);
  h.send(delay);
  assert.equal(h.preparations, 0);
  assert.equal(h.closed, 0);
  h.send({ ...unsupported, diagnostic: { reason: 'native-source-unusable' } });
  h.lease.resolve(h.converted);
  await tick();
  h.send(start);
  assert.equal(h.loads[1]?.url, h.converted.url);
  assert.deepEqual(h.events, [delay, start]);
  h.engine.close();
});

test('named remux losing its lease before playback propagates the final renderer reason exactly once', async () => {
  const h = harness();
  h.engine.load(file);
  h.send({ ...unsupported, diagnostic: { reason: 'native-source-unusable' } });
  h.lease.resolve(h.converted);
  await tick();
  h.revoke();
  h.revoke();
  assert.deepEqual(h.events, [
    { ...unsupported, diagnostic: { reason: 'hls-lease-renewal-failed' } },
  ]);
  assert.equal(h.closed, 1);
  assert.equal(h.released, 1);
});

test('cancelling a named remux before playback ignores the old renewal callback', async () => {
  const h = harness();
  h.engine.load(file);
  h.send({ ...unsupported, diagnostic: { reason: 'native-source-unusable' } });
  h.lease.resolve(h.converted);
  await tick();
  h.engine.close();
  h.revoke();
  assert.equal(h.signal?.aborted, true);
  assert.deepEqual(h.events, []);
  assert.equal(h.released, 1);
});

test('mediated-only source never opens the redacted original, preserves position and starts only the prepared URL', async () => {
  const h = harness();
  const selected: EngineFile = {
    ...file,
    url: '',
    headers: undefined,
    source: { ...file.source, VenaryoRequiresMediation: true },
  };
  h.engine.load(selected);
  await tick();
  assert.equal(h.preparations, 1);
  assert.equal(h.loads.length, 0);
  h.engine.seek(8_000);
  h.lease.resolve({ ...h.converted, runtimeTicks: 50_000_000 });
  await tick();
  assert.equal(h.loads.length, 1);
  assert.equal(h.loads[0].url, h.converted.url);
  assert.equal(h.loads[0].headers, undefined);
  assert.equal(h.loads[0].progressiveVodHls, true);
  assert.equal(h.loads[0].source.RunTimeTicks, 50_000_000);
  assert.equal(h.loads[0].startMs, 8_000);
  h.engine.close();
  assert.equal(h.released, 1);
});

test('mediated-only preparation failure never opens the native source', async () => {
  const h = harness();
  h.engine.load({
    ...file,
    url: '',
    headers: undefined,
    source: { ...file.source, VenaryoRequiresMediation: true },
  });
  await tick();
  h.lease.resolve(undefined);
  await tick();
  assert.equal(h.preparations, 1);
  assert.deepEqual(h.loads, []);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].type, 'failed');
  assert.deepEqual(h.events[0].diagnostic, {
    reason: 'mediated-prepare-unavailable',
  });
});

test('a running converted renderer preserves the terminal diagnostic without opening another source', async () => {
  const h = harness();
  h.engine.load(file);
  h.send(unsupported);
  h.lease.resolve(h.converted);
  await tick();
  h.send(start);
  h.send({
    ...unsupported,
    diagnostic: { reason: 'hls-network', httpStatus: 503 },
  });
  assert.deepEqual(h.events, [
    start,
    {
      type: 'failed',
      error: unsupported.reason,
      diagnostic: { reason: 'hls-network', httpStatus: 503 },
    },
  ]);
  assert.equal(h.preparations, 1);
  assert.equal(h.released, 1);
});

test('closing a mediated-only preparation aborts it and releases a late result', async () => {
  const h = harness();
  h.engine.load({
    ...file,
    url: '',
    source: { ...file.source, VenaryoRequiresMediation: true },
  });
  await tick();
  h.engine.close();
  assert.equal(h.signal?.aborted, true);
  h.lease.resolve(h.converted);
  await tick();
  assert.deepEqual(h.loads, []);
  assert.equal(h.released, 1);
});

test('startup network failure tries original bytes through the relay, then conversion exactly once if it fails', async () => {
  const loads: EngineFile[] = [];
  const events: EngineEvent[] = [];
  const attempts: (boolean | undefined)[] = [];
  let send: (event: EngineEvent) => void = () => {};
  let released = 0;
  const inner: EngineFactory = (emit) => {
    send = emit;
    return {
      load: (f) => loads.push(f),
      close() {},
      setPaused() {},
      seek() {},
      setVolume() {},
      setAudio() {},
      setSubtitle() {},
      setSubtitles() {},
    };
  };
  const engine = venaryoHlsFallback(
    inner,
    async (_file, _signal, _lost, skipRelay) => {
      attempts.push(skipRelay);
      return {
        url: skipRelay
          ? 'https://video.example.test/index.m3u8'
          : 'https://video.example.test/source.mp4',
        ...(!skipRelay && { delivery: 'proxy' as const }),
        async close() {
          released++;
        },
      };
    }
  )((e) => events.push(e), {});
  engine.load(file);
  send({
    type: 'failed',
    error: 'network',
    diagnostic: { reason: 'native-network' },
  });
  await tick();
  assert.equal(loads[1].url, 'https://video.example.test/source.mp4');
  assert.equal(loads[1].source.Container, 'mp4');
  assert.equal(loads[1].headers, undefined);
  send(unsupported);
  await tick();
  assert.equal(loads[2].url, 'https://video.example.test/index.m3u8');
  assert.deepEqual(attempts, [false, true]);
  assert.equal(released, 1);
  send(start);
  assert.equal(events.at(-1)?.type, 'state');
  engine.close();
  assert.equal(released, 2);
});

test('a running proxy lease failure invokes native position-aware recovery', async () => {
  const h = harness();
  h.engine.load(file);
  h.send(unsupported);
  h.lease.resolve({ ...h.converted, delivery: 'proxy' });
  await tick();
  h.send(start);
  const position = { type: 'position', positionMs: 9000 } as const;
  h.send(position);
  h.revoke();
  await tick();
  assert.deepEqual(h.events, [
    start,
    position,
    {
      type: 'failed',
      error: unsupported.reason,
      diagnostic: { reason: 'hls-lease-renewal-failed' },
    },
  ]);
  assert.equal(h.preparations, 1);
  assert.equal(h.released, 1);
  assert.equal(h.closed, 1);
});

test('preserves original terminal network failure when optional fallback is unavailable', async () => {
  const h = harness();
  h.engine.load(file);
  const failure = {
    type: 'failed',
    error: 'network',
    diagnostic: { reason: 'native-network' },
  } as const;
  h.send(failure);
  h.lease.resolve(undefined);
  await tick();
  assert.deepEqual(h.events, [failure]);
  assert.equal(h.preparations, 1);
});

test('relay retirement precedes conversion and preserves current pause and seek intent', async () => {
  const loads: EngineFile[] = [];
  const requests: EngineFile[] = [];
  const retired = Promise.withResolvers<void>();
  let send: (event: EngineEvent) => void = () => {};
  const inner: EngineFactory = (emit) => {
    send = emit;
    return {
      load: (f) => loads.push(f),
      close() {},
      setPaused() {},
      seek() {},
      setVolume() {},
      setAudio() {},
      setSubtitle() {},
      setSubtitles() {},
    };
  };
  const engine = venaryoHlsFallback(
    inner,
    async (selected, _signal, _lost, skipRelay) => {
      requests.push(selected);
      return skipRelay
        ? { url: 'https://video.example.test/index.m3u8', async close() {} }
        : {
            url: 'https://video.example.test/source.mp4',
            delivery: 'proxy',
            close: () => retired.promise,
          };
    }
  )(() => {}, {});
  engine.load(file);
  send(unsupported);
  await tick();
  engine.setPaused(true);
  engine.seek(8_000);
  send({ ...unsupported, positionMs: 5_000 });
  await tick();
  assert.equal(requests.length, 1);
  retired.resolve();
  await tick();
  assert.equal(requests.length, 2);
  assert.equal(loads[2].paused, true);
  assert.equal(loads[2].startMs, 8_000);
  engine.close();
});

test('keeps terminal failure type while reporting the observed managed HLS diagnostic', async () => {
  const h = harness();
  h.engine.load(file);
  h.send({
    type: 'failed',
    error: 'network',
    diagnostic: { reason: 'native-network' },
  });
  h.lease.resolve(h.converted);
  await tick();
  const diagnostic = { reason: 'hls-network', httpStatus: 503 } as const;
  h.send({ type: 'failed', error: 'HLS failed', diagnostic });
  assert.deepEqual(h.events, [
    { type: 'failed', error: 'network', diagnostic },
  ]);
});

test('denied preparation hands the latest explicit seek to the next native engine', async () => {
  const h = harness();
  h.engine.load(file);
  h.send({ ...unsupported, positionMs: 5_000 });
  h.engine.seek(8_000);
  h.lease.resolve(undefined);
  await tick();
  assert.deepEqual(h.events, [{ ...unsupported, positionMs: 8_000 }]);
});

test('a rejected managed renderer hands the latest explicit seek to the next native engine', async () => {
  const h = harness();
  h.engine.load(file);
  h.send({ ...unsupported, positionMs: 5_000 });
  h.engine.seek(8_000);
  h.lease.resolve(h.converted);
  await tick();
  h.send({ type: 'failed', error: 'HLS was rejected' });
  assert.deepEqual(h.events, [{ ...unsupported, positionMs: 8_000 }]);
});

test('managed reopening waits for the old grant to retire and a cancelled reopen cannot prepare', async () => {
  const retired = Promise.withResolvers<void>();
  const loads: EngineFile[] = [];
  let prepares = 0;
  let releases = 0;
  const inner: EngineFactory = () => ({
    load: (file) => loads.push(file),
    close() {},
    setPaused() {},
    seek() {},
    setVolume() {},
    setAudio() {},
    setSubtitle() {},
    setSubtitles() {},
  });
  const engine = venaryoHlsFallback(inner, async () => {
    prepares++;
    return {
      url: 'https://fixture.test/grant-' + prepares + '/index.m3u8',
      runtimeTicks: 40_000_000,
      close: () => {
        releases++;
        return retired.promise;
      },
    };
  })(() => {}, {});
  const selected: EngineFile = {
    ...file,
    source: { ...file.source, VenaryoRequiresMediation: true },
  };
  engine.load(selected);
  await tick();
  assert.equal(prepares, 1);
  engine.load({ ...selected, startMs: 12_000 });
  await tick();
  assert.equal(releases, 1);
  assert.equal(prepares, 1);
  engine.load({ ...selected, startMs: 18_000, paused: true });
  await tick();
  assert.equal(prepares, 1);
  retired.resolve();
  await tick();
  assert.equal(prepares, 2);
  assert.equal(loads.length, 2);
  assert.equal(loads[1].startMs, 18_000);
  assert.equal(loads[1].paused, true);
  engine.load(selected);
  engine.close();
  await tick();
  assert.equal(prepares, 2);
  assert.equal(releases, 2);
});

test('advisory audio repair keeps the original running during preparation and resumes the latest position', async () => {
  const h = harness();
  h.engine.load(file);
  h.send(start);
  h.send({ type: 'audio-decode-unobserved', positionMs: 11_000 });
  h.send({ type: 'position', positionMs: 12_000 });
  await tick();
  assert.equal(h.requestedRepair, true);
  assert.equal(h.loads.length, 1);
  h.lease.resolve({ ...h.converted, runtimeTicks: 600_000_000 });
  await tick();
  assert.equal(h.loads.length, 2);
  assert.equal(h.loads[1].startMs, 12_000);
  assert.equal(h.loads[1].progressiveVodHls, true);
  assert.equal(h.loads[1].headers, undefined);
  h.send(start);
  h.send({ type: 'audio-decode-unobserved', positionMs: 15_000 });
  await tick();
  assert.equal(h.preparations, 1);
  h.engine.close();
  assert.equal(h.released, 1);
});

test('denied or cancelled audio repair never reloads the working original', async () => {
  for (const cancel of [false, true]) {
    const h = harness();
    h.engine.load(file);
    h.send(start);
    h.send({ type: 'audio-decode-unobserved', positionMs: 11_000 });
    await tick();
    if (cancel) h.engine.seek(21_000);
    h.lease.resolve(
      cancel ? { ...h.converted, runtimeTicks: 600_000_000 } : undefined
    );
    await tick();
    assert.equal(h.loads.length, 1);
    assert.equal(h.signal?.aborted, true);
    h.send({ type: 'audio-decode-unobserved', positionMs: 22_000 });
    await tick();
    assert.equal(h.preparations, 1);
    h.engine.close();
  }
});

test('a failed audio repair restores the original once', async () => {
  const h = harness();
  h.engine.load(file);
  h.send(start);
  h.send({ type: 'audio-decode-unobserved', positionMs: 11_000 });
  h.lease.resolve({ ...h.converted, runtimeTicks: 600_000_000 });
  await tick();
  h.send({ type: 'failed', error: 'conversion failed' });
  assert.equal(h.loads.length, 3);
  assert.equal(h.loads[2].url, file.url);
  assert.equal(h.loads[2].startMs, 11_000);
  assert.equal(h.released, 1);
  h.engine.close();
});
