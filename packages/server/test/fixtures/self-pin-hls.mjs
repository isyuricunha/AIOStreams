// Real HTTP authorization with harmless synthetic HLS bytes and a temporary database.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import express from 'express';

const directory = await mkdtemp(join(tmpdir(), 'venaryo-hls-profile-pin-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  BASE_URL: 'http://127.0.0.1:3000',
  SECRET_KEY: randomBytes(32).toString('hex'),
  DATA_FOLDER: directory,
  DATABASE_URI: `sqlite://${join(directory, 'fixture.sqlite')}`,
  LOG_LEVEL: 'warn',
});
let server;
let hls;
let close;
try {
  const {
    closeDb,
    getSimpleTextHash,
    initDb,
    initialiseConfig,
    mintToken,
    UserRepository,
  } = await import('@aiostreams/core');
  close = closeDb;
  const { jf, jellyfinContext, venaryoFreshContext, venaryoRequestBearer } =
    await import('../../src/routes/jellyfin/context.ts');
  const { changeOwnPin } =
    await import('../../src/routes/jellyfin/profile-pin.ts');
  const { createVenaryoHlsRouter } =
    await import('../../src/routes/jellyfin/venaryo-hls-router.ts');
  await initDb(process.env.DATABASE_URI);
  await initialiseConfig();
  const password = 'disposable config password';
  const { uuid, encryptedPassword } = await UserRepository.createUser(
    {
      presets: [],
      checkOwned: true,
      formatter: { id: 'gdrive' },
      sortCriteria: { global: [] },
      profiles: [
        { id: 'viewer', name: 'Viewer', lock: '123456' },
        { id: 'sibling', name: 'Sibling', lock: '654321' },
      ],
    },
    password
  );
  const auth = async (id) => {
    const config = await UserRepository.getRawUser(uuid, password);
    const lock = config.profiles.find((p) => p.id === id)?.lock;
    assert(lock);
    const token = mintToken({
      u: uuid,
      p: encryptedPassword,
      k: id,
      l: getSimpleTextHash(lock).slice(0, 12),
    });
    return `MediaBrowser Client="AIOStreams Web", DeviceId="fixture", Token="${token}"`;
  };
  const app = express();
  app.set('trust proxy', 'loopback');
  server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = `127.0.0.1:${server.address().port}`;
  const itemId = 'a1'.repeat(16),
    sourceId = 'a6'.repeat(16);
  const segment = 'segment-000000.ts';
  hls = createVenaryoHlsRouter({
    serverOrigin: `https://${address}`,
    maxSessions: 5,
    sessionTtlMs: 60_000,
    presentedBearer: venaryoRequestBearer,
    async authenticate(req) {
      const current = await venaryoFreshContext(req, true);
      return current?.snapshot
        ? {
            owner: current.owner,
            revision: current.revision,
            snapshot: current.snapshot,
          }
        : undefined;
    },
    isCurrent: ({ uuid, profileId, revision }) =>
      UserRepository.isAuthorizationRevisionCurrent(uuid, profileId, revision),
    async prepareExactSource() {
      return {
        target: { itemId, sourceId },
        container: 'mpegts',
        start(signal, expiresAt) {
          const waiting = Promise.withResolvers();
          const ended = new AbortController();
          const timer = setTimeout(
            () => ended.abort(),
            Math.max(0, expiresAt - performance.now())
          ).unref();
          return {
            lease: {
              ended: ended.signal,
              renew: () => !signal.aborted && !ended.signal.aborted,
            },
            ready: Promise.resolve({
              async open(asset) {
                const content =
                  asset === 'index.m3u8'
                    ? `#EXTM3U\n#EXTINF:1,\n${segment}\n#EXT-X-ENDLIST\n`
                    : asset === segment
                      ? 'test segment'
                      : undefined;
                return content
                  ? {
                      stream: Readable.from([content]),
                      size: Buffer.byteLength(content),
                    }
                  : undefined;
              },
            }),
            done: waiting.promise,
            async release() {
              clearTimeout(timer);
              ended.abort();
              waiting.resolve();
            },
          };
        },
      };
    },
  });
  const router = express.Router();
  router.use(express.json(), hls.router);
  router.post('/Users/Me/Pin', jellyfinContext, jf(changeOwnPin));
  app.use('/jellyfin', router);
  const web = (path, init) =>
    fetch(`http://${address}/jellyfin${path}`, {
      ...init,
      headers: {
        'Sec-Fetch-Site': 'same-origin',
        'X-Forwarded-Proto': 'https',
        Origin: `https://${address}`,
        ...init?.headers,
      },
    });
  const post = async (profile, path, body) =>
    web(path, {
      method: 'POST',
      headers: {
        Authorization: await auth(profile),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  const play = async (profile) => {
    const response = await post(profile, `/Items/${itemId}/Venaryo/Prepare`, {
      VenaryoWebHls: true,
      IsPlayback: true,
      MediaSourceId: sourceId,
      DeviceProfile: { TranscodingProfiles: [] },
      SubtitleStreamIndex: -1,
    });
    assert.equal(response.status, 200);
    const cookie = response.headers.get('Set-Cookie')?.split(';', 1)[0];
    assert(cookie);
    const { TranscodingUrl } = await response.json();
    const headers = { Cookie: cookie };
    assert.equal((await web(TranscodingUrl, { headers })).status, 200);
    const requestSegment = () =>
      web(TranscodingUrl.replace('index.m3u8', segment), { headers });
    assert.equal(await (await requestSegment()).text(), 'test segment');
    return requestSegment;
  };
  const oldViewer = await play('viewer');
  const sibling = await play('sibling');
  const changed = await post('viewer', '/Users/Me/Pin', {
    currentPin: '123456',
    newPin: '234567',
    confirmPin: '234567',
  });
  assert.equal(changed.status, 204);
  assert.equal((await oldViewer()).status, 404);
  const stillPlaying = await sibling();
  assert.equal(stillPlaying.status, 200);
  assert.equal(await stillPlaying.text(), 'test segment');
  const freshViewer = await play('viewer');

  const config = await UserRepository.getRawUser(uuid, password);
  config.profiles.find((p) => p.id === 'sibling').history = 'shared';
  config.jellyfin = { ...config.jellyfin, resolveOnOpen: false };
  await UserRepository.updateUser(uuid, password, config);
  assert.equal((await sibling()).status, 404);
  assert.equal((await freshViewer()).status, 404);
  const freshSibling = await play('sibling');
  await UserRepository.changePassword(
    uuid,
    password,
    'disposable replacement password'
  );
  assert.equal((await freshSibling()).status, 404);
} finally {
  try {
    await hls?.close();
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  } finally {
    await close?.();
    await rm(directory, { recursive: true, force: true });
  }
}
