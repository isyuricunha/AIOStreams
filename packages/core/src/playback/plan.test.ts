import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  planPlayback,
  type HlsOutputSupport,
  type ObservedPlaybackMedia,
  type PlaybackCapabilities,
} from './plan.js';

// Codec combinations verified independently with generated color/tones in MP4 or Matroska.
const source = (
  container: string,
  video = 'h264',
  audio: string | null = 'aac'
): ObservedPlaybackMedia => ({
  container,
  video: { index: 0, codec: video },
  audio: audio === null ? null : { index: 1, codec: audio },
});

const supported: HlsOutputSupport = {
  videoCopy: ['h264'],
  videoEncode: ['h264'],
  audioCopy: ['aac', 'mp3'],
  audioEncode: ['aac'],
};

const outputs = { mpegts: supported, fmp4: supported };
const client: PlaybackCapabilities = {
  direct: [{ container: 'mp4', video: ['h264'], audio: ['aac'] }],
  hls: [
    { container: 'mpegts', video: ['h264'], audio: ['aac', 'mp3'] },
    { container: 'fmp4', video: ['h264'], audio: ['aac'] },
  ],
};

const copy = (index: number, codec: string) => ({
  action: 'copy',
  index,
  codec,
});
const encode = (index: number, codec: string) => ({
  action: 'encode',
  index,
  codec,
});

test('native delivery wins when positively supported even without an HLS backend', () => {
  assert.deepEqual(planPlayback(source('mp4'), client, {}), {
    mode: 'direct',
    container: 'mp4',
    video: copy(0, 'h264'),
    audio: copy(1, 'aac'),
  });
});

test('positive native wildcard preserves the original with explicit selected stream indices', () => {
  assert.deepEqual(
    planPlayback(
      {
        container: 'mkv',
        video: { index: 2, codec: 'ffv1' },
        audio: { index: 7, codec: 'flac' },
      },
      { direct: [{ container: '*', video: '*', audio: '*' }], hls: client.hls },
      outputs
    ),
    {
      mode: 'direct',
      container: 'mkv',
      video: copy(2, 'ffv1'),
      audio: copy(7, 'flac'),
    }
  );
});

for (const container of ['mpegts', 'fmp4'] as const) {
  const request = { requestedOutputContainer: container };

  test(`HLS ${container} uses the least expensive proven lane operations`, () => {
    const cases = [
      {
        mode: 'remux',
        media: source('mkv'),
        video: copy(0, 'h264'),
        audio: copy(1, 'aac'),
      },
      {
        mode: 'audio-only',
        media: source('mkv', 'h264', 'flac'),
        video: copy(0, 'h264'),
        audio: encode(1, 'aac'),
      },
      {
        mode: 'video-only',
        media: source('mkv', 'ffv1'),
        video: encode(0, 'h264'),
        audio: copy(1, 'aac'),
      },
      {
        mode: 'full',
        media: source('mkv', 'ffv1', 'flac'),
        video: encode(0, 'h264'),
        audio: encode(1, 'aac'),
      },
    ];
    for (const { media, ...expected } of cases) {
      assert.deepEqual(planPlayback(media, client, outputs, request), {
        ...expected,
        container,
      });
    }
  });
}

test('a requested HLS format chooses HLS even for otherwise native MP4', () => {
  assert.deepEqual(
    planPlayback(source('mp4'), client, outputs, {
      requestedOutputContainer: 'fmp4',
    }),
    {
      mode: 'remux',
      container: 'fmp4',
      video: copy(0, 'h264'),
      audio: copy(1, 'aac'),
    }
  );
});

test('a requested format cannot fall back to another output or native delivery', () => {
  for (const requestedOutputContainer of ['mkv', 'fmp4', '']) {
    assert.deepEqual(
      planPlayback(
        source('mp4'),
        client,
        { mpegts: supported },
        { requestedOutputContainer }
      ),
      { mode: 'inconclusive', reason: 'unsupported-output' }
    );
  }
  assert.deepEqual(
    planPlayback(
      source('mkv'),
      {
        ...client,
        hls: client.hls?.filter((profile) => profile.container !== 'fmp4'),
      },
      outputs,
      { requestedOutputContainer: 'fmp4' }
    ),
    { mode: 'inconclusive', reason: 'unsupported-output' }
  );
});

test('client row order breaks ties, but the plan prefers copying tracks across output options', () => {
  const hls = [
    { container: 'fmp4', video: ['h264'], audio: ['aac'] },
    { container: 'mpegts', video: ['h264'], audio: ['aac', 'mp3'] },
  ] as const;
  assert.deepEqual(planPlayback(source('mkv'), { direct: [], hls }, outputs), {
    mode: 'remux',
    container: 'fmp4',
    video: copy(0, 'h264'),
    audio: copy(1, 'aac'),
  });
  assert.deepEqual(
    planPlayback(source('mkv', 'h264', 'mp3'), { direct: [], hls }, outputs),
    {
      mode: 'remux',
      container: 'mpegts',
      video: copy(0, 'h264'),
      audio: copy(1, 'mp3'),
    }
  );
});

