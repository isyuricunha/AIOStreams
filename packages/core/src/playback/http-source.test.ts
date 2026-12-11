import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { Pool, request } from 'undici';
import { rootCertificates } from 'node:tls';
import { ExactSourceProber } from './exact-source-probe.js';
import { HlsWorker } from './hls-worker.js';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { StreamHealthEngine, type HealthSource } from './health.js';
import {
  createHttpSourceOperations,
  createHttpSourceReader,
  HttpSourceError,
  mediaTlsOptions,
  requestWithMediaTlsCompatibility,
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

test('single-response sequential fallback reads only demanded bytes, preserves identity and releases its one slot', async () => {
  const content = Buffer.concat([media, Buffer.alloc(8192, 0x42)]);
  let requests = 0;
  let pulled = 0;
  const reader = createHttpSourceOperations(
    [],
    resolvedOptions,
    async (_, url, headers) => {
      requests++;
      assert.equal(url.href, resolvedSource.url);
      assert.equal(headers.range, undefined);
      assert.equal(headers['if-match'], undefined);
      assert.equal(headers['if-unmodified-since'], undefined);
      return response(
        200,
        {
          'content-length': String(content.length),
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment',
        },
        Readable.from(
          (function* () {
            for (let i = 0; i < content.length; i += 1024) {
              pulled += Math.min(1024, content.length - i);
              yield content.subarray(i, i + 1024);
            }
          })(),
          { objectMode: false, highWaterMark: 1 }
        )
      );
    }
  );
  const options = { signal: signal(), maxBytes: 32768, probeBytes: 4096 };
  try {
    const file = await reader.openSequentialReader(resolvedSource, options);
    assert.equal(file.size, content.length);
    assert(
      pulled < content.length,
      'opening must not fetch the whole representation'
    );
    await assert.rejects(
      file.open(4096, 4097, signal()),
      reason('sequential-limit')
    );
    await assert.rejects(
      reader.openSequentialReader(resolvedSource, options),
      reason('busy')
    );
    const prefix = await file.open(0, 16, signal());
    assert.deepEqual(
      Buffer.concat(await prefix.toArray()),
      content.subarray(0, 16)
    );
    file.enablePlayback();
    const [a, b] = await Promise.all([
      file.open(7000, 7300, signal()),
      file.open(200, 300, signal()),
    ]);
    assert.deepEqual(
      Buffer.concat(await a.toArray()),
      content.subarray(7000, 7300)
    );
    assert.deepEqual(
      Buffer.concat(await b.toArray()),
      content.subarray(200, 300)
    );
    const tail = await file.open(8000, content.length, signal());
    assert.deepEqual(
      Buffer.concat(await tail.toArray()),
      content.subarray(8000)
    );
    assert.equal(requests, 1);
    await file.close();
    const next = await reader.openSequentialReader(resolvedSource, options);
    await next.close();
    assert.equal(requests, 2);
  } finally {
    await reader.closeSequentialReader();
  }
});

test('sequential source rejects absent, oversized or malformed lengths, non-media, partial and private responses', async () => {
  const options = { signal: signal(), maxBytes: 8192, probeBytes: 4096 };
  for (const [status, headers, bytes, expected] of [
    [200, {}, media, 'sequential-limit'],
    [200, { 'content-length': '999999' }, media, 'sequential-limit'],
    [200, { 'content-length': '5e3' }, media, 'sequential-limit'],
    [
      200,
      { 'content-length': String(media.length), 'content-encoding': 'gzip' },
      media,
      'unsupported-media',
    ],
    [
      200,
      { 'content-length': '32' },
      Buffer.alloc(32, 0x61),
      'unsupported-media',
    ],
    [206, { 'content-length': String(media.length) }, media, 'http-status'],
    [403, {}, media, 'access-denied'],
  ] as const) {
    const reader = createHttpSourceOperations([], resolvedOptions, async () =>
      response(status, headers, Readable.from([bytes]))
    );
    await assert.rejects(
      reader.openSequentialReader(resolvedSource, options),
      reason(expected)
    );
    await reader.closeSequentialReader();
  }
  const strict = createHttpSourceOperations([grant], {}, async () => {
    assert.fail('sequential private source must not reach transport');
  });
  await assert.rejects(
    strict.openSequentialReader(source, options),
    reason('not-authorized')
  );
});

test('single-response fallback rejects truncated and overlong data without reopening', async () => {
  for (const content of [
    media.subarray(0, 4500),
    Buffer.concat([media, Buffer.alloc(1)]),
  ]) {
    let requests = 0;
    const reader = createHttpSourceOperations([], resolvedOptions, async () => {
      requests++;
      return response(
        200,
        { 'content-length': String(media.length) },
        Readable.from([content.subarray(0, 4096), content.subarray(4096)])
      );
    });
    try {
      const file = await reader.openSequentialReader(resolvedSource, {
        signal: signal(),
        maxBytes: 8192,
        probeBytes: 4096,
      });
      file.enablePlayback();
      await assert.rejects(
        file.open(4096, media.length, signal()),
        reason('changed')
      );
      assert.equal(requests, 1);
    } finally {
      await reader.closeSequentialReader();
    }
  }
});

test('cancellation retires the sequential response and frees its slot', async () => {
  const controller = new AbortController();
  const bodies: Readable[] = [];
  const reader = createHttpSourceOperations([], resolvedOptions, async () => {
    const body = Readable.from([media.subarray(0, 4096), media.subarray(4096)]);
    bodies.push(body);
    return response(200, { 'content-length': String(media.length) }, body);
  });
  const options = {
    signal: controller.signal,
    maxBytes: 8192,
    probeBytes: 4096,
  };
  const file = await reader.openSequentialReader(resolvedSource, options);
  controller.abort();
  await file.close();
  assert.equal(bodies[0].destroyed, true);
  await assert.rejects(file.open(0, 16, signal()), reason('cancelled'));
  const next = await reader.openSequentialReader(resolvedSource, {
    ...options,
    signal: signal(),
  });
  await next.close();
  assert.equal(bodies.length, 2);
});

test(
  'real FFprobe and FFmpeg remux a single HTTP 200 representation without Range or validators',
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
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000',
        '-t',
        '3',
        '-c:v',
        'libx264',
        '-threads:v',
        '1',
        '-g',
        '12',
        '-c:a',
        'aac',
        '-movflags',
        'frag_keyframe+empty_moov',
        '-f',
        'mp4',
        'pipe:1',
      ],
      { timeout: 10000, maxBuffer: 1024 * 1024 }
    );
    assert.equal(fixture.status, 0, fixture.stderr?.toString());
    const bytes = fixture.stdout;
    let requests = 0;
    const server = createServer((req, res) => {
      requests++;
      assert.equal(req.headers.range, undefined);
      assert.equal(req.headers.authorization, 'Bearer synthetic-only');
      res.writeHead(200, {
        'content-length': bytes.length,
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="fixture.mp4"',
      });
      res.end(bytes);
    });
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const address = server.address();
    assert(address && typeof address === 'object');
    const root = await mkdtemp(join(tmpdir(), 'venaryo-sequential-test-'));
    const worker = new HlsWorker({
      ffmpegPath: '/usr/bin/ffmpeg',
      maxInputBytes: 1024 * 1024,
    });
    // Test-only loopback wire adapter. Public production socket authorization remains intact.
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
    try {
      const file = await reader.openSequentialReader(
        {
          ...resolvedSource,
          headers: { Authorization: 'Bearer synthetic-only' },
        },
        {
          signal: signal(),
          maxBytes: 1024 * 1024,
          probeBytes: 1024 * 1024,
        }
      );
      const probe = new ExactSourceProber({ ffprobePath: '/usr/bin/ffprobe' });
      const observed = await probe.probe(file);
      assert.equal(observed.container, 'mp4');
      assert.equal(observed.tracks[0].codec, 'h264');
      assert.equal(observed.tracks[1].codec, 'aac');
      file.enablePlayback();
      const job = worker.start(
        {
          reader: file,
          format: observed.format,
          durationSeconds: observed.durationSeconds,
        },
        {
          mode: 'remux',
          container: 'mpegts',
          video: { index: 0, codec: 'h264', action: 'copy' },
          audio: { index: 1, codec: 'aac', action: 'copy' },
        }
      );
      const artifact = await job.ready;
      await job.done;
      const manifest = await artifact.open('index.m3u8');
      assert(manifest);
      const playlist = Buffer.concat(
        await manifest.stream.toArray()
      ).toString();
      assert.match(playlist, /#EXT-X-ENDLIST/);
      await writeFile(join(root, 'index.m3u8'), playlist);
      for (const name of playlist
        .split('\n')
        .filter((line) => line.startsWith('segment-'))) {
        const segment = await artifact.open(name);
        assert(segment);
        await writeFile(
          join(root, name),
          Buffer.concat(await segment.stream.toArray())
        );
      }
      const decoded = spawnSync(
        '/usr/bin/ffmpeg',
        [
          '-nostdin',
          '-xerror',
          '-v',
          'error',
          '-i',
          join(root, 'index.m3u8'),
          '-map',
          '0:v:0',
          '-map',
          '0:a:0',
          '-f',
          'null',
          '-',
        ],
        { timeout: 10000 }
      );
      assert.equal(decoded.status, 0, decoded.stderr?.toString());
      assert.equal(requests, 1);
      await file.close();
      await artifact.release();
    } finally {
      await worker.close();
      await reader.closeSequentialReader();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }
);

