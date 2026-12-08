import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { request } from 'undici';
import { ExactSourceProber } from './exact-source-probe.js';
import { test } from 'node:test';
import { StreamHealthEngine, type HealthSource } from './health.js';
import {
  createHttpSourceOperations,
  createHttpSourceReader,
  HttpSourceError,
  type HttpSourceGrant,
} from './http-source.js';

const origin = 'https://media.example';
const grant: HttpSourceGrant = {
  principalScope: 'fixture-principal',
  credentialScope: 'fixture-version',
  origin,
  headers: ['authorization', 'cookie'],
};
const source: HealthSource = {
  principalScope: grant.principalScope,
  credentialScope: grant.credentialScope,
  url: `${origin}/file?fixture=opaque`,
  headers: { Authorization: 'Bearer synthetic', Cookie: 'fixture=test' },
};
const media = Buffer.alloc(5120);
Buffer.from([
  0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0,
]).copy(media);
const signal = () => new AbortController().signal;
const reason = (reason: HttpSourceError['reason']) => (error: unknown) =>
  error instanceof HttpSourceError && error.reason === reason;
const response = (
  statusCode: number,
  headers: Record<string, string> = {},
  body: Readable = Readable.from([])
) => ({ statusCode, headers, body });

function partial(
  start: number,
  end: number,
  etag = '"fixture-v1"',
  bytes = media.subarray(start, end)
) {
  return response(
    206,
    {
      'content-range': `bytes ${start}-${end - 1}/${media.length}`,
      'content-length': String(end - start),
      etag,
    },
    Readable.from([bytes])
  );
}

test('works with the health engine and caps a range-ignoring upstream prefix', async () => {
  let reads = 0;
  const body = Readable.from(
    (function* () {
      reads++;
      yield media;
      reads++;
      yield Buffer.alloc(16384);
    })(),
    { objectMode: false, highWaterMark: 1 }
  );
  const reader = createHttpSourceOperations(
    [grant],
    {},
    async (_grant, _url, headers) => {
      assert.equal(headers.range, 'bytes=0-4095');
      assert.equal(headers['accept-encoding'], 'identity');
      return response(200, {}, body);
    }
  );
  const result = await new StreamHealthEngine(reader.probeTransport).probe(
    source
  );
  assert.equal(result.verdict, 'reachable-media-candidate');
  assert.equal(result.range, 'ignored');
  assert.equal(reads, 1);
  assert.equal(body.destroyed, true);
});

test('partial samples require EOF at the declared range boundary', async () => {
  const reader = (chunks: Buffer[]) =>
    createHttpSourceOperations([grant], {}, async () =>
      response(
        206,
        {
          'content-range': `bytes 0-4095/${media.length}`,
          etag: '"fixture-v1"',
        },
        Readable.from(chunks)
      )
    );
  const prefix = media.subarray(0, 4096);
  const exact = reader([prefix.subarray(0, 2048), prefix.subarray(2048)]);
  const sample = await exact.probeTransport(source, {
    byteLimit: 4096,
    signal: signal(),
  });
  assert.deepEqual(Buffer.from(await sample.arrayBuffer()), prefix);

  const inconsistent = reader([prefix, Buffer.alloc(1)]);
  await assert.rejects(
    inconsistent.probeTransport(source, { byteLimit: 4096, signal: signal() }),
    reason('invalid-range')
  );
  await assert.rejects(
    inconsistent.openProgressiveReader(source, signal()),
    reason('invalid-range')
  );
});

test('partial samples respect cancellation while waiting for EOF', async () => {
  const controller = new AbortController();
  let read!: () => void;
  const awaitingEof = new Promise<void>((resolve) => {
    read = resolve;
  });
  const reader = createHttpSourceOperations(
    [grant],
    {},
    async (_grant, _url, _headers, abort) => {
      const body = new Readable({
        read() {
          read();
        },
      });
      body.push(media.subarray(0, 4096));
      abort.addEventListener('abort', () => body.destroy(), { once: true });
      return response(
        206,
        { 'content-range': `bytes 0-4095/${media.length}` },
        body
      );
    }
  );
  const sample = reader.probeTransport(source, {
    byteLimit: 4096,
    signal: controller.signal,
  });
  await awaitingEof;
  controller.abort();
  await assert.rejects(sample, reason('cancelled'));
});

