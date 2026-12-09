import type { MediaSourceRecord } from '@aiostreams/core';
import { describe, expect, it, vi } from 'vitest';
vi.mock('@aiostreams/core', async () => {
  const http = await import(
    new URL('../../../../core/dist/playback/http-source.js', import.meta.url)
      .href
  );
  return {
    constants: { HTTP_STREAM_TYPE: 'http' },
    canUseResolvedPublicHttpSource: http.canUseResolvedPublicHttpSource,
  };
});
import {
  createRenewalBudget,
  renewedSource,
  renewalUrl,
} from './venaryo-source-renewal.js';

const origin = 'https://player.example.test';
const viewer = 'fixture-viewer';
const record = (
  url: string,
  extra: Partial<MediaSourceRecord> = {}
): MediaSourceRecord => ({
  msid: 'chosen',
  renewalAddonInstanceId: 'provider-one',
  url,
  container: 'mp4',
  filename: 'fixture.mp4',
  size: 123456,
  videoHash: 'a'.repeat(16),
  label: 'Original',
  subtitles: [],
  live: false,
  requiresResponseHeaders: false,
  extension: {
    name: 'Fixture',
    description: '',
    type: 'http',
    proxied: false,
    addon: 'Fixture',
    visualTags: [],
    audioTags: [],
    audioChannels: [],
    languages: [],
  },
  ...extra,
});
const old = record('https://media.example.test/file.mp4?token=old');
const fresh = record('https://media.example.test/file.mp4?token=new', {
  msid: 'fresh-id',
});
describe('scoped native source renewal', () => {
  it('accepts only one same-provider representation and preserves the existing session source identity', () => {
    expect(renewedSource(old, [fresh], origin, viewer)).toEqual({
      ...old,
      url: fresh.url,
    });
    expect(old.url).toContain('token=old');
    expect(renewedSource(old, [fresh, fresh], origin, viewer)).toBeUndefined();
    expect(renewedSource(old, [old, fresh], origin, viewer)).toBeUndefined();
    expect(renewedSource(old, [old], origin, viewer)).toBeUndefined();
    for (const candidate of [
      { ...fresh, renewalAddonInstanceId: 'another' },
      { ...fresh, videoHash: 'b'.repeat(16) },
      { ...fresh, size: 123457 },
      { ...fresh, url: 'https://media.example.test/different.mp4?token=new' },
      { ...fresh, url: 'https://another.example.test/file.mp4?token=new' },
      { ...fresh, live: true },
      { ...fresh, requestHeaders: { Authorization: 'fixture' } },
      {
        ...fresh,
        subtitles: [
          {
            id: 'new-forced',
            url: 'https://media.example.test/forced.srt',
            lang: 'por',
            source: 'stream' as const,
            forced: true,
          },
        ],
      },
      { ...fresh, extension: { ...fresh.extension, proxied: true } },
    ])
      expect(renewedSource(old, [candidate], origin, viewer)).toBeUndefined();
  });
  it('does not renew filename-only generic sources, old memos without provenance, or unsafe destinations', () => {
    for (const candidate of [
      { ...old, videoHash: undefined },
      { ...old, renewalAddonInstanceId: undefined },
      { ...old, url: 'http://media.example.test/file.mp4' },
      { ...old, url: 'https://127.0.0.1/file.mp4' },
      { ...old, url: 'https://player.example.test/file.mp4' },
      { ...old, url: 'https://user:password@media.example.test/file.mp4' },
      { ...old, url: 'https://media.example.test/file.m3u8' },
    ])
      expect(renewalUrl(candidate, origin, viewer)).toBeUndefined();
  });
  it('recognises documented S3 signing fields while retaining all object-selection parameters', () => {
    const signed = (signature: string, version = 'v1') => {
      const url = new URL(
        'https://fixture.s3.us-east-1.amazonaws.com/file.mp4'
      );
      for (const [k, v] of Object.entries({
        versionId: version,
        'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
        'X-Amz-Credential': 'TEST/20261208/us-east-1/s3/aws4_request',
        'X-Amz-Date': '20261208T000000Z',
        'X-Amz-Expires': '86400',
        'X-Amz-SignedHeaders': 'host',
        'X-Amz-Signature': signature.repeat(64),
      }))
        url.searchParams.set(k, v);
      return record(url.href, { videoHash: undefined });
    };
    const a = signed('a'),
      b = signed('b');
    expect(renewedSource(a, [b], origin, viewer)?.url).toBe(b.url);
    expect(
      renewedSource(a, [signed('b', 'v2')], origin, viewer)
    ).toBeUndefined();
    expect(
      renewedSource(
        a,
        [{ ...b, url: b.url + '&X-Amz-Signature=' + 'c'.repeat(64) }],
        origin,
        viewer
      )
    ).toBeUndefined();
  });
  it('only renews an exact explicitly versioned signed HLS manifest without changing the processing allowlist', () => {
    const signed = (signature: string, version: string | undefined = 'v1') => {
      const url = new URL(
        'https://fixture.s3.us-east-1.amazonaws.com/vod.m3u8'
      );
      if (version !== undefined) url.searchParams.set('versionId', version);
      for (const [k, v] of Object.entries({
        'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
        'X-Amz-Credential': 'TEST/20261208/us-east-1/s3/aws4_request',
        'X-Amz-Date': '20261208T000000Z',
        'X-Amz-Expires': '86400',
        'X-Amz-SignedHeaders': 'host',
        'X-Amz-Signature': signature.repeat(64),
      }))
        url.searchParams.set(k, v);
      return record(url.href, {
        container: 'm3u8',
        filename: 'vod.m3u8',
        videoHash: undefined,
      });
    };
    const a = signed('a'),
      b = signed('b');
    expect(renewedSource(a, [b], origin, viewer)?.url).toBe(b.url);
    expect(
      renewedSource(a, [signed('b', 'v2')], origin, viewer)
    ).toBeUndefined();
    expect(renewalUrl(signed('a', 'null'), origin, viewer)).toBeUndefined();
    expect(
      renewalUrl(
        { ...a, url: a.url.replace('versionId=v1&', '') },
        origin,
        viewer
      )
    ).toBeUndefined();
    expect(
      renewalUrl({ ...a, url: a.url + '&versionId=v2' }, origin, viewer)
    ).toBeUndefined();
    expect(renewalUrl({ ...a, live: true }, origin, viewer)).toBeUndefined();
    expect(
      renewalUrl(
        { ...a, requestHeaders: { Authorization: 'fixture' } },
        origin,
        viewer
      )
    ).toBeUndefined();
    expect(
      renewalUrl(
        { ...a, url: 'https://media.example.test/vod.m3u8?token=old' },
        origin,
        viewer
      )
    ).toBeUndefined();
  });
  it('bounds simultaneous requests and cooldown even while a prior request is running', async () => {
    let time = 0;
    const budget = createRenewalBudget(() => time);
    let finish!: () => void;
    const hold = new Promise<void>((r) => {
      finish = r;
    });
    const first = budget(['account', 'item', 'addon'], () => hold);
    time = 60_000;
    expect(
      await budget(['account', 'item', 'addon'], async () => true)
    ).toBeUndefined();
    const second = budget(['other', 'item', 'addon'], () => hold);
    expect(
      await budget(['third', 'item', 'addon'], async () => true)
    ).toBeUndefined();
    finish();
    await Promise.all([first, second]);
    expect(
      await budget(['account', 'item', 'addon'], async () => true)
    ).toBeUndefined();
    time += 30_000;
    expect(await budget(['account', 'item', 'addon'], async () => true)).toBe(
      true
    );
  });
});