test('codec capabilities from different direct profiles do not establish native compatibility', () => {
  assert.deepEqual(
    planPlayback(
      source('mp4'),
      {
        direct: [
          { container: 'mp4', video: ['h264'], audio: ['mp3'] },
          { container: 'mp4', video: ['hevc'], audio: ['aac'] },
        ],
        hls: client.hls,
      },
      outputs
    ),
    {
      mode: 'remux',
      container: 'mpegts',
      video: copy(0, 'h264'),
      audio: copy(1, 'aac'),
    }
  );
});

test('codec capabilities from different HLS profiles are not merged', () => {
  assert.deepEqual(
    planPlayback(
      source('mkv'),
      {
        direct: [],
        hls: [
          { container: 'mpegts', video: ['h264'], audio: ['flac'] },
          { container: 'mpegts', video: ['hevc'], audio: ['aac'] },
        ],
      },
      outputs
    ),
    { mode: 'inconclusive', reason: 'no-compatible-codecs' }
  );
});

test('unknown is not unsupported and does not silently force transcoding', () => {
  const incomplete = [
    { hls: client.hls },
    { direct: [{}], hls: client.hls },
    { direct: [{ container: 'mp4', video: ['h264'] }], hls: client.hls },
    { direct: [], hls: [{ container: 'mpegts', video: ['h264'] }] },
  ] satisfies PlaybackCapabilities[];
  for (const capabilities of incomplete) {
    assert.deepEqual(planPlayback(source('mp4'), capabilities, outputs), {
      mode: 'inconclusive',
      reason: 'unknown-client',
    });
  }
  assert.equal(
    planPlayback(source('mp4'), { direct: [], hls: client.hls }, outputs).mode,
    'remux'
  );
  assert.equal(
    planPlayback(source('mp4'), { hls: client.hls }, outputs, {
      requestedOutputContainer: 'fmp4',
    }).mode,
    'remux'
  );
});

test('ambiguous FFprobe aliases and missing or duplicate stream observations do not become guesses', () => {
  const known = source('mkv');
  for (const media of [
    { ...known, container: 'matroska,webm' },
    { ...known, video: { index: 0 } },
    { ...known, audio: undefined },
    { ...known, audio: { index: 0, codec: 'aac' } },
    { ...known, audio: { index: -1, codec: 'aac' } },
  ]) {
    assert.deepEqual(planPlayback(media, client, outputs), {
      mode: 'inconclusive',
      reason: 'unknown-source',
    });
  }
});

test('audio absence stays absent and does not need an audio codec declaration', () => {
  assert.deepEqual(
    planPlayback(
      source('mkv', 'ffv1', null),
      { direct: [], hls: [{ container: 'mpegts', video: ['h264'] }] },
      outputs,
      { allowAudioCopy: false }
    ),
    {
      mode: 'video-only',
      container: 'mpegts',
      video: encode(0, 'h264'),
      audio: null,
    }
  );
});

test('disabling original delivery alone does not force an encode', () => {
  assert.deepEqual(
    planPlayback(source('mp4'), client, outputs, { allowDirect: false }),
    {
      mode: 'remux',
      container: 'mpegts',
      video: copy(0, 'h264'),
      audio: copy(1, 'aac'),
    }
  );
});

test('a requested no-copy lane encodes only that lane, even when retaining the codec name', () => {
  assert.deepEqual(
    planPlayback(source('mp4'), client, outputs, { allowAudioCopy: false }),
    {
      mode: 'audio-only',
      container: 'mpegts',
      video: copy(0, 'h264'),
      audio: encode(1, 'aac'),
    }
  );
  assert.deepEqual(
    planPlayback(source('mp4'), client, outputs, { allowVideoCopy: false }),
    {
      mode: 'video-only',
      container: 'mpegts',
      video: encode(0, 'h264'),
      audio: copy(1, 'aac'),
    }
  );
});

test('an allowed codec alone does not supply a server-side encoder', () => {
  assert.deepEqual(
    planPlayback(
      source('mp4'),
      client,
      { mpegts: { ...supported, audioEncode: [] } },
      { allowAudioCopy: false }
    ),
    { mode: 'inconclusive', reason: 'no-compatible-codecs' }
  );
});

test('server capabilities are per muxer and an unsupported copy can be encoded', () => {
  assert.deepEqual(
    planPlayback(
      source('mkv'),
      client,
      { mpegts: { ...supported, videoCopy: [] }, fmp4: supported },
      { requestedOutputContainer: 'mpegts' }
    ),
    {
      mode: 'video-only',
      container: 'mpegts',
      video: encode(0, 'h264'),
      audio: copy(1, 'aac'),
    }
  );
});
