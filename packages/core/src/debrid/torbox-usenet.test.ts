import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// Exercise the normal module order: debrid services depend on the core entry point.
import '../index.js';
import { TorboxUsenetClient } from './torbox-usenet.js';
import { DebridError } from './base.js';
import { TorboxDebridService } from './torbox.js';
import { initialiseConfig } from '../config/index.js';
import { closeDb, initDb } from '../db/db.js';

const token = 'fixture-not-a-real-token';
const ok = (data: unknown) =>
  Response.json({ success: true, error: null, detail: 'ok', data });
function fixture(
  handle: (url: URL, init: RequestInit) => Response | Promise<Response>
) {
  let calls = 0;
  const signals = new Set<AbortSignal>();
  const client = new TorboxUsenetClient(token, async (input, init = {}) => {
    const url = new URL(input.toString());
    assert.equal(url.origin, 'https://api.torbox.app');
    assert.equal(
      new Headers(init.headers).get('Authorization'),
      url.pathname.endsWith('/requestdl') ? null : 'Bearer ' + token
    );
    assert(init.signal && !init.signal.aborted);
    signals.add(init.signal);
    calls++;
    return handle(url, init);
  });
  return { client, count: () => calls, signals };
}

test('official SDK sends cache hashes in a POST body, and preserves real list-file keys', async () => {
  const { client, count } = fixture((url, init) => {
    assert.equal(init.method, 'POST');
    assert.equal(url.pathname, '/v1/api/usenet/checkcached');
    assert.deepEqual(
      [...url.searchParams],
      [
        ['format', 'list'],
        ['list_files', 'true'],
      ]
    );
    assert.deepEqual(JSON.parse(String(init.body)), { hashes: ['abc', 'def'] });
    return ok([
      {
        hash: 'abc',
        size: 10,
        files: [
          { id: 0, short_name: 'sample.ts', size: 10, mimetype: 'video/mp2t' },
        ],
      },
    ]);
  });
  const hits = await client.check(['abc', 'def']);
  assert.equal(hits[0].files?.[0].short_name, 'sample.ts');
  assert.equal(count(), 1);
});

test('create, get and page use the correct request encoding and distinguish singleton from list', async () => {
  const item = {
    id: 42,
    download_finished: true,
    download_present: true,
    created_at: '2026-01-01',
    files: [],
  };
  const { client, count } = fixture((url, init) => {
    if (url.pathname.endsWith('/createusenetdownload')) {
      assert.equal(init.method, 'POST');
      assert(init.body instanceof FormData);
      assert.equal(init.body.get('link'), 'https://example.test/sample.nzb');
      assert.equal(init.body.get('name'), 'sample');
      return ok({ usenetdownload_id: 42 });
    }
    assert.equal(url.pathname, '/v1/api/usenet/mylist');
    assert.equal(init.method, 'GET');
    if (url.searchParams.has('id')) {
      assert.equal(url.searchParams.get('bypass_cache'), 'true');
      assert.equal(url.searchParams.get('id'), '42');
      return ok(item);
    }
    assert.equal(url.searchParams.get('limit'), '100');
    assert.equal(url.searchParams.get('offset'), '200');
    return ok([item]);
  });
  assert.equal(
    await client.create('https://example.test/sample.nzb', 'sample'),
    42
  );
  assert.equal((await client.get('42')).download_present, true);
  assert.equal((await client.page(100, 200))[0].id, 42);
  assert.equal(count(), 3);
});

test('download link preserves per-user IP, file 0 and redirect=false; delete posts the download ID', async () => {
  const { client } = fixture((url, init) => {
    if (url.pathname.endsWith('/requestdl')) {
      assert.equal(init.method, 'GET');
      assert.equal(url.searchParams.get('token'), token);
      assert.equal(url.searchParams.get('usenet_id'), '42');
      assert.equal(url.searchParams.get('file_id'), '0');
      assert.equal(url.searchParams.get('user_ip'), '192.0.2.1');
      assert.equal(url.searchParams.get('redirect'), 'false');
      return ok('https://cdn.example.test/fixture');
    }
    assert.equal(url.pathname, '/v1/api/usenet/controlusenetdownload');
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(String(init.body)), {
      usenet_id: 42,
      operation: 'delete',
    });
    return ok(null);
  });
  assert.equal(
    await client.link('42', '0', '192.0.2.1'),
    'https://cdn.example.test/fixture'
  );
  await client.remove('42');
});

