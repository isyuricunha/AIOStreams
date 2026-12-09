import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => {
  const item = 'ab'.repeat(16);
  const plain = '11'.repeat(16);
  const protectedId = '22'.repeat(16);
  const invalid = '33'.repeat(16);
  const base = {
    label: 'Synthetic',
    container: 'mp4',
    live: false,
    requiresResponseHeaders: false,
    subtitles: [],
    extension: { type: 'http', proxied: false, addon: 'Fixture' },
  };
  const records = [
    {
      ...base,
      msid: protectedId,
      needs: 'headers',
      url: 'https://provider.example.test/media?token=fixture-private',
      requestHeaders: { Authorization: 'Bearer fixture-private' },
    },
    {
      ...base,
      msid: plain,
      url: 'https://provider.example.test/plain.mp4',
    },
    {
      ...base,
      msid: invalid,
      needs: 'headers',
      url: 'https://provider.example.test/invalid.mp4',
      requestHeaders: { Host: 'internal' },
    },
  ];
  const ctx = {
    uuid: 'fixture-config',
    userId: 'viewer-one',
    apiKey: null,
    token: 'fixture-viewer-token',
    profile: { id: 'viewer' },
    client: { name: 'AIOStreams Web' },
    scope: () => 'fixture-scope',
    userData: {},
  };
  return {
    item,
    plain,
    protectedId,
    invalid,
    records,
    ctx,
    descriptor: { k: 'movie', i: 'fixture', t: 'movie' },
    memo: {
      itemId: item,
      sources: records,
      psid: 'fixture-session',
      retryableDiscovery: true,
      createdAt: Date.now(),
    },
    writeMemo: vi.fn(async () => {}),
    writeSession: vi.fn(async () => {}),
    enrich: vi.fn(async () => {}),
    renew: vi.fn(async (): Promise<unknown> => undefined),
    probe: vi.fn(async () => {}),
  };
});

