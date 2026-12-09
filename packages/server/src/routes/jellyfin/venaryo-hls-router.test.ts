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
const automaticPlay = {
  VenaryoWebHls: true,
  IsPlayback: true,
  VenaryoAutomaticMediated: true,
  DeviceProfile: play.DeviceProfile,
  SubtitleStreamIndex: -1,
};
const projectedMedia = {
  Id: sourceId,
  Type: 'Default' as const,
  Container: 'ts' as const,
  RunTimeTicks: 10_000_000,
  MediaStreams: [
    {
      Type: 'Video' as const,
      Index: 0,
      Codec: 'h264' as const,
      Width: 320,
      Height: 180,
    },
  ],
  DefaultSubtitleStreamIndex: -1 as const,
  aiostreams: { id: sourceId },
};
const cleanups: (() => Promise<void>)[] = [];
const segmentName = 'segment-000000.ts';
const manifest = `#EXTM3U\n#EXTINF:1,\n${segmentName}\n#EXT-X-ENDLIST\n`;

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function harness({
  exact = true,
  automatic = false,
  selectedId = sourceId,
  maxSessions = 2,
  cleanupTimeoutMs,
  direct = false,
  beforeAuthenticate,
  beforeResolve,
}: {
  exact?: boolean;
  automatic?: boolean;
  selectedId?: string;
  maxSessions?: number;
  cleanupTimeoutMs?: number;
  direct?: boolean;
  beforeAuthenticate?: (viewer: typeof owner) => Promise<void>;
  beforeResolve?: (signal: AbortSignal) => Promise<void>;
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
  const release = vi.fn();
  let now = 0;
  let tickLease = () => {};
  const renew = vi.fn();
  const start = vi.fn(async (_signal?: AbortSignal, _expiresAt?: number) => {
    const done = Promise.withResolvers<void>();
    const ended = new AbortController();
    let idleExpires = now + 50;
    tickLease = () => {
      if (now >= idleExpires) ended.abort();
    };
    return {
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
      lease: {
        ended: ended.signal,
        renew() {
          tickLease();
          if (ended.signal.aborted) return false;
          renew();
          idleExpires = now + 50;
          return true;
        },
      },
      async release() {
        release();
        ended.abort();
        done.resolve();
      },
    };
  });
  let current = true;
  const identify = (req: express.Request) => {
    const authorization = req.get('Authorization');
    if (authorization === 'Fixture owner') return owner;
    if (authorization === 'Fixture other') return otherViewer;
    return undefined;
  };
  const authenticate = vi.fn(async (req: express.Request) => {
    const viewer = identify(req);
    if (!viewer) return undefined;
    await beforeAuthenticate?.(viewer);
    return { owner: viewer, snapshot, revision: 'revision-one' };
  });
  const bytes = Buffer.from('fixture-media-representation');
  const readRelay = vi.fn(async (start: number, end: number) =>
    Readable.from([bytes.subarray(start, end)])
  );
  const prepareExactSource = vi.fn(
    async (_proof: unknown, _play: unknown, signal: AbortSignal) => {
      await beforeResolve?.(signal);
      if (direct)
        return {
          target: { itemId, sourceId: selectedId },
          container: 'mp4' as const,
          direct: { size: bytes.length, open: readRelay },
        };
      return exact
        ? {
            target: { itemId, sourceId: selectedId },
            container: 'mpegts' as const,
            start,
          }
        : undefined;
    }
  );
  const releasePrepared = vi.fn(async () => {});
  const prepareAutomatic = vi.fn(
    async (_proof: unknown, _play: unknown, signal: AbortSignal) => {
      await beforeResolve?.(signal);
      return exact
        ? {
            target: { itemId, sourceId: selectedId },
            container: 'mpegts' as const,
            automaticMediaSource: projectedMedia,
            start,
            release: releasePrepared,
          }
        : undefined;
    }
  );
  const options = {
    serverOrigin: `https://${address}`,
    maxSessions,
    sessionTtlMs: 30_000,
    cleanupTimeoutMs,
    presentedBearer: (req: express.Request) => identify(req)?.token,
    authenticate,
    prepareExactSource,
    ...(automatic && {
      prepareAutomatic,
      observeAutomatic: (
        viewer: typeof owner,
        target: { itemId: string; sourceId: string }
      ) => {
        expect(viewer).toBe(owner);
        expect(target).toEqual({ itemId, sourceId });
        return {
          SessionId: 'observation-session',
          OfferId: 'observation-offer',
        };
      },
    }),
    isCurrent: async () => current,
  };
  const hls = createVenaryoHlsRouter(options);
  cleanups.push(() => hls.close().catch(() => {}));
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
    bytes,
    readRelay,
    grant,
    start,
    release,
    prepareExactSource,
    prepareAutomatic,
    releasePrepared,
    authenticate,
    hls,
    renew,
    advanceWorkerClock(ms: number) {
      now += ms;
      tickLease();
    },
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

  it('negotiates only named audio repair, rejecting conflicting or untyped requests', async () => {
    const state = await harness({ exact: false, automatic: true });
    for (const body of [
      { ...play, VenaryoAudioRepair: false },
      { ...play, VenaryoAudioRepair: 'true' },
      { ...play, VenaryoAudioRepair: true, AudioStreamIndex: 1 },
      { ...play, VenaryoAudioRepair: true, VenaryoDirectRelay: 'prefer' },
      { ...automaticPlay, VenaryoAudioRepair: true },
    ])
      expect((await state.prepare(body)).status).toBe(404);
    expect(state.authenticate).not.toHaveBeenCalled();
    expect(state.prepareAutomatic).not.toHaveBeenCalled();
    expect(state.prepareExactSource).not.toHaveBeenCalled();
    expect(
      (await state.prepare({ ...play, VenaryoAudioRepair: true })).status
    ).toBe(404);
    expect(state.prepareExactSource).toHaveBeenCalledExactlyOnceWith(
      { owner, snapshot, revision: 'revision-one' },
      {
        target: { itemId, sourceId },
        deviceProfile: play.DeviceProfile,
        audioStreamIndex: undefined,
        audioRepair: true,
      },
      expect.any(AbortSignal)
    );
    expect(state.start).not.toHaveBeenCalled();
  });

  it('rejects a presented but unverified bearer before exact-source prepare', async () => {
    const { prepare, authenticate, prepareExactSource, start } =
      await harness();
    authenticate.mockResolvedValueOnce(undefined);
    const denied = await prepare();
    expect(denied.status).toBe(404);
    expect(denied.headers.get('Set-Cookie')).toBeNull();
    expect(authenticate).toHaveBeenCalledOnce();
    expect(prepareExactSource).not.toHaveBeenCalled();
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
    expect(start).toHaveBeenCalledWith(acquiredSignal, expect.any(Number));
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

  it('continues serving segments past initial worker idle time only after an authorized renewal', async () => {
    const { web, grant, renew, release, start, advanceWorkerClock } =
      await harness({ maxSessions: 1 });
    const { path, cookie } = await grant();
    const lease = path.replace('/index.m3u8', '/Lease');
    const renewAs = (Authorization: string) =>
      web(lease, { method: 'POST', headers: { Authorization } });
    const beforeStartup = await renewAs('Fixture owner');
    expect(beforeStartup.status).toBe(204);
    expect(start).not.toHaveBeenCalled();
    expect(renew).not.toHaveBeenCalled();
    expect(
      await (await web(path, { headers: { Cookie: cookie } })).text()
    ).toBe(manifest);
    expect(renew).toHaveBeenCalledTimes(1);
    advanceWorkerClock(40);
    expect((await renewAs('Fixture other')).status).toBe(404);
    expect(renew).toHaveBeenCalledTimes(1);
    const next = await renewAs('Fixture owner');
    expect(next.status).toBe(204);
    const newCookie = next.headers.get('Set-Cookie')!.split(';', 1)[0];
    expect(renew).toHaveBeenCalledTimes(2);
    advanceWorkerClock(30);
    const segment = path.replace('index.m3u8', segmentName);
    expect(
      await (await web(segment, { headers: { Cookie: newCookie } })).text()
    ).toBe('test segment');
    advanceWorkerClock(50);
    // Lease ending retires admission without waiting for another asset request.
    const replacement = await grant();
    expect(replacement.path).not.toBe(path);
    expect(
      (await web(segment, { headers: { Cookie: newCookie } })).status
    ).toBe(404);
    expect(release).toHaveBeenCalledOnce();
  });

  it('does not extend the worker through Lease POST after the authorization row changes', async () => {
    const { web, grant, denyRevision, renew } = await harness();
    const { path, cookie } = await grant();
    expect(
      await (await web(path, { headers: { Cookie: cookie } })).text()
    ).toBe(manifest);
    denyRevision();
    expect(
      (
        await web(path.replace('/index.m3u8', '/Lease'), {
          method: 'POST',
          headers: { Authorization: 'Fixture owner' },
        })
      ).status
    ).toBe(404);
    expect(renew).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending authorization read on logout without cancelling another sign-in of the same viewer', async () => {
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const { prepare, hls, prepareExactSource, start } = await harness({
      beforeAuthenticate: (viewer) => {
        if (viewer !== owner) return Promise.resolve();
        entered.resolve();
        return proceed.promise;
      },
    });
    const pending = prepare();
    await entered.promise;
    try {
      await hls.revokeViewer(owner);
      const other = await prepare(play, 'Fixture other');
      expect(other.status).toBe(200);
      expect(other.headers.get('Set-Cookie')).not.toBeNull();
      await other.text();
    } finally {
      proceed.resolve();
    }
    const response = await pending;
    expect(response.status).toBe(404);
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect(prepareExactSource).toHaveBeenCalledOnce();
    expect(prepareExactSource.mock.calls[0][0]).toMatchObject({
      owner: otherViewer,
    });
    expect(start).not.toHaveBeenCalled();
  });

  it('cancels an already authorized prepare and denies an in-progress sign-in handoff after logout', async () => {
    const entered = Promise.withResolvers<AbortSignal>();
    const proceed = Promise.withResolvers<void>();
    const { prepare, hls, prepareExactSource, start } = await harness({
      beforeResolve: (signal) => {
        entered.resolve(signal);
        return proceed.promise;
      },
    });
    const pending = prepare();
    const signal = await entered.promise;
    try {
      await hls.revokeViewer(otherViewer);
      expect(signal.aborted).toBe(false);
      await hls.revokeViewer(owner);
      expect(signal.aborted).toBe(true);
      const afterLogout = await prepare();
      expect(afterLogout.status).toBe(404);
      expect(afterLogout.headers.get('Set-Cookie')).toBeNull();
    } finally {
      proceed.resolve();
    }
    const response = await pending;
    expect(response.status).toBe(404);
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect(prepareExactSource).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
  });

  it('joins a cancelled prepare and does not admit a new request after close', async () => {
    const entered = Promise.withResolvers<AbortSignal>();
    const proceed = Promise.withResolvers<void>();
    const { prepare, hls, start } = await harness({
      beforeResolve: (signal) => {
        entered.resolve(signal);
        return proceed.promise;
      },
    });
    const pending = prepare();
    const signal = await entered.promise;
    let drained = false;
    const closing = hls.close().then(() => {
      drained = true;
    });
    try {
      expect(signal.aborted).toBe(true);
      expect((await prepare()).status).toBe(404);
      expect(drained).toBe(false);
      expect(start).not.toHaveBeenCalled();
    } finally {
      proceed.resolve();
    }
    await expect(closing).resolves.toBeUndefined();
    const response = await pending;
    expect(response.status).toBe(404);
    expect(response.headers.get('Set-Cookie')).toBeNull();
  });

  it('reports incomplete cleanup within a bounded deadline if an upstream prepare ignores cancellation', async () => {
    const entered = Promise.withResolvers<AbortSignal>();
    const proceed = Promise.withResolvers<void>();
    const { prepare, hls, start } = await harness({
      cleanupTimeoutMs: 20,
      beforeResolve: (signal) => {
        entered.resolve(signal);
        return proceed.promise;
      },
    });
    const pending = prepare();
    const signal = await entered.promise;
    try {
      await expect(hls.close()).rejects.toMatchObject({
        code: 'cleanup-incomplete',
      });
      expect(signal.aborted).toBe(true);
    } finally {
      proceed.resolve();
    }
    const response = await pending;
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect(response.status).toBe(404);
    expect(start).not.toHaveBeenCalled();
  });
});

describe('private automatic mediated remux in the existing Prepare action', () => {
  it('declines disabled, mixed or untrusted transport intent without authenticating or resolving', async () => {
    const disabled = await harness();
    expect((await disabled.prepare(automaticPlay)).status).toBe(404);
    expect(disabled.authenticate).not.toHaveBeenCalled();
    const enabled = await harness({ automatic: true });
    for (const body of [
      { ...automaticPlay, MediaSourceId: sourceId },
      { ...automaticPlay, AudioStreamIndex: 0 },
      { ...automaticPlay, IsPlayback: false },
      { ...automaticPlay, VenaryoAutomaticMediated: false },
      { ...automaticPlay, ResumeAt: 200 },
    ])
      expect((await enabled.prepare(body)).status).toBe(404);
    expect(enabled.authenticate).not.toHaveBeenCalled();
    expect(enabled.prepareAutomatic).not.toHaveBeenCalled();
    expect(enabled.prepareExactSource).not.toHaveBeenCalled();
  });

  it('returns the exact managed projection, launches lazily, and joins cleanup on viewer logout', async () => {
    const state = await harness({ automatic: true });
    const response = await state.prepare(automaticPlay);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const cookie = response.headers.get('Set-Cookie')!.split(';', 1)[0];
    const payload = (await response.json()) as { TranscodingUrl: string };
    expect(payload).toEqual({
      PlaySessionId: expect.stringMatching(/^[0-9a-f]{32}$/),
      TranscodingUrl: expect.stringMatching(/\/index\.m3u8$/),
      MediaSourceId: sourceId,
      MediaSource: projectedMedia,
      VenaryoObservation: {
        SessionId: 'observation-session',
        OfferId: 'observation-offer',
      },
    });
    expect(state.prepareExactSource).not.toHaveBeenCalled();
    expect(state.prepareAutomatic).toHaveBeenCalledExactlyOnceWith(
      { owner, snapshot, revision: 'revision-one' },
      { itemId, deviceProfile: automaticPlay.DeviceProfile },
      expect.any(AbortSignal)
    );
    expect(state.start).not.toHaveBeenCalled();
    const manifestResult = await state.web(payload.TranscodingUrl, {
      headers: { Cookie: cookie },
    });
    expect(manifestResult.status).toBe(200);
    expect(await manifestResult.text()).toBe(manifest);
    const acquired = state.prepareAutomatic.mock.calls[0][2];
    expect(state.start).toHaveBeenCalledExactlyOnceWith(
      acquired,
      expect.any(Number)
    );
    await state.hls.revokeViewer(owner);
    expect(acquired.aborted).toBe(true);
    expect(state.releasePrepared).toHaveBeenCalledOnce();
    expect(state.release).toHaveBeenCalledOnce();
    expect(
      (await state.web(payload.TranscodingUrl, { headers: { Cookie: cookie } }))
        .status
    ).toBe(404);
  });

  it('does not issue an automatic grant when planned source metadata or fresh profile proof is invalid', async () => {
    for (const invalid of [
      await harness({ automatic: true, selectedId: 'b2'.repeat(16) }),
      await harness({ automatic: true }),
    ]) {
      invalid.denyRevision();
      const response = await invalid.prepare(automaticPlay);
      expect(response.status).toBe(404);
      expect(response.headers.get('Set-Cookie')).toBeNull();
      await vi.waitFor(() =>
        expect(invalid.releasePrepared).toHaveBeenCalledOnce()
      );
      expect(invalid.start).not.toHaveBeenCalled();
      expect(invalid.prepareAutomatic.mock.calls[0][2].aborted).toBe(true);
    }
  });
});

describe('authenticated original-byte relay', () => {
  it('permits either named result only when preferred relay is requested', async () => {
    const relay = await harness({ direct: true });
    const direct = await relay.prepare({
      ...play,
      VenaryoDirectRelay: 'prefer',
    });
    expect(direct.status).toBe(200);
    expect(await direct.json()).toMatchObject({
      VenaryoDirectUrl: expect.stringMatching(/source\.mp4$/),
    });
    const hls = await harness();
    expect(
      (await hls.prepare({ ...play, VenaryoDirectRelay: true })).status
    ).toBe(404);
    const converted = await hls.prepare({
      ...play,
      VenaryoDirectRelay: 'prefer',
    });
    expect(converted.status).toBe(200);
    expect(await converted.json()).toMatchObject({
      TranscodingUrl: expect.stringMatching(/index\.m3u8$/),
    });
  });

  it('requires a named relay grant, serves exact bytes and denies HLS assets and foreign authorization', async () => {
    const h = await harness({ direct: true });
    expect((await h.prepare()).status).toBe(404);
    const response = await h.prepare({ ...play, VenaryoDirectRelay: true });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      VenaryoDirectUrl: string;
      TranscodingUrl?: string;
    };
    const cookie = response.headers.get('Set-Cookie')!.split(';', 1)[0];
    expect(body.TranscodingUrl).toBeUndefined();
    expect(body.VenaryoDirectUrl).toMatch(/\/source\.mp4$/);
    expect((await h.web(body.VenaryoDirectUrl)).status).toBe(404);
    expect(
      (
        await h.web(body.VenaryoDirectUrl, {
          headers: { Cookie: cookie, Authorization: 'Fixture other' },
        })
      ).status
    ).toBe(404);
    expect(
      (
        await h.web(body.VenaryoDirectUrl.replace('source.mp4', 'index.m3u8'), {
          headers: { Cookie: cookie },
        })
      ).status
    ).toBe(404);
    const head = await h.web(body.VenaryoDirectUrl, {
      method: 'HEAD',
      headers: { Cookie: cookie },
    });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe(String(h.bytes.length));
    expect(h.readRelay).not.toHaveBeenCalled();
    const partial = await h.web(body.VenaryoDirectUrl, {
      headers: { Cookie: cookie, Range: 'bytes=2-5' },
    });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe(
      `bytes 2-5/${h.bytes.length}`
    );
    expect(partial.headers.get('content-type')).toBe('video/mp4');
    expect(partial.headers.get('content-disposition')).toBe('inline');
    expect(
      Buffer.from(await partial.arrayBuffer()).equals(h.bytes.subarray(2, 6))
    ).toBe(true);
    expect(h.start).not.toHaveBeenCalled();
    const invalid = await h.web(body.VenaryoDirectUrl, {
      headers: { Cookie: cookie, Range: 'bytes=999-' },
    });
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get('content-range')).toBe(
      `bytes */${h.bytes.length}`
    );
    h.denyRevision();
    expect(
      (await h.web(body.VenaryoDirectUrl, { headers: { Cookie: cookie } }))
        .status
    ).toBe(404);
  });
});