test('empty policy and mismatched scopes or ungranted headers make no request', async () => {
  const empty = createHttpSourceReader([]);
  await assert.rejects(
    empty.probeTransport(source, { byteLimit: 4096, signal: signal() }),
    reason('not-authorized')
  );
  await empty.close();
  const reader = createHttpSourceOperations([grant], {}, async () =>
    assert.fail('Unexpected send')
  );
  for (const unapproved of [
    { ...source, principalScope: 'different' },
    { ...source, credentialScope: 'different' },
    { ...source, url: 'https://another.example/file' },
    { ...source, headers: { referer: 'https://media.example/' } },
  ]) {
    await assert.rejects(
      reader.probeTransport(unapproved, { byteLimit: 4096, signal: signal() }),
      reason('not-authorized')
    );
  }
});

test('same-origin redirect retains only scoped headers and hides response credentials', async () => {
  let count = 0;
  const reader = createHttpSourceOperations(
    [grant],
    {},
    async (_, url, headers) => {
      assert.equal(headers.authorization, 'Bearer synthetic');
      assert.equal(headers.cookie, 'fixture=test');
      count++;
      if (count === 1) return response(307, { location: '/approved-media' });
      assert.equal(url.pathname, '/approved-media');
      return response(
        403,
        { 'set-cookie': 'unused=secret' },
        Readable.from(['diagnostic'])
      );
    }
  );
  const result = await reader.probeTransport(source, {
    byteLimit: 4096,
    signal: signal(),
  });
  assert.equal(result.status, 403);
  assert.equal(result.headers.get('set-cookie'), null);
  assert.equal(await result.text(), '');
  assert.equal(count, 2);
});

test('does not follow redirects beyond the granted origin, even to another configured origin', async () => {
  let calls = 0;
  const reader = createHttpSourceOperations(
    [grant, { ...grant, origin: 'https://cdn.example' }],
    {},
    async () => {
      calls++;
      return response(302, { location: 'https://cdn.example/file' });
    }
  );
  await assert.rejects(
    reader.probeTransport(source, { byteLimit: 4096, signal: signal() }),
    reason('not-authorized')
  );
  assert.equal(calls, 1);
});

test('validated seekable reader exposes only size and bounded stream reads with strong validation', async () => {
  const received: string[] = [];
  const reader = createHttpSourceOperations(
    [grant],
    {},
    async (_grant, _url, headers) => {
      received.push(headers.range);
      if (received.length === 1) return partial(0, 4096);
      assert.equal(headers['if-match'], '"fixture-v1"');
      return partial(8, 24);
    }
  );
  const file = await reader.openProgressiveReader(source, signal());
  assert.equal(file.size, media.length);
  assert.deepEqual(Object.keys(file).sort(), ['open', 'size']);
  const body = await file.open(8, 24, signal());
  const observed: Buffer[] = [];
  for await (const chunk of body) observed.push(chunk);
  assert.deepEqual(Buffer.concat(observed), media.subarray(8, 24));
  assert.deepEqual(received, ['bytes=0-4095', 'bytes=8-23']);
});

test('range acquisition refuses unstable representations, short reads and ignored Range', async () => {
  const reader = createHttpSourceOperations([grant], {}, async () =>
    response(200, {}, Readable.from([media]))
  );
  await assert.rejects(
    reader.openProgressiveReader(source, signal()),
    reason('invalid-range')
  );
  const noValidator = createHttpSourceOperations([grant], {}, async () =>
    partial(0, 4096, 'W/"weak"')
  );
  await assert.rejects(
    noValidator.openProgressiveReader(source, signal()),
    reason('invalid-range')
  );
  for (const [next, expected] of [
    [partial(4, 10, '"fixture-v2"'), 'changed'],
    [partial(0, 10), 'invalid-range'],
    [response(412), 'changed'],
  ] as const) {
    let requests = 0;
    const configured = createHttpSourceOperations([grant], {}, async () =>
      ++requests === 1 ? partial(0, 4096) : next
    );
    const file = await configured.openProgressiveReader(source, signal());
    await assert.rejects(file.open(4, 10, signal()), reason(expected));
  }
  let requests = 0;
  const truncated = createHttpSourceOperations([grant], {}, async () =>
    ++requests === 1
      ? partial(0, 4096)
      : partial(4, 10, '"fixture-v1"', media.subarray(4, 7))
  );
  const file = await truncated.openProgressiveReader(source, signal());
  const body = await file.open(4, 10, signal());
  await assert.rejects(async () => {
    for await (const _ of body) {
      /* drain local fixture */
    }
  }, reason('invalid-range'));
});

