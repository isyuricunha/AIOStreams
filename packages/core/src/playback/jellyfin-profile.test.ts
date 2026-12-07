import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { normalizeJellyfinPlaybackProfile } from './jellyfin-profile.js';
import { planPlayback } from './plan.js';

const webHls = {
  Type: 'Video',
  Container: 'ts',
  Protocol: 'hls',
  Context: 'Streaming',
  VideoCodec: 'h264',
  AudioCodec: 'aac,mp3',
  MaxAudioChannels: '6',
  MinSegments: 1,
  BreakOnNonKeyFrames: true,
};

const mp4 = {
  Type: 'Video',
  Container: 'mp4,m4v,mov',
  VideoCodec: 'h264,hevc',
  AudioCodec: 'aac,mp3',
};

describe('normalizeJellyfinPlaybackProfile', () => {
  it('leaves absent and malformed declarations unknown', () => {
    for (const input of [
      undefined,
      null,
      '',
      false,
      [],
      {},
      { SubtitleProfiles: [{ Method: 'External', Format: 'vtt' }] },
      { DirectPlayProfiles: null, TranscodingProfiles: null },
      { DirectPlayProfiles: [null], TranscodingProfiles: ['hls'] },
      { DirectPlayProfiles: {}, TranscodingProfiles: {} },
    ]) {
      assert.deepEqual(normalizeJellyfinPlaybackProfile(input), {
        capabilities: {},
      });
    }
  });

  it('preserves explicitly empty direct and HLS profile lists', () => {
    assert.deepEqual(
      normalizeJellyfinPlaybackProfile({
        DirectPlayProfiles: [],
        TranscodingProfiles: [],
      }).capabilities,
      { direct: [], hls: [] }
    );
    assert.deepEqual(
      normalizeJellyfinPlaybackProfile({
        DirectPlayProfiles: [],
        TranscodingProfiles: [webHls, { ...webHls, AudioCodec: '' }],
      }).capabilities,
      { direct: [] }
    );
  });

  it('plans advertised HLS for an empty direct list but not an unknown one', () => {
    const media = {
      container: 'mkv',
      video: { index: 0, codec: 'h264' },
      audio: { index: 1, codec: 'aac' },
    };
    const outputs = {
      mpegts: {
        videoCopy: ['h264'],
        videoEncode: [],
        audioCopy: ['aac'],
        audioEncode: [],
      },
    };
    const hls = [{ ...webHls, MaxAudioChannels: undefined }];
    const planFor = (
      DirectPlayProfiles: unknown,
      TranscodingProfiles: unknown
    ) =>
      planPlayback(
        media,
        normalizeJellyfinPlaybackProfile({
          DirectPlayProfiles,
          TranscodingProfiles,
        }).capabilities,
        outputs
      );

    assert.deepEqual(planFor([], hls), {
      mode: 'remux',
      container: 'mpegts',
      video: { action: 'copy', index: 0, codec: 'h264' },
      audio: { action: 'copy', index: 1, codec: 'aac' },
    });
    for (const uncertain of [undefined, null, {}, [mp4, null]]) {
      assert.deepEqual(planFor(uncertain, hls), {
        mode: 'inconclusive',
        reason: 'unknown-client',
      });
    }
    assert.deepEqual(planFor([], []), {
      mode: 'inconclusive',
      reason: 'unsupported-output',
    });
    assert.deepEqual(planFor([], undefined), {
      mode: 'inconclusive',
      reason: 'unknown-client',
    });
  });

  it('recognizes the exact existing native client wildcard and web HLS profile', () => {
    const profile = normalizeJellyfinPlaybackProfile({
      DirectPlayProfiles: [{ Type: 'Video' }],
      TranscodingProfiles: [webHls],
      MaxStreamingBitrate: 8_000_000,
      MaxStaticBitrate: 16_000_000,
      CodecProfiles: [],
      ContainerProfiles: [],
    });
    assert.deepEqual(profile, {
      capabilities: {
        direct: [{ container: '*', video: '*', audio: '*' }],
        hls: [
          {
            container: 'mpegts',
            video: ['h264'],
            audio: ['aac', 'mp3'],
            maxAudioChannels: 6,
          },
        ],
      },
      maxStreamingBitrate: 8_000_000,
      maxStaticBitrate: 16_000_000,
    });
  });

  it('never treats a partial, empty, or negative selector as a wildcard', () => {
    for (const row of [
      {},
      { Type: 'Video', Container: '' },
      { Type: 'Video', Container: null },
      { Type: 'Video', Container: 'mp4' },
      { ...mp4, AudioCodec: '' },
      { ...mp4, VideoCodec: '*' },
      { ...mp4, Container: '-mp4,mkv' },
      { ...mp4, AudioCodec: ['aac'] },
      { ...mp4, Container: 'mp4,,mkv' },
    ]) {
      assert.equal(
        normalizeJellyfinPlaybackProfile({ DirectPlayProfiles: [row] })
          .capabilities.direct,
        undefined
      );
    }
    assert.equal(
      normalizeJellyfinPlaybackProfile({
        DirectPlayProfiles: [mp4, { Type: 'Video' }],
      }).capabilities.direct,
      undefined
    );
  });

  it('keeps each direct container paired with only its own codecs', () => {
    const { capabilities } = normalizeJellyfinPlaybackProfile({
      DirectPlayProfiles: [
        {
          Type: ' video ',
          Container: ' MP4, m4v, MP4, hls ',
          VideoCodec: ' AVC1, h265, h264 ',
          AudioCodec: ' AAC, EC-3, aac ',
        },
        {
          Type: 'Video',
          Container: 'webm',
          VideoCodec: 'vp9',
          AudioCodec: 'opus',
        },
        { Type: 'Audio', Container: 'flac', AudioCodec: 'flac' },
      ],
    });
    assert.deepEqual(capabilities.direct, [
      { container: 'mp4', video: ['h264', 'hevc'], audio: ['aac', 'eac3'] },
      { container: 'm4v', video: ['h264', 'hevc'], audio: ['aac', 'eac3'] },
      { container: 'webm', video: ['vp9'], audio: ['opus'] },
    ]);
  });

  it('accepts only streaming video HLS and preserves target and codec order', () => {
    const { capabilities } = normalizeJellyfinPlaybackProfile({
      TranscodingProfiles: [
        { ...webHls, Type: 'Audio' },
        { ...webHls, Protocol: 'http' },
        { ...webHls, Context: 'Static' },
        { ...webHls, Container: 'webm' },
        {
          ...webHls,
          Container: ' MP4 ',
          VideoCodec: ' h265, av1, h264 ',
          AudioCodec: ' EAC3, aac, opus ',
          MaxAudioChannels: '2',
        },
        {
          Type: 'Video',
          Protocol: 'hls',
          Container: 'ts',
          VideoCodec: 'h264',
          AudioCodec: 'mp3,aac',
        },
      ],
    });
    assert.deepEqual(capabilities.hls, [
      {
        container: 'fmp4',
        video: ['hevc', 'av1', 'h264'],
        audio: ['eac3', 'aac', 'opus'],
        maxAudioChannels: 2,
      },
      { container: 'mpegts', video: ['h264'], audio: ['mp3', 'aac'] },
    ]);
  });

  it('distinguishes explicit lack of a supported lane from missing evidence', () => {
    assert.deepEqual(
      normalizeJellyfinPlaybackProfile({
        DirectPlayProfiles: [{ Type: 'Audio', Container: 'flac' }],
        TranscodingProfiles: [
          { ...webHls, Protocol: 'http' },
          { ...webHls, Container: 'm2ts' },
        ],
      }).capabilities,
      { direct: [], hls: [] }
    );
    for (const changed of [
      { Protocol: undefined },
      { Context: null },
      { VideoCodec: '' },
      { AudioCodec: null },
      { Container: 'ts,mp4' },
    ]) {
      assert.equal(
        normalizeJellyfinPlaybackProfile({
          TranscodingProfiles: [{ ...webHls, ...changed }],
        }).capabilities.hls,
        undefined
      );
    }
  });

  it('does not use unconditional capabilities when device constraints are unresolved', () => {
    for (const conditions of [
      { CodecProfiles: [{ Type: 'Video', Codec: 'hevc', Conditions: [{}] }] },
      { ContainerProfiles: [{ Type: 'Video', Container: 'mp4' }] },
      { CodecProfiles: 'invalid' },
      { MaxStreamingBitrate: -1 },
      { MaxStaticBitrate: '8000000' },
    ]) {
      assert.deepEqual(
        normalizeJellyfinPlaybackProfile({
          DirectPlayProfiles: [mp4],
          TranscodingProfiles: [webHls],
          ...conditions,
        }),
        { capabilities: {}, hasUnresolvedConstraints: true }
      );
    }
  });

  it('does not advertise unresolved HLS rows or turn them into explicit rejections', () => {
    for (const condition of [
      { Conditions: [{ Property: 'AudioChannels', Value: '2' }] },
      { EnableMpegtsM2TsMode: true },
      { MaxAudioChannels: 'unknown' },
    ]) {
      assert.deepEqual(
        normalizeJellyfinPlaybackProfile({
          TranscodingProfiles: [{ ...webHls, ...condition }],
        }),
        { capabilities: {}, hasUnresolvedConstraints: true }
      );
    }
    const mixed = normalizeJellyfinPlaybackProfile({
      TranscodingProfiles: [
        { ...webHls, Conditions: [{ Property: 'AudioChannels', Value: '2' }] },
        { ...webHls, Container: 'mp4' },
      ],
    });
    assert.deepEqual(mixed.capabilities.hls, [
      {
        container: 'fmp4',
        video: ['h264'],
        audio: ['aac', 'mp3'],
        maxAudioChannels: 6,
      },
    ]);
    assert.equal(mixed.hasUnresolvedConstraints, true);
  });

  it('bounds profile and selector expansion instead of truncating the declarations', () => {
    const input = {
      DirectPlayProfiles: Array(129).fill(mp4),
      TranscodingProfiles: [
        { ...webHls, AudioCodec: 'aac,'.repeat(65) + 'opus' },
      ],
    };
    assert.deepEqual(normalizeJellyfinPlaybackProfile(input), {
      capabilities: {},
    });
  });
});