test('sequential opening distinguishes transport errors from a deadline', async () => {
  const transport = createHttpSourceOperations(
    [],
    resolvedOptions,
    async () => {
      throw new Error('synthetic connection reset');
    }
  );
  const options = { signal: signal(), maxBytes: 8192, probeBytes: 4096 };
  await assert.rejects(
    transport.openSequentialReader(resolvedSource, options),
    reason('transport')
  );
  await transport.closeSequentialReader();

  const timeout = createHttpSourceOperations(
    [],
    { ...resolvedOptions, timeoutMs: 25 },
    async (_, __, ___, abort) => {
      await new Promise<void>((_, reject) =>
        abort.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        })
      );
      throw new Error('unreachable');
    }
  );
  await assert.rejects(
    timeout.openSequentialReader(resolvedSource, options),
    reason('timeout')
  );
  await timeout.closeSequentialReader();
});

test('cancelled loopback range preserves the single upstream body for a later seek', async () => {
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let requests = 0;
  const reader = createHttpSourceOperations(
    [],
    { ...resolvedOptions, timeoutMs: 100 },
    async () => {
      requests++;
      return response(
        200,
        { 'content-length': String(media.length) },
        Readable.from(
          (async function* () {
            yield media.subarray(0, 4096);
            arrived.resolve();
            await release.promise;
            yield media.subarray(4096);
          })(),
          { objectMode: false, highWaterMark: 1 }
        )
      );
    }
  );
  try {
    const file = await reader.openSequentialReader(resolvedSource, {
      signal: signal(),
      maxBytes: 8192,
      probeBytes: 4096,
    });
    file.enablePlayback();
    const controller = new AbortController();
    const demand = file.open(4096, 4200, controller.signal);
    await arrived.promise;
    controller.abort();
    await assert.rejects(demand, reason('cancelled'));
    await new Promise((resolve) => setTimeout(resolve, 150));
    const cached = await file.open(0, 16, signal());
    assert.deepEqual(
      Buffer.concat(await cached.toArray()),
      media.subarray(0, 16)
    );
    release.resolve();
    const next = await file.open(4096, media.length, signal());
    assert.deepEqual(Buffer.concat(await next.toArray()), media.subarray(4096));
    assert.equal(requests, 1);
    await file.close();
  } finally {
    release.resolve();
    await reader.closeSequentialReader();
  }
});

