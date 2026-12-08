import { createHmac, timingSafeEqual } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';

const auth = vi.hoisted(() => ({
  current: vi.fn(async () => true),
  context: vi.fn(async () => ({
    owner: { uuid: 'fixture-owner', profile: { id: 'fixture-profile' } },
    revision: 'fixture-revision',
  })),
}));
const mac = (body: string) =>
  createHmac('sha256', 'synthetic-test-key').update(body).digest('hex');
vi.mock('@aiostreams/core', () => ({
  config: { bootstrap: { baseUrl: 'https://player.example.test' } },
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
  await new Promise<void>((resolve) => {
    listener = app.listen(0, '127.0.0.1', resolve);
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
};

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
});