vi.mock('@aiostreams/core', async () => {
  const http = await import(
    new URL('../../../../core/dist/playback/http-source.js', import.meta.url)
      .href
  );
  return {
    config: {
      bootstrap: { baseUrl: 'https://player.example.test' },
      jellyfin: { segments: { enabled: false } },
    },
    constants: { HTTP_STREAM_TYPE: 'http' },
    canUseResolvedPublicHttpSource: http.canUseResolvedPublicHttpSource,
    createLogger: () => ({ debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    encodeItemId: () => fixture.item,
    isMemoFresh: () => true,
    allSourcesOf: async () => fixture.records,
    playableSources: (records: unknown[]) => records,
    offeredSources: (
      records: Array<{ needs?: string; notice?: boolean }>,
      support: Record<string, boolean>,
      max: number
    ) =>
      records
        .filter((s) => !s.notice && (!s.needs || support[s.needs]))
        .slice(0, max),
    resolveByMediaSource: async (id: string) =>
      id === fixture.item || fixture.records.some((s) => s.msid === id)
        ? {
            uuid: fixture.ctx.uuid,
            itemId: fixture.item,
            encryptedPassword: 'fixture',
            profile: 'viewer',
          }
        : undefined,
    resolveByPlaySession: async () => undefined,
    resolveByClient: async () => undefined,
    writeClientSession: fixture.writeSession,
    writePlaybackMemo: fixture.writeMemo,
  };
});
vi.mock('./context.js', () => ({
  jfOptional: (handler: unknown) => handler,
  param: (req: express.Request, name: string) => String(req.params[name] ?? ''),
  qs: (req: express.Request, name: string) => req.query[name],
  bodyOf: (req: express.Request) => req.body ?? {},
  bodyField: (req: express.Request, name: string) => req.body?.[name],
  contextFromCredentials: async () => fixture.ctx,
}));
vi.mock('./items.js', () => ({
  decodeForRequest: async (_ctx: unknown, id: string) =>
    id === fixture.item
      ? { kind: 'descriptor', descriptor: fixture.descriptor }
      : undefined,
  mediaSourcesFrom: (
    _req: unknown,
    _ctx: unknown,
    _memo: unknown,
    opts: { offered: typeof fixture.records }
  ) =>
    opts.offered.map((record) => ({
      Id: record.msid,
      ETag: record.msid,
      Name: record.label,
      Protocol: 'Http',
      Path: record.url,
      RequiredHttpHeaders:
        'requestHeaders' in record ? (record.requestHeaders ?? {}) : {},
      aiostreams: { ...record.extension, id: record.msid },
      MediaStreams: [],
    })),
  trackPreferences: async () => ({}),
  nothingToPlayPath: () => '',
  placeholderSources: () => [],
}));
vi.mock('./resolve.js', () => ({
  readPlaybackMemo: async () => fixture.memo,
  resolvePlayback: async (
    _ctx: unknown,
    _descriptor: unknown,
    opts?: { observeDiscovery?: (p: object) => void }
  ) => {
    opts?.observeDiscovery?.({ phase: 'fetching', completed: 0, total: 2 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    opts?.observeDiscovery?.({ phase: 'processing', completed: 1, total: 2 });
    return fixture.memo;
  },
  renewVenaryoSource: fixture.renew,
  maxVersionsFor: () => 10,
  enrichSourceSubtitles: fixture.enrich,
  applyProbedMediaInfo: fixture.probe,
}));
vi.mock('./venaryo-native.js', () => ({
  advertisesVenaryoPlayback: (req: express.Request) =>
    !!req.jf && req.get('X-Fixture-Mediated') === 'true',
}));
vi.mock('./venaryo-playback-log-runtime.js', () => ({
  playbackLogs: {
    attempt: () => () => {},
    plan: () => undefined,
    redirected: () => {},
  },
}));

import router from './playback.js';
import { headerMediatedId } from './venaryo-native-policy.js';

describe('mediated-only browser listing and legacy delivery boundary', () => {
  it('redacts provider credentials, orders native first, and never makes a mediated ID a legacy redirect', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      if (req.get('X-Fixture-Viewer'))
        req.jf = {
          ...fixture.ctx,
          userId: req.get('X-Fixture-Viewer'),
        } as typeof req.jf;
      next();
    });
    app.use(router);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const root = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const viewer = {
      'Content-Type': 'application/json',
      'X-Fixture-Viewer': 'viewer-one',
      'X-Fixture-Mediated': 'true',
    };
    const post = (body: object, headers: Record<string, string> = viewer) =>
      fetch(root + '/Items/' + fixture.item + '/PlaybackInfo', {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      }).then(async (r) => {
        expect(r.ok).toBe(true);
        return (await r.json()) as { MediaSources: Array<{ Id: string }> };
      });
    try {
      const alias = headerMediatedId(
        fixture.ctx.userId,
        fixture.item,
        fixture.protectedId
      );
      const body = { AllVersions: true, VenaryoMediatedHeaders: true };
      const listed = await post(body);
      expect(listed).not.toHaveProperty('VenaryoDiscoveryRetryable');
      const progressBody = {
        ...body,
        Refresh: true,
        VenaryoDiscoveryProgress: true,
      };
      const streamed = await fetch(
        root + '/Items/' + fixture.item + '/PlaybackInfo',
        {
          method: 'POST',
          headers: viewer,
          body: JSON.stringify(progressBody),
        }
      );
      expect(streamed.headers.get('content-type')).toContain(
        'application/x-ndjson'
      );
      const frames = (await streamed.text())
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(frames.slice(0, -1)).toEqual([
        { type: 'progress', phase: 'fetching', completed: 0, total: 2 },
        { type: 'progress', phase: 'processing', completed: 1, total: 2 },
      ]);
      expect(frames.at(-1)).toEqual({ type: 'result', data: listed });
      expect(JSON.stringify(frames)).not.toContain('fixture-private');
      for (const [b, h] of [
        [{ ...progressBody, IsPlayback: true }, viewer],
        [{ ...progressBody, MediaSourceId: fixture.plain }, viewer],
        [progressBody, { ...viewer, 'X-AIOStreams-Purpose': 'download' }],
        [progressBody, { 'Content-Type': 'application/json' }],
        [{ ...body, Refresh: true }, viewer],
      ] as const) {
        expect(await post(b, h)).toHaveProperty('MediaSources');
      }

      const discovery = { ...body, VenaryoDiscoveryStatus: true };
      expect(await post(discovery)).toMatchObject({
        VenaryoDiscoveryRetryable: true,
      });
      for (const [requestBody, headers] of [
        [discovery, { 'Content-Type': 'application/json' }],
        [{ ...discovery, MediaSourceId: fixture.plain }, viewer],
        [{ ...discovery, IsPlayback: true }, viewer],
        [discovery, { ...viewer, 'X-AIOStreams-Purpose': 'download' }],
      ] as const) {
        expect(await post(requestBody, headers)).not.toHaveProperty(
          'VenaryoDiscoveryRetryable'
        );
      }
      expect(listed.MediaSources.map((s: { Id: string }) => s.Id)).toEqual([
        fixture.plain,
        alias,
      ]);
      expect(listed.MediaSources[1]).toMatchObject({
        Id: alias,
        ETag: alias,
        Path: '',
        RequiredHttpHeaders: {},
        VenaryoRequiresMediation: true,
        aiostreams: { id: alias },
      });
      expect(JSON.stringify(listed)).not.toContain('fixture-private');
      expect(JSON.stringify(listed)).not.toContain(fixture.protectedId);
      expect(fixture.records.some((r) => r.msid === alias)).toBe(false);

      fixture.probe.mockClear();
      fixture.enrich.mockClear();
      const named = await post({ ...body, MediaSourceId: alias });
      expect(named.MediaSources.map((s: { Id: string }) => s.Id)).toEqual([
        alias,
      ]);
      expect(fixture.writeMemo).not.toHaveBeenCalled();
      expect(fixture.probe).not.toHaveBeenCalled();
      expect(fixture.enrich).not.toHaveBeenCalled();

      for (const headers of [{}, viewer]) {
        for (const path of [
          '/Videos/' + fixture.item + '/stream?MediaSourceId=' + alias,
          '/Items/' + fixture.item + '/Download?MediaSourceId=' + alias,
          '/Videos/' + alias + '/stream',
        ]) {
          const response = await fetch(root + path, {
            headers,
            redirect: 'manual',
          });
          expect(response.status).toBe(404);
          expect(response.headers.get('location')).toBeNull();
          await response.body?.cancel();
        }
      }
      const anonymous = await post(body, {
        'Content-Type': 'application/json',
      });
      expect(anonymous.MediaSources.map((s: { Id: string }) => s.Id)).toEqual([
        fixture.plain,
      ]);
      const other = await post(
        { ...body, MediaSourceId: alias },
        { ...viewer, 'X-Fixture-Viewer': 'viewer-two' }
      );
      expect(
        other.MediaSources.some((s: { Id: string }) => s.Id === alias)
      ).toBe(false);
      const renewBody = {
        ...body,
        MediaSourceId: fixture.plain,
        VenaryoRenewSource: true,
        SkipSubtitles: true,
      };
      fixture.renew.mockResolvedValueOnce({
        ...fixture.records[1],
        url: 'https://provider.example.test/plain.mp4?ticket=fresh',
      });
      const renewed = await post(renewBody);
      expect(renewed).toHaveProperty('VenaryoSourceRenewed', true);
      expect(renewed.MediaSources).toEqual([
        expect.objectContaining({
          Id: fixture.plain,
          Path: 'https://provider.example.test/plain.mp4?ticket=fresh',
        }),
      ]);
      expect(fixture.renew).toHaveBeenCalledTimes(1);
      for (const [b, h] of [
        [renewBody, { 'Content-Type': 'application/json' }],
        [renewBody, { ...viewer, 'X-AIOStreams-Purpose': 'download' }],
        [{ ...renewBody, MediaSourceId: alias }, viewer],
        [{ ...renewBody, SkipSubtitles: false }, viewer],
        [{ ...body, VenaryoRenewSource: true, SkipSubtitles: true }, viewer],
      ] as const)
        await post(b, h);
      expect(fixture.renew).toHaveBeenCalledTimes(1);
      const declined = await post(renewBody);
      expect(declined).not.toHaveProperty('VenaryoSourceRenewed');
      const legacy = await post({ ...body, EnableRequiredHttpHeaders: true });
      expect(legacy.MediaSources[0]).toMatchObject({
        Id: fixture.protectedId,
        RequiredHttpHeaders: { Authorization: 'Bearer fixture-private' },
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