test('idle upstream error releases the sole spool slot without another read', async () => {
  const bodies: Readable[] = [];
  const reader = createHttpSourceOperations([], resolvedOptions, async () => {
    const body = new Readable({ read() {} });
    body.push(media.subarray(0, 4096));
    bodies.push(body);
    return response(200, { 'content-length': String(media.length) }, body);
  });
  const options = { signal: signal(), maxBytes: 8192, probeBytes: 4096 };
  try {
    await reader.openSequentialReader(resolvedSource, options);
    bodies[0].destroy(new Error('synthetic origin reset'));
    let next;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        next = await reader.openSequentialReader(resolvedSource, options);
        break;
      } catch (error) {
        if (!reason('busy')(error)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    assert(next, 'idle error must retire the old spool');
    assert.equal(bodies.length, 2);
    await next.close();
  } finally {
    await reader.closeSequentialReader();
  }
});

test('certificate failures remain inconclusive, sanitized and uncached', async () => {
  for (const [code, expected] of [
    ['DEPTH_ZERO_SELF_SIGNED_CERT', 'tls-untrusted'],
    ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'tls-untrusted'],
    ['CERT_HAS_EXPIRED', 'tls-expired'],
    ['CERT_NOT_YET_VALID', 'tls-expired'],
    ['ERR_TLS_CERT_ALTNAME_INVALID', 'tls-identity'],
    ['CERT_REVOKED', 'tls-invalid'],
    ['ECONNRESET', 'transport'],
  ] as const) {
    let attempts = 0;
    const reader = createHttpSourceOperations([], resolvedOptions, async () => {
      attempts++;
      throw new Error('fixture private URL', {
        cause: Object.assign(new Error('fixture certificate details'), {
          code,
        }),
      });
    });
    const health = new StreamHealthEngine(reader.probeTransport);
    for (let i = 0; i < 2; i++) {
      const result = await health.probe(resolvedSource);
      assert.equal(result.verdict, 'inconclusive');
      assert.equal(result.reason, expected);
      assert.doesNotMatch(
        JSON.stringify(result),
        /fixture private|certificate details/
      );
      // Let the completed health flight retire before the next probe.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(attempts, 2);
    assert.deepEqual(
      await reader.inspectProgressiveOpening(resolvedSource, {
        signal: signal(),
      }),
      {
        kind: 'inconclusive',
        reason: expected,
      }
    );
  }
});

test(
  'real TLS requires trust and accepts an explicitly scoped certificate',
  {
    timeout: 15000,
    skip:
      spawnSync('openssl', ['version'], { stdio: 'ignore', timeout: 2000 })
        .status !== 0,
  },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'venaryo-tls-test-'));
    let server: ReturnType<typeof createTlsServer> | undefined;
    let pool: Pool | undefined;
    let wrongName: Pool | undefined;
    try {
      const generated = spawnSync(
        'openssl',
        [
          'req',
          '-x509',
          '-nodes',
          '-newkey',
          'rsa:2048',
          '-days',
          '1',
          '-subj',
          '/CN=fixture.invalid',
          '-addext',
          'subjectAltName=IP:127.0.0.1',
          '-keyout',
          join(dir, 'key.pem'),
          '-out',
          join(dir, 'cert.pem'),
        ],
        { stdio: 'ignore', timeout: 5000 }
      );
      assert.equal(generated.status, 0);
      let requests = 0;
      server = createTlsServer(
        {
          key: await readFile(join(dir, 'key.pem')),
          cert: await readFile(join(dir, 'cert.pem')),
        },
        (_, res) => {
          requests++;
          res.writeHead(206, {
            'content-range': 'bytes 0-4095/5120',
            'content-length': '4096',
            etag: '"fixture-v1"',
          });
          res.end(media.subarray(0, 4096));
        }
      );
      const listening = once(server, 'listening');
      server.listen(0, '127.0.0.1');
      await listening;
      const addr = server.address();
      assert(addr && typeof addr === 'object');
      // Test-only local wire seam. The production destination guard remains intact.
      const reader = createHttpSourceOperations(
        [],
        resolvedOptions,
        async (_, url, headers, abort) => {
          assert.equal(url.href, resolvedSource.url);
          return request('https://127.0.0.1:' + addr.port + '/fixture', {
            method: 'GET',
            headers,
            signal: abort,
          });
        }
      );
      const result = await reader.inspectProgressiveOpening(resolvedSource, {
        signal: signal(),
      });
      assert.deepEqual(result, {
        kind: 'inconclusive',
        reason: 'tls-untrusted',
      });
      assert.equal(requests, 0);
      const tlsCa = await readFile(join(dir, 'cert.pem'), 'utf8');
      const scopedGrant = {
        principalScope: resolvedSource.principalScope,
        credentialScope: resolvedSource.credentialScope,
        origin: new URL(resolvedSource.url).origin,
        tlsCa,
      };
      const scoped = createHttpSourceOperations(
        [scopedGrant],
        resolvedOptions,
        async (g, _, headers, abort) => {
          assert.equal(g.tlsCa, tlsCa);
          pool ??= new Pool('https://127.0.0.1:' + addr.port, {
            connect: mediaTlsOptions(g.tlsCa),
          });
          return pool.request({
            path: '/fixture',
            method: 'GET',
            headers,
            signal: abort,
          });
        }
      );
      assert.equal(
        (
          await scoped.inspectProgressiveOpening(resolvedSource, {
            signal: signal(),
          })
        ).kind,
        'opened'
      );
      assert.equal(requests, 1);
      wrongName = new Pool('https://127.0.0.1:' + addr.port, {
        connect: { ...mediaTlsOptions(tlsCa), servername: 'wrong.example' },
      });
      await assert.rejects(
        wrongName.request({ path: '/fixture', method: 'GET' }),
        (error: unknown) =>
          (error as NodeJS.ErrnoException).code ===
          'ERR_TLS_CERT_ALTNAME_INVALID'
      );
      assert.equal(requests, 1);
      const redirected = createHttpSourceOperations(
        [scopedGrant],
        resolvedOptions,
        async (g, url) => {
          if (url.href === resolvedSource.url) {
            assert.equal(g.tlsCa, tlsCa);
            return response(302, { location: 'https://cdn.example/fixture' });
          }
          assert.equal(g.tlsCa, undefined);
          return partial(0, 4096);
        }
      );
      assert.equal(
        (
          await redirected.inspectProgressiveOpening(resolvedSource, {
            signal: signal(),
          })
        ).kind,
        'opened'
      );
      const unrelated = createHttpSourceOperations(
        [scopedGrant],
        resolvedOptions,
        async (g) => {
          assert.equal(g.tlsCa, undefined);
          return partial(0, 4096);
        }
      );
      assert.equal(
        (
          await unrelated.inspectProgressiveOpening(
            {
              ...resolvedSource,
              principalScope: 'other-profile',
            },
            { signal: signal() }
          )
        ).kind,
        'opened'
      );
    } finally {
      await pool?.destroy();
      await wrongName?.destroy();
      if (server) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      await rm(dir, { recursive: true, force: true });
    }
  }
);

