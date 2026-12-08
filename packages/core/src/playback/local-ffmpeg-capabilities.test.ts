import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';
import { ExactSourceProber } from './exact-source-probe.js';
import {
  HlsWorker,
  HlsWorkerError,
  isHlsVideoEncodeSource,
} from './hls-worker.js';
import {
  discoverLocalFfmpegCapabilities,
  localFfmpegOutputs,
  LocalFfmpegDiscoveryError,
  type LocalFfmpegCapabilities,
} from './local-ffmpeg-capabilities.js';
import { planPlayback } from './plan.js';

const fixtureFormats = [
  'Formats:',
  ' D   mov,mp4,m4a,3gp,3g2,mj2 MOV / MP4',
  ' D   matroska,webm Matroska',
  ' DE  mpegts MPEG Transport Stream',
  '  E  hls Apple HTTP Live Streaming',
  '  E  mp4 MP4',
].join('\n');
const fixtureProtocols =
  'Supported file protocols:\nInput:\n  file\n  http\n  tcp\nOutput:\n  file\n  http\n  tcp\n';
const fixtureOptions = [
  'Muxer hls [Apple HTTP Live Streaming]:',
  ...[
    'hls_segment_type',
    'hls_playlist_type',
    'hls_segment_filename',
    'hls_time',
    'method',
    'http_persistent',
    'hls_fmp4_init_filename',
  ].map((name) => `  -${name} <int> E.......... option`),
  '     event           1            E.......... EVENT playlist',
  '     mpegts          0            E.......... MPEG-TS segments',
  '     fmp4            1            E.......... Fragmented MP4 segments',
].join('\n');

const wants = {
  direct: [],
  hls: [{ container: 'mpegts' as const, video: ['h264'], audio: ['aac'] }],
};
const observed = (video: string, audio: string) => ({
  container: 'mkv',
  video: { index: 0, codec: video },
  audio: { index: 1, codec: audio },
});
const exits = (code: LocalFfmpegDiscoveryError['code']) => (error: unknown) =>
  error instanceof LocalFfmpegDiscoveryError && error.code === code;
const sandbox = () => mkdtemp(join(tmpdir(), 'venaryo-capabilities-test-'));

async function executable(dir: string, contents: string) {
  const path = join(dir, 'operator-fixture');
  await writeFile(path, `#!${process.execPath}\n${contents}\n`, {
    mode: 0o700,
  });
  return path;
}

async function nativeFixture(
  dir: string,
  changes: Record<string, string> = {}
) {
  return executable(
    dir,
    `
    const options = ${JSON.stringify({
      '-formats': fixtureFormats,
      '-protocols': fixtureProtocols,
      '-encoders': ' V..... h264_nvenc NVIDIA wrapper\n A....D aac AAC encoder',
      '-decoders':
        ' V..... hevc_qsv Hardware wrapper\n V..... libdav1d AV1 software decoder\n A....D ac3_fixed AC3',
      '-bsfs': 'Bitstream filters:\nh264_mp4toannexb\naac_adtstoasc',
      '-h': fixtureOptions,
      ...changes,
    })};
    const key=process.argv[4];
    if (!(key in options)) process.exit(12);
    process.stdout.write(options[key]);
  `
  );
}

