import type {
  ExactSourceObservation,
  MediaSourceRecord,
} from '@aiostreams/core';
import { execFileSync } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { describe, expect, it, vi } from 'vitest';
import { createVenaryoSoftwarePlanner } from './venaryo-software-planning.js';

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
  const worker = await import(
    new URL('../../../../core/dist/playback/hls-worker.js', import.meta.url)
      .href
  );
  const http = await import(
    new URL('../../../../core/dist/playback/http-source.js', import.meta.url)
      .href
  );
  const ffmpeg = await import(
    new URL(
      '../../../../core/dist/playback/local-ffmpeg-capabilities.js',
      import.meta.url
    ).href
  );
  return {
    ...plans,
    ...ffmpeg,
    canUseResolvedPublicHttpSource: http.canUseResolvedPublicHttpSource,
    ...profiles,
    isHlsVideoEncodeSource: worker.isHlsVideoEncodeSource,
    isHlsSurroundEncodeSource: worker.isHlsSurroundEncodeSource,
    constants: { HTTP_STREAM_TYPE: 'http' },
  };
});

import {
  publicVenaryoSource,
  headerMediatedSource,
  headerMediatedId,
  matchesHeaderMediatedId,
  projectHeaderMediatedSource,
  venaryoAudioOnlyPlan,
  venaryoAutomaticRemuxClient,
  venaryoAudioOnlyRequest,
  venaryoVideoEncodePlan,
  venaryoVideoEncodeRequest,
  venaryoInitialPlan,
  venaryoDirectRelayPlan,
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
  it('relays only exact compatible MP4 bytes with an explicit browser codec profile', () => {
    const native = {
      DirectPlayProfiles: [
        {
          Type: 'Video',
          Container: 'mp4',
          VideoCodec: 'h264',
          AudioCodec: 'aac',
        },
      ],
    };
    expect(venaryoDirectRelayPlan(measured, native)).toBe('mp4');
    expect(venaryoDirectRelayPlan(measured, device)).toBeUndefined();
    expect(
      venaryoDirectRelayPlan(measured, {
        DirectPlayProfiles: [{ Type: 'Video' }],
      })
    ).toBeUndefined();
    expect(
      venaryoDirectRelayPlan(measured, {
        ...native,
        MaxStreamingBitrate: 1000000,
      })
    ).toBeUndefined();
    expect(
      venaryoDirectRelayPlan(
        { ...measured, container: 'mkv', format: 'matroska' },
        native
      )
    ).toBeUndefined();
    expect(
      venaryoDirectRelayPlan(
        {
          ...measured,
          tracks: [...measured.tracks, { ...measured.tracks[1], index: 2 }],
        },
        native
      )
    ).toBeUndefined();
    expect(
      venaryoDirectRelayPlan(
        {
          ...measured,
          tracks: [
            { ...measured.tracks[0], codec: 'hevc' },
            measured.tracks[1],
          ],
        },
        native
      )
    ).toBeUndefined();
  });

  it('accepts server-resolved HTTP(S) files, preserving signed queries and rejecting other source types', () => {
    expect(publicVenaryoSource(record)).toBe(record.url);
    expect(
      publicVenaryoSource({
        ...record,
        url: 'http://media.example.test/movie.mp4',
      })
    ).toBe('http://media.example.test/movie.mp4');
    expect(
      publicVenaryoSource({ ...record, url: record.url + '?fixture=opaque' })
    ).toBe(record.url + '?fixture=opaque');
    expect(
      publicVenaryoSource({
        ...record,
        needs: 'headers',
        requestHeaders: { Referer: 'https://example.test' },
      })
    ).toBe(record.url);
    for (const source of [
      { ...record, live: true },
      { ...record, url: 'https://user:pass@media.example.test/movie.mp4' },
      { ...record, url: record.url + '#fragment' },
      { ...record, needs: 'torrent' as const },
      { ...record, needs: 'headers' as const },
      {
        ...record,
        needs: 'headers' as const,
        url: 'http://media.example.test/movie.mp4',
        requestHeaders: { Referer: 'https://example.test' },
      },
      { ...record, extension: { ...record.extension, proxied: true } },
      { ...record, extension: { ...record.extension, proxied: undefined } },
      { ...record, extension: { ...record.extension, type: 'debrid' } },
    ])
      expect(publicVenaryoSource(source)).toBeUndefined();
  });

  it('offers public HTTPS header-dependent versions without projecting upstream credentials', () => {
    const headers = {
      Authorization: 'Bearer fixture-only',
      Referer: 'https://provider.example.test',
    };
    const candidate: MediaSourceRecord = {
      ...record,
      needs: 'headers',
      requiresResponseHeaders: false,
      requestHeaders: headers,
    };
    expect(
      headerMediatedSource(
        candidate,
        'https://player.example.test',
        'fixture-viewer'
      )
    ).toBe(true);
    expect(
      headerMediatedSource(
        { ...candidate, requiresResponseHeaders: true },
        'https://player.example.test',
        'fixture-viewer'
      )
    ).toBe(false);
    expect(
      headerMediatedSource(
        { ...candidate, url: 'https://player.example.test./secret' },
        'https://player.example.test',
        'fixture-viewer'
      )
    ).toBe(false);
    expect(
      headerMediatedSource(
        { ...candidate, url: 'http://provider.example.test/media' },
        'https://player.example.test',
        'fixture-viewer'
      )
    ).toBe(false);
    expect(
      headerMediatedSource(
        record,
        'https://player.example.test',
        'fixture-viewer'
      )
    ).toBe(false);
    const original = {
      Id: candidate.msid,
      Name: 'Fixture',
      Protocol: 'Http',
      Path: candidate.url + '?token=fixture-only',
      MediaStreams: [],
      RequiredHttpHeaders: headers,
    };
    const alias = headerMediatedId(
      'fixture-viewer',
      'fixture-item',
      candidate.msid
    );
    expect(alias).not.toBe(candidate.msid);
    expect(
      matchesHeaderMediatedId(
        candidate,
        'https://player.example.test',
        'fixture-viewer',
        'fixture-item',
        alias
      )
    ).toBe(true);
    expect(
      matchesHeaderMediatedId(
        candidate,
        'https://player.example.test',
        'other-viewer',
        'fixture-item',
        alias
      )
    ).toBe(false);
    expect(
      matchesHeaderMediatedId(
        candidate,
        'https://player.example.test',
        'fixture-viewer',
        'other-item',
        alias
      )
    ).toBe(false);
    for (const bad of [
      { ...candidate, requiresResponseHeaders: undefined },
      { ...candidate, url: 'https://provider.example.test/manifest%2Empd' },
      { ...candidate, url: 'https://provider.example.test/index.%6D3u8' },
      {
        ...candidate,
        url: 'https://provider.example.test/manifest.mpd?token=test',
      },
      { ...candidate, requestHeaders: { Authorization: 'invalid 🌐' } },
      { ...candidate, url: 'https://provider.example.test:8443/media' },
      { ...candidate, url: 'https://127.0.0.1/media' },
      { ...candidate, requestHeaders: { Host: 'internal' } },
      { ...candidate, requestHeaders: { Authorization: 'bad\nvalue' } },
      {
        ...candidate,
        subtitles: [
          {
            url: 'https://fixture.test/sub.vtt',
            lang: 'eng',
            id: 'fixture',
            source: 'addon' as const,
          },
        ],
      },
    ])
      expect(
        headerMediatedSource(
          bad,
          'https://player.example.test',
          'fixture-viewer'
        )
      ).toBe(false);
    const projected = projectHeaderMediatedSource(
      { ...original, ETag: candidate.msid, aiostreams: { id: candidate.msid } },
      alias
    );
    expect(projected).toMatchObject({
      Id: alias,
      Path: '',
      RequiredHttpHeaders: {},
      SupportsDirectPlay: false,
      SupportsDirectStream: false,
      SupportsTranscoding: false,
      VenaryoRequiresMediation: true,
    });
    expect(JSON.stringify(projected)).not.toContain('fixture-only');
    expect(JSON.stringify(projected)).not.toContain(candidate.msid);
    expect(original.RequiredHttpHeaders).toEqual(headers);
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

  it('copies completely untagged progressive 8-bit H.264 without claiming a color standard', () => {
    const [video, audio] = measured.tracks;
    const untagged = {
      ...video,
      colorTransfer: undefined,
      colorPrimaries: undefined,
      colorSpace: undefined,
      fieldOrder: 'progressive' as const,
      bitDepth: 8,
      chromaSubsampling: '420' as const,
      reportedVideoSideData: {
        types: [],
        displayMatrixReported: false,
        rotateTagReported: false,
        hdrMarkers: [],
      },
    };
    const source = { ...measured, tracks: [untagged, audio] };
    expect(venaryoInitialPlan(source, device)).toMatchObject({
      mode: 'remux',
      video: { action: 'copy' },
    });
    expect(
      venaryoAudioOnlyRequest(
        { ...source, tracks: [untagged, { ...audio, codec: 'ac3' }] },
        device
      )
    ).toMatchObject({ allowVideoCopy: true, allowVideoEncode: false });
    for (const change of [
      { colorTransfer: 'bt709' },
      { colorTransfer: 'smpte2084' },
      { colorRange: 'pc' as const },
      { bitDepth: undefined },
      { bitDepth: 10 },
      { fieldOrder: undefined },
      { fieldOrder: 'tt' as const },
      { reportedVideoSideData: undefined },
      {
        reportedVideoSideData: {
          ...untagged.reportedVideoSideData,
          hdrMarkers: ['mastering-display' as const],
        },
      },
      {
        reportedVideoSideData: {
          ...untagged.reportedVideoSideData,
          displayMatrixReported: true,
          types: ['Display Matrix'],
        },
      },
    ])
      expect(
        venaryoInitialPlan(
          { ...source, tracks: [{ ...untagged, ...change }, audio] },
          device
        )
      ).toBeUndefined();
  });

  it('copies only measured 48kHz 5.1 AAC for an explicit capable client, outside MP4', () => {
    const [video, audio] = measured.tracks;
    const surround = {
      ...audio,
      channels: 6,
      channelLayout: '5.1',
      sampleRate: 48000,
    };
    const client = {
      ...device,
      VenaryoAacSurround: true,
      TranscodingProfiles: [
        { ...device.TranscodingProfiles[0], MaxAudioChannels: '6' },
      ],
    };
    for (const [format, container] of [
      ['matroska', 'mkv'],
      ['mpegts', 'mpegts'],
    ] as const) {
      const source = {
        ...measured,
        format,
        container,
        tracks: [video, surround],
      };
      expect(venaryoInitialPlan(source, client)).toMatchObject({
        mode: 'remux',
        audio: { action: 'copy', codec: 'aac' },
      });
      for (const profile of [
        device,
        { ...client, VenaryoAacSurround: false },
        { ...client, VenaryoAacSurround: 'true' },
        {
          ...client,
          TranscodingProfiles: [
            { ...client.TranscodingProfiles[0], MaxAudioChannels: '2' },
          ],
        },
        {
          ...client,
          TranscodingProfiles: [
            { ...client.TranscodingProfiles[0], MaxAudioChannels: undefined },
          ],
        },
      ])
        expect(venaryoInitialPlan(source, profile)).toBeUndefined();
      for (const change of [
        { channelLayout: '5.1(side)' },
        { channelLayout: undefined },
        { sampleRate: 44100 },
        { sampleRate: undefined },
        { channels: 8 },
        { profile: 'HE-AAC' },
        { codec: 'ac3' },
      ])
        expect(
          venaryoInitialPlan(
            { ...source, tracks: [video, { ...surround, ...change }] },
            client
          )
        ).toBeUndefined();
      expect(
        venaryoAudioOnlyRequest(
          { ...source, tracks: [video, { ...surround, codec: 'ac3' }] },
          client
        )
      ).toBeUndefined();
    }
    expect(
      venaryoInitialPlan({ ...measured, tracks: [video, surround] }, client)
    ).toBeUndefined();
    expect(
      venaryoDirectRelayPlan({ ...measured, tracks: [video, surround] }, client)
    ).toBeUndefined();
  });

  it('converts only measured Dolby side-surround channels for a capable browser', () => {
    const [video, audio] = measured.tracks;
    const client = {
      ...device,
      VenaryoAacSurround: true,
      TranscodingProfiles: [
        { ...device.TranscodingProfiles[0], MaxAudioChannels: '6' },
      ],
    };
    for (const codec of ['ac3', 'eac3'])
      for (const [format, container] of [
        ['matroska', 'mkv'],
        ['mpegts', 'mpegts'],
        ['mov', 'mp4'],
      ] as const) {
        const selected = {
          ...audio,
          codec,
          channels: 6,
          channelLayout: '5.1(side)',
          sampleRate: 48000,
        };
        const source = {
          ...measured,
          format,
          container,
          tracks: [video, selected],
        };
        expect(venaryoAudioOnlyRequest(source, client)).toMatchObject({
          videoStreamIndex: 0,
          audioStreamIndex: 1,
          allowVideoCopy: true,
          allowAudioEncode: true,
          allowVideoEncode: false,
        });
        expect(venaryoInitialPlan(source, client)).toBeUndefined();
        for (const profile of [
          device,
          { ...client, VenaryoAacSurround: false },
          {
            ...client,
            TranscodingProfiles: [
              { ...device.TranscodingProfiles[0], MaxAudioChannels: undefined },
            ],
          },
        ])
          expect(venaryoAudioOnlyRequest(source, profile)).toBeUndefined();
        for (const change of [
          { channelLayout: undefined },
          { channelLayout: '5.1' },
          { channels: 8 },
          { sampleRate: 44100 },
        ])
          expect(
            venaryoAudioOnlyRequest(
              { ...source, tracks: [video, { ...selected, ...change }] },
              client
            )
          ).toBeUndefined();
        expect(
          venaryoAudioOnlyRequest(
            { ...source, container: 'mov', format: 'mov' },
            client
          )
        ).toBeUndefined();
      }
  });

  it('admits only verified DTS core and TrueHD 5.1(side) from Matroska for surround conversion', () => {
    const [video, audio] = measured.tracks;
    const client = {
      ...device,
      VenaryoAacSurround: true,
      TranscodingProfiles: [
        { ...device.TranscodingProfiles[0], MaxAudioChannels: '6' },
      ],
    };
    for (const codec of ['dts', 'truehd']) {
      const selected = {
        ...audio,
        codec,
        profile: codec === 'dts' ? 'DTS' : undefined,
        channels: 6,
        channelLayout: '5.1(side)',
        sampleRate: 48000,
      };
      const source = {
        ...measured,
        format: 'matroska' as const,
        container: 'mkv' as const,
        tracks: [video, selected],
      };
      expect(venaryoAudioOnlyRequest(source, client)).toMatchObject({
        allowVideoCopy: true,
        allowAudioEncode: true,
        allowVideoEncode: false,
      });
      expect(venaryoAudioOnlyRequest(source, device)).toBeUndefined();
      expect(
        venaryoAudioOnlyRequest(
          { ...source, format: 'mpegts', container: 'mpegts' },
          client
        )
      ).toBeUndefined();
      expect(
        venaryoAudioOnlyRequest(
          { ...source, format: 'mov', container: 'mp4' },
          client
        )
      ).toBeUndefined();
      expect(
        venaryoAudioOnlyRequest(
          { ...source, tracks: [video, { ...selected, channels: 8 }] },
          client
        )
      ).toBeUndefined();
      if (codec === 'dts')
        for (const profile of ['DTS-HD MA', 'DTS-HD HRA', undefined])
          expect(
            venaryoAudioOnlyRequest(
              { ...source, tracks: [video, { ...selected, profile }] },
              client
            )
          ).toBeUndefined();
    }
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
    expect(venaryoInitialPlan(multiple, device)?.audio?.index).toBe(1);
    for (const secondDefault of [true, undefined])
      expect(
        venaryoInitialPlan(
          {
            ...multiple,
            tracks: [
              video,
              audio,
              { ...audio, index: 2, default: secondDefault },
            ],
          },
          device
        )
      ).toBeUndefined();
    expect(
      venaryoInitialPlan(
        {
          ...multiple,
          tracks: [
            video,
            { ...audio, default: false },
            { ...audio, index: 2, default: false },
          ],
        },
        device
      )
    ).toBeUndefined();
    const incompatibleDefault = {
      ...multiple,
      tracks: [
        video,
        { ...audio, codec: 'dts' },
        { ...audio, index: 2, default: false },
      ],
    };
    expect(venaryoInitialPlan(incompatibleDefault, device)).toBeUndefined();
    expect(
      venaryoInitialPlan(incompatibleDefault, device, 2)?.audio?.index
    ).toBe(2);
    expect(venaryoInitialPlan(multiple, device, 9)).toBeUndefined();
    expect(
      venaryoDirectRelayPlan(multiple, {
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
    expect(venaryoInitialPlan(multiple, device, 2)?.audio?.index).toBe(2);
  });
});

describe('explicit optional subtitle omission', () => {
  it('admits only fully observed optional MKV SubRip tracks with the explicit off claim', () => {
    const [video, audio] = measured.tracks;
    const sub = {
      index: 2,
      type: 'subtitle' as const,
      codec: 'subrip',
      default: false,
      forced: false,
    };
    const source = {
      ...measured,
      format: 'matroska' as const,
      container: 'mkv' as const,
      tracks: [video, audio, sub],
    };
    const off = { ...device, VenaryoOptionalSubtitlesOff: true };
    expect(venaryoInitialPlan(source, off)).toMatchObject({ mode: 'remux' });
    for (const profile of [
      device,
      { ...off, VenaryoOptionalSubtitlesOff: false },
      { ...off, VenaryoOptionalSubtitlesOff: 'true' },
    ])
      expect(venaryoInitialPlan(source, profile)).toBeUndefined();
    for (const change of [
      { default: true },
      { forced: true },
      { default: undefined },
      { forced: undefined },
      { codec: 'ass' },
      { codec: 'hdmv_pgs_subtitle' },
      { codec: undefined },
    ])
      expect(
        venaryoInitialPlan(
          { ...source, tracks: [video, audio, { ...sub, ...change }] },
          off
        )
      ).toBeUndefined();
    expect(
      venaryoInitialPlan(
        {
          ...source,
          tracks: [video, audio, sub, { ...sub, index: 3, forced: true }],
        },
        off
      )
    ).toBeUndefined();
    expect(
      venaryoInitialPlan({ ...source, format: 'mov', container: 'mp4' }, off)
    ).toBeUndefined();
    expect(
      venaryoDirectRelayPlan(
        { ...source, format: 'mov', container: 'mp4' },
        {
          ...off,
          DirectPlayProfiles: [
            {
              Type: 'Video',
              Container: 'mp4',
              VideoCodec: 'h264',
              AudioCodec: 'aac',
            },
          ],
        }
      )
    ).toBeUndefined();
    expect(
      venaryoAudioOnlyRequest(
        { ...source, tracks: [video, { ...audio, codec: 'ac3' }, sub] },
        off
      )
    ).toMatchObject({ allowVideoCopy: true, allowAudioEncode: true });
  });
});

describe('narrow native Venaryo software audio policy', () => {
  const [video, aac] = measured.tracks;
  const stereo = { ...aac, codec: 'ac3', profile: undefined };
  const source = { ...measured, tracks: [video, stereo] };
  const exact = {
    evidence: 'ffmpeg-software-listing',
    plan: {
      mode: 'audio-only',
      container: 'mpegts',
      video: { action: 'copy', index: 0, codec: 'h264' },
      audio: { action: 'encode', index: 1, codec: 'aac' },
    },
  } as const;

  it('requests only exact selected eligible mono/stereo audio and H.264 video copy', () => {
    for (const codec of ['ac3', 'eac3', 'flac', 'mp3', 'opus']) {
      for (const channels of [1, 2]) {
        const audio = { ...stereo, codec, channels };
        const eligibility = venaryoAudioOnlyRequest(
          { ...measured, tracks: [video, aac, { ...audio, index: 2 }] },
          device,
          2
        );
        expect(eligibility).toMatchObject({
          videoStreamIndex: 0,
          audioStreamIndex: 2,
          output: 'mpegts',
          allowVideoCopy: true,
          allowAudioCopy: false,
          allowVideoEncode: false,
          allowAudioEncode: true,
        });
        expect(
          venaryoAudioOnlyRequest(
            { ...measured, tracks: [video, aac, { ...audio, index: 2 }] },
            device
          )
        ).toBeUndefined();
      }
    }
    expect(venaryoAudioOnlyRequest(source, device, 7)).toBeUndefined();
    expect(venaryoAudioOnlyRequest(measured, device)).toBeUndefined();
  });

  it('preserves direct play and does not run through unknown or incompatible constraints', () => {
    for (const profile of [
      { ...device, DirectPlayProfiles: undefined },
      {
        ...device,
        DirectPlayProfiles: [
          {
            Type: 'Video',
            Container: 'mp4',
            VideoCodec: 'h264',
            AudioCodec: 'ac3',
          },
        ],
      },
      { ...device, MaxStreamingBitrate: 2_000_000 },
      { ...device, MaxStaticBitrate: 2_000_000 },
      {
        ...device,
        TranscodingProfiles: [
          {
            ...device.TranscodingProfiles[0],
            MaxAudioChannels: '1',
          },
        ],
      },
      {
        ...device,
        TranscodingProfiles: [
          {
            ...device.TranscodingProfiles[0],
            AudioCodec: 'ac3',
          },
        ],
      },
      {
        ...device,
        TranscodingProfiles: [
          {
            ...device.TranscodingProfiles[0],
            Container: 'mp4',
          },
        ],
      },
      {
        ...device,
        CodecProfiles: [{ Type: 'Video', Codec: 'h264' }],
      },
    ])
      expect(venaryoAudioOnlyRequest(source, profile)).toBeUndefined();
    for (const tracks of [
      [video, { ...stereo, channels: 6 }],
      [video, { ...stereo, channels: undefined }],
      [video, { ...stereo, codec: 'dts' }],
      [video, { ...stereo, codec: 'opus', channels: 6 }],
      [video, { ...stereo, codec: 'flac', channels: undefined }],
      [video, { ...stereo, codec: 'mp3', channels: 0 }],
      [{ ...video, colorTransfer: undefined }, stereo],
      [{ ...video, colorTransfer: 'smpte2084' }, stereo],
      [video, stereo, { type: 'subtitle', index: 2 } as const],
      [video],
    ])
      expect(
        venaryoAudioOnlyRequest({ ...source, tracks }, device)
      ).toBeUndefined();
  });

  it('does not use otherwise compatible 8-bit SDR HEVC as copyable video for either existing lane', () => {
    const hevc = {
      ...video,
      codec: 'hevc',
      profile: 'Main',
      codecTag: 'hvc1',
      level: 93,
    };
    // Valid BT.709/basic codec facts alone say nothing about display matrices,
    // frame cadence or the output level of a software video encode.
    expect(
      venaryoInitialPlan({ ...measured, tracks: [hevc, aac] }, device)
    ).toBeUndefined();
    expect(
      venaryoAudioOnlyRequest({ ...source, tracks: [hevc, stereo] }, device)
    ).toBeUndefined();
  });

  it('does not launch a missing backend or a different mode, container or lane', () => {
    const request = venaryoAudioOnlyRequest(source, device)!;
    expect(venaryoAudioOnlyPlan(request, exact)).toBe(exact.plan);
    expect(venaryoAudioOnlyPlan(request, undefined)).toBeUndefined();
    for (const plan of [
      { ...exact.plan, container: 'fmp4' as const },
      { ...exact.plan, audio: { ...exact.plan.audio, index: 2 } },
      { ...exact.plan, audio: { ...exact.plan.audio, codec: 'mp3' } },
      {
        ...exact.plan,
        mode: 'full' as const,
        video: { ...exact.plan.video, action: 'encode' as const },
      },
    ])
      expect(venaryoAudioOnlyPlan(request, { ...exact, plan })).toBeUndefined();
  });
});

describe('exact MPEG-2 native software video eligibility', () => {
  const [video, aac] = measured.tracks;
  const mpeg2 = {
    ...video,
    codec: 'mpeg2video',
    profile: 'Main',
    level: 8,
    width: 640,
    height: 360,
    fieldOrder: 'progressive',
    colorRange: 'tv',
    bitDepth: 8,
    chromaSubsampling: '420',
    sampleAspectRatio: { numerator: 1, denominator: 1 },
    displayAspectRatio: { numerator: 16, denominator: 9 },
    frameRate: { numerator: 24, denominator: 1 },
    averageFrameRate: { numerator: 24, denominator: 1 },
    reportedVideoSideData: {
      types: ['CPB properties'],
      displayMatrixReported: false,
      rotateTagReported: false,
      hdrMarkers: [],
    },
  } as const;
  const example = {
    ...measured,
    format: 'mpegts',
    container: 'mpegts',
    tracks: [mpeg2, aac],
  } as const satisfies ExactSourceObservation;
  const converted = {
    evidence: 'ffmpeg-software-listing',
    plan: {
      mode: 'video-only',
      container: 'mpegts',
      video: { action: 'encode', index: 0, codec: 'h264' },
      audio: { action: 'copy', index: 1, codec: 'aac' },
    },
  } as const;

  it('keeps video-only and full requests mutually exclusive on the actual indexed audio', () => {
    expect(
      venaryoVideoEncodeRequest('video-only', example, device)
    ).toMatchObject({
      videoStreamIndex: 0,
      audioStreamIndex: 1,
      allowVideoCopy: false,
      allowVideoEncode: true,
      allowAudioCopy: true,
      allowAudioEncode: false,
      output: 'mpegts',
    });
    expect(venaryoVideoEncodeRequest('full', example, device)).toBeUndefined();
    for (const codec of ['flac', 'mp3', 'opus'])
      expect(
        venaryoVideoEncodeRequest(
          'full',
          { ...example, tracks: [mpeg2, { ...aac, codec }] },
          device
        )
      ).toBeUndefined();
    const ac3 = { ...aac, codec: 'ac3', index: 2 };
    const exact = { ...example, tracks: [mpeg2, aac, ac3] };
    expect(
      venaryoVideoEncodeRequest('video-only', exact, device)
    ).toBeUndefined();
    expect(
      venaryoVideoEncodeRequest('video-only', exact, device, 2)
    ).toBeUndefined();
    expect(venaryoVideoEncodeRequest('full', exact, device, 1)).toBeUndefined();
    expect(venaryoVideoEncodeRequest('full', exact, device, 2)).toMatchObject({
      videoStreamIndex: 0,
      audioStreamIndex: 2,
      allowVideoCopy: false,
      allowAudioCopy: false,
      allowVideoEncode: true,
      allowAudioEncode: true,
      output: 'mpegts',
    });
  });

  it('preserves native Direct Play and declines unknown geometry, cadence, color, side data and constraints', () => {
    const provenDirect = {
      ...device,
      DirectPlayProfiles: [
        {
          Type: 'Video',
          Container: 'ts',
          VideoCodec: 'mpeg2video',
          AudioCodec: 'aac',
        },
      ],
    };
    expect(
      venaryoVideoEncodeRequest('video-only', example, provenDirect)
    ).toBeUndefined();
    expect(
      venaryoVideoEncodeRequest('video-only', example, {
        ...device,
        MaxStreamingBitrate: 4_000_000,
      })
    ).toBeUndefined();
    expect(
      venaryoVideoEncodeRequest('video-only', example, {
        ...device,
        DirectPlayProfiles: undefined,
      })
    ).toBeUndefined();
    expect(
      venaryoVideoEncodeRequest(
        'video-only',
        {
          ...example,
          container: 'mp4',
          format: 'mov',
        },
        device
      )
    ).toBeUndefined();
    for (const changed of [
      { ...mpeg2, codec: 'hevc' },
      { ...mpeg2, width: 1920 },
      { ...mpeg2, fieldOrder: undefined },
      { ...mpeg2, frameRate: undefined },
      { ...mpeg2, averageFrameRate: { numerator: 60, denominator: 1 } },
      { ...mpeg2, sampleAspectRatio: { numerator: 2, denominator: 1 } },
      { ...mpeg2, colorTransfer: 'smpte2084' },
      { ...mpeg2, colorRange: undefined },
      { ...mpeg2, reportedVideoSideData: undefined },
      {
        ...mpeg2,
        reportedVideoSideData: {
          ...mpeg2.reportedVideoSideData,
          types: ['Display Matrix'],
          displayMatrixReported: true,
          rotationDegrees: 90,
        },
      },
    ])
      expect(
        venaryoVideoEncodeRequest(
          'video-only',
          {
            ...example,
            tracks: [changed, aac],
          },
          device
        )
      ).toBeUndefined();
    expect(
      venaryoVideoEncodeRequest(
        'video-only',
        {
          ...example,
          tracks: [
            mpeg2,
            aac,
            { index: 2, type: 'subtitle', codec: 'hdmv_pgs_subtitle' },
          ],
        },
        device
      )
    ).toBeUndefined();
  });

  it('admits HEVC Main SDR in MP4/MKV only with exact bounded progressive evidence and preserves direct playback', () => {
    const hevc = {
      ...mpeg2,
      codec: 'hevc',
      reportedVideoSideData: { ...mpeg2.reportedVideoSideData, types: [] },
    };
    for (const [format, container] of [
      ['mov', 'mp4'],
      ['matroska', 'mkv'],
    ] as const) {
      const clip = { ...example, format, container, tracks: [hevc, aac] };
      expect(
        venaryoVideoEncodeRequest('video-only', clip, device)
      ).toMatchObject({
        videoStreamIndex: 0,
        audioStreamIndex: 1,
        allowVideoEncode: true,
        allowAudioCopy: true,
        output: 'mpegts',
      });
      expect(
        venaryoVideoEncodeRequest(
          'full',
          { ...clip, tracks: [hevc, { ...aac, codec: 'ac3' }] },
          device
        )
      ).toMatchObject({ allowVideoEncode: true, allowAudioEncode: true });
      expect(venaryoVideoEncodeRequest('full', clip, device)).toBeUndefined();
      const direct = {
        ...device,
        DirectPlayProfiles: [
          {
            Type: 'Video',
            Container: container,
            VideoCodec: 'hevc',
            AudioCodec: 'aac',
          },
        ],
      };
      expect(
        venaryoVideoEncodeRequest('video-only', clip, direct)
      ).toBeUndefined();
      for (const change of [
        { profile: 'Main 10' },
        { bitDepth: 10 },
        { pixelFormat: 'yuv420p10le' },
        { colorTransfer: 'smpte2084' },
        { colorTransfer: 'arib-std-b67' },
        { width: 1920 },
        { fieldOrder: undefined },
        { reportedVideoSideData: undefined },
      ])
        expect(
          venaryoVideoEncodeRequest(
            'video-only',
            { ...clip, tracks: [{ ...hevc, ...change }, aac] },
            device
          )
        ).toBeUndefined();
    }
    expect(
      venaryoVideoEncodeRequest(
        'video-only',
        { ...example, tracks: [hevc, aac] },
        device
      )
    ).toBeUndefined();
    expect(
      venaryoVideoEncodeRequest(
        'video-only',
        {
          ...example,
          format: 'matroska',
          container: 'webm',
          tracks: [hevc, aac],
        },
        device
      )
    ).toBeUndefined();
  });

  it('requires exact configured decoder/encoder evidence and resulting mode, container and selected indices', () => {
    const request = venaryoVideoEncodeRequest('video-only', example, device)!;
    expect(venaryoVideoEncodePlan('video-only', request, converted)).toBe(
      converted.plan
    );
    expect(
      venaryoVideoEncodePlan('video-only', request, undefined)
    ).toBeUndefined();
    expect(venaryoVideoEncodePlan('full', request, converted)).toBeUndefined();
    for (const plan of [
      { ...converted.plan, container: 'fmp4' as const },
      { ...converted.plan, video: { ...converted.plan.video, index: 2 } },
      { ...converted.plan, audio: { ...converted.plan.audio, index: 2 } },
      { ...converted.plan, audio: { ...converted.plan.audio, codec: 'mp3' } },
      { ...converted.plan, audio: null },
    ])
      expect(
        venaryoVideoEncodePlan('video-only', request, { ...converted, plan })
      ).toBeUndefined();
  });
});

describe('automatic remux profile eligibility before touching the add-on', () => {
  it('does not acquire source data for universal Direct Play, missing HLS or unresolved limits', () => {
    expect(venaryoAutomaticRemuxClient(device)).toBe(true);
    for (const profile of [
      { ...device, DirectPlayProfiles: [{ Type: 'Video' }] },
      { ...device, DirectPlayProfiles: undefined },
      { ...device, TranscodingProfiles: [] },
      { ...device, MaxStreamingBitrate: 6_000_000 },
      { ...device, VenaryoOptionalSubtitlesOff: true },
    ])
      expect(venaryoAutomaticRemuxClient(profile)).toBe(false);
  });
});

// Exercise policy -> actual probe -> native capability discovery -> exact HLS worker.
// Owned clips contain only synthetic test patterns and audio. No network or service credentials.
it.skipIf(!existsSync('/usr/bin/ffmpeg') || !existsSync('/usr/bin/ffprobe'))(
  'preserves H.264 frames for tagged audio conversion and untagged remux/audio-only media',
  async () => {
    const { HlsWorker } = await import(
      new URL('../../../../core/dist/playback/hls-worker.js', import.meta.url)
        .href
    );
    const { ExactSourceProber } = await import(
      new URL(
        '../../../../core/dist/playback/exact-source-probe.js',
        import.meta.url
      ).href
    );
    const root = await mkdtemp(join(tmpdir(), 'venaryo-audio-policy-'));
    const staging = join(root, 'staging');
    await mkdir(staging);
    const ffmpeg = '/usr/bin/ffmpeg';
    const ffprobe = '/usr/bin/ffprobe';
    const life = new AbortController();
    const software = createVenaryoSoftwarePlanner(ffmpeg, life.signal, 1);
    const prober = new ExactSourceProber({ ffprobePath: ffprobe });
    const worker = new HlsWorker({ ffmpegPath: ffmpeg, tempRoot: staging });
    const native = (binary: string, args: string[]) =>
      execFileSync(binary, args, { encoding: 'utf8', timeout: 15_000 });
    const hashes = (path: string) =>
      native(ffmpeg, [
        '-nostdin',
        '-v',
        'error',
        '-xerror',
        '-i',
        path,
        '-map',
        '0:v:0',
        '-f',
        'framemd5',
        '-',
      ])
        .split('\n')
        .filter((line) => /^\d+,/.test(line))
        .map((line) => line.split(',').at(-1)?.trim());
    try {
      const tagged = (
        [
          ['flac', 'flac'],
          ['mp3', 'libmp3lame'],
          ['opus', 'libopus'],
        ] as const
      ).flatMap(([codec, encoder]) =>
        [1, 2].map((channels) => ({
          codec,
          encoder,
          channels,
          suffix: 'mkv',
          tagged: true,
        }))
      );
      const untagged = (['mkv', 'mp4', 'ts'] as const).flatMap((suffix) =>
        (['aac', 'ac3'] as const).map((codec) => ({
          codec,
          encoder: codec,
          channels: 2,
          suffix,
          tagged: false,
        }))
      );
      const surround: {
        codec: string;
        encoder: string;
        channels: number;
        suffix: string;
        tagged: boolean;
      }[] = (['mkv', 'ts'] as const).flatMap((suffix) =>
        (['aac', 'ac3', 'eac3'] as const).map((codec) => ({
          codec,
          encoder: codec,
          channels: 6,
          suffix,
          tagged: false,
        }))
      );
      surround.push(
        ...(['ac3', 'eac3'] as const).map((codec) => ({
          codec,
          encoder: codec,
          channels: 6,
          suffix: 'mp4',
          tagged: false,
        })),
        {
          codec: 'dts',
          encoder: 'dca',
          channels: 6,
          suffix: 'mkv',
          tagged: false,
        },
        {
          codec: 'truehd',
          encoder: 'truehd',
          channels: 6,
          suffix: 'mkv',
          tagged: false,
        }
      );
      const surroundClient = {
        ...device,
        VenaryoAacSurround: true,
        TranscodingProfiles: [
          { ...device.TranscodingProfiles[0], MaxAudioChannels: '6' },
        ],
      };
      for (const { codec, encoder, channels, suffix, tagged: hasColorTags } of [
        ...tagged,
        ...untagged,
        ...surround,
      ]) {
        const name = `${codec}-${channels}-${suffix}-${hasColorTags ? 'tagged' : 'untagged'}`;
        const path = join(root, `${name}.${suffix}`);
        native(ffmpeg, [
          '-nostdin',
          '-v',
          'error',
          '-xerror',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=160x96:rate=12',
          '-f',
          'lavfi',
          '-i',
          channels === 6
            ? `aevalsrc=0.05*sin(2*PI*440*t)|0.05*sin(2*PI*480*t)|0.05*sin(2*PI*520*t)|${codec === 'dts' ? '0.1' : '0.05'}*sin(2*PI*60*t)|0.05*sin(2*PI*600*t)|0.05*sin(2*PI*640*t):s=48000:c=5.1`
            : 'sine=frequency=440:sample_rate=48000',
          '-t',
          '4',
          '-c:v',
          'libx264',
          '-g',
          '12',
          '-threads:v',
          '1',
          '-pix_fmt',
          'yuv420p',
          ...(hasColorTags
            ? [
                '-color_primaries',
                'bt709',
                '-color_trc',
                'bt709',
                '-colorspace',
                'bt709',
              ]
            : []),
          '-c:a',
          encoder,
          ...(['dca', 'truehd'].includes(encoder) ? ['-strict', '-2'] : []),
          '-ac',
          String(channels),
          ...(suffix === 'mp4' ? ['-movflags', '+faststart'] : []),
          path,
        ]);
        const reader = {
          size: (await stat(path)).size,
          async open(start: number, end: number, signal: AbortSignal) {
            return createReadStream(path, { start, end: end - 1, signal });
          },
        };
        const observation: ExactSourceObservation = await prober.probe(reader);
        const audio = observation.tracks.find(
          (track) => track.type === 'audio'
        );
        expect(audio).toMatchObject({ codec, channels });
        if (channels === 6)
          expect(audio).toMatchObject({
            channelLayout: codec === 'aac' ? '5.1' : '5.1(side)',
            sampleRate: 48000,
          });
        const video = observation.tracks.find(
          (track) => track.type === 'video'
        );
        expect(video).toBeDefined();
        if (!hasColorTags)
          expect(video).toMatchObject({
            colorTransfer: undefined,
            colorPrimaries: undefined,
            colorSpace: undefined,
            colorRange: undefined,
          });
        const request =
          codec === 'aac'
            ? undefined
            : venaryoAudioOnlyRequest(
                observation,
                channels === 6 ? surroundClient : device
              );
        if (codec !== 'aac') expect(request, name).toBeDefined();
        const plan =
          codec === 'aac'
            ? venaryoInitialPlan(
                observation,
                channels === 6 ? surroundClient : device
              )
            : request
              ? venaryoAudioOnlyPlan(
                  request,
                  await software.candidate(observation, request, life.signal)
                )
              : undefined;
        expect(plan, name).toMatchObject({
          mode: codec === 'aac' ? 'remux' : 'audio-only',
          video: { action: 'copy', codec: 'h264' },
          audio: { action: codec === 'aac' ? 'copy' : 'encode', codec: 'aac' },
        });
        if (!plan)
          throw new Error('Expected an available native audio-only plan');
        const artifact = await worker.package(
          {
            reader,
            format: observation.format,
            durationSeconds: observation.durationSeconds,
            ...(channels === 6 &&
              codec !== 'aac' && { surroundEncodeSource: audio }),
          },
          plan
        );
        try {
          const dest = join(root, name);
          await mkdir(dest);
          const manifest = await artifact.open('index.m3u8');
          if (!manifest) throw new Error('Expected HLS manifest');
          const list = Buffer.concat(
            await manifest.stream.toArray()
          ).toString();
          expect(list).toContain('#EXT-X-ENDLIST');
          const playlist = join(dest, 'index.m3u8');
          await writeFile(playlist, list);
          const segments = list
            .split('\n')
            .filter((line) => /^segment-\d+\.ts$/.test(line));
          expect(segments.length).toBeGreaterThan(0);
          for (const segment of segments) {
            const file = await artifact.open(segment);
            if (!file) throw new Error('Expected HLS segment');
            await pipeline(file.stream, createWriteStream(join(dest, segment)));
          }
          const { streams } = JSON.parse(
            native(ffprobe, [
              '-v',
              'error',
              '-show_entries',
              'stream=codec_name,profile,channels,channel_layout,sample_rate,color_range,color_space,color_transfer,color_primaries',
              '-of',
              'json',
              playlist,
            ])
          );
          expect(streams).toEqual([
            expect.objectContaining({ codec_name: 'h264' }),
            expect.objectContaining({
              codec_name: 'aac',
              profile: 'LC',
              channels,
              sample_rate: '48000',
            }),
          ]);
          if (!hasColorTags)
            for (const field of [
              'color_range',
              'color_space',
              'color_transfer',
              'color_primaries',
            ])
              expect([undefined, 'unknown']).toContain(streams[0][field]);
          if (channels === 6) expect(streams[1].channel_layout).toBe('5.1');
          if (channels === 6 && codec === 'aac') {
            const pcm = (input: string) =>
              native(ffmpeg, [
                '-nostdin',
                '-v',
                'error',
                '-xerror',
                '-i',
                input,
                '-map',
                '0:a:0',
                '-c:a',
                'pcm_s16le',
                '-f',
                'hash',
                '-',
              ]);
            expect(pcm(playlist), name).toBe(pcm(path));
          }
          if (channels === 6 && codec !== 'aac') {
            // Check the tone in every output channel, not merely the channel count.
            const frequencies = [440, 480, 520, 60, 600, 640];
            const checkTones = (input: string) => {
              const pcm = execFileSync(
                ffmpeg,
                [
                  '-nostdin',
                  '-v',
                  'error',
                  '-xerror',
                  '-i',
                  input,
                  '-ss',
                  '1',
                  '-t',
                  '0.5',
                  '-map',
                  '0:a:0',
                  '-c:a',
                  'pcm_s16le',
                  '-f',
                  's16le',
                  '-',
                ],
                { timeout: 15000, maxBuffer: 1024 * 1024 }
              );
              const samples = pcm.length / 12;
              expect(samples).toBe(24000);
              return frequencies.map((_, channel) =>
                frequencies.map((frequency) => {
                  let re = 0,
                    im = 0;
                  for (let i = 0; i < samples; i++) {
                    const value =
                      pcm.readInt16LE((i * 6 + channel) * 2) / 32768;
                    const phase = (2 * Math.PI * frequency * i) / 48000;
                    re += value * Math.cos(phase);
                    im += value * Math.sin(phase);
                  }
                  return (2 * Math.hypot(re, im)) / samples;
                })
              );
            };
            const before = checkTones(path),
              after = checkTones(playlist);
            for (let i = 0; i < 6; i++) {
              expect(before[i][i]).toBeGreaterThan(0.025);
              expect(after[i][i]).toBeGreaterThan(before[i][i] * 0.7);
              expect(after[i][i]).toBeLessThan(before[i][i] * 1.3);
              for (let j = 0; j < 6; j++)
                if (j !== i)
                  expect(after[i][j]).toBeLessThan(after[i][i] * 0.1);
            }
          }
          const originalFrames = hashes(path);
          expect(originalFrames.length).toBe(48);
          expect(hashes(playlist), name).toEqual(originalFrames);
          native(ffmpeg, [
            '-nostdin',
            '-v',
            'error',
            '-xerror',
            '-i',
            playlist,
            '-map',
            '0:a:0',
            '-f',
            'null',
            '-',
          ]);
        } finally {
          await artifact.release();
        }
      }
      // Different tones prove that the exact default and explicit alternate
      // selections really survive the worker's stream mapping.
      const multi = join(root, 'multi-default.mkv');
      const subtitleFile = join(root, 'optional.srt');
      await writeFile(
        subtitleFile,
        '1\n00:00:00,500 --> 00:00:02,000\nSynthetic optional subtitle\n'
      );
      native(ffmpeg, [
        '-nostdin',
        '-v',
        'error',
        '-xerror',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=160x96:rate=12',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=880:sample_rate=48000',
        '-t',
        '4',
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-map',
        '2:a:0',
        '-c:v',
        'libx264',
        '-threads:v',
        '1',
        '-g',
        '12',
        '-pix_fmt',
        'yuv420p',
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
        '-colorspace',
        'bt709',
        '-c:a',
        'aac',
        '-disposition:a:0',
        '0',
        '-disposition:a:1',
        'default',
        multi,
      ]);
      const reader = {
        size: (await stat(multi)).size,
        async open(start: number, end: number, signal: AbortSignal) {
          return createReadStream(multi, { start, end: end - 1, signal });
        },
      };
      const observation: ExactSourceObservation = await prober.probe(reader);
      expect(
        observation.tracks
          .filter((track) => track.type === 'audio')
          .map((track) => [track.index, track.default])
      ).toEqual([
        [1, false],
        [2, true],
      ]);
      const pcm = (input: string, map: string) =>
        native(ffmpeg, [
          '-nostdin',
          '-v',
          'error',
          '-xerror',
          '-i',
          input,
          '-map',
          map,
          '-c:a',
          'pcm_s16le',
          '-f',
          'hash',
          '-',
        ]);
      const first = pcm(multi, '0:1'),
        second = pcm(multi, '0:2');
      expect(first).not.toBe(second);
      const optional = join(root, 'multi-optional.mkv');
      native(ffmpeg, [
        '-nostdin',
        '-v',
        'error',
        '-xerror',
        '-i',
        multi,
        '-i',
        subtitleFile,
        '-map',
        '0',
        '-map',
        '1:0',
        '-c',
        'copy',
        '-disposition:s:0',
        '0',
        optional,
      ]);
      const optionalReader = {
        size: (await stat(optional)).size,
        async open(start: number, end: number, signal: AbortSignal) {
          return createReadStream(optional, { start, end: end - 1, signal });
        },
      };
      const optionalObservation: ExactSourceObservation =
        await prober.probe(optionalReader);
      expect(
        optionalObservation.tracks.find((track) => track.type === 'subtitle')
      ).toMatchObject({ codec: 'subrip', default: false, forced: false });
      expect(venaryoInitialPlan(optionalObservation, device)).toBeUndefined();
      const forced = join(root, 'multi-forced.mkv');
      native(ffmpeg, [
        '-nostdin',
        '-v',
        'error',
        '-xerror',
        '-i',
        optional,
        '-map',
        '0',
        '-c',
        'copy',
        '-disposition:s:0',
        'forced',
        forced,
      ]);
      const forcedObservation: ExactSourceObservation = await prober.probe({
        size: (await stat(forced)).size,
        async open(start: number, end: number, signal: AbortSignal) {
          return createReadStream(forced, { start, end: end - 1, signal });
        },
      });
      expect(
        forcedObservation.tracks.find((track) => track.type === 'subtitle')
          ?.forced
      ).toBe(true);
      const off = { ...device, VenaryoOptionalSubtitlesOff: true };
      expect(venaryoInitialPlan(forcedObservation, off)).toBeUndefined();
      for (const [input, exact, profile, label] of [
        [reader, observation, device, 'plain'],
        [optionalReader, optionalObservation, off, 'optional'],
      ] as const) {
        for (const [requested, selected] of [
          [undefined, 2],
          [1, 1],
        ] as const) {
          const plan = venaryoInitialPlan(exact, profile, requested);
          expect(plan?.audio?.index).toBe(selected);
          if (!plan) throw new Error('Expected exact selected remux');
          const artifact = await worker.package(
            {
              reader: input,
              format: exact.format,
              durationSeconds: exact.durationSeconds,
            },
            plan
          );
          try {
            const dest = join(root, `multi-output-${label}-${selected}`);
            await mkdir(dest);
            const manifest = await artifact.open('index.m3u8');
            if (!manifest) throw new Error('Expected HLS manifest');
            const list = Buffer.concat(
              await manifest.stream.toArray()
            ).toString();
            const playlist = join(dest, 'index.m3u8');
            await writeFile(playlist, list);
            for (const segment of list
              .split('\n')
              .filter((line) => /^segment-\d+\.ts$/.test(line))) {
              const file = await artifact.open(segment);
              if (!file) throw new Error('Expected HLS segment');
              await pipeline(
                file.stream,
                createWriteStream(join(dest, segment))
              );
            }
            const outputStreams = JSON.parse(
              native(ffprobe, [
                '-v',
                'error',
                '-show_entries',
                'stream=codec_type',
                '-of',
                'json',
                playlist,
              ])
            ).streams;
            expect(
              outputStreams.map(
                (track: { codec_type: string }) => track.codec_type
              )
            ).toEqual(['video', 'audio']);
            expect(pcm(playlist, '0:a:0')).toBe(
              selected === 1 ? first : second
            );
            expect(hashes(playlist)).toEqual(hashes(multi));
          } finally {
            await artifact.release();
          }
        }
      }
    } finally {
      life.abort();
      await software.settle();
      await worker.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000
);