test('progressive path does not return a playlist or non-media response to the worker', async () => {
  for (const [contentType, data] of [
    ['application/vnd.apple.mpegurl', media],
    ['application/octet-stream', Buffer.from('#EXTM3U\n#EXT-X-VERSION:3\n')],
  ] as const) {
    const reader = createHttpSourceOperations([grant], {}, async () =>
      response(200, { 'content-type': contentType }, Readable.from([data]))
    );
    await assert.rejects(
      reader.probeTransport(source, { byteLimit: 4096, signal: signal() }),
      reason('unsupported-media')
    );
  }
  const opaque = createHttpSourceOperations([grant], {}, async () =>
    partial(0, 4096, '"fixture-v1"', Buffer.alloc(4096, 0x41))
  );
  await assert.rejects(
    opaque.openProgressiveReader(source, signal()),
    reason('unsupported-media')
  );
});

test('probe cancellation and range abandonment release limited capacity', async () => {
  let waiting = true;
  let contacted = 0;
  const reader = createHttpSourceOperations(
    [grant],
    { maxConcurrent: 1, timeoutMs: 50 },
    async (_grant, _url, headers, abort) => {
      contacted++;
      if (waiting) {
        return new Promise((_, reject) =>
          abort.addEventListener('abort', () => reject(abort.reason), {
            once: true,
          })
        );
      }
      return headers.range === 'bytes=0-4095'
        ? partial(0, 4096)
        : partial(4, 10);
    }
  );
  const controller = new AbortController();
  const first = reader.probeTransport(source, {
    byteLimit: 4096,
    signal: controller.signal,
  });
  await assert.rejects(
    reader.probeTransport(source, { byteLimit: 4096, signal: signal() }),
    reason('busy')
  );
  controller.abort();
  await assert.rejects(first, reason('cancelled'));
  assert.equal(contacted, 1);
  waiting = false;
  const file = await reader.openProgressiveReader(source, signal());
  const chunk = await file.open(4, 10, signal());
  await assert.rejects(file.open(4, 10, signal()), reason('busy'));
  const closed = new Promise<void>((resolve) => chunk.once('close', resolve));
  chunk.destroy();
  await closed;
  assert.equal(
    (await reader.probeTransport(source, { byteLimit: 4096, signal: signal() }))
      .status,
    206
  );
});

test('the exact opening yields one reusable reader with a separately owned lease', async () => {
  const requests: string[] = [];
  const transport = createHttpSourceOperations(
    [grant],
    {},
    async (_grant, url, headers) => {
      assert.equal(url.href, source.url);
      requests.push(headers.range);
      if (requests.length === 1) {
        assert.equal(headers['if-match'], undefined);
        return partial(0, 4096);
      }
      assert.equal(headers['if-match'], '"fixture-v1"');
      return partial(100, 120);
    }
  );
  const opening = new AbortController();
  const lease = new AbortController();
  const result = await transport.inspectProgressiveOpening(source, {
    signal: opening.signal,
    leaseSignal: lease.signal,
  });
  assert.equal(result.kind, 'opened');
  assert.deepEqual(requests, ['bytes=0-4095']);
  assert.equal(result.reader.size, media.length);
  assert.deepEqual(Object.keys(result.reader).sort(), ['open', 'size']);

  // Ending the successful request budget must not revoke its owner's reader.
  opening.abort();
  const bytes = await result.reader.open(100, 120, signal());
  assert.deepEqual(
    Buffer.concat(await bytes.toArray()),
    media.subarray(100, 120)
  );
  assert.deepEqual(requests, ['bytes=0-4095', 'bytes=100-119']);
  lease.abort();
  await assert.rejects(
    result.reader.open(100, 120, signal()),
    reason('cancelled')
  );
  assert.equal(requests.length, 2);
});