test('ordinary HTTP sources upgrade across a public HTTPS redirect without per-origin grants', async () => {
  let calls = 0;
  const reader = createHttpSourceOperations(
    [],
    resolvedOptions,
    async (g, url, headers) => {
      calls++;
      assert.equal(g.origin.origin, url.origin);
      assert.equal(headers.authorization, undefined);
      assert.equal(headers.cookie, undefined);
      if (calls === 1) {
        assert.equal(url.protocol, 'http:');
        return response(302, {
          location: 'https://cdn.example/fixture?signature=synthetic',
        });
      }
      assert.equal(url.href, 'https://cdn.example/fixture?signature=synthetic');
      return partial(0, 4096);
    }
  );
  await reader.openProgressiveReader(
    { ...resolvedSource, url: 'http://unlisted.example/fixture' },
    signal()
  );
  assert.equal(calls, 2);
});

test('custom CA grants cannot authorize HTTP, private pins or private sidecar credentials', () => {
  const tlsCa = rootCertificates[0];
  for (const input of [
    {
      ...grant,
      credentialScope: 'public-direct',
      origin: 'http://media.example',
      tlsCa,
    },
    {
      ...grant,
      credentialScope: 'public-direct',
      pinnedAddress: '192.168.1.1',
      tlsCa,
    },
    { ...grant, credentialScope: 'private-sidecar', tlsCa },
    { ...grant, credentialScope: 'public-direct', tlsCa: 'invalid' },
  ]) {
    assert.throws(
      () => createHttpSourceReader([input]),
      reason('not-authorized')
    );
  }
});