test('maps only discovered software codecs despite hardware listings', async () => {
  const root = await sandbox();
  try {
    const ffmpegPath = await nativeFixture(root);
    const info = await discoverLocalFfmpegCapabilities({ ffmpegPath });
    assert.deepEqual(info.inputFormats, ['mov', 'matroska', 'mpegts']);
    assert.deepEqual(info.hlsContainers, ['mpegts', 'fmp4']);
    assert.deepEqual(info.softwareEncoders, { audio: 'aac' });
    assert.deepEqual(info.softwareDecoderCodecs, {
      video: ['av1'],
      audio: ['ac3'],
    });
    const outputs = localFfmpegOutputs(info, {
      format: 'matroska',
      videoCodec: 'h264',
      audioCodec: 'ac3',
    });
    assert.equal(
      planPlayback(observed('h264', 'ac3'), wants, outputs).mode,
      'audio-only'
    );
    const unsupported = localFfmpegOutputs(info, {
      format: 'matroska',
      videoCodec: 'hevc',
      audioCodec: 'aac',
    });
    assert.equal(
      planPlayback(observed('hevc', 'aac'), wants, unsupported).mode,
      'inconclusive'
    );
    assert.ok(
      Object.isFrozen(info) && Object.isFrozen(info.softwareDecoderCodecs.video)
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('accepts FFmpeg 6.1 two-column formats without granting decode-only or device rows as muxers', async () => {
  const legacyFormats = [
    'File formats:',
    ' D. = Demuxing supported',
    ' .E = Muxing supported',
    ' --',
    '  E hls Apple HTTP Live Streaming',
    '  E matroska Matroska',
    ' D  matroska,webm Matroska / WebM',
    ' D  mov,mp4,m4a,3gp,3g2,mj2 QuickTime / MOV',
    '  E mp4 MP4',
    ' DE mpegts MPEG-TS',
  ].join('\n');
  const root = await sandbox();
  try {
    const older = await nativeFixture(root, { '-formats': legacyFormats });
    const info = await discoverLocalFfmpegCapabilities({ ffmpegPath: older });
    assert.deepEqual(info.inputFormats, ['mov', 'matroska', 'mpegts']);
    assert.deepEqual(info.hlsContainers, ['mpegts', 'fmp4']);
    assert.equal(
      planPlayback(
        observed('h264', 'aac'),
        wants,
        localFfmpegOutputs(info, {
          format: 'matroska',
          videoCodec: 'h264',
          audioCodec: 'aac',
        })
      ).mode,
      'remux'
    );

    const demuxOnly = await nativeFixture(root, {
      '-formats': legacyFormats.replace('  E mp4 MP4', ' D  mp4 MP4'),
    });
    assert.deepEqual(
      (await discoverLocalFfmpegCapabilities({ ffmpegPath: demuxOnly }))
        .hlsContainers,
      ['mpegts']
    );
    const deviceOnly = await nativeFixture(root, {
      '-formats': fixtureFormats.replace('  E  hls', '  Ed hls'),
    });
    assert.deepEqual(
      (await discoverLocalFfmpegCapabilities({ ffmpegPath: deviceOnly }))
        .hlsContainers,
      []
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('requires both HTTP directions, advertised HLS options, concrete muxers and necessary bitstream filters', async () => {
  const root = await sandbox();
  try {
    let ffmpegPath = await nativeFixture(root, {
      '-formats': fixtureFormats.replace('  E  mp4 MP4', ''),
    });
    const ts = await discoverLocalFfmpegCapabilities({ ffmpegPath });
    assert.deepEqual(ts.hlsContainers, ['mpegts']);
    for (const changes of [
      {
        '-protocols': fixtureProtocols.replace(
          'Output:\n  file\n  http',
          'Output:\n  file'
        ),
      },
      { '-h': 'Unknown format' },
    ] as Record<string, string>[]) {
      ffmpegPath = await nativeFixture(root, changes);
      const info = await discoverLocalFfmpegCapabilities({ ffmpegPath });
      assert.deepEqual(info.hlsContainers, []);
      assert.deepEqual(
        localFfmpegOutputs(info, {
          format: 'mov',
          videoCodec: 'h264',
          audioCodec: 'aac',
        }),
        {}
      );
    }
    ffmpegPath = await nativeFixture(root, { '-bsfs': 'Bitstream filters:' });
    const noFilters = await discoverLocalFfmpegCapabilities({ ffmpegPath });
    assert.deepEqual(
      localFfmpegOutputs(noFilters, {
        format: 'mov',
        videoCodec: 'h264',
        audioCodec: 'aac',
      }).mpegts?.videoCopy,
      []
    );
    assert.deepEqual(
      localFfmpegOutputs(noFilters, {
        format: 'mpegts',
        videoCodec: 'h264',
        audioCodec: 'aac',
      }).fmp4?.audioCopy,
      []
    );
    assert.deepEqual(
      localFfmpegOutputs(noFilters, {
        format: 'mpegts',
        videoCodec: 'h264',
        audioCodec: 'aac',
      }).mpegts?.videoCopy,
      ['h264']
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a complete copy-only native build preserves compatible tracks without an encoder or decoder', () => {
  const info: LocalFfmpegCapabilities = {
    inputFormats: ['matroska'],
    hlsContainers: ['mpegts'],
    softwareEncoders: {},
    softwareDecoderCodecs: { video: [], audio: [] },
    bitstreamFilters: { h264Mp4ToAnnexB: true, aacAdtsToAsc: false },
  };
  const outputs = localFfmpegOutputs(info, {
    format: 'matroska',
    videoCodec: 'h264',
    audioCodec: 'aac',
  });
  assert.equal(
    planPlayback(observed('h264', 'aac'), wants, outputs).mode,
    'remux'
  );
  assert.deepEqual(
    localFfmpegOutputs(info, {
      format: 'mov',
      videoCodec: 'h264',
      audioCodec: 'aac',
    }),
    {}
  );
  assert.deepEqual(
    localFfmpegOutputs(info, { format: 'matroska', videoCodec: 'h264' }),
    {}
  );
});

test(
  'fails closed with sanitized errors, cumulative timeout, cancellation and output bound',
  { timeout: 8000 },
  async () => {
    const root = await sandbox();
    try {
      await assert.rejects(
        discoverLocalFfmpegCapabilities({ ffmpegPath: 'ffmpeg' }),
        exits('invalid-options')
      );
      await assert.rejects(
        discoverLocalFfmpegCapabilities({ ffmpegPath: join(root, 'missing') }),
        exits('backend-unavailable')
      );
      const noisy = await executable(
        root,
        "process.stderr.write('x'.repeat(300*1024));"
      );
      await assert.rejects(
        discoverLocalFfmpegCapabilities({ ffmpegPath: noisy }),
        exits('output-limit')
      );
      const invalid = await executable(
        root,
        "process.stderr.write('unexpected private path'); process.exitCode=1;"
      );
      await assert.rejects(
        discoverLocalFfmpegCapabilities({ ffmpegPath: invalid }),
        exits('backend-failed')
      );
      const slow = await executable(
        root,
        "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"
      );
      await assert.rejects(
        discoverLocalFfmpegCapabilities({ ffmpegPath: slow, timeoutMs: 150 }),
        exits('timeout')
      );
      const abort = new AbortController();
      const running = discoverLocalFfmpegCapabilities({
        ffmpegPath: slow,
        signal: abort.signal,
      });
      const timer = setTimeout(
        () => abort.abort(new Error('private fixture reason')),
        100
      );
      await assert
        .rejects(running, exits('cancelled'))
        .finally(() => clearTimeout(timer));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

const ffmpeg = '/usr/bin/ffmpeg';
const ffprobe = '/usr/bin/ffprobe';
const nativeAvailable = [ffmpeg, ffprobe].every(
  (path) =>
    spawnSync(path, ['-version'], { timeout: 3000, stdio: 'ignore' }).status ===
    0
);
const native = (path: string, args: string[]) =>
  execFileSync(path, args, {
    timeout: 15_000,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });

test('legacy software decoder discovery is advisory, not admission to video encoding', async () => {
  const root = await sandbox();
  let worker: HlsWorker | undefined;
  try {
    const ffmpegPath = await nativeFixture(root, {
      '-encoders': [
        ' V..... libx264 H.264 software encoder',
        ' A....D aac AAC encoder',
      ].join(String.fromCharCode(10)),
      '-decoders': [
        ' V..... ffv1 FFV1 software decoder',
        ' A....D flac FLAC software decoder',
      ].join(String.fromCharCode(10)),
    });
    const info = await discoverLocalFfmpegCapabilities({ ffmpegPath });
    assert.deepEqual(info.softwareDecoderCodecs, {
      video: ['ffv1'],
      audio: ['flac'],
    });
    worker = new HlsWorker({ ffmpegPath, tempRoot: root });
    for (const [audio, mode] of [
      ['aac', 'video-only'],
      ['flac', 'full'],
    ] as const) {
      const plan = planPlayback(
        observed('ffv1', audio),
        wants,
        localFfmpegOutputs(info, {
          format: 'matroska',
          videoCodec: 'ffv1',
          audioCodec: audio,
        })
      );
      assert.equal(plan.mode, mode);
      assert.throws(
        () =>
          worker!.start(
            {
              format: 'matroska',
              durationSeconds: 1,
              reader: {
                size: 4096,
                async open() {
                  assert.fail('Unapproved input must not be read');
                },
              },
            },
            plan
          ),
        (error: unknown) =>
          error instanceof HlsWorkerError && error.code === 'unsupported-plan'
      );
    }
  } finally {
    await worker?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test(
  'discovered native FFmpeg projects planner modes that really package and decode owned media',
  {
    timeout: 30_000,
    skip: !nativeAvailable,
  },
  async () => {
    const root = await sandbox();
    const staging = join(root, 'staging');
    await mkdir(staging);
    const worker = new HlsWorker({ ffmpegPath: ffmpeg, tempRoot: staging });
    const prober = new ExactSourceProber({ ffprobePath: ffprobe });
    try {
      const info = await discoverLocalFfmpegCapabilities({
        ffmpegPath: ffmpeg,
      });
      for (const [suffix, videoEncoder, audioEncoder, mode] of [
        ['mkv', 'libx264', 'aac', 'remux'],
        ['mkv', 'libx264', 'flac', 'audio-only'],
        ['ts', 'mpeg2video', 'aac', 'video-only'],
        ['ts', 'mpeg2video', 'ac3', 'full'],
        ['mkv', 'libx265', 'aac', 'video-only'],
        ['mp4', 'libx265', 'ac3', 'full'],
        ['mp4', 'libx265', 'aac', 'video-only'],
        ['mkv', 'libx265', 'ac3', 'full'],
        ['mkv', 'libx265', 'eac3', 'full'],
        ['mp4', 'libx265', 'eac3', 'full'],
      ] as const) {
        const fixture = `${videoEncoder}-${audioEncoder}-${mode}-${suffix}`;
        const input = join(root, `${fixture}.${suffix}`);
        native(ffmpeg, [
          '-nostdin',
          '-v',
          'error',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=160x96:rate=12',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=440:sample_rate=48000',
          '-t',
          '4',
          '-c:v',
          videoEncoder,
          '-g',
          '12',
          '-threads:v',
          '1',
          ...(videoEncoder === 'libx265'
            ? [
                '-preset',
                'ultrafast',
                '-x265-params',
                'pools=none:frame-threads=1:log-level=error:keyint=12:min-keyint=12:scenecut=0',
                '-pix_fmt',
                'yuv420p',
                '-vf',
                'setsar=1,setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709',
              ]
            : []),
          ...(suffix === 'ts'
            ? [
                '-bsf:v',
                'mpeg2_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1',
                '-f',
                'mpegts',
              ]
            : []),
          '-c:a',
          audioEncoder,
          input,
        ]);
        const reader = {
          size: (await stat(input)).size,
          async open(start: number, end: number, signal: AbortSignal) {
            return createReadStream(input, { start, end: end - 1, signal });
          },
        };
        const media = await prober.probe(reader);
        const video = media.tracks.find((t) => t.type === 'video');
        const audio = media.tracks.find((t) => t.type === 'audio');
        assert.ok(video && audio);
        const permitted = localFfmpegOutputs(info, {
          format: media.format,
          videoCodec: video.codec,
          audioCodec: audio.codec,
        });
        const plan = planPlayback(
          { container: media.container, video, audio },
          wants,
          permitted
        );
        assert.equal(plan.mode, mode);
        assert.equal(plan.container, 'mpegts');
        if (plan.video.action === 'encode') {
          assert.equal(
            media.format,
            suffix === 'ts' ? 'mpegts' : suffix === 'mkv' ? 'matroska' : 'mov'
          );
          assert.equal(
            video.codec,
            videoEncoder === 'libx265' ? 'hevc' : 'mpeg2video'
          );
          assert.equal(video.profile, 'Main');
          assert(isHlsVideoEncodeSource(video, media.format, plan.video.index));
        }
        const hls = await worker.package(
          {
            reader,
            format: media.format,
            durationSeconds: media.durationSeconds,
            ...(plan.video.action === 'encode'
              ? { videoEncodeSource: video }
              : {}),
          },
          plan
        );
        const out = join(root, fixture);
        await mkdir(out);
        const manifest = await hls.open('index.m3u8');
        assert(manifest);
        const list = Buffer.concat(await manifest.stream.toArray()).toString();
        assert.match(list, /#EXT-X-ENDLIST/);
        await writeFile(join(out, 'index.m3u8'), list);
        const segments = list
          .split('\n')
          .filter((line) => /^segment-\d+\.ts$/.test(line));
        assert.equal(segments.length, 2);
        for (const segment of segments) {
          const file = await hls.open(segment);
          assert.ok(file && file.size > 0);
          await pipeline(file.stream, createWriteStream(join(out, segment)));
        }
        const { streams } = JSON.parse(
          native(ffprobe, [
            '-v',
            'error',
            '-count_frames',
            '-show_entries',
            'stream=codec_type,codec_name,profile,level,sample_rate,channels,width,height,pix_fmt,color_primaries,color_transfer,color_space,color_range,nb_read_frames',
            '-of',
            'json',
            join(out, 'index.m3u8'),
          ])
        );
        assert.deepEqual(
          streams.map((item: { codec_name: string }) => item.codec_name),
          ['h264', 'aac']
        );
        assert.equal(streams[1].profile, 'LC');
        assert.equal(streams[1].channels, audio.channels);
        assert.equal(streams[1].sample_rate, '48000');
        if (plan.video.action === 'encode') {
          assert.equal(streams[0].profile, 'Main');
          assert.equal(streams[0].level, 40);
          assert.equal(streams[0].width, video.width);
          assert.equal(streams[0].height, video.height);
          assert.equal(streams[0].pix_fmt, 'yuv420p');
          assert.equal(streams[0].color_primaries, 'bt709');
          assert.equal(streams[0].color_transfer, 'bt709');
          assert.equal(streams[0].color_space, 'bt709');
          assert.equal(streams[0].color_range, 'tv');
          assert.equal(streams[0].nb_read_frames, '48');
          if (videoEncoder === 'libx265') {
            const timestamps = (path: string, track: string): number[] => {
              const { frames } = JSON.parse(
                native(ffprobe, [
                  '-v',
                  'error',
                  '-select_streams',
                  track,
                  '-show_frames',
                  '-show_entries',
                  'frame=best_effort_timestamp_time',
                  '-of',
                  'json',
                  path,
                ])
              );
              return frames.map(
                (frame: { best_effort_timestamp_time: string }) =>
                  Number(frame.best_effort_timestamp_time)
              );
            };
            const playlist = join(out, 'index.m3u8');
            const before = timestamps(input, 'v:0');
            const after = timestamps(playlist, 'v:0');
            const beforeAudio = timestamps(input, 'a:0');
            const afterAudio = timestamps(playlist, 'a:0');
            assert.equal(before.length, 48);
            assert.equal(after.length, 48);
            assert(beforeAudio.length > 0 && afterAudio.length > 0);
            for (let i = 0; i < before.length; i++)
              assert(
                Math.abs(before[i] - before[0] - (after[i] - after[0])) < 0.003,
                `${fixture}: frame ${i}`
              );
            assert(
              Math.abs(
                before[0] - beforeAudio[0] - (after[0] - afterAudio[0])
              ) < 0.08,
              `${fixture}: A/V start`
            );
            assert(
              Math.abs(
                before.at(-1)! -
                  beforeAudio.at(-1)! -
                  (after.at(-1)! - afterAudio.at(-1)!)
              ) < 0.08,
              `${fixture}: A/V end`
            );
          }
        }
        native(ffmpeg, [
          '-nostdin',
          '-xerror',
          '-v',
          'error',
          '-i',
          join(out, 'index.m3u8'),
          '-map',
          '0:v:0',
          '-map',
          '0:a:0',
          '-f',
          'null',
          '-',
        ]);
        await hls.release();
      }
    } finally {
      await worker.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);