test('ordinary HTTP errors, empty responses and unconfirmed media never prove absence', async () => {
  for (const makeResponse of [
    () => response(401),
    () => response(403),
    () => response(404),
    () => response(410),
    () => response(412),
    () => response(416),
    () => response(429),
    () => response(500),
    () => response(200),
    () =>
      response(
        200,
        { 'content-type': 'text/html' },
        Readable.from(['<html>Fixture</html>'])
      ),
    () =>
      response(
        206,
        { 'content-range': 'bytes 0-4095/5120' },
        Readable.from([media.subarray(0, 4096)])
      ),
    () => partial(0, 4096, 'W/"weak"'),
    () => partial(0, 4096, '"fixture-v1"', Buffer.alloc(4096, 0x41)),
  ]) {
    let sent = 0;
    const transport = createHttpSourceOperations([grant], {}, async () => {
      sent++;
      return makeResponse();
    });
    const result = await transport.inspectProgressiveOpening(source, {
      signal: signal(),
    });
    assert.equal(result.kind, 'inconclusive');
    assert.deepEqual(Object.keys(result).sort(), ['kind', 'reason']);
    assert.equal(sent, 1);
  }
});

test('policy refusal, cancelled owner, and transport failure are inconclusive and sanitized', async () => {
  let sends = 0;
  const transport = createHttpSourceOperations([grant], {}, async () => {
    sends++;
    throw new Error('fixture diagnostic is not safe to surface');
  });
  assert.deepEqual(
    await transport.inspectProgressiveOpening(
      { ...source, credentialScope: 'another-credential' },
      { signal: signal() }
    ),
    { kind: 'inconclusive', reason: 'not-authorized' }
  );
  assert.deepEqual(
    await transport.inspectProgressiveOpening(source, {
      signal: signal(),
      leaseSignal: AbortSignal.abort(),
    }),
    { kind: 'inconclusive', reason: 'cancelled' }
  );
  assert.equal(sends, 0);
  assert.deepEqual(
    await transport.inspectProgressiveOpening(source, { signal: signal() }),
    { kind: 'inconclusive', reason: 'transport' }
  );
  assert.equal(sends, 1);
});

test('a deadline during the one exact opening stays inconclusive', async () => {
  // A fixture holds the event loop like a connected socket while the unref'ed deadline runs.
  const keepAlive = setInterval(() => {}, 1000);
  const transport = createHttpSourceOperations(
    [grant],
    { timeoutMs: 20 },
    async (_, __, ___, abort) => {
      return new Promise((_, reject) =>
        abort.addEventListener('abort', () => reject(abort.reason), {
          once: true,
        })
      );
    }
  );
  try {
    assert.deepEqual(
      await transport.inspectProgressiveOpening(source, { signal: signal() }),
      { kind: 'inconclusive', reason: 'timeout' }
    );
  } finally {
    clearInterval(keepAlive);
  }
});

test('an exact credentialed reader rejects even same-origin redirects without sending the credential again', async () => {
  const paths: string[] = [];
  const reader = createHttpSourceOperations(
    [grant],
    { rejectRedirects: true },
    async (_g, url, headers) => {
      paths.push(url.pathname);
      assert.equal(headers.authorization, 'Bearer synthetic');
      return response(307, { location: '/second' });
    }
  );
  await assert.rejects(
    reader.openProgressiveReader(source, signal()),
    reason('not-authorized')
  );
  assert.deepEqual(paths, ['/file']);
});

const resolvedOptions = {
  resolvedPublic: { excludedOrigin: 'https://player.example' },
};
const resolvedSource = {
  principalScope: 'fixture-viewer',
  credentialScope: 'public-direct',
  url: 'https://unlisted.example/media?signature=opaque',
};

test('server-resolved public sources need no static grant and preserve opaque URLs and scoped headers', async () => {
  const reader = createHttpSourceOperations(
    [],
    resolvedOptions,
    async (g, url, headers) => {
      assert.equal(g.origin.origin, 'https://unlisted.example');
      assert.equal(url.href, resolvedSource.url);
      assert.equal(headers.referer, 'https://provider.example');
      return partial(0, 4096);
    }
  );
  const file = await reader.openProgressiveReader(
    {
      ...resolvedSource,
      headers: { Referer: 'https://provider.example' },
    },
    signal()
  );
  assert.equal(file.size, media.length);
});

