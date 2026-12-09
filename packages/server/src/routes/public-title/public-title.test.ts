import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@aiostreams/core', () => ({
  config: {
    branding: { publicTitlePages: false },
    jellyfin: { enabled: true },
    bootstrap: { baseUrl: 'https://public.example.test' },
  },
  encodeItemId: () => 'a111010000000207e5ffffffff000000',
}));
import {
  createPublicTitleRouter,
  publicTitlesEnabled,
  titlePageOrigin,
} from './index.js';
import {
  createTitleLookup,
  fetchTitle,
  MetadataBusy,
  projectTitle,
  titleKey,
} from './metadata.js';

const key = { kind: 'series', id: 'tt0944947' } as const;
const fixture = {
  meta: {
    ...key,
    type: key.kind,
    name: 'Fixture <script>not executable</script>',
    description: 'A description "quoted" & safe',
    releaseInfo: '2020–2022',
    imdbRating: '8.2',
    runtime: '42 min',
    poster: 'https://images.metahub.space/poster/small/tt0944947/img',
    background: 'https://images.metahub.space/background/medium/tt0944947/img',
    genres: ['Drama'],
    cast: ['A person'],
    videos: [
      {
        season: 2,
        episode: 1,
        name: 'Later episode',
        streams: [{ url: 'https://private.example.test/secret' }],
      },
      {
        season: 1,
        episode: 1,
        name: 'First episode',
        thumbnail: 'https://private.example.test/secret-image',
      },
      { season: 1, episode: 1, name: 'Duplicate' },
      { season: -1, episode: 4, name: 'Invalid' },
    ],
    streams: [{ url: 'https://private.example.test/secret' }],
    userData: { token: 'secret-profile-token' },
    links: [{ url: 'https://private.example.test/secret' }],
  },
};
const title = projectTitle(fixture, key)!;
describe('public title metadata boundary', () => {
  it('projects only public fields, verifies identity and bounds episodes', () => {
    expect(title.episodes.map((e) => [e.season, e.episode, e.title])).toEqual([
      [1, 1, 'First episode'],
      [2, 1, 'Later episode'],
    ]);
    expect(JSON.stringify(title)).not.toContain('private.example');
    expect(JSON.stringify(title)).not.toContain('secret-profile-token');
    expect(
      projectTitle(fixture, { kind: 'movie', id: key.id })
    ).toBeUndefined();
    expect(
      projectTitle(fixture, { kind: 'series', id: 'tt0000001' })
    ).toBeUndefined();
    expect(
      projectTitle(
        {
          meta: {
            ...fixture.meta,
            poster:
              'https://images.metahub.space/poster/small/tt0944947/img?token=private',
            background: 'http://127.0.0.1/x',
          },
        },
        key
      )
    ).toMatchObject({ poster: undefined, background: undefined });
    const large = projectTitle(
      {
        meta: {
          ...fixture.meta,
          videos: Array.from({ length: 501 }, (_, i) => ({
            season: 1,
            episode: i + 1,
            name: 'Fixture',
          })),
        },
      },
      key
    );
    expect(large?.episodes.length).toBe(500);
    expect(large?.truncated).toBe(true);
    expect(titleKey('series', 'tt00000001')).toBeUndefined();
    expect(titleKey('series', 'tt1234567890')).toEqual({
      kind: 'series',
      id: 'tt1234567890',
    });
  });
  it('requests only a fixed metadata URL without credentials or redirects', async () => {
    const request = vi.fn(
      async () =>
        new Response(JSON.stringify(fixture), {
          headers: { 'content-type': 'application/json' },
        })
    );
    expect(await fetchTitle(key, request as typeof fetch)).toEqual(title);
    expect(request).toHaveBeenCalledWith(
      'https://v3-cinemeta.strem.io/meta/series/tt0944947.json',
      expect.objectContaining({
        redirect: 'error',
        headers: { Accept: 'application/json' },
        signal: expect.any(AbortSignal),
      })
    );
    await expect(
      fetchTitle(
        key,
        async () =>
          new Response('x'.repeat(1024 * 1024 + 1), {
            headers: { 'content-type': 'application/json' },
          })
      )
    ).rejects.toThrow();
    await expect(
      fetchTitle(
        key,
        async () =>
          new Response('<html>', { headers: { 'content-type': 'text/html' } })
      )
    ).rejects.toThrow();
    await expect(
      fetchTitle(key, async () => new Response('', { status: 404 }))
    ).resolves.toBeUndefined();
    await expect(
      fetchTitle(key, async () => new Response('', { status: 503 }))
    ).rejects.toThrow();
  });
  it('bounds concurrent distinct lookups and coalesces the same key; expires cache', async () => {
    let time = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const loader = vi.fn(async () => {
      await gate;
      return title;
    });
    const lookup = createTitleLookup(loader, () => time);
    const pending = [
      lookup(key),
      lookup(key),
      ...['tt0000001', 'tt0000002', 'tt0000003'].map((id) =>
        lookup({ kind: 'movie', id })
      ),
    ];
    await expect(
      lookup({ kind: 'movie', id: 'tt0000004' })
    ).rejects.toBeInstanceOf(MetadataBusy);
    release();
    await Promise.all(pending);
    expect(loader).toHaveBeenCalledTimes(4);
    await lookup(key);
    expect(loader).toHaveBeenCalledTimes(4);
    time = 301_000;
    await lookup(key);
    expect(loader).toHaveBeenCalledTimes(5);
  });
});
describe('public title HTML route', () => {
  it('is opt-in, ignores forwarded origin and queries, and exposes no media data', async () => {
    expect(publicTitlesEnabled()).toBe(false);
    for (const origin of [
      'https://u:p@example.test',
      'https://example.test/private',
      'https://example.test/?token=secret',
      'javascript:alert(1)',
    ])
      expect(titlePageOrigin(origin)).toBeUndefined();
    let enabled = false;
    const lookup = vi.fn(async () => title);
    const app = express();
    const itemId = vi.fn(() => 'a121020000000e6b33ffffffff000000');
    app.use(
      '/title',
      createPublicTitleRouter({
        enabled: () => enabled,
        origin: () => 'https://public.example.test',
        lookup,
        itemId,
      })
    );
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const root = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    try {
      const url = root + '/title/series/tt0944947';
      expect((await fetch(url)).status).toBe(404);
      expect(lookup).not.toHaveBeenCalled();
      enabled = true;
      for (const suffix of [
        '/title/series/https%3A%2F%2Fprivate.example.test',
        '/title/episode/tt0944947',
        '/title/series/tt0944947/stream',
      ]) {
        expect((await fetch(root + suffix)).status).toBe(404);
      }
      expect(lookup).not.toHaveBeenCalled();
      const response = await fetch(url + '?next=https://private.example.test', {
        headers: {
          Host: 'untrusted.example.test',
          'X-Forwarded-Host': 'untrusted.example.test',
          Cookie: 'session=secret',
          Authorization: 'Bearer secret',
        },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('content-security-policy')).toContain(
        "frame-ancestors 'none'"
      );
      const html = await response.text();
      expect(html).toContain(
        'https://public.example.test/title/series/tt0944947'
      );
      expect(html).toContain('&lt;script&gt;not executable&lt;/script&gt;');
      expect(html).toContain('property="og:image"');
      expect(html).toContain(
        '/jellyfin/web/?venaryoTitle=a121020000000e6b33ffffffff000000'
      );
      expect(html).toContain('Temporada 2');
      expect(html).not.toContain('private.example');
      expect(html).not.toContain('untrusted.example');
      expect(html).not.toContain('secret');
      expect(itemId).toHaveBeenCalledWith({
        k: 'series',
        t: 'series',
        i: 'tt0944947',
      });
      expect((await fetch(url, { method: 'POST' })).status).toBe(404);
      expect((await fetch(url, { method: 'HEAD' })).status).toBe(200);
      lookup.mockRejectedValueOnce(new Error('private upstream detail'));
      const unavailable = await fetch(url);
      expect(unavailable.status).toBe(503);
      expect(await unavailable.text()).not.toContain('private upstream detail');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
