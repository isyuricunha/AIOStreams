import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import {
  ExactSourceProbeError,
  ExactSourceProber,
} from './exact-source-probe.js';

import { HttpSourceError } from './http-source.js';

const ffprobe = '/usr/bin/ffprobe';
const ffmpeg = '/usr/bin/ffmpeg';
const available = [ffprobe, ffmpeg].every(
  (path) =>
    spawnSync(path, ['-version'], { timeout: 2000, stdio: 'ignore' }).status ===
    0
);

const expectCode = (code: ExactSourceProbeError['code']) => (error: unknown) =>
  error instanceof ExactSourceProbeError && error.code === code;

const sandbox = () => mkdtemp(join(tmpdir(), 'venaryo-exact-probe-test-'));

const make = (args: string[]) =>
  execFileSync(ffmpeg, ['-v', 'error', '-nostdin', ...args], {
    timeout: 15_000,
    stdio: ['ignore', 'ignore', 'pipe'],
  });

async function fromFile(path: string) {
  const calls: { start: number; end: number }[] = [];
  const size = (await stat(path)).size;
  return {
    calls,
    size,
    async open(start: number, end: number, signal: AbortSignal) {
      assert(end - start <= 1024 * 1024);
      assert(start >= 0 && end > start && end <= size);
      calls.push({ start, end });
      return createReadStream(path, { start, end: end - 1, signal });
    },
  };
}