test('reject malformed responses and invalid IDs without partial matches or leaking raw responses', async () => {
  const { client, count } = fixture(() => ok([{ id: 12 }]));
  await assert.rejects(
    client.get('12'),
    (e: unknown) => e instanceof DebridError && e.code === 'BAD_GATEWAY'
  );
  await assert.rejects(
    client.get('12x'),
    (e: unknown) => e instanceof DebridError && e.code === 'BAD_REQUEST'
  );
  assert.equal(count(), 1);
});

test('do not retry throttling; map provider codes and retain only a safe Retry-After', async () => {
  const { client, count } = fixture(() =>
    Response.json(
      { success: false, error: 'RATE_LIMIT_EXCEEDED', detail: token },
      { status: 429, headers: { 'retry-after': '4', 'set-cookie': token } }
    )
  );
  await assert.rejects(client.get('12'), (e: unknown) => {
    assert(e instanceof DebridError);
    assert.equal(e.code, 'TOO_MANY_REQUESTS');
    assert.equal(e.statusCode, 429);
    assert.deepEqual(e.headers, { 'retry-after': '4' });
    assert(!JSON.stringify(e).includes(token));
    assert(!e.message.includes(token));
    return true;
  });
  assert.equal(count(), 1);
});

test('retry 408/5xx at most three times with a fresh timeout per attempt', async () => {
  let attempt = 0;
  const { client, count, signals } = fixture(() => {
    attempt++;
    if (attempt <= 2)
      return Response.json(
        { detail: 'temporary' },
        { status: attempt === 1 ? 408 : 503 }
      );
    return ok({ id: 99 });
  });
  assert.equal((await client.get('99')).id, 99);
  assert.equal(count(), 3);
  assert.equal(signals.size, 3);
  const failing = fixture(() =>
    Response.json(
      { error: 'DOWNLOAD_SERVER_ERROR', detail: 'oops' },
      { status: 500 }
    )
  );
  await assert.rejects(
    failing.client.get('99'),
    (e: unknown) =>
      e instanceof DebridError &&
      e.code === 'BAD_GATEWAY' &&
      e.statusCode === 500
  );
  assert.equal(failing.count(), 3);
});

test('map a provider error inside an HTTP 200 and handle an unknown non-JSON response', async () => {
  const denied = fixture(() =>
    Response.json({
      success: false,
      error: 'BAD_TOKEN',
      detail: token,
      data: null,
    })
  );
  await assert.rejects(
    denied.client.get('7'),
    (e: unknown) =>
      e instanceof DebridError &&
      e.code === 'UNAUTHORIZED' &&
      !e.message.includes(token)
  );
  const missing = fixture(() => new Response('not found', { status: 404 }));
  await assert.rejects(
    missing.client.get('7'),
    (e: unknown) => e instanceof DebridError && e.code === 'NOT_FOUND'
  );
});

test('the public debrid service normalizes a created NZB and files using an isolated database', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'venaryo-torbox-'));
  t.after(async () => {
    try {
      await closeDb();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  await initDb('sqlite://' + join(dir, 'fixture.sqlite'));
  await initialiseConfig();
  const nzb = 'https://example.test/add.nzb';
  const data = {
    id: 47,
    hash: 'abc123',
    name: 'Sample',
    download_finished: true,
    download_present: false,
    download_state: 'Direct unpack: completed',
    created_at: '2026-01-01T00:00:00Z',
    files: [
      {
        id: 0,
        name: 'path/long.mkv',
        short_name: 'long.mkv',
        mimetype: 'video/x-matroska',
        size: 128,
      },
    ],
  };
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const p = new URL(String(input));
    assert.equal(p.host, 'api.torbox.app');
    if (p.pathname.endsWith('/createusenetdownload'))
      return ok({ usenetdownload_id: 47 });
    assert.equal(p.pathname, '/v1/api/usenet/mylist');
    assert.equal(p.searchParams.get('id'), '47');
    return ok(data);
  });
  const service = new TorboxDebridService({ token });
  const result = await service.addNzb(nzb, 'Sample');
  assert.equal(result.status, 'downloaded');
  assert.equal(result.addedAt, '2026-01-01T00:00:00Z');
  assert.deepEqual(result.files, [
    { id: 0, name: 'long.mkv', mimeType: 'video/x-matroska', size: 128 },
  ]);
  assert.deepEqual(await service.listNzbs('47'), [result]);
});
