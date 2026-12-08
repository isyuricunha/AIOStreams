import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

const fixture = vi.hoisted(() => ({
  item: 'a1'.repeat(16),
  source: 'a6'.repeat(16),
  memo: 'fixture-issued-play-session',
  resolve: vi.fn(),
  renew: vi.fn(),
  checkIn: vi.fn(),
  begin: vi.fn(),
  observed: vi.fn(),
}));

vi.mock('@aiostreams/core', () => ({
  Cache: { getInstance: () => ({}) },
  constants: { EXTERNAL_STREAM_TYPE: 'external', INFO_STREAM_TYPE: 'info' },
  createLogger: () => ({ error: vi.fn() }),
  checkInWatchSession: fixture.checkIn,
  resolveByItem: fixture.resolve,
  sessionKeyFor: () => 'fixture-watch-session',
  TICKS_PER_MS: 10_000,
}));
vi.mock('../../utils/syncUserData.js', () => ({}));
vi.mock('../../utils/variant-context.js', () => ({}));
vi.mock('../../middlewares/ratelimit.js', () => ({
  attemptLimiter: () => ({}),
}));
vi.mock('./items.js', () => ({
  decodeItemForRequest: async () => ({ k: 'movie', t: 'tv' }),
  contentRefOf: () => ({}),
}));
vi.mock('./handoff.js', () => ({}));
vi.mock('./playback.js', () => ({
  pickSource: (
    memo: { sources: { msid: string; needs?: string }[] },
    requested?: string
  ) =>
    requested
      ? memo.sources.find((source) => source.msid === requested)
      : memo.sources.find((source) => !source.needs),
}));
vi.mock('./venaryo-playback-log-runtime.js', () => ({
  playbackLogs: {
    progress: fixture.renew,
    begin: fixture.begin,
    observed: fixture.observed,
  },
}));

import type { JellyfinRequestContext } from './context.js';
import router from './playstate.js';

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  const auth = req.get('X-Fixture-Auth');
  if (auth === 'user' || auth === 'api-key') {
    req.jf = {
      uuid: 'fixture-owner',
      profile: { id: 'fixture-profile' },
      token: 'fixture-viewer-context',
      apiKey: auth === 'api-key' ? { id: 'fixture-key' } : null,
      scope: () => 'fixture-variant-revision',
      watch: {},
      client: {},
    } as JellyfinRequestContext;
  }
  next();
});
app.use('/jellyfin', router);
const server = createServer(app);
let origin: string;

beforeAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  );
});
beforeEach(() => {
  vi.resetAllMocks();
  fixture.resolve.mockResolvedValue({
    psid: fixture.memo,
    liveContent: true,
    sources: [{ msid: fixture.source, live: true }],
  });
});

const tick = (auth: string, changes: Record<string, unknown> = {}) =>
  fetch(`${origin}/jellyfin/Sessions/Playing/Progress`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fixture-Auth': auth },
    body: JSON.stringify({
      ItemId: fixture.item,
      MediaSourceId: fixture.source,
      PlaySessionId: fixture.memo,
      PositionTicks: 1200,
      IsPaused: true,
      ...changes,
    }),
  });

describe('Jellyfin Progress diagnostics renewal', () => {
  it('renews only when the signed-in viewer reads the exact existing memo and source', async () => {
    expect((await tick('user')).status).toBe(204);
    expect(fixture.resolve).toHaveBeenCalledExactlyOnceWith(
      'fixture-owner',
      'fixture-variant-revision',
      fixture.item
    );
    expect(fixture.renew).toHaveBeenCalledExactlyOnceWith({
      owner: 'fixture-owner',
      profile: 'fixture-profile',
      viewer: 'fixture-viewer-context',
      itemId: fixture.item,
      sourceId: fixture.source,
      session: fixture.memo,
    });
  });

  it('does not resolve a memo or renew diagnostics for an unauthenticated request', async () => {
    expect((await tick('no-context')).status).toBe(401);
    expect(fixture.resolve).not.toHaveBeenCalled();
    expect(fixture.renew).not.toHaveBeenCalled();
  });

  it('does not renew for API-key authority, another session or another source', async () => {
    expect((await tick('api-key')).status).toBe(204);
    expect((await tick('user', { PlaySessionId: 'unrelated' })).status).toBe(
      204
    );
    expect(
      (await tick('user', { MediaSourceId: 'a7'.repeat(16) })).status
    ).toBe(204);
    expect((await tick('user', { MediaSourceId: null })).status).toBe(204);
    expect(fixture.renew).not.toHaveBeenCalled();
  });

  it('does not renew when the real memo cannot be read', async () => {
    fixture.resolve.mockResolvedValueOnce(undefined);
    expect((await tick('user')).status).toBe(204);
    expect(fixture.renew).not.toHaveBeenCalled();
  });
});

it('requires an authenticated viewer to report playback diagnostics without writing watch state', async () => {
  fixture.begin.mockReturnValue('issued-receipt');
  const post = (name: string, auth: string, detail: object) =>
    fetch(origin + '/jellyfin/Sessions/Playing/' + name, {
      method: 'POST',
      headers: { 'X-Fixture-Auth': auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ItemId: fixture.item,
        MediaSourceId: fixture.source,
        PlaySessionId: fixture.memo,
        ...detail,
      }),
    });
  expect(
    (await post('Attempt', 'unverified', { OfferId: 'offer' })).status
  ).toBe(401);
  expect(
    await (await post('Attempt', 'api-key', { OfferId: 'offer' })).json()
  ).toEqual({});
  expect(
    await (await post('Attempt', 'user', { OfferId: 'offer' })).json()
  ).toEqual({ AttemptId: 'issued-receipt' });
  expect(fixture.begin).toHaveBeenCalledExactlyOnceWith(
    {
      owner: 'fixture-owner',
      profile: 'fixture-profile',
      viewer: 'fixture-viewer-context',
      itemId: fixture.item,
      sourceId: fixture.source,
      session: fixture.memo,
    },
    'offer'
  );
  expect(
    (
      await post('Observation', 'user', {
        AttemptId: 'issued-receipt',
        Event: 'failed',
        Reason: 'native-network',
      })
    ).status
  ).toBe(204);
  expect(
    (
      await post('Observation', 'api-key', {
        AttemptId: 'issued-receipt',
        Event: 'failed',
        Reason: 'native-network',
      })
    ).status
  ).toBe(204);
  expect(fixture.observed).toHaveBeenCalledOnce();
  expect(fixture.resolve).not.toHaveBeenCalled();
  expect(fixture.checkIn).not.toHaveBeenCalled();
});