test('resolved public HTTP sources work without exposing cleartext credential headers', async () => {
  let calls = 0;
  const reader = createHttpSourceOperations(
    [],
    resolvedOptions,
    async (_, url, headers) => {
      calls++;
      assert.equal(url.protocol, 'http:');
      assert.equal(headers.authorization, undefined);
      return partial(0, 4096);
    }
  );
  const input = { ...resolvedSource, url: 'http://unlisted.example/file' };
  await reader.openProgressiveReader(input, signal());
  await assert.rejects(
    reader.openProgressiveReader(
      {
        ...input,
        headers: { Authorization: 'Bearer fixture' },
      },
      signal()
    ),
    reason('not-authorized')
  );
  assert.equal(calls, 1);
});

test('resolved redirects validate each new origin, drop all source headers, and forbid HTTPS downgrade', async () => {
  let calls = 0;
  const reader = createHttpSourceOperations(
    [],
    resolvedOptions,
    async (g, url, headers) => {
      calls++;
      assert.equal(g.origin.origin, url.origin);
      if (calls === 1) {
        assert.equal(headers.authorization, 'Bearer fixture');
        return response(302, {
          location: 'https://cdn.example/file?token=opaque',
        });
      }
      assert.equal(url.origin, 'https://cdn.example');
      assert.equal(headers.authorization, undefined);
      assert.equal(headers.referer, undefined);
      return partial(0, 4096);
    }
  );
  await reader.openProgressiveReader(
    {
      ...resolvedSource,
      headers: {
        Authorization: 'Bearer fixture',
        Referer: 'https://provider.example',
      },
    },
    signal()
  );
  assert.equal(calls, 2);
  for (const location of [
    'http://cdn.example/file',
    'https://127.0.0.1/file',
    'https://[::1]/file',
    'https://169.254.169.254/file',
    'https://player.example./file',
    'https://cdn.example:8443/file',
  ]) {
    let attempts = 0;
    const denied = createHttpSourceOperations([], resolvedOptions, async () => {
      attempts++;
      return response(302, { location });
    });
    await assert.rejects(
      denied.openProgressiveReader(resolvedSource, signal()),
      reason('not-authorized')
    );
    assert.equal(attempts, 1);
  }
});

test('resolved lane rejects private addresses, unsafe headers and other credential scopes before transport', async () => {
  const reader = createHttpSourceOperations([], resolvedOptions, async () => {
    assert.fail('forbidden source reached transport');
  });
  for (const url of [
    'http://127.1/file',
    'http://10.0.0.1/file',
    'http://100.64.0.1/file',
    'http://[::ffff:127.0.0.1]/file',
    'https://player.example/file',
    'https://user:pass@unlisted.example/file',
    'https://unlisted.example:444/file',
  ]) {
    await assert.rejects(
      reader.openProgressiveReader({ ...resolvedSource, url }, signal()),
      reason('not-authorized')
    );
  }
  for (const headers of [
    { Host: 'internal' },
    { Authorization: 'bad\nheader' },
  ]) {
    await assert.rejects(
      reader.openProgressiveReader({ ...resolvedSource, headers }, signal()),
      reason('not-authorized')
    );
  }
  await assert.rejects(
    reader.openProgressiveReader(
      {
        ...resolvedSource,
        credentialScope: 'private-sidecar',
      },
      signal()
    ),
    reason('not-authorized')
  );
});

test('a redirected representation validator travels only to the exact issuing URL', async () => {
  const destination = 'https://cdn.example/file?token=opaque';
  const seen: string[] = [];
  const reader = createHttpSourceOperations(
    [],
    resolvedOptions,
    async (_, url, headers) => {
      seen.push(url.href);
      if (url.href === resolvedSource.url) {
        assert.equal(headers['if-match'], undefined);
        return response(302, { location: destination });
      }
      assert.equal(url.href, destination);
      if (seen.length === 2) {
        assert.equal(headers['if-match'], undefined);
        return partial(0, 4096);
      }
      assert.equal(headers['if-match'], '"fixture-v1"');
      return partial(8, 24);
    }
  );
  const file = await reader.openProgressiveReader(resolvedSource, signal());
  const bytes = await file.open(8, 24, signal());
  assert.deepEqual(Buffer.concat(await bytes.toArray()), media.subarray(8, 24));
  assert.deepEqual(seen, [
    resolvedSource.url,
    destination,
    resolvedSource.url,
    destination,
  ]);
});