test(
  'uses the same protected range reader to measure MP4, Matroska, WebM and TS',
  {
    timeout: 30_000,
    skip: !available,
  },
  async () => {
    const root = await sandbox();
    const probe = new ExactSourceProber({ ffprobePath: ffprobe });
    try {
      const mp4 = join(root, 'first-media');
      // MP4 writes its seek index at the tail. Keep the synthetic source large
      // enough to go beyond one protected request window.
      make([
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=640x360:rate=24',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=880:sample_rate=48000',
        '-map',
        '0:v',
        '-map',
        '1:a',
        '-map',
        '2:a',
        '-t',
        '6',
        '-threads:v',
        '1',
        '-preset',
        'ultrafast',
        '-g',
        '48',
        '-c:v',
        'libx264',
        '-c:a',
        'aac',
        '-disposition:a:0',
        '0',
        '-disposition:a:1',
        'default',
        '-f',
        'mp4',
        mp4,
      ]);
      const first = await fromFile(mp4);
      assert(first.size > 1024 * 1024);
      const info = await probe.probe(first);
      assert.equal(info.container, 'mp4');
      assert.equal(info.format, 'mov');
      assert.ok(info.durationSeconds >= 5.98 && info.durationSeconds <= 6.1);
      assert.equal(info.size, first.size);
      assert.deepEqual(
        info.tracks.map((t) => [t.index, t.type, t.codec]),
        [
          [0, 'video', 'h264'],
          [1, 'audio', 'aac'],
          [2, 'audio', 'aac'],
        ]
      );
      assert.equal(info.tracks[0].width, 640);
      assert.equal(info.tracks[0].attachedPic, false);
      assert.equal(info.tracks[1].default, false);
      assert.equal(info.tracks[2].default, true);
      assert.deepEqual(first.calls[0], { start: 0, end: 4096 });
      assert(first.calls.some((call) => call.start > 0));
      const subtitles = join(root, 'fixture.srt');
      await writeFile(
        subtitles,
        '1\n00:00:00,000 --> 00:00:02,000\nOwned fixture\n'
      );
      const mkv = join(root, 'second-media');
      make([
        '-i',
        mp4,
        '-i',
        subtitles,
        '-map',
        '0:v:0',
        '-map',
        '0:a:1',
        '-map',
        '1:0',
        '-c',
        'copy',
        '-f',
        'matroska',
        mkv,
      ]);
      const second = await probe.probe(await fromFile(mkv));
      assert.equal(second.container, 'mkv');
      assert.equal(second.format, 'matroska');
      assert.deepEqual(
        second.tracks.map((t) => [t.index, t.type, t.codec]),
        [
          [0, 'video', 'h264'],
          [1, 'audio', 'aac'],
          [2, 'subtitle', 'subrip'],
        ]
      );

      const webm = join(root, 'third-media');
      make([
        '-i',
        mp4,
        '-t',
        '2',
        '-map',
        '0:v:0',
        '-c:v',
        'libvpx-vp9',
        '-threads:v',
        '1',
        '-vf',
        'scale=160:96',
        '-f',
        'webm',
        webm,
      ]);
      const third = await probe.probe(await fromFile(webm));
      assert.equal(third.container, 'webm');
      assert.equal(third.format, 'matroska');
      assert.deepEqual(
        third.tracks.map((t) => [t.index, t.type, t.codec]),
        [[0, 'video', 'vp9']]
      );

      const ts = join(root, 'fourth-media');
      make([
        '-i',
        mp4,
        '-map',
        '0:v:0',
        '-map',
        '0:a:0',
        '-c',
        'copy',
        '-f',
        'mpegts',
        ts,
      ]);
      const fourth = await probe.probe(await fromFile(ts));
      assert.equal(fourth.container, 'mpegts');
      assert.equal(fourth.format, 'mpegts');
      assert.ok(fourth.durationSeconds > 5.9 && fourth.durationSeconds < 6.5);
      assert.deepEqual(
        fourth.tracks.map((t) => [t.index, t.type, t.codec]),
        [
          [0, 'video', 'h264'],
          [1, 'audio', 'aac'],
        ]
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  'rejects audio-only material and never fabricates a video codec',
  {
    timeout: 10_000,
    skip: !available,
  },
  async () => {
    const root = await sandbox();
    try {
      const path = join(root, 'audio-only');
      make([
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000',
        '-t',
        '1',
        '-c:a',
        'aac',
        '-f',
        'mp4',
        path,
      ]);
      const prober = new ExactSourceProber({ ffprobePath: ffprobe });
      await assert.rejects(
        prober.probe(await fromFile(path)),
        expectCode('inconclusive')
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  'cumulative range and byte budgets include both admission and FFprobe reads',
  {
    timeout: 15_000,
    skip: !available,
  },
  async () => {
    const root = await sandbox();
    try {
      const path = join(root, 'video');
      make([
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=320x192:rate=24',
        '-t',
        '2',
        '-threads:v',
        '1',
        '-preset',
        'ultrafast',
        '-c:v',
        'libx264',
        '-f',
        'mp4',
        path,
      ]);
      const small = await fromFile(path);
      const bytes = new ExactSourceProber({
        ffprobePath: ffprobe,
        maxInputBytes: 4096,
      });
      await assert.rejects(bytes.probe(small), expectCode('input-limit'));
      assert.deepEqual(small.calls, [{ start: 0, end: 4096 }]);
      const once = await fromFile(path);
      const ranges = new ExactSourceProber({
        ffprobePath: ffprobe,
        maxRanges: 1,
      });
      await assert.rejects(ranges.probe(once), expectCode('input-limit'));
      assert.deepEqual(once.calls, [{ start: 0, end: 4096 }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

test('unknown input and inconsistent local readers are undecided before spawning', async () => {
  const probe = new ExactSourceProber({ ffprobePath: '/not-an-executable' });
  const unknown = Buffer.from('Synthetic non-media fixture');
  await assert.rejects(
    probe.probe({
      size: unknown.length,
      async open() {
        return Readable.from([unknown]);
      },
    }),
    expectCode('unsupported-media')
  );
  await assert.rejects(
    probe.probe({
      size: 42,
      async open() {
        return Readable.from([unknown]);
      },
    }),
    expectCode('input-read')
  );
  await assert.rejects(
    probe.probe({
      size: 0,
      async open() {
        assert.fail('Unexpected read');
      },
    }),
    expectCode('invalid-source')
  );
  assert.throws(
    () => new ExactSourceProber({ ffprobePath: 'ffprobe' }),
    expectCode('invalid-options')
  );
});

test(
  'cancel or timeout closes cooperative reads and leaves no admitted replacement before shutdown',
  {
    timeout: 5000,
  },
  async () => {
    for (const scenario of ['cancelled', 'timeout'] as const) {
      const started = Promise.withResolvers<void>();
      const teardown = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const probe = new ExactSourceProber({
        ffprobePath: ffprobe,
        timeoutMs: scenario === 'timeout' ? 100 : 5000,
        maxConcurrent: 1,
      });
      const controller = new AbortController();
      const reader = {
        size: 42,
        async open() {
          return new Readable({
            read() {
              started.resolve();
            },
            destroy(error, done) {
              teardown.resolve();
              void finish.promise.then(() => done(error));
            },
          });
        },
      };
      const result = probe.probe(reader, controller.signal);
      const outcome = assert.rejects(result, expectCode(scenario));
      try {
        await started.promise;
        if (scenario === 'cancelled') controller.abort('fixture-only reason');
        await teardown.promise;
        await assert.rejects(probe.probe(reader), expectCode('busy'));
        finish.resolve();
        await outcome;
      } finally {
        finish.resolve();
        await outcome;
      }
      await assert.rejects(
        probe.probe({
          size: 1,
          async open() {
            return Readable.from([Buffer.alloc(1)]);
          },
        }),
        expectCode('unsupported-media')
      );
    }
  }
);

test(
  'bounded cleanup reports incomplete teardown and keeps the reserved slot',
  { timeout: 4000 },
  async () => {
    const probe = new ExactSourceProber({
      ffprobePath: ffprobe,
      timeoutMs: 50,
      maxConcurrent: 1,
    });
    const teardown = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const reader = {
      size: 42,
      async open() {
        return new Readable({
          read() {},
          destroy(error, done) {
            teardown.resolve();
            void finish.promise.then(() => done(error));
          },
        });
      },
    };
    try {
      const result = assert.rejects(
        probe.probe(reader),
        expectCode('input-cleanup-timeout')
      );
      await teardown.promise;
      await result;
      await assert.rejects(probe.probe(reader), expectCode('busy'));
    } finally {
      finish.resolve();
    }
  }
);

test(
  'records exact bounded MPEG-2 TS geometry, BT.709, field order and its reported CPB side data',
  { timeout: 15_000, skip: !available },
  async () => {
    const root = await sandbox();
    const probe = new ExactSourceProber({ ffprobePath: ffprobe });
    try {
      const limited709 =
        'setsar=1,setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709';
      for (const fields of [false, true]) {
        const path = join(root, fields ? 'fields.ts' : 'progressive.ts');
        make([
          '-f',
          'lavfi',
          '-i',
          `testsrc2=size=128x72:rate=${fields ? 50 : 24}`,
          '-t',
          '2',
          '-threads:v',
          '1',
          '-vf',
          fields ? `tinterlace=mode=interleave_top,${limited709}` : limited709,
          '-pix_fmt',
          'yuv420p',
          '-color_range',
          'tv',
          '-color_primaries',
          'bt709',
          '-color_trc',
          'bt709',
          '-colorspace',
          'bt709',
          '-c:v',
          'mpeg2video',
          '-seq_disp_ext',
          'always',
          ...(fields
            ? ['-flags', '+ildct+ilme', '-top', '1']
            : ['-field_order', 'progressive']),
          '-f',
          'mpegts',
          path,
        ]);
        const observation = await probe.probe(await fromFile(path));
        assert.equal(observation.container, 'mpegts');
        const video = observation.tracks.find((item) => item.type === 'video');
        assert.ok(video);
        assert.equal(video.codec, 'mpeg2video');
        assert.equal(video.profile, 'Main');
        assert.equal(video.attachedPic, false);
        assert.equal(video.bitDepth, 8);
        assert.equal(video.chromaSubsampling, '420');
        assert.equal(video.colorRange, 'tv');
        assert.deepEqual(
          [video.colorPrimaries, video.colorTransfer, video.colorSpace],
          ['bt709', 'bt709', 'bt709']
        );
        assert.deepEqual(video.sampleAspectRatio, {
          numerator: 1,
          denominator: 1,
        });
        assert.deepEqual(video.displayAspectRatio, {
          numerator: 16,
          denominator: 9,
        });
        if (fields) {
          assert.ok(video.fieldOrder && video.fieldOrder !== 'progressive');
        } else {
          assert.equal(video.fieldOrder, 'progressive');
          assert.deepEqual(video.frameRate, { numerator: 24, denominator: 1 });
          assert.deepEqual(video.averageFrameRate, {
            numerator: 24,
            denominator: 1,
          });
        }
        assert.deepEqual(video.reportedVideoSideData, {
          types: ['CPB properties'],
          displayMatrixReported: false,
          rotateTagReported: false,
          rotationDegrees: undefined,
          hdrMarkers: [],
        });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  'observes actual display matrix presence and preserves a fractional nominal rate',
  { timeout: 15_000, skip: !available },
  async () => {
    const root = await sandbox();
    const probe = new ExactSourceProber({ ffprobePath: ffprobe });
    try {
      const ordinary = join(root, 'ordinary.mp4');
      make([
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=128x72:rate=24000/1001',
        '-t',
        '2',
        '-threads:v',
        '1',
        '-c:v',
        'libx264',
        '-movflags',
        '+faststart',
        ordinary,
      ]);
      const before = (await probe.probe(await fromFile(ordinary))).tracks[0];
      assert.deepEqual(before.frameRate, {
        numerator: 24000,
        denominator: 1001,
      });
      assert.deepEqual(before.averageFrameRate, before.frameRate);
      assert.equal(before.reportedVideoSideData?.displayMatrixReported, false);
      assert.equal(before.reportedVideoSideData?.rotationDegrees, undefined);

      const rotated = join(root, 'rotate.mp4');
      make([
        '-display_rotation:v:0',
        '90',
        '-i',
        ordinary,
        '-map',
        '0',
        '-c',
        'copy',
        '-movflags',
        '+faststart',
        rotated,
      ]);
      const after = (await probe.probe(await fromFile(rotated))).tracks[0];
      assert.equal(after.reportedVideoSideData?.displayMatrixReported, true);
      assert.equal(after.reportedVideoSideData?.rotationDegrees, 90);
      assert.deepEqual(after.reportedVideoSideData?.types, ['Display Matrix']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  'positive HEVC Main 10 and PQ facts do not depend on a stream HDR marker being present',
  { timeout: 15_000, skip: !available },
  async () => {
    const root = await sandbox();
    const probe = new ExactSourceProber({ ffprobePath: ffprobe });
    try {
      const path = join(root, 'owned-pq.mp4');
      make([
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=128x72:rate=25',
        '-t',
        '2',
        '-threads:v',
        '1',
        '-pix_fmt',
        'yuv420p10le',
        '-vf',
        'setparams=range=limited:color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc',
        '-c:v',
        'libx265',
        '-x265-params',
        'pools=none:frame-threads=1:wpp=0:log-level=error:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:hdr10=1:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=1000,400',
        '-movflags',
        '+faststart',
        path,
      ]);
      const video = (await probe.probe(await fromFile(path))).tracks[0];
      assert.equal(video.codec, 'hevc');
      assert.equal(video.profile, 'Main 10');
      assert.equal(video.bitDepth, 10);
      assert.equal(video.chromaSubsampling, '420');
      assert.equal(video.colorTransfer, 'smpte2084');
      assert.equal(video.colorPrimaries, 'bt2020');
      assert.equal(video.colorSpace, 'bt2020nc');
      for (const marker of video.reportedVideoSideData?.hdrMarkers ?? [])
        assert.ok(['mastering-display', 'content-light'].includes(marker));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

test('keeps unknown metadata missing and maps only positive stream side-data facts', async () => {
  const root = await sandbox();
  try {
    const path = join(root, 'ffprobe-wire-fixture');
    const header = Buffer.from([
      0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0,
    ]);
    const metadata = {
      format: {
        format_name: 'mov,mp4',
        size: String(header.length),
        duration: '1.00',
      },
      streams: [
        {
          index: 0,
          codec_type: 'video',
          codec_name: 'hevc',
          field_order: 'unknown',
          sample_aspect_ratio: '0:1',
          display_aspect_ratio: '9231000:1',
          r_frame_rate: '0/0',
          avg_frame_rate: '60000/2002',
          color_range: 'unknown',
          pix_fmt: 'yuv420p',
          bits_per_raw_sample: '10',
          disposition: { attached_pic: 0 },
          tags: { rotate: '180' },
          side_data_list: [
            { side_data_type: 'Display Matrix', rotation: 90 },
            { side_data_type: 'DOVI configuration record' },
            { side_data_type: 'HDR Dynamic Metadata SMPTE2094-40 (HDR10+)' },
            { side_data_type: 'Ambient viewing environment' },
          ],
        },
      ],
    };
    await writeFile(
      path,
      `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(JSON.stringify(metadata))});\n`,
      { mode: 0o700 }
    );
    const probe = new ExactSourceProber({ ffprobePath: path });
    const observation = await probe.probe({
      size: header.length,
      async open() {
        return Readable.from([header]);
      },
    });
    const video = observation.tracks[0];
    assert.equal(video.fieldOrder, undefined);
    assert.equal(video.sampleAspectRatio, undefined);
    assert.equal(video.displayAspectRatio, undefined);
    assert.equal(video.frameRate, undefined);
    assert.deepEqual(video.averageFrameRate, {
      numerator: 30000,
      denominator: 1001,
    });
    assert.equal(video.bitDepth, undefined);
    assert.equal(video.colorRange, undefined);
    assert.equal(video.reportedVideoSideData?.displayMatrixReported, true);
    assert.equal(video.reportedVideoSideData?.rotateTagReported, true);
    assert.equal(video.reportedVideoSideData?.rotationDegrees, undefined);
    assert.deepEqual(video.reportedVideoSideData?.hdrMarkers, [
      'dolby-vision',
      'hdr10-plus',
      'ambient-viewing',
    ]);
    assert.ok(
      Object.isFrozen(video.averageFrameRate) &&
        Object.isFrozen(video.reportedVideoSideData?.types)
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  'preserves typed HTTP evidence from the first protected probe read',
  { skip: !available },
  async () => {
    const probe = new ExactSourceProber({ ffprobePath: ffprobe });
    const original = new HttpSourceError('not-authorized', 'dns-nonpublic');
    await assert.rejects(
      probe.probe({
        size: 8192,
        async open() {
          throw original;
        },
      }),
      (error: unknown) => {
        assert(error instanceof ExactSourceProbeError);
        assert.equal(error.code, 'input-read');
        assert.equal(error.httpReason, original.reason);
        assert.equal(error.httpPolicyDetail, original.policyDetail);
        return true;
      }
    );
  }
);