test('large attachment with valid Range admits only a bounded prefix without materializing the representation', async () => {
  const size = 5 * 1024 ** 3;
  let transferred = 0;
  let calls = 0;
  const reader = createHttpSourceOperations(
    [],
    resolvedOptions,
    async (_g, _url, headers) => {
      assert.equal(headers.range, 'bytes=0-4095');
      calls++;
      transferred += 4096;
      return response(
        206,
        {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename="fixture.mkv"',
          'content-range': 'bytes 0-4095/' + size,
          'content-length': '4096',
          etag: '"fixture-large"',
        },
        Readable.from([media.subarray(0, 4096)])
      );
    }
  );
  const opened = await reader.openProgressiveReader(resolvedSource, signal());
  assert.equal(opened.size, size);
  assert.equal(calls, 1);
  assert.equal(transferred, 4096);
});

test('global media TLS retry is bounded and leaves ordinary errors and credentials alone', async () => {
  for (const [code, enabled, headers, retry] of [
    ['DEPTH_ZERO_SELF_SIGNED_CERT', true, {}, true],
    ['CERT_HAS_EXPIRED', true, {}, true],
    ['ERR_TLS_CERT_ALTNAME_INVALID', true, {}, true],
    [
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      true,
      { referer: 'https://fixture.example' },
      true,
    ],
    ['CERT_REVOKED', true, {}, false],
    ['ECONNRESET', true, {}, false],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', false, {}, false],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', true, { Authorization: 'fixture' }, false],
    ['CERT_HAS_EXPIRED', true, { Cookie: 'fixture' }, false],
    ['ERR_TLS_CERT_ALTNAME_INVALID', true, { 'X-API-Key': 'fixture' }, false],
  ] as const) {
    const calls: boolean[] = [];
    const error = Object.assign(new Error('synthetic TLS failure'), { code });
    const pending = requestWithMediaTlsCompatibility(
      async (compatibility) => {
        calls.push(compatibility);
        if (!compatibility) throw error;
        return 206;
      },
      { enabled, headers, signal: signal() }
    );
    if (retry) assert.equal(await pending, 206);
    else await assert.rejects(pending, (caught) => caught === error);
    assert.deepEqual(calls, retry ? [false, true] : [false]);
  }
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(
    requestWithMediaTlsCompatibility(
      async () => {
        calls++;
        controller.abort();
        throw Object.assign(new Error('fixture'), { code: 'CERT_HAS_EXPIRED' });
      },
      { enabled: true, headers: {}, signal: controller.signal }
    )
  );
  assert.equal(calls, 1);
});