const oldModified = 'Mon, 07 Dec 2026 12:00:00 GMT';
const responseDate = 'Mon, 07 Dec 2026 12:02:00 GMT';

function datedPartial(
  start: number,
  end: number,
  extra: Record<string, string> = {}
) {
  return response(
    206,
    {
      'content-range': `bytes ${start}-${end - 1}/${media.length}`,
      'content-length': String(end - start),
      'last-modified': oldModified,
      date: responseDate,
      ...extra,
    },
    Readable.from([media.subarray(start, end)])
  );
}

test('public progressive source accepts a sufficiently old Last-Modified without ETag, conditionally reading the same bytes', async () => {
  let reads = 0;
  const reader = createHttpSourceOperations(
    [],
    resolvedOptions,
    async (_, url, headers) => {
      assert.equal(url.href, resolvedSource.url);
      if (++reads === 1) {
        assert.equal(headers['if-unmodified-since'], undefined);
        return datedPartial(0, 4096);
      }
      assert.equal(headers['if-unmodified-since'], oldModified);
      assert.equal(headers['if-match'], undefined);
      return datedPartial(16, 32);
    }
  );
  const file = await reader.openProgressiveReader(resolvedSource, signal());
  const stream = await file.open(16, 32, signal());
  assert.deepEqual(
    Buffer.concat(await stream.toArray()),
    media.subarray(16, 32)
  );
  assert.equal(reads, 2);
});

test('public Last-Modified fallback rejects absent, weak, ambiguous and too-recent validators', async () => {
  for (const extra of [
    { etag: 'W/"fixture"' },
    { etag: 'invalid' },
    { date: oldModified },
    { date: 'Mon, 07 Dec 2026 12:00:59 GMT' },
    { date: 'invalid' },
    { date: 'Sat, 01 Jan 10000 00:00:00 GMT' },
    { 'last-modified': '2026-12-07' },
    { 'last-modified': '' },
  ]) {
    const reader = createHttpSourceOperations([], resolvedOptions, async () =>
      datedPartial(0, 4096, extra)
    );
    await assert.rejects(
      reader.openProgressiveReader(resolvedSource, signal()),
      reason('missing-validator')
    );
  }
  const strict = createHttpSourceOperations([grant], {}, async () =>
    datedPartial(0, 4096)
  );
  await assert.rejects(
    strict.openProgressiveReader(source, signal()),
    reason('invalid-range')
  );
});

test('date-validated ranges fail before delivery if the validator, size or conditional status changes', async () => {
  for (const next of [
    () =>
      datedPartial(16, 32, {
        'last-modified': 'Mon, 07 Dec 2026 12:01:00 GMT',
      }),
    () => datedPartial(16, 32, { etag: '"different"' }),
    () => datedPartial(16, 32, { 'last-modified': '' }),
    () => datedPartial(16, 32, { 'content-range': 'bytes 16-31/5121' }),
    () => response(412),
  ]) {
    let count = 0;
    const reader = createHttpSourceOperations([], resolvedOptions, async () =>
      ++count === 1 ? datedPartial(0, 4096) : next()
    );
    const file = await reader.openProgressiveReader(resolvedSource, signal());
    await assert.rejects(file.open(16, 32, signal()), reason('changed'));
  }
});

test('date validator stays scoped to the exact final redirect URL', async () => {
  const destination = 'https://cdn.example/file';
  let reads = 0;
  const reader = createHttpSourceOperations(
    [],
    resolvedOptions,
    async (_, url, headers) => {
      if (url.href === resolvedSource.url) {
        assert.equal(headers['if-unmodified-since'], undefined);
        return response(302, { location: destination });
      }
      assert.equal(url.href, destination);
      if (++reads === 1) {
        assert.equal(headers['if-unmodified-since'], undefined);
        return datedPartial(0, 4096);
      }
      assert.equal(headers['if-unmodified-since'], oldModified);
      return datedPartial(16, 32);
    }
  );
  const file = await reader.openProgressiveReader(resolvedSource, signal());
  assert.deepEqual(
    Buffer.concat(await (await file.open(16, 32, signal())).toArray()),
    media.subarray(16, 32)
  );
  assert.equal(reads, 2);
});

