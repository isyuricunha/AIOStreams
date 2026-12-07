import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  StreamHealthEngine,
  type HealthSource,
  type AuthorizedProbeTransport,
} from './health.js';

const source: HealthSource = {
  principalScope: 'one',
  credentialScope: 'v1',
  url: 'fixture://one',
  headers: { Authorization: 'synthetic-test-value' },
};
const makeMedia = () =>
  Buffer.from([
    0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0,
  ]);
const media = () => new Response(makeMedia());
const once = (factory: () => Response) =>
  new StreamHealthEngine(async () => factory()).probe(source);

test('actual prefix, not mime, filename or size, produces a candidate only', async () => {
  const actual = await once(media);
  assert.equal(actual.verdict, 'reachable-media-candidate');
  assert.ok(
    actual.verdict === 'reachable-media-candidate' &&
      actual.medium === 'iso-bmff'
  );
  assert.equal(actual.range, 'ignored');
  assert.equal(
    (
      await once(
        () => new Response('tiny', { headers: { 'content-type': 'video/mp4' } })
      )
    ).verdict,
    'inconclusive'
  );
  assert.equal(
    (
      await once(
        () =>
          new Response('<!doctype html><p>Not available</p>', {
            headers: { 'content-type': 'video/mp4' },
          })
      )
    ).reason,
    'error-document'
  );
  assert.equal(
    (await once(() => new Response(' {"error":"unavailable"}'))).reason,
    'error-document'
  );
  for (const marker of [
    '#EXTM3U\n#EXT-X-VERSION:3\n',
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]),
  ]) {
    assert.equal(
      (await once(() => new Response(marker))).verdict,
      'reachable-media-candidate'
    );
  }
  assert.equal(
    (await once(() => new Response('#EXTM3U\nstream.mp3'))).verdict,
    'inconclusive'
  );
});

test('classifies status without echoing upstream response details', async () => {
  for (const [status, reason] of [
    [401, 'access-denied'],
    [403, 'access-denied'],
    [404, 'missing'],
    [410, 'missing'],
    [302, 'http-status'],
    [503, 'http-status'],
    [429, 'http-status'],
  ] as const) {
    const result = await once(
      () => new Response('private error details', { status })
    );
    assert.equal(result.reason, reason);
    assert.doesNotMatch(
      JSON.stringify(result),
      /fixture:|synthetic-test|private error/
    );
  }
  const failed = new StreamHealthEngine(async () => {
    throw Error('sensitive');
  });
  assert.equal((await failed.probe(source)).reason, 'transport');
});

test('partial responses must identify and supply the requested prefix', async () => {
  const partial = (range: string) =>
    new Response(makeMedia(), {
      status: 206,
      headers: { 'content-range': range },
    });
  assert.equal(
    (await once(() => partial('bytes 0-15/200000'))).range,
    'supported'
  );
  for (const header of [
    'bytes 0-15/15',
    'bytes 80-95/200000',
    'bytes 0-7000/8000',
    'bytes 0-30/100',
    'invalid',
  ]) {
    assert.equal(
      (await once(() => partial(header))).reason,
      'invalid-range',
      header
    );
  }
});

test('a bounded prefix immediately cancels bodies on ignored Range and exact chunk boundary', async () => {
  for (const chunkSize of [16, 1000]) {
    let reads = 0;
    let cancelled = false;
    const engine = new StreamHealthEngine(
      async (_, { byteLimit }) => {
        assert.equal(byteLimit, 16);
        return new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(stream) {
                reads++;
                const chunk = new Uint8Array(chunkSize);
                chunk.set(makeMedia());
                stream.enqueue(chunk);
              },
              cancel() {
                cancelled = true;
              },
            },
            { highWaterMark: 0 }
          )
        );
      },
      { byteLimit: 16 }
    );
    assert.equal(
      (await engine.probe(source)).verdict,
      'reachable-media-candidate'
    );
    assert.equal(reads, 1);
    assert.equal(cancelled, true);
  }
});

test('deduplicates equal inputs, isolates users, credentials, URL and forwarded header values', async () => {
  let calls = 0;
  const engine = new StreamHealthEngine(async () => {
    calls++;
    return media();
  });
  await Promise.all([
    engine.probe(source),
    engine.probe(source),
    engine.probe({ ...source }),
  ]);
  assert.equal(calls, 1);
  for (const req of [
    { ...source, principalScope: 'two' },
    { ...source, credentialScope: 'v2' },
    { ...source, url: 'fixture://two' },
    { ...source, headers: { Authorization: 'other' } },
  ]) {
    await engine.probe(req);
  }
  assert.equal(calls, 5);
  await engine.probe(source);
  assert.equal(calls, 5);
  assert.throws(
    () => engine.probe({ ...source, credentialScope: '' }),
    /scope/
  );
});

