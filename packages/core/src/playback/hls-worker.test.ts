import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createWriteStream } from 'node:fs';
import { test } from 'node:test';
import {
  HlsWorker,
  HlsWorkerError,
  type HlsArtifact,
  type HlsInput,
  type HlsPlaybackPlan,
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
  'real FFmpeg generates, exposes and decodes MPEG-TS/fMP4 in all four selective modes',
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
      for (const [video, audio, mode] of [
        ['libx264', 'aac', 'remux'],
        ['libx264', 'flac', 'audio-only'],
        ['ffv1', 'aac', 'video-only'],
        ['ffv1', 'flac', 'full'],
      ] as const) {
        const path = join(root, `${mode}.mkv`);
        makeFixture(path, video, audio);
        const input = await localInput(path);
        for (const container of ['mpegts', 'fmp4'] as const) {
          const plan = negotiate(
            container,
            video === 'libx264' ? 'h264' : video,
            audio
          );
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