test('public health recognizes an HLS prefix without following playlist entries or admitting it to progressive processing', async () => {
  const playlist = Buffer.from(
    '#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4,\nhttps://other.example/segment.ts\n'
  );
  let calls = 0;
  const reader = createHttpSourceOperations(
    [],
    resolvedOptions,
    async (_, url) => {
      assert.equal(url.href, resolvedSource.url);
      calls++;
      return response(
        200,
        { 'content-type': 'application/vnd.apple.mpegurl' },
        Readable.from([playlist])
      );
    }
  );
  const health = await new StreamHealthEngine(reader.probeTransport).probe(
    resolvedSource
  );
  assert.equal(health.verdict, 'reachable-media-candidate');
  assert.ok(
    health.verdict === 'reachable-media-candidate' && health.medium === 'hls'
  );
  assert.equal(calls, 1);
  await assert.rejects(
    reader.openProgressiveReader(resolvedSource, signal()),
    reason('unsupported-media')
  );
  assert.equal(calls, 2);
});

test('attachment delivery remains a media candidate without leaking upstream filenames', async () => {
  const reader = createHttpSourceOperations([], resolvedOptions, async () =>
    response(
      200,
      {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="fixture-secret.mp4"',
      },
      Readable.from([media])
    )
  );
  const health = await new StreamHealthEngine(reader.probeTransport).probe(
    resolvedSource
  );
  assert.equal(health.verdict, 'reachable-media-candidate');
  assert.equal(health.disposition, 'attachment');
  assert.doesNotMatch(JSON.stringify(health), /fixture-secret/);
  assert.equal(health.range, 'ignored');
});

test('public opening diagnoses Range, missing validators, provider documents and status separately', async () => {
  const cases = [
    [() => response(200, {}, Readable.from([media])), 'range-ignored'],
    [() => partial(0, 4096, 'W/"fixture"'), 'missing-validator'],
    [
      () =>
        response(
          200,
          { 'content-type': 'video/mp4' },
          Readable.from([Buffer.from('<html>denied</html>')])
        ),
      'error-document',
    ],
    [
      () =>
        response(200, {}, Readable.from([Buffer.from('{"error":"network"}')])),
      'error-document',
    ],
    [() => response(403), 'access-denied'],
    [() => response(404), 'missing'],
    [() => response(503), 'http-status'],
  ] as const;
  for (const [makeResponse, expected] of cases) {
    const reader = createHttpSourceOperations([], resolvedOptions, async () =>
      makeResponse()
    );
    const result = await reader.inspectProgressiveOpening(resolvedSource, {
      signal: signal(),
    });
    assert.deepEqual(result, { kind: 'inconclusive', reason: expected });
  }
});

