import type {
  ExactSourceObservation,
  MediaSourceRecord,
} from '@aiostreams/core';
import { describe, expect, it, vi } from 'vitest';

// Exercise the real pure core planners without booting unrelated app services.
vi.mock('@aiostreams/core', async () => {
  const plans = await import(
    new URL('../../../../core/dist/playback/plan.js', import.meta.url).href
  );
  const profiles = await import(
    new URL(
      '../../../../core/dist/playback/jellyfin-profile.js',
      import.meta.url
    ).href
  );
  return { ...plans, ...profiles, constants: { HTTP_STREAM_TYPE: 'http' } };
});

import {
  publicVenaryoSource,
  venaryoInitialPlan,
} from './venaryo-native-policy.js';

const record: MediaSourceRecord = {
  msid: 'a6'.repeat(16),
  url: 'https://media.example.test/movie.mp4',
  label: 'Fixture',
  container: 'mp4',
  subtitles: [],
  live: false,
  extension: {
    name: 'Fixture',
    description: '',
    addon: 'Fixture',
    type: 'http',
    proxied: false,
    visualTags: [],
    audioTags: [],
    audioChannels: [],
    languages: [],
  },
};
const measured: ExactSourceObservation = {
  format: 'mov',
  container: 'mp4',
  durationSeconds: 4,
  size: 50_000,
  tracks: [
    {
      index: 0,
      type: 'video',
      codec: 'h264',
      profile: 'High',
      pixelFormat: 'yuv420p',
      colorTransfer: 'bt709',
      colorPrimaries: 'bt709',
      colorSpace: 'bt709',
      width: 160,
      height: 90,
      level: 30,
      attachedPic: false,
    },
    {
      index: 1,
      type: 'audio',
      codec: 'aac',
      profile: 'LC',
      channels: 2,
      default: true,
    },
  ],
};
const device = {
  DirectPlayProfiles: [],
  TranscodingProfiles: [
    {
      Type: 'Video',
      Container: 'ts',
      Protocol: 'hls',
      Context: 'Streaming',
      VideoCodec: 'h264',
      AudioCodec: 'aac',
      MaxAudioChannels: '2',
    },
  ],
};

describe('native Venaryo eligibility', () => {
  it('accepts only verified direct headerless HTTPS source records', () => {
    expect(publicVenaryoSource(record)).toBe(record.url);
    for (const source of [
      { ...record, url: 'http://media.example.test/movie.mp4' },
      { ...record, url: record.url + '?fixture=opaque' },
      { ...record, live: true },
      { ...record, requestHeaders: { 'X-Fixture': 'fixture' } },
      { ...record, extension: { ...record.extension, proxied: true } },
      { ...record, extension: { ...record.extension, proxied: undefined } },
      { ...record, extension: { ...record.extension, type: 'debrid' } },
    ])
      expect(publicVenaryoSource(source)).toBeUndefined();
  });

  it('plans only exact copied TS and preserves existing proven native playback', () => {
    expect(venaryoInitialPlan(measured, device)).toEqual({
      mode: 'remux',
      container: 'mpegts',
      video: { action: 'copy', index: 0, codec: 'h264' },
      audio: { action: 'copy', index: 1, codec: 'aac' },
    });
    expect(
      venaryoInitialPlan(measured, {
        ...device,
        DirectPlayProfiles: [
          {
            Type: 'Video',
            Container: 'mp4',
            VideoCodec: 'h264',
            AudioCodec: 'aac',
          },
        ],
      })
    ).toBeUndefined();
    expect(
      venaryoInitialPlan(measured, { ...device, DirectPlayProfiles: undefined })
    ).toBeUndefined();
    expect(
      venaryoInitialPlan(measured, {
        ...device,
        MaxStreamingBitrate: 2_000_000,
      })
    ).toBeUndefined();
    expect(
      venaryoInitialPlan(measured, {
        ...device,
        TranscodingProfiles: [
          { ...device.TranscodingProfiles[0], Container: 'mp4' },
        ],
      })
    ).toBeUndefined();
    expect(
      venaryoInitialPlan(measured, {
        ...device,
        TranscodingProfiles: [
          { ...device.TranscodingProfiles[0], MaxAudioChannels: '1' },
        ],
      })
    ).toBeUndefined();
  });

  it('refuses unproven colors, unsupported/unknown audio, subtitles and missing selected tracks', () => {
    const [video, audio] = measured.tracks;
    for (const tracks of [
      [{ ...video, colorTransfer: undefined }, audio],
      [{ ...video, colorTransfer: 'smpte2084' }, audio],
      [video, { ...audio, codec: 'ac3' }],
      [video, { ...audio, channels: undefined }],
      [video, audio, { index: 2, type: 'subtitle', forced: true } as const],
    ])
      expect(
        venaryoInitialPlan({ ...measured, tracks }, device)
      ).toBeUndefined();
    expect(venaryoInitialPlan(measured, device, 2)).toBeUndefined();
    const multiple = {
      ...measured,
      tracks: [video, audio, { ...audio, index: 2, default: false }],
    };
    expect(venaryoInitialPlan(multiple, device)).toBeUndefined();
    expect(venaryoInitialPlan(multiple, device, 2)?.audio?.index).toBe(2);
  });
});
