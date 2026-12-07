import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVenaryoHlsRouter } from './venaryo-hls-router.js';

const itemId = 'a1'.repeat(16);
const sourceId = 'a6'.repeat(16);
const owner = {
  uuid: 'fixture-config',
  profile: { id: 'viewer' },
  token: 'fixture-owner-token',
  apiKey: null,
};
const otherViewer = { ...owner, token: 'another-verified-token' };
const snapshot = { fixture: 'exact snapshot' };
const play = {
  VenaryoWebHls: true,
  IsPlayback: true,
  MediaSourceId: sourceId,
  DeviceProfile: { TranscodingProfiles: [] },
  SubtitleStreamIndex: -1,
};
const cleanups: (() => Promise<void>)[] = [];
const segmentName = 'segment-000000.ts';
const manifest = `#EXTM3U\n#EXTINF:1,\n${segmentName}\n#EXT-X-ENDLIST\n`;

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function harness({
  exact = true,
  selectedId = sourceId,
  maxSessions = 2,
}: {
  exact?: boolean;
  selectedId?: string;
  maxSessions?: number;
} = {}) {
  const app = express();
  // Controlled local fixture for the production deployment's trusted HTTPS proxy.
  app.set('trust proxy', 'loopback');
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      })
  );
  const address = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const done = Promise.withResolvers<void>();
  const release = vi.fn(async () => {
    done.resolve();
  });
  const start = vi.fn(async (_signal?: AbortSignal) => ({
    ready: Promise.resolve({
      async open(asset: string) {
        const content =
          asset === 'index.m3u8'
            ? manifest
            : asset === segmentName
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
    done: done.promise,
    release,
  }));
  let current = true;
  const authenticate = vi.fn(async (req: express.Request) => {
    const authorization = req.get('Authorization');
    if (authorization === 'Fixture owner')
      return { owner, snapshot, revision: 'revision-one' };
    if (authorization === 'Fixture other')
      return { owner: otherViewer, snapshot, revision: 'revision-one' };
    return undefined;
  });
  const prepareExactSource = vi.fn(
    async (_proof: unknown, _play: unknown, _signal: AbortSignal) =>
      exact
        ? {
            target: { itemId, sourceId: selectedId },
            container: 'mpegts' as const,
            start,
          }
        : undefined
  );
  const options = {
    serverOrigin: `https://${address}`,
    maxSessions,
    sessionTtlMs: 30_000,
    authenticate,
    prepareExactSource,
    isCurrent: async () => current,
  };
  const hls = createVenaryoHlsRouter(options);
  cleanups.push(() => hls.close());
  app.use('/jellyfin', express.json(), hls.router);
  app.get(`/jellyfin/Items/${itemId}/PlaybackInfo`, (_req, res) =>
    res.json({ legacy: true })
  );
  const web = (path: string, init?: RequestInit) =>
    fetch(`http://${address}/jellyfin${path}`, {
      ...init,
      headers: {
        'Sec-Fetch-Site': 'same-origin',
        'X-Forwarded-Proto': 'https',
        Origin: options.serverOrigin,
        ...init?.headers,
      },
    });
  const prepare = (body: object = play, identity = 'Fixture owner') =>
    web(`/Items/${itemId}/Venaryo/Prepare`, {
      method: 'POST',
      headers: { Authorization: identity, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  async function grant() {
    const result = await prepare();
    expect(result.status).toBe(200);
    expect(result.headers.get('Cache-Control')).toBe('no-store');
    const cookie = result.headers.get('Set-Cookie')!.split(';', 1)[0];
    const payload = (await result.json()) as {
      TranscodingUrl: string;
      PlaySessionId: string;
    };
    expect(payload.TranscodingUrl).not.toContain('?');
    return { path: payload.TranscodingUrl, cookie };
  }
  return {
    web,
    prepare,
    grant,
    start,
    release,
    prepareExactSource,
    authenticate,
    hls,
    denyRevision: () => {
      current = false;
    },
  };
}

describe('Venaryo Jellyfin HTTP/HLS adapter', () => {
  it('never launches any new work for legacy listing, missing opt-in or unknown metadata', async () => {
    const { web, prepare, start, authenticate, prepareExactSource } =
      await harness({ exact: false });
    expect(await (await web(`/Items/${itemId}/PlaybackInfo`)).json()).toEqual({
      legacy: true,
    });
    expect((await prepare({ ...play, VenaryoWebHls: false })).status).toBe(404);
    expect((await prepare({ ...play, IsPlayback: false })).status).toBe(404);
    expect(authenticate).not.toHaveBeenCalled();
    expect(prepareExactSource).not.toHaveBeenCalled();
    expect((await prepare()).status).toBe(404);
    expect(prepareExactSource).toHaveBeenCalledOnce();
    expect(prepareExactSource.mock.calls[0][2].aborted).toBe(true);
    expect(start).not.toHaveBeenCalled();
  });

  it('does not issue a manifest for a different source or a stale authorization revision', async () => {
    const mismatched = await harness({ selectedId: 'b2'.repeat(16) });
    const different = await mismatched.prepare();
    expect(different.status).toBe(404);
    expect(different.headers.get('Set-Cookie')).toBeNull();
    const stale = await harness();
    stale.denyRevision();
    const expired = await stale.prepare();
    expect(expired.status).toBe(404);
    expect(expired.headers.get('Set-Cookie')).toBeNull();
    expect(stale.start).not.toHaveBeenCalled();
  });

  it('prepares only the exact source from the fresh proof and lazily launches one authorized TS job', async () => {
    const { web, grant, start, prepare, prepareExactSource } = await harness();
    expect((await prepare({ ...play, MediaSourceId: itemId })).status).toBe(
      404
    );
    const { path, cookie } = await grant();
    expect(prepareExactSource).toHaveBeenCalledExactlyOnceWith(
      { owner, snapshot, revision: 'revision-one' },
      {
        target: { itemId, sourceId },
        deviceProfile: play.DeviceProfile,
        audioStreamIndex: undefined,
      },
      expect.any(AbortSignal)
    );
    const acquiredSignal = prepareExactSource.mock.calls[0][2];
    expect(acquiredSignal.aborted).toBe(false);
    expect(start).not.toHaveBeenCalled();
    const segment = path.replace('index.m3u8', segmentName);
    expect((await web(segment, { headers: { Cookie: cookie } })).status).toBe(
      404
    );
    expect(
      (await web(path, { method: 'HEAD', headers: { Cookie: cookie } })).status
    ).toBe(404);
    expect((await web(path)).status).toBe(404);
    expect(start).not.toHaveBeenCalled();
    const requests = await Promise.all([
      web(path, { headers: { Cookie: cookie } }),
      web(path, { headers: { Cookie: cookie } }),
    ]);
    expect(start).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledWith(acquiredSignal);
    for (const response of requests) {
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe(
        'application/vnd.apple.mpegurl'
      );
      expect(await response.text()).toBe(manifest);
    }
    const response = await web(segment, { headers: { Cookie: cookie } });
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('video/mp2t');
    expect(await response.text()).toBe('test segment');
    expect(
      (
        await web(path.replace('index.m3u8', 'init.mp4'), {
          headers: { Cookie: cookie },
        })
      ).status
    ).toBe(404);
  });

  it('denies unsafe transports, conflicting viewers and a changed revision through the mounted fixture', async () => {
    const { web, grant, start, release, denyRevision, hls } = await harness();
    const { path, cookie } = await grant();
    for (const headers of [
      { Cookie: cookie, 'X-Forwarded-Proto': 'http' },
      { Cookie: cookie, 'Sec-Fetch-Site': 'same-site' },
      { Cookie: cookie, Authorization: 'Fixture other' },
    ])
      expect((await web(path, { headers })).status).toBe(404);
    expect(start).not.toHaveBeenCalled();
    expect(
      await (await web(path, { headers: { Cookie: cookie } })).text()
    ).toBe(manifest);
    denyRevision();
    expect((await web(path, { headers: { Cookie: cookie } })).status).toBe(404);
    await hls.revokeViewer(owner);
    expect(release).toHaveBeenCalledOnce();
  });

  it('only renews the lease or stops the job for the authenticated session owner', async () => {
    const { web, grant, release } = await harness();
    const { path, cookie } = await grant();
    const sessionPath = path.replace('/index.m3u8', '');
    expect(
      (
        await web(`${sessionPath}/Lease`, {
          method: 'POST',
          headers: { Authorization: 'Fixture other' },
        })
      ).status
    ).toBe(404);
    const ownerLease = await web(`${sessionPath}/Lease`, {
      method: 'POST',
      headers: { Authorization: 'Fixture owner' },
    });
    expect(ownerLease.status).toBe(204);
    expect((await web(path, { headers: { Cookie: cookie } })).status).toBe(200);
    const renewed = ownerLease.headers.get('Set-Cookie')!.split(';', 1)[0];
    expect(
      await (await web(path, { headers: { Cookie: renewed } })).text()
    ).toBe(manifest);
    expect(
      (
        await web(sessionPath, {
          method: 'DELETE',
          headers: { Authorization: 'Fixture other' },
        })
      ).status
    ).toBe(404);
    expect(
      (
        await web(sessionPath, {
          method: 'DELETE',
          headers: { Authorization: 'Fixture owner' },
        })
      ).status
    ).toBe(204);
    expect(release).toHaveBeenCalledOnce();
    expect((await web(path, { headers: { Cookie: renewed } })).status).toBe(
      404
    );
    expect((await web(path, { headers: { Cookie: cookie } })).status).toBe(404);
  });

  it('retires a failed startup and makes admission space without a bearer in the job', async () => {
    const { web, grant, start, prepareExactSource } = await harness({
      maxSessions: 1,
    });
    start.mockRejectedValueOnce(new Error('Synthetic encoder start failure'));
    const { path, cookie } = await grant();
    expect((await web(path, { headers: { Cookie: cookie } })).status).toBe(503);
    expect(prepareExactSource.mock.calls[0][2].aborted).toBe(true);
    expect((await web(path, { headers: { Cookie: cookie } })).status).toBe(404);
    const next = await grant();
    expect(next.path).not.toBe(path);
    expect(
      await (await web(next.path, { headers: { Cookie: next.cookie } })).text()
    ).toBe(manifest);
  });
});
