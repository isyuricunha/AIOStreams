import { createHmac, timingSafeEqual } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';

const auth = vi.hoisted(() => ({
  current: vi.fn(async () => true),
  active: new Set<string>(),
  bootstrap: {
    baseUrl: 'https://player.example.test',
    venaryoDirectMediaBrowserGateEnabled: true,
  },
  renew: vi.fn(async (id: string): Promise<boolean> => auth.active.has(id)),
  context: vi.fn(async (req: express.Request) => {
    const token = req.get('authorization');
    return token
      ? {
          owner: {
            uuid: 'fixture-owner',
            profile: { id: 'fixture-profile' },
            token,
          },
          revision: 'fixture-revision',
        }
      : undefined;
  }),
}));
const mac = (body: string) =>
  createHmac('sha256', 'synthetic-test-key').update(body).digest('hex');
vi.mock('@aiostreams/core', () => ({
  readToken: (token: string) => (token === 'legacy' ? {} : { s: token }),
  DirectMediaSessionRepository: {
    isActive: async (id: string) => auth.active.has(id),
    revoke: async (id: string) => auth.active.delete(id),
    renew: auth.renew,
  },
  config: { bootstrap: auth.bootstrap },
  encodeSignedPayload: (payload: object) => {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return body + '.' + mac(body);
  },
  decodeSignedPayload: (cookie?: string) => {
    const [body, signature] = cookie?.split('.') ?? [];
    if (!body || !signature || !/^[a-f0-9]{64}$/.test(signature)) return null;
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(mac(body))))
      return null;
    return JSON.parse(Buffer.from(body, 'base64url').toString());
  },
  UserRepository: { isAuthorizationRevisionCurrent: auth.current },
}));
vi.mock('../../middlewares/auth.js', () => ({
  readCookie: (req: express.Request, name: string) =>
    req
      .get('cookie')
      ?.split('; ')
      .find((entry) => entry.startsWith(name + '='))
      ?.slice(name.length + 1),
}));
vi.mock('./context.js', () => ({ venaryoFreshContext: auth.context }));

import { venaryoDirectMediaAuth } from './venaryo-direct-media-auth.js';

const app = express();
app.set('trust proxy', 'loopback');
app.use('/jellyfin', venaryoDirectMediaAuth);
let listener: ReturnType<typeof app.listen>;
let endpoint: string;
beforeAll(async () => {
  await new Promise<void>((resolve, reject) => {
    listener = app.listen(0, '127.0.0.1', (error) =>
      error ? reject(error) : resolve()
    );
  });
  endpoint =
    'http://127.0.0.1:' +
    (listener.address() as AddressInfo).port +
    '/jellyfin/Venaryo/DirectMediaAccess';
});
afterAll(
  () =>
    new Promise<void>((resolve, reject) =>
      listener.close((err) => (err ? reject(err) : resolve()))
    )
);
function fixtureRequest(
  url: string,
  init: { method?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; headers: Headers }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, init, (res) => {
      const headers = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (value !== undefined)
          for (const entry of Array.isArray(value) ? value : [value])
            headers.append(key, entry);
      }
      res.resume();
      res.once('end', () => resolve({ status: res.statusCode!, headers }));
      res.once('error', reject);
    });
    req.once('error', reject);
    req.end();
  });
}
const origin = {
  Host: 'player.example.test',
  'X-Forwarded-Proto': 'https',
  Origin: 'https://player.example.test',
  'Sec-Fetch-Site': 'same-origin',
  Authorization: 'first',
};

test('the disabled app signals optional preflight without authorizing a gateway', async () => {
  auth.active.add('first');
  const enabled = await fixtureRequest(endpoint, {
    method: 'POST',
    headers: origin,
  });
  expect(enabled.status).toBe(204);
  const Cookie = enabled.headers.get('Set-Cookie')!.split(';')[0];
  auth.bootstrap.venaryoDirectMediaBrowserGateEnabled = false;
  auth.context.mockClear();
  try {
    const disabled = await fixtureRequest(endpoint, {
      method: 'POST',
      headers: origin,
    });
    expect(disabled.status).toBe(404);
    expect(disabled.headers.has('Set-Cookie')).toBe(false);
    expect(disabled.headers.get('Cache-Control')).toBe('private, no-store');
    expect(auth.context).not.toHaveBeenCalled();
    for (const method of ['GET', 'HEAD'])
      expect(
        (await fixtureRequest(endpoint, { method, headers: { Cookie } })).status
      ).toBe(401);
  } finally {
    auth.bootstrap.venaryoDirectMediaBrowserGateEnabled = true;
  }
});