test(
  'real certificate compatibility reads media through strict-first isolated pools',
  {
    timeout: 15000,
    skip:
      spawnSync('openssl', ['version'], { stdio: 'ignore', timeout: 2000 })
        .status !== 0,
  },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'venaryo-compat-test-'));
    const pools: Pool[] = [];
    let server: ReturnType<typeof createTlsServer> | undefined;
    try {
      for (const kind of ['untrusted', 'identity', 'expired'] as const) {
        const key = join(dir, kind + '.key');
        const cert = join(dir, kind + '.pem');
        // A negative validity interval creates an already-expired test certificate.
        const generated = spawnSync(
          'openssl',
          [
            'req',
            '-x509',
            '-nodes',
            '-newkey',
            'rsa:2048',
            '-days',
            '1',
            '-subj',
            '/CN=fixture.invalid',
            '-addext',
            'subjectAltName=IP:127.0.0.1',
            '-keyout',
            key,
            '-out',
            cert,
          ],
          { stdio: 'ignore', timeout: 5000 }
        );
        assert.equal(generated.status, 0);
        if (kind === 'expired') {
          const expired = join(dir, 'expired-signed.pem');
          const result = spawnSync(
            'openssl',
            [
              'x509',
              '-in',
              cert,
              '-signkey',
              key,
              '-days',
              '-1',
              '-out',
              expired,
            ],
            { stdio: 'ignore', timeout: 5000 }
          );
          assert.equal(result.status, 0);
          await writeFile(cert, await readFile(expired));
        }
        const pem = await readFile(cert, 'utf8');
        let requests = 0;
        server = createTlsServer(
          { key: await readFile(key), cert: pem },
          (req, res) => {
            requests++;
            assert.equal(req.headers.authorization, undefined);
            assert.equal(req.headers.range, 'bytes=0-4095');
            res.writeHead(206, {
              'content-range': 'bytes 0-4095/5120',
              'content-length': '4096',
              etag: '"compat-fixture"',
            });
            res.end(media.subarray(0, 4096));
          }
        );
        const listening = once(server, 'listening');
        server.listen(0, '127.0.0.1');
        await listening;
        const address = server.address();
        assert(address && typeof address === 'object');
        const localOrigin = 'https://127.0.0.1:' + address.port;
        const strict = new Pool(localOrigin, {
          connect: {
            ...mediaTlsOptions(kind === 'untrusted' ? undefined : pem),
            ...(kind === 'identity' && { servername: 'wrong.example' }),
          },
        });
        const relaxed = new Pool(localOrigin, {
          connect: { rejectUnauthorized: false },
        });
        pools.push(strict, relaxed);
        const expected =
          kind === 'identity'
            ? 'tls-identity'
            : kind === 'expired'
              ? 'tls-expired'
              : 'tls-untrusted';
        const fallbacks: string[] = [];
        const reader = createHttpSourceOperations(
          [],
          resolvedOptions,
          async (_, url, headers, abort) => {
            assert.equal(url.href, resolvedSource.url);
            return requestWithMediaTlsCompatibility(
              (compatibility) =>
                (compatibility ? relaxed : strict).request({
                  path: '/fixture',
                  method: 'GET',
                  headers,
                  signal: abort,
                }),
              {
                enabled: true,
                headers,
                signal: abort,
                onFallback: (reason) => fallbacks.push(reason),
              }
            );
          }
        );
        const result = await reader.inspectProgressiveOpening(resolvedSource, {
          signal: signal(),
        });
        assert.equal(result.kind, 'opened');
        assert.deepEqual(fallbacks, [expected]);
        assert.equal(requests, 1);
        await strict.destroy();
        await relaxed.destroy();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
        server = undefined;
      }
    } finally {
      await Promise.allSettled(pools.map((pool) => pool.destroy()));
      if (server) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      await rm(dir, { recursive: true, force: true });
    }
  }
);