test(
  'real HTTP range responses without ETag feed native FFprobe with a date-bound representation',
  {
    timeout: 30_000,
    skip: ['/usr/bin/ffmpeg', '/usr/bin/ffprobe'].some(
      (bin) =>
        spawnSync(bin, ['-version'], { timeout: 2000, stdio: 'ignore' })
          .status !== 0
    ),
  },
  async () => {
    const fixture = spawnSync(
      '/usr/bin/ffmpeg',
      [
        '-v',
        'error',
        '-nostdin',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=160x96:rate=12',
        '-t',
        '2',
        '-c:v',
        'libx264',
        '-threads:v',
        '1',
        '-an',
        '-movflags',
        'frag_keyframe+empty_moov',
        '-f',
        'mp4',
        'pipe:1',
      ],
      { timeout: 10_000, maxBuffer: 1024 * 1024 }
    );
    assert.equal(fixture.status, 0, fixture.stderr?.toString());
    const bytes = fixture.stdout;
    assert(bytes.length > 4096);
    const received: Array<{ range: string; condition?: string }> = [];
    let rejectAfter: number | undefined;
    const server = createServer((req, res) => {
      if (
        req.headers.authorization !== 'Bearer fixture-only' ||
        req.headers.referer !== 'https://provider.example.test'
      ) {
        res.writeHead(403).end();
        return;
      }
      const range = req.headers.range ?? '';
      if (rejectAfter !== undefined && received.length >= rejectAfter) {
        res.writeHead(412).end();
        return;
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      received.push({ range, condition: req.headers['if-unmodified-since'] });
      if (!match) {
        res.writeHead(400).end();
        return;
      }
      if (
        req.headers['if-unmodified-since'] &&
        req.headers['if-unmodified-since'] !== oldModified
      ) {
        res.writeHead(412).end();
        return;
      }
      const start = Number(match[1]);
      const end = Math.min(Number(match[2]) + 1, bytes.length);
      res.writeHead(206, {
        date: responseDate,
        'last-modified': oldModified,
        'content-range': `bytes ${start}-${end - 1}/${bytes.length}`,
        'content-length': end - start,
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="fixture.mp4"',
      });
      res.end(bytes.subarray(start, end));
    });
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const address = server.address();
    assert(address && typeof address === 'object');
    const probe = new ExactSourceProber({ ffprobePath: '/usr/bin/ffprobe' });
    try {
      // Test-only wire adapter to an owned loopback fixture. Production public
      // reader still rejects loopback and uses restricted socket DNS resolution.
      const reader = createHttpSourceOperations(
        [],
        resolvedOptions,
        async (_, url, headers, abort) => {
          assert.equal(url.href, resolvedSource.url);
          return request(`http://127.0.0.1:${address.port}/fixture`, {
            method: 'GET',
            headers,
            signal: abort,
          });
        }
      );
      const file = await reader.openProgressiveReader(
        {
          ...resolvedSource,
          headers: {
            Authorization: 'Bearer fixture-only',
            Referer: 'https://provider.example.test',
          },
        },
        signal()
      );
      const observed = await probe.probe(file);
      assert.equal(observed.container, 'mp4');
      assert.equal(observed.tracks[0].codec, 'h264');
      assert.equal(observed.size, bytes.length);
      assert(received.length >= 2);
      assert.equal(received[0].condition, undefined);
      assert(received.slice(1).every((r) => r.condition === oldModified));
      // Allow the second probe's prefix; fail the native FFprobe's subsequent HTTP request.
      rejectAfter = received.length + 1;
      await assert.rejects(
        probe.probe(file),
        (error: unknown) =>
          error instanceof Error &&
          'httpReason' in error &&
          error.httpReason === 'changed'
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
);

test('ambiguous advisory headers cannot invalidate a media prefix or a strong ETag opening', async () => {
  const make = () => {
    const part = partial(0, 4096);
    return {
      ...part,
      headers: {
        ...part.headers,
        'content-disposition': ['inline', 'attachment'],
        'last-modified': [oldModified, oldModified],
        date: [responseDate, responseDate],
      },
    };
  };
  const reader = createHttpSourceOperations([], resolvedOptions, async () =>
    make()
  );
  const health = await new StreamHealthEngine(reader.probeTransport).probe(
    resolvedSource
  );
  assert.equal(health.verdict, 'reachable-media-candidate');
  assert.equal(health.disposition, undefined);
  const opened = await reader.openProgressiveReader(resolvedSource, signal());
  assert.equal(opened.size, media.length);
  const noTag = createHttpSourceOperations([], resolvedOptions, async () => {
    const part = make();
    return { ...part, headers: { ...part.headers, etag: undefined } };
  });
  assert.equal(
    (await new StreamHealthEngine(noTag.probeTransport).probe(resolvedSource))
      .verdict,
    'reachable-media-candidate'
  );
});

test('public status failures after opening remain distinct from invalid ranges', async () => {
  for (const [status, expected] of [
    [401, 'access-denied'],
    [403, 'access-denied'],
    [404, 'missing'],
    [410, 'missing'],
    [503, 'http-status'],
    [200, 'range-ignored'],
  ] as const) {
    let count = 0;
    const reader = createHttpSourceOperations([], resolvedOptions, async () =>
      ++count === 1 ? partial(0, 4096) : response(status)
    );
    const file = await reader.openProgressiveReader(resolvedSource, signal());
    await assert.rejects(file.open(16, 32, signal()), reason(expected));
  }
});