test('fails closed for anonymous requests, untrusted mint requests and forged cookies', async () => {
  expect((await fixtureRequest(endpoint)).status).toBe(401);
  expect(
    (
      await fixtureRequest(endpoint, {
        method: 'POST',
        headers: { ...origin, Origin: 'https://other.example.test' },
      })
    ).status
  ).toBe(401);
  expect(
    (
      await fixtureRequest(endpoint, {
        headers: { Cookie: '__Secure-venaryo-direct-media=synthetic.forged' },
      })
    ).status
  ).toBe(401);
});

test('issues a scoped grant, rechecks profile authority, and clears the cookie', async () => {
  auth.active.add('first');
  const minted = await fixtureRequest(endpoint, {
    method: 'POST',
    headers: origin,
  });
  expect(minted.status).toBe(204);
  const set = minted.headers.get('Set-Cookie')!;
  for (const directive of [
    'Path=/af/',
    'HttpOnly',
    'Secure',
    'SameSite=Strict',
  ])
    expect(set).toContain(directive);
  const headers = { Cookie: set.split(';')[0] };
  const allowed = await fixtureRequest(endpoint, { headers });
  expect(allowed.status).toBe(204);
  expect(allowed.headers.get('Cache-Control')).toBe('private, no-store');
  expect(auth.current).toHaveBeenCalledWith(
    'fixture-owner',
    'fixture-profile',
    'fixture-revision'
  );
  auth.current.mockResolvedValueOnce(false);
  expect((await fixtureRequest(endpoint, { headers })).status).toBe(401);
  const cleared = await fixtureRequest(endpoint, {
    method: 'DELETE',
    headers: origin,
  });
  expect(cleared.status).toBe(204);
  expect(cleared.headers.get('Set-Cookie')).toMatch(
    /__Secure-venaryo-direct-media=; Path=\/af\//
  );
  expect((await fixtureRequest(endpoint, { headers })).status).toBe(401);
  expect(
    (await fixtureRequest(endpoint, { method: 'POST', headers: origin })).status
  ).toBe(401);
});

test('a renewal that finishes after logout cannot restore a valid grant', async () => {
  auth.active.add('first');
  auth.active.add('other-login');
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  // Hold the response after its last successful lookup, before delivery.
  auth.renew.mockImplementationOnce(async (id) => {
    const active = auth.active.has(id);
    entered.resolve();
    await resume.promise;
    return active;
  });
  const delayed = fixtureRequest(endpoint, { method: 'POST', headers: origin });
  await entered.promise;
  try {
    expect(
      (await fixtureRequest(endpoint, { method: 'DELETE', headers: origin }))
        .status
    ).toBe(204);
  } finally {
    resume.resolve();
  }
  const late = await delayed;
  expect(late.status).toBe(204);
  const cookie = late.headers.get('Set-Cookie')!.split(';')[0];
  expect(
    (await fixtureRequest(endpoint, { headers: { Cookie: cookie } })).status
  ).toBe(401);
  expect(
    (await fixtureRequest(endpoint, { method: 'POST', headers: origin })).status
  ).toBe(401);
  expect(
    (
      await fixtureRequest(endpoint, {
        method: 'POST',
        headers: { ...origin, Authorization: 'other-login' },
      })
    ).status
  ).toBe(204);
});

test('an anonymous or cross-origin control request cannot revoke a signed-in session', async () => {
  auth.active.add('first');
  const { Authorization: _ignored, ...anonymous } = origin;
  expect(
    (await fixtureRequest(endpoint, { method: 'DELETE', headers: anonymous }))
      .status
  ).toBe(401);
  expect(
    (
      await fixtureRequest(endpoint, {
        method: 'DELETE',
        headers: { ...origin, Origin: 'https://offsite.example.test' },
      })
    ).status
  ).toBe(403);
  expect(
    (
      await fixtureRequest(endpoint, {
        method: 'POST',
        headers: { ...origin, Authorization: 'legacy' },
      })
    ).status
  ).toBe(401);
  expect(
    (await fixtureRequest(endpoint, { method: 'POST', headers: origin })).status
  ).toBe(204);
});