test('policy evidence distinguishes the precise rejected boundary without exposing the URL or headers', async () => {
  const publicSource: HealthSource = {
    principalScope: 'fixture',
    credentialScope: 'public-direct',
    url: 'https://media.example/video.mp4?token=synthetic-secret',
  };
  const options = {
    resolvedPublic: { excludedOrigin: 'https://player.example' },
  };
  let sends = 0;
  const reader = createHttpSourceOperations([], options, async () => {
    sends++;
    return partial(0, 4096);
  });
  const rejected = [
    [
      { ...publicSource, url: 'https://media.example:8443/video.mp4' },
      'public-port-disallowed',
    ],
    [
      { ...publicSource, url: 'http://127.0.0.1/video.mp4' },
      'public-address-nonpublic',
    ],
    [
      { ...publicSource, url: 'https://player.example/video.mp4' },
      'public-origin-excluded',
    ],
    [
      { ...publicSource, url: 'https://user:pass@media.example/video.mp4' },
      'unsafe-url',
    ],
    [
      { ...publicSource, headers: { 'X-Secret': 'synthetic-secret' } },
      'header-disallowed',
    ],
    [
      {
        ...publicSource,
        headers: { 'User-Agent': 'one', 'user-agent': 'two' },
      },
      'header-duplicate',
    ],
    [
      { ...publicSource, headers: { Referer: 'invalid\nvalue' } },
      'header-invalid',
    ],
  ] as const;
  for (const [candidate, detail] of rejected) {
    await assert.rejects(
      reader.openProgressiveReader(candidate, signal()),
      (error: unknown) => {
        assert(error instanceof HttpSourceError);
        assert.equal(error.reason, 'not-authorized');
        assert.equal(error.policyDetail, detail);
        assert.doesNotMatch(
          JSON.stringify(error),
          /synthetic-secret|media\.example|invalid.*value/
        );
        return true;
      }
    );
  }
  assert.equal(sends, 0);
  const redirect = (location?: string, rejectRedirects = false) =>
    createHttpSourceOperations([], { ...options, rejectRedirects }, async () =>
      response(302, location ? { location } : {})
    );
  for (const [transport, detail] of [
    [redirect('http://media.example/video.mp4'), 'redirect-downgrade'],
    [redirect(undefined), 'redirect-location-missing'],
    [redirect('/another', true), 'redirect-disabled'],
    [redirect('/another'), 'redirect-limit'],
  ] as const) {
    await assert.rejects(
      transport.openProgressiveReader(publicSource, signal()),
      (error: unknown) =>
        error instanceof HttpSourceError && error.policyDetail === detail
    );
  }
  const wrapped = createHttpSourceOperations([], options, async () => {
    throw new Error('socket wrapper secret', {
      cause: new HttpSourceError('not-authorized', 'dns-nonpublic'),
    });
  });
  await assert.rejects(
    wrapped.openProgressiveReader(publicSource, signal()),
    (error: unknown) =>
      error instanceof HttpSourceError && error.policyDetail === 'dns-nonpublic'
  );
  const denied = createHttpSourceOperations([], options, async () =>
    response(403)
  );
  await assert.rejects(
    denied.openProgressiveReader(publicSource, signal()),
    (error: unknown) =>
      error instanceof HttpSourceError &&
      error.reason === 'access-denied' &&
      error.httpStatus === 403
  );
});
