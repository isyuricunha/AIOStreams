import { request as httpRequest } from 'node:http';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  active: true,
  current: true,
  calls: 0,
  fail: false,
  origin: 'https://media.example.test',
  sid: 'a'.repeat(64),
}));
function sign(value: object) {
  const json = Buffer.from(JSON.stringify(value)).toString('base64url');
  return (
    json +
    '.' +
    createHmac('sha256', 'isolated synthetic fixture')
      .update(json)
      .digest('base64url')
  );
}
vi.mock('@aiostreams/core', () => ({
  config: {
    bootstrap: {
      get baseUrl() {
        return state.origin;
      },
      venaryoPrivateMediaHeaders: true,
    },
  },
  DirectMediaSessionRepository: {
    renew: async (id: string) => id === state.sid && state.active,
    isActive: async (id: string) => {
      if (state.fail) throw new Error('test storage unavailable');
      return state.active && id === state.sid;
    },
  },
  UserRepository: {
    isAuthorizationRevisionCurrent: async (_u: string, _p: string, r: string) =>
      state.current && r === 'rev',
  },
  encodeSignedPayload: sign,
  decodeSignedPayload: (s?: string) => {
    try {
      const obj = JSON.parse(
        Buffer.from(s!.split('.')[0], 'base64url').toString()
      );
      return sign(obj) === s ? obj : null;
    } catch {
      return null;
    }
  },
  readToken: (s: string) =>
    s === 'test-native-session'
      ? { u: 'owner', k: 'profile', s: state.sid }
      : null,
  extractAuth: ({ header }: { header: (h: string) => string | undefined }) => ({
    token: header('x-emby-token'),
  }),
}));
vi.mock('./context.js', () => ({
  venaryoFreshContext: async (
    req: express.Request,
    resolve: boolean,
    purpose: string
  ) => {
    state.calls++;
    if (
      resolve ||
      purpose !== 'native-media' ||
      req.get('x-emby-token') !== 'test-native-session'
    )
      return undefined;
    return {
      owner: {
        uuid: 'owner',
        token: 'test-native-session',
        profile: { id: 'profile' },
        apiKey: null,
      },
      revision: 'rev',
    };
  },
}));

import { privateMediaHeaders } from './venaryo-private-media.js';
import {
  privateMediaPath,
  workerMediaHeader,
} from './venaryo-private-media-grants.js';

const master = '/af/master/' + '1'.repeat(32) + '.m3u8';
const child = '/af/r/' + '2'.repeat(32) + '.m4s';
const direct = '/af/r/' + '3'.repeat(32) + '.mp4';
const actor = {
  uuid: 'owner',
  profileId: 'profile',
  revision: 'rev',
  session: state.sid,
};
const app = express();
app.set('trust proxy', 'loopback');
app.use('/jellyfin', privateMediaHeaders);
app.use((_req, res) => {
  res.status(401).end();
});
let server: ReturnType<typeof app.listen>, endpoint: string;
beforeAll(async () => {
  await new Promise<void>((done) => {
    server = app.listen(0, '127.0.0.1', () => done());
  });
  endpoint =
    'http://127.0.0.1:' +
    (server.address() as AddressInfo).port +
    '/jellyfin/Venaryo/DirectMediaAccess';
});
afterAll(() => new Promise<void>((done) => server.close(() => done())));
const raw = (headers: Record<string, string>, suffix = '') =>
  new Promise<{ status: number }>((resolve, reject) => {
    const req = httpRequest(
      endpoint + suffix,
      {
        headers: {
          Host: 'media.example.test',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Method': 'GET',
          'X-Forwarded-Uri': master,
          ...headers,
        },
      },
      (res) => {
        res.resume();
        resolve({ status: res.statusCode! });
      }
    );
    req.on('error', reject);
    req.end();
  });
const native = { 'X-Emby-Token': 'test-native-session' };

it('only recognizes canonical, first-party HTTPS sidecar assets without query, external origin or path normalization', () => {
  const o = state.origin;
  for (const path of [master, child, direct])
    expect(privateMediaPath(o + path, o)).toBe(path);
  for (const value of [
    'http://media.example.test' + direct,
    'https://other.example.test' + direct,
    o + direct + '?',
    o + '/a/..' + direct,
    o + direct + '#fragment',
    o + '/anything',
  ])
    expect(privateMediaPath(value, o)).toBeUndefined();
});

it('checks an authenticated native master and dependent assets, reusing identity but never a past decision', async () => {
  for (const path of [master, child, direct])
    expect((await raw({ ...native, 'X-Forwarded-Uri': path })).status).toBe(
      204
    );
  expect(state.calls).toBe(1);
  state.current = false;
  expect((await raw(native)).status).toBe(401);
  state.current = true;
  state.active = false;
  expect((await raw(native)).status).toBe(401);
  state.active = true;
  expect((await raw({})).status).toBe(401);
  expect((await raw({}, '?api_key=test-native-session')).status).toBe(401);
  expect((await raw({ ...native, 'X-Forwarded-Method': 'POST' })).status).toBe(
    401
  );
  expect((await raw({ ...native, 'X-Forwarded-Proto': 'http' })).status).toBe(
    401
  );
  expect(
    (await raw({ ...native, Origin: 'https://other.example.test' })).status
  ).toBe(401);
  expect((await raw({ ...native, Host: 'other.example.test' })).status).toBe(
    401
  );
});

it('checks a private worker only for its exact permitted file and current user session; storage failure is closed', async () => {
  const header = workerMediaHeader(direct, actor);
  expect(header).not.toContain('test-native-session');
  expect(
    (
      await raw({
        Authorization: header,
        'X-Forwarded-Uri': direct,
        'X-Forwarded-Method': 'HEAD',
      })
    ).status
  ).toBe(204);
  expect(
    (await raw({ Authorization: header, 'X-Forwarded-Uri': child })).status
  ).toBe(401);
  expect(
    (await raw({ Authorization: header + 'x', 'X-Forwarded-Uri': direct }))
      .status
  ).toBe(401);
  state.active = false;
  expect(
    (await raw({ Authorization: header, 'X-Forwarded-Uri': direct })).status
  ).toBe(401);
  state.active = true;
  state.fail = true;
  expect(
    (await raw({ Authorization: header, 'X-Forwarded-Uri': direct })).status
  ).toBe(503);
  state.fail = false;
  expect(() => workerMediaHeader(master, actor)).toThrow();
});
