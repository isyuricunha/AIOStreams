import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs, { createReadStream } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createWriteStream } from 'node:fs';
import { test } from 'node:test';
import { promisify } from 'node:util';
import {
  HlsWorker,
  HlsWorkerError,
  HLS_SDR_VIDEO,
  isHlsVideoEncodeSource,
  isHlsSurroundEncodeSource,
  type HlsArtifact,
  type HlsInput,
  type HlsPlaybackPlan,
  type HlsVideoEncodeSource,
} from './hls-worker.js';
import { planPlayback, type HlsContainer } from './plan.js';

const executable = (name: string) => {
  const result = spawnSync(name, ['-version'], {
    encoding: 'utf8',
    timeout: 5000,
  });
  return result.status === 0 ? name : null;
};
const ffmpeg = executable('/usr/bin/ffmpeg');
const ffprobe = executable('/usr/bin/ffprobe');

function run(path: string, args: string[]) {
  const result = spawnSync(path, args, { encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

const makeFixture = (
  path: string,
  video: 'libx264' | 'ffv1',
  audio: 'aac' | 'flac'
) =>
  run(ffmpeg!, [
    '-v',
    'error',
    '-nostdin',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=160x96:rate=12',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000',
    '-t',
    '5',
    '-c:v',
    video,
    '-g',
    '12',
    '-threads:v',
    '1',
    '-c:a',
    audio,
    path,
  ]);

const laneSupport = {
  videoCopy: ['h264'],
  audioCopy: ['aac'],
  videoEncode: ['h264'],
  audioEncode: ['aac'],
};

function negotiate(
  container: HlsContainer,
  video = 'h264',
  audio = 'aac'
): HlsPlaybackPlan {
  const candidate = planPlayback(
    {
      container: 'mkv',
      video: { index: 0, codec: video },
      audio: { index: 1, codec: audio },
    },
    { direct: [], hls: [{ container, video: ['h264'], audio: ['aac'] }] },
    { [container]: laneSupport }
  );
  assert(candidate.mode !== 'direct' && candidate.mode !== 'inconclusive');
  return candidate;
}

async function newTemp() {
  return mkdtemp(join(tmpdir(), 'venaryo-hls-test-'));
}

async function localInput(path: string): Promise<HlsInput> {
  return {
    format: 'matroska',
    durationSeconds: 5,
    reader: {
      size: (await stat(path)).size,
      async open(start, end, signal) {
        assert(end - start <= 1024 * 1024);
        return createReadStream(path, { start, end: end - 1, signal });
      },
    },
  };
}

async function text(artifact: HlsArtifact) {
  const playlist = await artifact.open('index.m3u8');
  assert(playlist);
  assert.equal(playlist.contentType, 'application/vnd.apple.mpegurl');
  const data = await playlist.stream.toArray();
  return Buffer.concat(data).toString();
}

const expects = (code: HlsWorkerError['code']) => (error: unknown) =>
  error instanceof HlsWorkerError && error.code === code;

test('surround encoder evidence is limited to exact six-channel side layouts', () => {
  const selected = {
    type: 'audio',
    index: 1,
    codec: 'ac3',
    channels: 6,
    channelLayout: '5.1(side)',
    sampleRate: 48000,
  };
  assert(isHlsSurroundEncodeSource(selected, 'matroska', 1));
  assert(
    isHlsSurroundEncodeSource({ ...selected, codec: 'eac3' }, 'mpegts', 1)
  );
  assert(
    isHlsSurroundEncodeSource(
      { ...selected, codec: 'dts', profile: 'DTS' },
      'matroska',
      1
    )
  );
  assert(
    isHlsSurroundEncodeSource({ ...selected, codec: 'truehd' }, 'matroska', 1)
  );
  assert(
    !isHlsSurroundEncodeSource(
      { ...selected, codec: 'dts', profile: 'DTS-HD MA' },
      'matroska',
      1
    )
  );
  assert(
    !isHlsSurroundEncodeSource({ ...selected, codec: 'truehd' }, 'mpegts', 1)
  );
  assert(isHlsSurroundEncodeSource(selected, 'mov', 1));
  assert(isHlsSurroundEncodeSource({ ...selected, codec: 'eac3' }, 'mov', 1));
  for (const codec of ['dts', 'truehd', 'aac'])
    assert(
      !isHlsSurroundEncodeSource(
        { ...selected, codec, profile: 'DTS' },
        'mov',
        1
      )
    );
  assert(!isHlsSurroundEncodeSource(selected, 'matroska', 2));
  for (const change of [
    { codec: 'aac' },
    { channels: 8 },
    { channelLayout: undefined },
    { channelLayout: '5.1' },
    { sampleRate: 44100 },
    { type: 'video' },
  ])
    assert(
      !isHlsSurroundEncodeSource({ ...selected, ...change }, 'matroska', 1)
    );
});

test('strict request, plan and whole-job limits reject unsupported input before spawning', async () => {
  assert.throws(
    () => new HlsWorker({ ffmpegPath: 'relative/ffmpeg' }),
    expects('invalid-options')
  );
  const worker = new HlsWorker({
    ffmpegPath: '/absolute/ffmpeg',
    maxInputBytes: 10,
    maxDurationSeconds: 2,
  });
  const reader = {
    size: 5,
    async open() {
      return Readable.from([]);
    },
  };
  const input = { reader, format: 'matroska' as const, durationSeconds: 1 };
  const plan = negotiate('mpegts');
  assert.throws(
    () => worker.start({ ...input, durationSeconds: 3 }, plan),
    expects('invalid-input')
  );
  assert.throws(
    () => worker.start({ ...input, reader: { ...reader, size: 11 } }, plan),
    expects('input-limit')
  );
  assert.throws(
    () =>
      worker.start(input, {
        ...plan,
        video: { ...plan.video, codec: 'unknown' },
      } as HlsPlaybackPlan),
    expects('unsupported-plan')
  );
  assert.throws(
    () =>
      worker.start(input, plan, undefined, {
        expiresAt: performance.now() + 1000,
      }),
    expects('invalid-options')
  );
  assert.throws(
    () =>
      worker.start(input, plan, new AbortController().signal, { expiresAt: 0 }),
    expects('cancelled')
  );
  await worker.close();
  assert.throws(() => worker.start(input, plan), expects('closed'));
});

test('storage capacity refuses a new job before reading input or creating artifacts', async (t) => {
  const root = await newTemp();
  const worker = new HlsWorker({
    ffmpegPath: '/absolute/ffmpeg',
    tempRoot: root,
    maxOutputBytes: 6 * 1024 ** 3,
  });
  let reads = 0;
  const input = {
    reader: {
      size: 5 * 1024 ** 3,
      async open() {
        reads++;
        return Readable.from([]);
      },
    },
    format: 'matroska' as const,
    durationSeconds: 60,
  };
  const fake = t.mock.method(fs, 'statfsSync', () => ({
    bavail: 100n,
    bsize: 4096n,
  }));
  syncBuiltinESMExports();
  try {
    // An input within the byte limit still cannot reserve missing disk space.
    const bounded = { ...input, reader: { ...input.reader, size: 1024 } };
    assert.throws(
      () => worker.start(bounded, negotiate('mpegts')),
      expects('storage-capacity')
    );
    assert.equal(reads, 0);
    assert.deepEqual(await readdir(root), []);
  } finally {
    fake.mock.restore();
    syncBuiltinESMExports();
    await worker.close();
    await rm(root, { recursive: true, force: true });
  }
});

async function waitForStagingCleanup(staging: string) {
  const limit = performance.now() + 2000;
  while ((await readdir(staging)).length !== 0 && performance.now() < limit)
    await delay(10);
  assert.deepEqual(await readdir(staging), []);
}

test(
  'authenticated artifact renewals keep only the exact job alive until its hard deadline',
  {
    timeout: 15_000,
    skip: !ffmpeg,
  },
  async () => {
    const root = await newTemp();
    const staging = join(root, 'staging');
    await mkdir(staging);
    const retainMs = 1100;
    const worker = new HlsWorker({
      ffmpegPath: ffmpeg!,
      tempRoot: staging,
      retainMs,
      maxArtifacts: 1,
    });
    let heartbeat: NodeJS.Timeout | undefined;
    try {
      const path = join(root, 'media.mkv');
      makeFixture(path, 'libx264', 'aac');
      const input = await localInput(path);
      const plan = negotiate('mpegts');
      const owner = new AbortController();
      const expiresAt = performance.now() + 4500;
      const job = worker.start(input, plan, owner.signal, { expiresAt });
      assert(job.lease);
      const { ended, renew } = job.lease;
      const expiration = once(ended, 'abort');
      const artifact = await job.ready;
      await job.done;
      assert.equal(renew(), true);
      heartbeat = setInterval(renew, 250);
      await delay(retainMs + 75);
      assert.equal(ended.aborted, false);
      assert.match(await text(artifact), /#EXT-X-ENDLIST/);
      assert.throws(() => worker.start(input, plan), expects('busy'));
      await expiration;
      assert(performance.now() >= expiresAt);
      assert.equal(renew(), false);
      assert.equal(await artifact.open('index.m3u8'), undefined);
      await waitForStagingCleanup(staging);
    } finally {
      clearInterval(heartbeat);
      await worker.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  'auth abort and fixed legacy retention independently retire only their own artifacts',
  {
    timeout: 15_000,
    skip: !ffmpeg,
  },
  async () => {
    const root = await newTemp();
    const staging = join(root, 'staging');
    await mkdir(staging);
    const worker = new HlsWorker({
      ffmpegPath: ffmpeg!,
      tempRoot: staging,
      retainMs: 800,
    });
    try {
      const path = join(root, 'media.mkv');
      makeFixture(path, 'libx264', 'aac');
      const input = await localInput(path);
      const plan = negotiate('mpegts');
      const owner = new AbortController();
      const active = worker.start(input, plan, owner.signal, {
        expiresAt: performance.now() + 10_000,
      });
      const activeArtifact = await active.ready;
      await active.done;
      const legacy = worker.start(input, plan);
      const legacyArtifact = await legacy.ready;
      await legacy.done;
      assert.equal(legacy.lease, undefined);
      assert.equal(active.lease?.renew(), true);
      owner.abort();
      assert.equal(active.lease?.ended.aborted, true);
      assert.equal(await activeArtifact.open('index.m3u8'), undefined);
      assert.match(await text(legacyArtifact), /#EXT-X-ENDLIST/);
      await waitForStagingCleanup(staging);
      assert.equal(await legacyArtifact.open('index.m3u8'), undefined);
    } finally {
      await worker.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  'real FFmpeg generates, exposes and decodes legacy remux and audio-only MPEG-TS/fMP4',
  {
    timeout: 30_000,
    skip: !ffmpeg || !ffprobe,
  },
  async () => {
    const root = await newTemp();
    const staging = join(root, 'staging');
    await mkdir(staging);
    const worker = new HlsWorker({ ffmpegPath: ffmpeg!, tempRoot: staging });
    try {
      for (const [audio, mode] of [
        ['aac', 'remux'],
        ['flac', 'audio-only'],
      ] as const) {
        const path = join(root, `${mode}.mkv`);
        makeFixture(path, 'libx264', audio);
        const input = await localInput(path);
        for (const container of ['mpegts', 'fmp4'] as const) {
          const plan = negotiate(container, 'h264', audio);
          assert.equal(plan.mode, mode);
          const job = worker.start(input, plan);
          const artifact = await job.ready;
          const first = await text(artifact);
          assert.match(first, /#EXTINF:/);
          assert.ok((await artifact.open('not-a-segment')) === undefined);
          assert.ok((await artifact.open('../index.m3u8')) === undefined);
          await job.done;
          const final = await text(artifact);
          assert.match(final, /#EXT-X-ENDLIST/);
          assert.equal(
            final.includes('#EXT-X-MAP:URI="init.mp4"'),
            container === 'fmp4'
          );

          const destination = join(root, `${mode}-${container}`);
          await mkdir(destination);
          const files = [
            'index.m3u8',
            ...(container === 'fmp4' ? ['init.mp4'] : []),
            ...final.split('\n').filter((line) => line.startsWith('segment-')),
          ];
          assert(files.length >= 3);
          for (const name of files) {
            const file = await artifact.open(name);
            assert(file && file.size > 0);
            await pipeline(
              file.stream,
              createWriteStream(join(destination, name))
            );
          }
          const playlist = join(destination, 'index.m3u8');
          const output = run(ffprobe!, [
            '-v',
            'error',
            '-show_entries',
            'stream=codec_type,codec_name',
            '-of',
            'json',
            playlist,
          ]);
          const streams: Array<{ codec_name: string; codec_type: string }> =
            JSON.parse(output).streams;
          assert.deepEqual(
            streams.map((s) => [s.codec_type, s.codec_name]),
            [
              ['video', 'h264'],
              ['audio', 'aac'],
            ]
          );
          run(ffmpeg!, [
            '-nostdin',
            '-xerror',
            '-v',
            'error',
            '-i',
            playlist,
            '-map',
            '0:v:0',
            '-map',
            '0:a:0',
            '-f',
            'null',
            '-',
          ]);
          await artifact.release();
          assert.equal(await artifact.open('index.m3u8'), undefined);
          assert.deepEqual(await readdir(staging), []);
        }
      }
    } finally {
      await worker.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

const observedVideo: HlsVideoEncodeSource = {
  type: 'video',
  index: 0,
  codec: 'mpeg2video',
  profile: 'Main',
  attachedPic: false,
  width: 160,
  height: 96,
  pixelFormat: 'yuv420p',
  fieldOrder: 'progressive',
  colorRange: 'tv',
  colorPrimaries: 'bt709',
  colorTransfer: 'bt709',
  colorSpace: 'bt709',
  bitDepth: 8,
  chromaSubsampling: '420',
  frameRate: { numerator: 12, denominator: 1 },
  averageFrameRate: { numerator: 12, denominator: 1 },
  sampleAspectRatio: { numerator: 1, denominator: 1 },
  displayAspectRatio: { numerator: 5, denominator: 3 },
  reportedVideoSideData: {
    types: ['CPB properties'],
    displayMatrixReported: false,
    rotateTagReported: false,
    hdrMarkers: [],
  },
};

test('video encoding requires exact known bounded SDR track metadata before spawn', () => {
  const worker = new HlsWorker({ ffmpegPath: '/unused/ffmpeg' });
  const plan = negotiate('mpegts', 'mpeg2video', 'aac');
  const input: HlsInput = {
    format: 'mpegts',
    durationSeconds: 1,
    reader: {
      size: 5000,
      async open() {
        assert.fail('Should not read before rejecting');
      },
    },
  };
  assert(isHlsVideoEncodeSource(observedVideo, 'mpegts', 0));
  assert(!isHlsVideoEncodeSource(observedVideo, 'mov', 0));
  assert(!isHlsVideoEncodeSource(observedVideo, 'mpegts', 1));
  const hevc = {
    ...observedVideo,
    codec: 'hevc',
    reportedVideoSideData: {
      ...observedVideo.reportedVideoSideData!,
      types: [],
    },
  };
  assert(isHlsVideoEncodeSource(hevc, 'matroska', 0));
  assert(isHlsVideoEncodeSource(hevc, 'mov', 0));
  assert(!isHlsVideoEncodeSource(hevc, 'mpegts', 0));
  for (const change of [
    { profile: 'Main 10' },
    { bitDepth: 10 },
    { pixelFormat: 'yuv420p10le' },
    { colorTransfer: 'smpte2084' },
    { colorTransfer: 'arib-std-b67' },
    { fieldOrder: undefined },
    { width: 3840, height: 2160 },
    { reportedVideoSideData: undefined },
  ])
    assert(!isHlsVideoEncodeSource({ ...hevc, ...change }, 'matroska', 0));

  for (const source of [
    undefined,
    ...[
      { width: 1920 },
      { height: 1080 },
      { width: 159 },
      { width: undefined },
      { bitDepth: 10 },
      { colorPrimaries: undefined },
      { colorRange: 'pc' },
      { colorTransfer: 'smpte2084' },
      { fieldOrder: 'tt' },
      { fieldOrder: undefined },
      { codec: 'hevc' },
      { sampleAspectRatio: { numerator: 4, denominator: 3 } },
      {
        frameRate: { numerator: 60, denominator: 1 },
        averageFrameRate: { numerator: 60, denominator: 1 },
      },
      { averageFrameRate: { numerator: 10, denominator: 1 } },
      { reportedVideoSideData: undefined },
      {
        reportedVideoSideData: {
          ...observedVideo.reportedVideoSideData!,
          displayMatrixReported: true,
        },
      },
      {
        reportedVideoSideData: {
          ...observedVideo.reportedVideoSideData!,
          hdrMarkers: ['HDR metadata'],
        },
      },
      {
        reportedVideoSideData: {
          ...observedVideo.reportedVideoSideData!,
          types: ['Unrecognized metadata'],
        },
      },
    ].map((value) => ({ ...observedVideo, ...value })),
  ]) {
    assert.throws(
      () => worker.start({ ...input, videoEncodeSource: source }, plan),
      expects('unsupported-plan')
    );
  }
});

const inspectedMedia = (path: string) =>
  JSON.parse(
    run(ffprobe!, [
      '-v',
      'error',
      '-count_frames',
      '-show_streams',
      '-of',
      'json',
      path,
    ])
  ).streams as Record<string, any>[];

function decodedPts(path: string, kind: 'v' | 'a' = 'v') {
  const {
    frames,
  }: {
    frames: { best_effort_timestamp_time: string; interlaced_frame?: number }[];
  } = JSON.parse(
    run(ffprobe!, [
      '-v',
      'error',
      '-select_streams',
      `${kind}:0`,
      '-show_frames',
      '-show_entries',
      'frame=best_effort_timestamp_time,interlaced_frame',
      '-of',
      'json',
      path,
    ])
  );
  return frames.map((frame) => {
    if (kind === 'v') assert.equal(frame.interlaced_frame, 0);
    const timestamp = Number(frame.best_effort_timestamp_time);
    assert(Number.isFinite(timestamp));
    return timestamp;
  });
}

function assertBitstreamBudget(path: string) {
  const trace = spawnSync(
    ffmpeg!,
    [
      '-nostdin',
      '-v',
      'info',
      '-i',
      path,
      '-map',
      '0:v:0',
      '-c:v',
      'copy',
      '-bsf:v',
      'trace_headers',
      '-frames:v',
      '1',
      '-f',
      'null',
      '-',
    ],
    { encoding: 'utf8', timeout: 10_000, maxBuffer: 1024 * 1024 }
  );
  assert.equal(trace.status, 0);
  const value = (field: string) => {
    const row = trace.stderr
      .split(String.fromCharCode(10))
      .find((line) => line.includes(' ' + field + ' '));
    const tail = row?.slice(row.lastIndexOf('=') + 1).trim();
    assert(tail && Number.isSafeInteger(Number(tail)), field);
    return Number(tail);
  };
  assert.equal(value('nal_hrd_parameters_present_flag'), 1);
  assert.equal(
    (value('bit_rate_value_minus1[0]') + 1) *
      2 ** (6 + value('bit_rate_scale')),
    HLS_SDR_VIDEO.peakBitRate
  );
  assert.equal(
    (value('cpb_size_value_minus1[0]') + 1) *
      2 ** (4 + value('cpb_size_scale')),
    HLS_SDR_VIDEO.bufferBits
  );
}

test(
  'verified MPEG-2 video-only/full HLS produces bounded SDR Main 4.0 without resizing or dropping frames',
  {
    timeout: 30_000,
    skip: !ffmpeg || !ffprobe,
  },
  async () => {
    const root = await newTemp();
    const staging = join(root, 'staging');
    await mkdir(staging);
    const worker = new HlsWorker({ ffmpegPath: ffmpeg!, tempRoot: staging });
    try {
      for (const [audio, container, mode] of [
        ['aac', 'mpegts', 'video-only'],
        ['ac3', 'fmp4', 'full'],
      ] as const) {
        const path = join(root, `${mode}.ts`);
        run(ffmpeg!, [
          '-v',
          'error',
          '-nostdin',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=s=160x96:r=12',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=440:sample_rate=48000',
          '-t',
          '5',
          '-c:v',
          'mpeg2video',
          '-g',
          '12',
          '-threads:v',
          '1',
          '-bsf:v',
          'mpeg2_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1',
          '-c:a',
          audio,
          '-f',
          'mpegts',
          path,
        ]);
        const [sourceVideo, sourceAudio] = inspectedMedia(path);
        assert.equal(sourceVideo.codec_name, observedVideo.codec);
        assert.equal(sourceVideo.profile, observedVideo.profile);
        assert.equal(sourceVideo.sample_aspect_ratio, '1:1');
        assert.equal(sourceVideo.display_aspect_ratio, '5:3');
        assert.equal(sourceVideo.r_frame_rate, '12/1');
        assert.equal(sourceVideo.avg_frame_rate, '12/1');
        assert.equal(sourceVideo.width, observedVideo.width);
        assert.equal(sourceVideo.height, observedVideo.height);
        assert.equal(sourceVideo.pix_fmt, observedVideo.pixelFormat);
        assert.equal(sourceVideo.field_order, observedVideo.fieldOrder);
        assert.equal(sourceVideo.color_range, observedVideo.colorRange);
        assert.equal(sourceVideo.color_primaries, observedVideo.colorPrimaries);
        assert.equal(sourceVideo.color_transfer, observedVideo.colorTransfer);
        assert.equal(sourceVideo.color_space, observedVideo.colorSpace);
        assert.equal(sourceVideo.disposition.attached_pic, 0);
        assert.deepEqual(
          sourceVideo.side_data_list.map(
            (item: { side_data_type: string }) => item.side_data_type
          ),
          ['CPB properties']
        );
        const plan = negotiate(container, 'mpeg2video', audio);
        assert.equal(plan.mode, mode);
        const input: HlsInput = {
          ...(await localInput(path)),
          format: 'mpegts',
          videoEncodeSource: observedVideo,
        };
        const artifact = await worker.package(input, plan);
        const playlistText = await text(artifact);
        assert.match(playlistText, /#EXT-X-ENDLIST/);
        const destination = join(root, mode);
        await mkdir(destination);
        for (const name of [
          'index.m3u8',
          ...(container === 'fmp4' ? ['init.mp4'] : []),
          ...playlistText
            .split('\n')
            .filter((line) => line.startsWith('segment-')),
        ]) {
          const file = await artifact.open(name);
          assert(file);
          await pipeline(
            file.stream,
            createWriteStream(join(destination, name))
          );
        }
        const playlist = join(destination, 'index.m3u8');
        const [outputVideo, outputAudio] = inspectedMedia(playlist);
        assert.equal(outputVideo.codec_name, 'h264');
        assert.equal(outputVideo.profile, 'Main');
        assert.equal(outputVideo.level, 40);
        assert.equal(outputVideo.width, sourceVideo.width);
        assert.equal(outputVideo.height, sourceVideo.height);
        for (const field of [
          'pix_fmt',
          'r_frame_rate',
          'avg_frame_rate',
          'color_range',
          'color_primaries',
          'color_transfer',
          'color_space',
          'sample_aspect_ratio',
          'nb_read_frames',
        ])
          assert.equal(
            outputVideo[field],
            sourceVideo[field],
            mode + ':' + field
          );
        assert.equal(outputVideo.nb_read_frames, '60');
        const sourcePts = decodedPts(path);
        const outputPts = decodedPts(playlist);
        assert.equal(sourcePts.length, 60);
        assert.equal(outputPts.length, 60);
        for (const [index, pts] of sourcePts.entries())
          assert(
            Math.abs(pts - sourcePts[0] - (outputPts[index] - outputPts[0])) <
              0.002
          );
        assert.equal(outputAudio.codec_name, 'aac');
        assert.equal(outputAudio.profile, 'LC');
        assert.equal(outputAudio.channels, sourceAudio.channels);
        assert.equal(outputAudio.sample_rate, '48000');
        assertBitstreamBudget(playlist);
        const sourceAudioPts = decodedPts(path, 'a');
        const outputAudioPts = decodedPts(playlist, 'a');
        const startAv = (video: number[], audio: number[]) =>
          video[0] - audio[0];
        const endAv = (video: number[], audio: number[]) =>
          video.at(-1)! - audio.at(-1)!;
        assert(
          Math.abs(
            startAv(outputPts, outputAudioPts) -
              startAv(sourcePts, sourceAudioPts)
          ) < 0.08
        );
        assert(
          Math.abs(
            endAv(outputPts, outputAudioPts) - endAv(sourcePts, sourceAudioPts)
          ) < 0.08
        );
        if (mode === 'video-only') {
          const hash = (entry: string) =>
            run(ffmpeg!, [
              '-v',
              'error',
              '-nostdin',
              '-i',
              entry,
              '-map',
              '0:a:0',
              '-c:a',
              'pcm_s16le',
              '-f',
              'hash',
              '-',
            ]);
          assert.equal(hash(playlist), hash(path));
        }
        run(ffmpeg!, [
          '-nostdin',
          '-xerror',
          '-v',
          'error',
          '-i',
          playlist,
          '-map',
          '0:v:0',
          '-map',
          '0:a:0',
          '-f',
          'null',
          '-',
        ]);
        await artifact.release();
        assert.deepEqual(await readdir(staging), []);
        if (mode === 'video-only') {
          await assert.rejects(
            worker.package({ ...input, durationSeconds: 6 }, plan),
            expects('output-invalid')
          );
          assert.deepEqual(await readdir(staging), []);
        }
      }
    } finally {
      await worker.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  'hard output byte bound aborts before exposing incomplete content and reaps the worker',
  {
    timeout: 15_000,
    skip: !ffmpeg,
  },
  async () => {
    const root = await newTemp();
    const path = join(root, 'media.mkv');
    const worker = new HlsWorker({
      ffmpegPath: ffmpeg!,
      tempRoot: root,
      maxOutputBytes: 512,
    });
    try {
      makeFixture(path, 'libx264', 'aac');
      const job = worker.start(await localInput(path), negotiate('mpegts'));
      await assert.rejects(job.ready, expects('output-limit'));
      await assert.rejects(job.done, expects('output-limit'));
      assert.deepEqual(await readdir(root), ['media.mkv']);
    } finally {
      await worker.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  'cancellation and startup timeout clean reservations, subprocess and staging',
  {
    timeout: 15_000,
    skip: !ffmpeg,
  },
  async () => {
    const root = await newTemp();
    const worker = new HlsWorker({
      ffmpegPath: ffmpeg!,
      tempRoot: root,
      startupTimeoutMs: 250,
    });
    const input = {
      format: 'matroska' as const,
      durationSeconds: 5,
      reader: {
        size: 5000,
        async open(_start: number, _end: number, signal: AbortSignal) {
          await delay(3000, undefined, { signal });
          return Readable.from([]);
        },
      },
    };
    try {
      const controller = new AbortController();
      const signal = controller.signal;
      const job = worker.start(input, negotiate('mpegts'), signal);
      assert.throws(
        () => worker.start(input, negotiate('fmp4')),
        expects('busy')
      );
      controller.abort('sensitive cancellation reason');
      await assert.rejects(job.done, expects('cancelled'));
      assert.deepEqual(await readdir(root), []);
      const timed = worker.start(input, negotiate('mpegts'));
      await assert.rejects(timed.ready, expects('startup-timeout'));
      await assert.rejects(timed.done, expects('startup-timeout'));
      assert.deepEqual(await readdir(root), []);
    } finally {
      await worker.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  'binary errors do not reveal the local filename or input details',
  { timeout: 5000 },
  async () => {
    const root = await newTemp();
    const worker = new HlsWorker({
      ffmpegPath: join(root, 'sensitive'),
      tempRoot: root,
    });
    try {
      const reader = {
        size: 2,
        async open() {
          return Readable.from([]);
        },
      };
      const job = worker.start(
        { reader, format: 'matroska', durationSeconds: 5 },
        negotiate('mpegts')
      );
      await assert.rejects(job.done, expects('backend-unavailable'));
      assert.deepEqual(await readdir(root), []);
    } finally {
      await worker.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  'rejects an inconsistent duration without advertising a truncated package',
  {
    timeout: 15_000,
    skip: !ffmpeg,
  },
  async () => {
    const root = await newTemp();
    const path = join(root, 'media.mkv');
    const worker = new HlsWorker({ ffmpegPath: ffmpeg!, tempRoot: root });
    try {
      makeFixture(path, 'libx264', 'aac');
      const input = await localInput(path);
      const job = worker.start(
        { ...input, durationSeconds: 1 },
        negotiate('mpegts')
      );
      await assert.rejects(job.ready, expects('output-invalid'));
      await assert.rejects(job.done, expects('output-invalid'));
      assert.deepEqual(await readdir(root), ['media.mkv']);
    } finally {
      await worker.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  'retention expiry closes active readers, cleans the package and frees capacity',
  {
    timeout: 15_000,
    skip: !ffmpeg,
  },
  async () => {
    const root = await newTemp();
    const path = join(root, 'media.mkv');
    const worker = new HlsWorker({
      ffmpegPath: ffmpeg!,
      tempRoot: root,
      maxArtifacts: 1,
      retainMs: 1000,
    });
    try {
      makeFixture(path, 'libx264', 'aac');
      const input = await localInput(path);
      const plan = negotiate('fmp4');
      const artifact = await worker.package(input, plan);
      assert.throws(() => worker.start(input, plan), expects('busy'));
      const held = await Promise.all(
        Array.from({ length: 12 }, () => artifact.open('index.m3u8'))
      );
      assert(held.every((file) => file !== undefined));
      await assert.rejects(artifact.open('index.m3u8'), expects('busy'));
      for (
        let tries = 0;
        tries < 100 && (await readdir(root)).length !== 1;
        tries++
      )
        await delay(25);
      assert.deepEqual(await readdir(root), ['media.mkv']);
      assert(held.every((file) => file?.stream.destroyed));
      assert.equal(await artifact.open('index.m3u8'), undefined);
      assert(await worker.package(input, plan));
    } finally {
      await worker.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

function pendingReader() {
  const stopping = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let cleaned = false;
  const input = {
    format: 'matroska' as const,
    durationSeconds: 5,
    reader: {
      size: 5000,
      async open() {
        const body = new Readable({
          read() {
            started.resolve();
          },
          destroy(error, callback) {
            stopping.resolve();
            void finish.promise.then(() => {
              cleaned = true;
              callback(error);
            });
          },
        });
        return body;
      },
    },
  };
  return { input, started, stopping, finish, cleaned: () => cleaned };
}

test(
  'cancel waits for cooperative asynchronous provider cleanup before releasing its slot',
  {
    timeout: 5000,
    skip: !ffmpeg,
  },
  async () => {
    const root = await newTemp();
    const worker = new HlsWorker({ ffmpegPath: ffmpeg!, tempRoot: root });
    const reader = pendingReader();
    try {
      const controller = new AbortController();
      const plan = negotiate('mpegts');
      const job = worker.start(reader.input, plan, controller.signal);
      await reader.started.promise;
      controller.abort();
      await reader.stopping.promise;
      assert.equal(reader.cleaned(), false);
      assert.throws(() => worker.start(reader.input, plan), expects('busy'));
      reader.finish.resolve();
      await assert.rejects(job.done, expects('cancelled'));
      assert.equal(reader.cleaned(), true);
      await job.release();
      assert.deepEqual(await readdir(root), []);
    } finally {
      reader.finish.resolve();
      await worker.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  'a delayed provider cleanup reports a timeout and keeps the slot until cleanup really finishes',
  {
    timeout: 5000,
    skip: !ffmpeg,
  },
  async () => {
    const root = await newTemp();
    const worker = new HlsWorker({ ffmpegPath: ffmpeg!, tempRoot: root });
    const reader = pendingReader();
    try {
      const controller = new AbortController();
      const plan = negotiate('fmp4');
      const job = worker.start(reader.input, plan, controller.signal);
      await reader.started.promise;
      controller.abort();
      await reader.stopping.promise;
      await assert.rejects(job.done, expects('input-cleanup-timeout'));
      await assert.rejects(job.release(), expects('input-cleanup-timeout'));
      assert.throws(() => worker.start(reader.input, plan), expects('busy'));
      assert.equal(reader.cleaned(), false);
      assert.deepEqual(await readdir(root), []);
      reader.finish.resolve();
      for (let i = 0; i < 20 && !reader.cleaned(); i++) await delay(5);
      assert.equal(reader.cleaned(), true);
      await job.release();
      const resumed = worker.start(reader.input, plan);
      await resumed.release();
    } finally {
      reader.finish.resolve();
      await worker.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  'rapid final native PUT is fully written and the last 720p segment decodes both tracks',
  { timeout: 30_000, skip: !ffmpeg },
  async () => {
    const root = await newTemp();
    const workspace = join(root, 'staging');
    await mkdir(workspace);
    const worker = new HlsWorker({ ffmpegPath: ffmpeg!, tempRoot: workspace });
    try {
      const path = join(root, 'source.mkv');
      run(ffmpeg!, [
        '-v',
        'error',
        '-nostdin',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=1280x720:rate=24',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000',
        '-t',
        '6',
        '-threads:v',
        '1',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-g',
        '48',
        '-keyint_min',
        '48',
        '-sc_threshold',
        '0',
        '-c:a',
        'ac3',
        '-ac',
        '2',
        path,
      ]);
      const input = { ...(await localInput(path)), durationSeconds: 6 };
      const plan = negotiate('mpegts', 'h264', 'ac3');
      assert.equal(plan.mode, 'audio-only');
      for (let i = 0; i < 5; i++) {
        const artifact = await worker.package(input, plan);
        const final = await text(artifact);
        assert.match(final, /#EXT-X-ENDLIST/);
        const names = final
          .split('\n')
          .filter((line) => /^segment-\d{6}\.ts$/.test(line));
        assert.equal(names.length, 3);
        const tail = await artifact.open(names.at(-1)!);
        assert.ok(tail && tail.size > 64 * 1024);
        const segment = join(root, `tail-${i}.ts`);
        await pipeline(tail.stream, createWriteStream(segment));
        // Check decoded output rather than only a successful FFmpeg process.
        const checksums = run(ffmpeg!, [
          '-nostdin',
          '-xerror',
          '-v',
          'error',
          '-i',
          segment,
          '-map',
          '0:v:0',
          '-map',
          '0:a:0',
          '-f',
          'framecrc',
          '-',
        ]);
        assert.match(checksums, /^0,/m);
        assert.match(checksums, /^1,/m);
        await artifact.release();
        assert.deepEqual(await readdir(workspace), []);
      }
    } finally {
      await worker.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  'concurrent managed TS remux completes the final upload with a decodable tail',
  { timeout: 45_000, skip: !ffmpeg || !ffprobe },
  async () => {
    const root = await newTemp();
    const stage = join(root, 'staging');
    await mkdir(stage);
    const path = join(root, 'source.ts');
    const jobs = Array.from(
      { length: 4 },
      () => new HlsWorker({ ffmpegPath: ffmpeg!, tempRoot: stage })
    );
    const processFile = promisify(execFile);
    try {
      run(ffmpeg!, [
        '-v',
        'error',
        '-nostdin',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=s=320x180:r=24',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000',
        '-map',
        '0:v',
        '-map',
        '1:a',
        '-t',
        '16',
        '-c:v',
        'libx264',
        '-threads:v',
        '1',
        '-preset',
        'fast',
        '-g',
        '24',
        '-profile:v',
        'high',
        '-level:v',
        '3.1',
        '-pix_fmt',
        'yuv420p',
        '-color_primaries',
        'bt709',
        '-colorspace',
        'bt709',
        '-color_trc',
        'bt709',
        '-c:a',
        'aac',
        '-ac',
        '2',
        '-f',
        'mpegts',
        path,
      ]);
      const durationSeconds = Number(
        run(ffprobe!, [
          '-v',
          'error',
          '-show_entries',
          'format=duration',
          '-of',
          'default=noprint_wrappers=1:nokey=1',
          path,
        ])
      );
      const input = {
        ...(await localInput(path)),
        format: 'mpegts' as const,
        durationSeconds,
      };
      const plan = negotiate('mpegts');
      for (let cohort = 0; cohort < 3; cohort++) {
        const results = await Promise.allSettled(
          jobs.map(async (worker, index) => {
            const owner = new AbortController();
            const job = worker.start(input, plan, owner.signal, {
              expiresAt: performance.now() + 20_000,
            });
            try {
              const artifact = await job.ready;
              assert.match(await text(artifact), /#EXTINF:/);
              await job.done;
              assert.equal(job.lease?.ended.aborted, false);
              const complete = await text(artifact);
              assert.match(complete, /#EXT-X-ENDLIST$/m);
              const segments = complete
                .split('\n')
                .filter((line) => /^segment-\d{6}\.ts$/.test(line));
              assert.equal(segments.length, 8);
              const tail = await artifact.open(segments.at(-1)!);
              assert(tail && tail.size > 0);
              const file = join(root, `tail-${cohort}-${index}.ts`);
              await pipeline(tail.stream, createWriteStream(file));
              const { stdout: frames } = await processFile(
                ffmpeg!,
                [
                  '-nostdin',
                  '-xerror',
                  '-v',
                  'error',
                  '-i',
                  file,
                  '-map',
                  '0:v:0',
                  '-map',
                  '0:a:0',
                  '-f',
                  'framecrc',
                  '-',
                ],
                { timeout: 5000 }
              );
              assert.equal(
                frames.split('\n').filter((line) => /^0,/.test(line)).length,
                48
              );
              assert.match(frames, /^1,/m);
            } finally {
              await job.release();
            }
          })
        );
        for (const result of results)
          if (result.status === 'rejected') throw result.reason;
        assert.deepEqual(await readdir(stage), []);
      }
    } finally {
      await Promise.all(jobs.map((worker) => worker.close()));
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  'a closed upload with only part of its declared body never publishes',
  { timeout: 5000 },
  async () => {
    const root = await newTemp();
    const executable = join(root, 'interrupted-owned-fixture');
    await writeFile(
      executable,
      `#!${process.execPath}
const { request } = require('node:http');
const segment = new URL('segment-000000.ts', process.argv.at(-1));
const upload = request(segment, {
  method: 'PUT',
  headers: { 'Content-Length': 8192 },
});
upload.on('error', () => {});
upload.write(Buffer.alloc(1024), () => {
  // Deliver a known prefix over the local connection, but no request end.
  setTimeout(() => upload.destroy(), 100);
});
`,
      { mode: 0o700 }
    );
    const staging = join(root, 'staging');
    await mkdir(staging);
    const worker = new HlsWorker({ ffmpegPath: executable, tempRoot: staging });
    try {
      const reader = {
        size: 1,
        async open() {
          return Readable.from([Buffer.alloc(1)]);
        },
      };
      const job = worker.start(
        { reader, format: 'matroska', durationSeconds: 1 },
        negotiate('mpegts')
      );
      await assert.rejects(job.ready, expects('output-invalid'));
      await assert.rejects(job.done, expects('output-invalid'));
      assert.deepEqual(await readdir(staging), []);
    } finally {
      await worker.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  'selected SubRip is extracted in the same remux, with exact audio/video and bounded private artifact lifetime',
  { timeout: 30_000, skip: !ffmpeg || !ffprobe },
  async () => {
    const root = await newTemp();
    const staging = join(root, 'staging');
    await mkdir(staging);
    const worker = new HlsWorker({ ffmpegPath: ffmpeg!, tempRoot: staging });
    try {
      const plain = join(root, 'plain.mkv');
      makeFixture(plain, 'libx264', 'aac');
      const first = join(root, 'first.srt'),
        second = join(root, 'second.srt');
      await writeFile(
        first,
        '1\n00:00:00,500 --> 00:00:01,500\nAlternate only\n'
      );
      await writeFile(
        second,
        '1\n00:00:00,700 --> 00:00:01,900\nOlá, mundo!\n\n2\n00:00:03,000 --> 00:00:04,000\nSelected late cue\n'
      );
      const path = join(root, 'source.mkv');
      run(ffmpeg!, [
        '-nostdin',
        '-v',
        'error',
        '-xerror',
        '-i',
        plain,
        '-i',
        first,
        '-i',
        second,
        '-map',
        '0:v:0',
        '-map',
        '0:a:0',
        '-map',
        '1:0',
        '-map',
        '2:0',
        '-c',
        'copy',
        '-disposition:s:0',
        '0',
        '-disposition:s:1',
        'forced',
        path,
      ]);
      const input = await localInput(path);
      const { ExactSourceProber } = await import('./exact-source-probe.js');
      const observation = await new ExactSourceProber({
        ffprobePath: ffprobe!,
      }).probe(input.reader);
      const selected = observation.tracks.find(
        (t) => t.type === 'subtitle' && t.forced === true
      );
      assert(selected && selected.index === 3 && selected.codec === 'subrip');
      const plan = negotiate('mpegts');
      assert.equal(plan.mode, 'remux');
      for (const track of [
        { ...selected, index: 0 },
        { ...selected, index: 1 },
        { ...selected, index: -1 },
        { ...selected, codec: 'ass' },
        { ...selected, type: 'audio' },
      ])
        assert.throws(
          () => worker.start({ ...input, subtitleSource: track }, plan),
          expects('unsupported-plan')
        );
      assert.throws(
        () =>
          worker.start(
            { ...input, format: 'mov', subtitleSource: selected },
            plan
          ),
        expects('unsupported-plan')
      );
      assert.throws(
        () =>
          worker.start(
            { ...input, subtitleSource: selected },
            negotiate('fmp4')
          ),
        expects('unsupported-plan')
      );
      const baseline = await worker.package(
        { ...input, durationSeconds: observation.durationSeconds },
        plan
      );
      assert.equal(await baseline.open('subtitle.vtt'), undefined);
      const baselineManifest = await text(baseline);
      const baselineSegments: Buffer[] = [];
      for (const name of baselineManifest
        .split('\n')
        .filter((x) => /^segment-\d{6}\.ts$/.test(x))) {
        const file = await baseline.open(name);
        assert(file);
        baselineSegments.push(Buffer.concat(await file.stream.toArray()));
      }
      await baseline.release();
      const job = worker.start(
        {
          ...input,
          durationSeconds: observation.durationSeconds,
          subtitleSource: selected,
        },
        plan
      );
      const artifact = await job.ready;
      await job.done;
      assert.equal(await text(artifact), baselineManifest);
      const names = baselineManifest
        .split('\n')
        .filter((x) => /^segment-\d{6}\.ts$/.test(x));
      assert(names.length > 1);
      for (const [i, name] of names.entries()) {
        const file = await artifact.open(name);
        assert(file);
        assert.deepEqual(
          Buffer.concat(await file.stream.toArray()),
          baselineSegments[i]
        );
      }
      const sub = await artifact.open('subtitle.vtt');
      assert(sub);
      assert.equal(sub.contentType, 'text/vtt; charset=utf-8');
      const body = Buffer.concat(await sub.stream.toArray()).toString('utf8');
      assert.match(body, /^WEBVTT\r?\n/);
      assert.match(body, /Olá, mundo!/);
      assert.match(body, /Selected late cue/);
      assert.doesNotMatch(body, /Alternate only/);
      const cueTimes = [
        ...body.matchAll(/(\d\d):(\d\d)\.(\d{3}) --> (\d\d):(\d\d)\.(\d{3})/g),
      ].map((m) => [
        Number(m[1]) * 60000 + Number(m[2]) * 1000 + Number(m[3]),
        Number(m[4]) * 60000 + Number(m[5]) * 1000 + Number(m[6]),
      ]);
      assert.equal(cueTimes.length, 2);
      // Compare relative cue spacing and durations; HLS-to-browser origin is a separate contract.
      assert.equal(cueTimes[1][0] - cueTimes[0][0], 2300);
      assert.equal(cueTimes[0][1] - cueTimes[0][0], 1200);
      assert.equal(cueTimes[1][1] - cueTimes[1][0], 1000);
      await artifact.release();
      assert.equal(await artifact.open('subtitle.vtt'), undefined);
      assert.deepEqual(await readdir(staging), []);
    } finally {
      await worker.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  'subtitle capture rejects an oversized stream, reaps the process and does not expose a partial artifact',
  { timeout: 10_000, skip: !ffmpeg },
  async () => {
    const root = await newTemp();
    const staging = join(root, 'staging');
    await mkdir(staging);
    const fake = join(root, 'oversized-encoder');
    // A controlled fault injector for the stdout boundary, not media evidence.
    await writeFile(
      fake,
      '#!/bin/sh\nprintf "WEBVTT\\n\\n"\n/usr/bin/head -c 1048577 /dev/zero\n',
      { mode: 0o700 }
    );
    const worker = new HlsWorker({ ffmpegPath: fake, tempRoot: staging });
    const input: HlsInput = {
      format: 'matroska',
      durationSeconds: 1,
      reader: {
        size: 16,
        async open() {
          return Readable.from([Buffer.alloc(16)]);
        },
      },
      subtitleSource: { type: 'subtitle', index: 2, codec: 'subrip' },
    };
    try {
      const plan = negotiate('mpegts');
      const low = new HlsWorker({
        ffmpegPath: fake,
        tempRoot: staging,
        maxOutputBytes: 1024 * 1024,
      });
      try {
        assert.throws(() => low.start(input, plan), expects('output-limit'));
      } finally {
        await low.close();
      }
      const job = worker.start(input, plan);
      await assert.rejects(job.ready, expects('output-limit'));
      await assert.rejects(job.done, expects('output-limit'));
      assert.deepEqual(await readdir(staging), []);
    } finally {
      await worker.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  'two concurrent 720p conversion jobs enforce capacity and leave no artifacts',
  { timeout: 90_000, skip: !ffmpeg || !ffprobe },
  async (t) => {
    const root = await newTemp();
    const staging = join(root, 'staging');
    await mkdir(staging);
    const worker = new HlsWorker({
      ffmpegPath: ffmpeg!,
      tempRoot: staging,
      maxConcurrent: 2,
      maxArtifacts: 2,
    });
    try {
      const durationSeconds = 12;
      const fps = 24;
      const inputs = [];
      for (const [audio, frequency] of [
        ['aac', 440],
        ['ac3', 660],
      ] as const) {
        const path = join(root, audio + '.ts');
        run(ffmpeg!, [
          '-v',
          'error',
          '-nostdin',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=1280x720:rate=24',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=' + frequency + ':sample_rate=48000',
          '-t',
          String(durationSeconds),
          '-c:v',
          'mpeg2video',
          '-threads:v',
          '1',
          '-g',
          String(fps),
          '-bsf:v',
          'mpeg2_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1',
          '-c:a',
          audio,
          '-f',
          'mpegts',
          path,
        ]);
        const [video, sound] = inspectedMedia(path);
        assert.equal(video.width, 1280);
        assert.equal(video.height, 720);
        assert.equal(video.codec_name, 'mpeg2video');
        assert.equal(video.profile, 'Main');
        assert.equal(video.field_order, 'progressive');
        assert.equal(video.pix_fmt, 'yuv420p');
        assert.equal(video.color_range, 'tv');
        assert.equal(video.color_primaries, 'bt709');
        assert.equal(video.color_transfer, 'bt709');
        assert.equal(video.color_space, 'bt709');
        assert.equal(video.sample_aspect_ratio, '1:1');
        assert.equal(video.display_aspect_ratio, '16:9');
        assert.equal(video.r_frame_rate, '24/1');
        assert.equal(video.avg_frame_rate, '24/1');
        assert.equal(video.nb_read_frames, String(durationSeconds * fps));
        assert.equal(sound.codec_name, audio);
        const input: HlsInput = {
          ...(await localInput(path)),
          format: 'mpegts',
          durationSeconds,
          videoEncodeSource: {
            ...observedVideo,
            width: 1280,
            height: 720,
            frameRate: { numerator: fps, denominator: 1 },
            averageFrameRate: { numerator: fps, denominator: 1 },
            displayAspectRatio: { numerator: 16, denominator: 9 },
          },
        };
        const plan = negotiate('mpegts', 'mpeg2video', audio);
        assert.equal(plan.mode, audio === 'aac' ? 'video-only' : 'full');
        inputs.push({ input, plan });
      }
      const started = performance.now();
      const jobs = inputs.map(({ input, plan }) => worker.start(input, plan));
      assert.throws(
        () => worker.start(inputs[0].input, inputs[0].plan),
        expects('busy')
      );
      const first = await Promise.all(
        jobs.map(async (job) => {
          const artifact = await job.ready;
          assert.match(await text(artifact), /#EXTINF:/);
          return Math.round(performance.now() - started);
        })
      );
      await Promise.all(jobs.map((job) => job.done));
      const elapsed = Math.round(performance.now() - started);
      assert.throws(
        () => worker.start(inputs[0].input, inputs[0].plan),
        expects('busy')
      );
      let bytes = 0;
      for (const [index, job] of jobs.entries()) {
        const artifact = await job.ready;
        const manifest = await text(artifact);
        assert.match(manifest, /#EXT-X-ENDLIST/);
        const destination = join(root, 'decoded-' + index);
        await mkdir(destination);
        for (const name of [
          'index.m3u8',
          ...manifest
            .split('\n')
            .filter((line) => /^segment-\d{6}\.ts$/.test(line)),
        ]) {
          const entry = await artifact.open(name);
          assert(entry && entry.size > 0);
          bytes += entry.size;
          await pipeline(
            entry.stream,
            createWriteStream(join(destination, name))
          );
        }
        const output = join(destination, 'index.m3u8');
        const [video, audio] = inspectedMedia(output);
        assert.equal(video.codec_name, 'h264');
        assert.equal(video.width, 1280);
        assert.equal(video.height, 720);
        assert.equal(video.nb_read_frames, String(durationSeconds * fps));
        assert.equal(audio.codec_name, 'aac');
        assert(Number(audio.nb_read_frames) > 0);
        run(ffmpeg!, [
          '-nostdin',
          '-v',
          'error',
          '-xerror',
          '-i',
          output,
          '-map',
          '0:v:0',
          '-map',
          '0:a:0',
          '-f',
          'null',
          '-',
        ]);
      }
      await Promise.all(jobs.map((job) => job.release()));
      assert.deepEqual(await readdir(staging), []);
      const replacement = worker.start(inputs[0].input, inputs[0].plan);
      await replacement.ready;
      await replacement.release();
      assert.deepEqual(await readdir(staging), []);
      t.diagnostic(
        JSON.stringify({
          firstReadyMs: first,
          completionMs: elapsed,
          outputBytes: bytes,
          durationSeconds,
          fps,
        })
      );
    } finally {
      await worker.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);
