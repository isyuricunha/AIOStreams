/* eslint-disable lingui/no-unlocalized-strings -- synthetic tests, not UI copy */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { JellyfinClient } from './client';
import {
  withDirectMediaAccess,
  type DirectMediaAccessFailure,
} from './direct-media-access';

const origin = 'https://player.example.test';
const control = '/jellyfin/Venaryo/DirectMediaAccess';
const media = '/af/master/' + 'a'.repeat(32) + '.m3u8';
const client = {
  base: origin + '/jellyfin',
  token: 'fixture-session',
  authorization: 'MediaBrowser Token="fixture-session"',
} as JellyfinClient;

before(() => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location: { origin } },
  });
});
after(() => {
  Reflect.deleteProperty(globalThis, 'window');
});

function open(
  url = media,
  session = client
): Promise<'loaded' | DirectMediaAccessFailure> {
  return new Promise((resolve) =>
    withDirectMediaAccess(session, url, () => resolve('loaded'), resolve)
  );
}

test('a 204 lets both pending opens proceed and shares one grant request', async (t) => {
  const reply = Promise.withResolvers<Response>();
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    (url: string, init: RequestInit) => {
      assert.equal(url, origin + control);
      assert.equal(init.method, 'POST');
      assert.equal(
        new Headers(init.headers).get('Authorization'),
        client.authorization
      );
      assert.equal(init.credentials, 'same-origin');
      assert.equal(init.redirect, 'error');
      return reply.promise;
    }
  );
  const pending = [open(), open()];
  assert.equal(fetch.mock.callCount(), 1);
  reply.resolve(new Response(null, { status: 204 }));
  assert.deepEqual(await Promise.all(pending), ['loaded', 'loaded']);
});

test('401 says to reauthenticate and 403 says the account was refused, without opening media', async (t) => {
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    async () => new Response(null, { status: 401 })
  );
  assert.equal(await open(), 'signed-out');
  fetch.mock.mockImplementation(
    async () => new Response(null, { status: 403 })
  );
  assert.equal(await open(), 'forbidden');
  fetch.mock.mockImplementation(
    async () => new Response(null, { status: 204 })
  );
  assert.equal(await open(), 'loaded', 'a later successful sign-in can open');
});

test('only explicit opt-out or a known legacy route can waive preflight', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json(
      {
        Message:
          'Unsupported Jellyfin endpoint: POST /Venaryo/DirectMediaAccess',
      },
      { status: 404 }
    )
  );
  assert.equal(await open(), 'loaded');
  fetch.mock.mockImplementation(async () =>
    Response.json(
      { Code: 'VENARYO_DIRECT_MEDIA_GATE_DISABLED' },
      { status: 404 }
    )
  );
  assert.equal(await open(), 'loaded');
  for (const response of [
    Response.json(
      { Code: 'VENARYO_DIRECT_MEDIA_GATE_DISABLED' },
      { status: 401 }
    ),
    Response.json({ Code: 'UNRELATED_ROUTE_DISABLED' }, { status: 404 }),
    new Response('Not Found', { status: 404 }),
    Response.json({ Message: 'Unknown profile' }, { status: 404 }),
    Response.json(
      {
        Message:
          'Unsupported Jellyfin endpoint: GET /Venaryo/DirectMediaAccess',
      },
      { status: 404 }
    ),
    new Response('not JSON', {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    }),
    new Response('<html>Sign in</html>', { status: 200 }),
  ]) {
    fetch.mock.mockImplementation(async () => response);
    assert.equal(
      await open(),
      response.status === 401 ? 'signed-out' : 'unavailable'
    );
  }
});

test('network and temporary HTTP failures never open media and can be retried', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('network unavailable');
  });
  assert.equal(await open(), 'unavailable');
  fetch.mock.mockImplementation(
    async () => new Response(null, { status: 503 })
  );
  assert.equal(await open(), 'unavailable');
  fetch.mock.mockImplementation(
    async () => new Response(null, { status: 204 })
  );
  assert.equal(await open(), 'loaded');
});

test('a missing session blocks protected local media, not unrelated media', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('unexpected control request');
  });
  assert.equal(
    await open(media, { ...client, token: null } as JellyfinClient),
    'signed-out'
  );
  assert.equal(await open('https://external.example.test' + media), 'loaded');
  assert.equal(await open('/jellyfin/Videos/fixture/stream.mp4'), 'loaded');
  assert.equal(fetch.mock.callCount(), 0);
});
