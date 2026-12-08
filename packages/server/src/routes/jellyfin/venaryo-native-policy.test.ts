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
  const worker = await import(
    new URL('../../../../core/dist/playback/hls-worker.js', import.meta.url)
      .href
  );
  const http = await import(
    new URL('../../../../core/dist/playback/http-source.js', import.meta.url)
      .href
  );
  return {
    ...plans,
    canUseResolvedPublicHttpSource: http.canUseResolvedPublicHttpSource,
    ...profiles,
    isHlsVideoEncodeSource: worker.isHlsVideoEncodeSource,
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

  it('requests only exact selected mono/stereo AC-3 family audio and H.264 video copy', () => {
    for (const audio of [stereo, { ...stereo, codec: 'eac3', channels: 1 }]) {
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
    ])
      expect(venaryoAutomaticRemuxClient(profile)).toBe(false);
  });
});