test('TTL expires, negative cache is separate and eviction is bounded', async () => {
  let calls = 0;
  const engine = new StreamHealthEngine(
    async () => {
      calls++;
      return new Response(null, { status: 404 });
    },
    { negativeTtlMs: 20, maxEntries: 1 }
  );
  await engine.probe(source);
  await engine.probe(source);
  assert.equal(calls, 1);
  await delay(35);
  await engine.probe(source);
  assert.equal(calls, 2);
  await engine.probe({ ...source, url: 'fixture://two' });
  await engine.probe(source);
  assert.equal(calls, 4);
  let transient = 0;
  const retry = new StreamHealthEngine(async () => {
    transient++;
    return new Response(null, { status: 503 });
  });
  await retry.probe(source);
  await retry.probe(source);
  assert.equal(transient, 2);
});

test('one cancelled subscriber does not abort others; last cancellation does abort shared transport', async () => {
  let release!: (r: Response) => void;
  let shared!: AbortSignal;
  const engine = new StreamHealthEngine((_, { signal }) => {
    shared = signal;
    return new Promise((resolve) => {
      release = resolve;
    });
  });
  const cancelA = new AbortController();
  const first = engine.probe(source, cancelA.signal);
  const second = engine.probe(source);
  cancelA.abort();
  assert.equal((await first).reason, 'cancelled');
  assert.equal(shared.aborted, false);
  release(media());
  assert.equal((await second).reason, 'media-prefix');

  const cancelB = new AbortController();
  const last = engine.probe(
    { ...source, url: 'fixture://next' },
    cancelB.signal
  );
  cancelB.abort();
  assert.equal((await last).reason, 'cancelled');
  assert.equal(shared.aborted, true);
  release(media());
});

test('timeout returns on deadline without unbounded in-flight work from a slow transport', async () => {
  let release!: (r: Response) => void;
  let shared!: AbortSignal;
  let calls = 0;
  const engine = new StreamHealthEngine(
    (_, { signal }) => {
      shared = signal;
      calls++;
      if (calls > 1) return Promise.resolve(media());
      return new Promise((resolve) => {
        release = resolve;
      });
    },
    { timeoutMs: 20, maxConcurrent: 1 }
  );
  const first = engine.probe(source);
  const other = { ...source, url: 'fixture://two' };
  assert.equal((await engine.probe(other)).reason, 'busy');
  assert.equal((await first).reason, 'timeout');
  assert.equal(shared.aborted, true);
  assert.equal((await engine.probe(other)).reason, 'busy');
  release(media());
  await delay(0);
  assert.equal((await engine.probe(source)).reason, 'media-prefix');
  assert.equal(calls, 2);
});

test('times out a stalled stream and cancels its unlocked body', async () => {
  let cancelled = false;
  const engine = new StreamHealthEngine(
    async () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        })
      ),
    { timeoutMs: 20 }
  );
  assert.equal((await engine.probe(source)).reason, 'timeout');
  assert.equal(cancelled, true);
});

test('pre-cancelled work never calls transport and safe limits cannot be disabled accidentally', async () => {
  let calls = 0;
  const transport: AuthorizedProbeTransport = async () => {
    calls++;
    return media();
  };
  const engine = new StreamHealthEngine(transport);
  assert.equal(
    (await engine.probe(source, AbortSignal.abort())).reason,
    'cancelled'
  );
  assert.equal(calls, 0);
  for (const options of [
    { maxConcurrent: 0 },
    { maxEntries: 10000 },
    { timeoutMs: Infinity },
    { byteLimit: -1 },
    { positiveTtlMs: NaN },
  ]) {
    assert.throws(() => new StreamHealthEngine(transport, options), RangeError);
  }
});

test('an empty chunk does not terminate a fragmented partial media response', async () => {
  const result = await once(
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array());
            controller.enqueue(makeMedia());
            controller.close();
          },
        }),
        { status: 206, headers: { 'content-range': 'bytes 0-15/16' } }
      )
  );
  assert.equal(result.verdict, 'reachable-media-candidate');
  assert.equal(result.range, 'supported');
});
