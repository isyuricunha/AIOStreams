import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream, statfsSync } from 'node:fs';
import {
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { addAbortSignal, Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { withLoopbackUrl, type FileReader } from '../media-info/loopback.js';
import type { HlsContainer, PlaybackPlan } from './plan.js';

export type HlsPlaybackPlan = Extract<
  PlaybackPlan,
  { container: HlsContainer }
>;
export type HlsInputFormat = 'mov' | 'matroska' | 'mpegts';

type ObservedRatio = Readonly<{ numerator: number; denominator: number }>;

/** Facts from the exact selected track on the same pinned FileReader, never a client profile. */
export interface HlsVideoEncodeSource {
  readonly type: string;
  readonly index: number;
  readonly codec?: string;
  readonly profile?: string;
  readonly attachedPic?: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly frameRate?: ObservedRatio;
  readonly averageFrameRate?: ObservedRatio;
  readonly sampleAspectRatio?: ObservedRatio;
  readonly displayAspectRatio?: ObservedRatio;
  readonly fieldOrder?: string;
  readonly pixelFormat?: string;
  readonly bitDepth?: number;
  readonly chromaSubsampling?: string;
  readonly colorRange?: string;
  readonly colorPrimaries?: string;
  readonly colorTransfer?: string;
  readonly colorSpace?: string;
  readonly reportedVideoSideData?: Readonly<{
    types: readonly string[];
    displayMatrixReported: boolean;
    rotateTagReported: boolean;
    rotationDegrees?: number;
    hdrMarkers: readonly string[];
  }>;
}

/** Exact selected surround 5.1 track from the pinned reader. */
export interface HlsSurroundEncodeSource {
  readonly type: string;
  readonly index: number;
  readonly codec?: string;
  readonly profile?: string;
  readonly channels?: number;
  readonly channelLayout?: string;
  readonly sampleRate?: number;
}

export function isHlsSurroundEncodeSource(
  source: HlsSurroundEncodeSource | undefined,
  format: HlsInputFormat,
  selectedIndex: number
): boolean {
  return (
    !!source &&
    source.type === 'audio' &&
    Number.isSafeInteger(selectedIndex) &&
    selectedIndex >= 0 &&
    selectedIndex < 256 &&
    source.index === selectedIndex &&
    (format === 'matroska' || format === 'mpegts' || format === 'mov') &&
    (source.codec === 'ac3' ||
      source.codec === 'eac3' ||
      (format === 'matroska' &&
        ((source.codec === 'dts' && source.profile === 'DTS') ||
          source.codec === 'truehd'))) &&
    source.channels === 6 &&
    source.channelLayout === '5.1(side)' &&
    source.sampleRate === 48000
  );
}

export const HLS_SDR_VIDEO = Object.freeze({
  profile: 'main',
  level: 40,
  maxWidth: 1280,
  maxHeight: 720,
  maxFramesPerSecond: 30,
  targetBitRate: 4_000_000,
  peakBitRate: 6_000_000,
  bufferBits: 12_000_000,
});

export interface HlsInput {
  /** An authorized, stable, seekable representation. The provider never reaches FFmpeg. */
  reader: FileReader;
  /** From a verified binary container, not from a URL extension or header alone. */
  format: HlsInputFormat;
  durationSeconds: number;
  /** Required only for explicit video encoding; no guessed parameters or implicit conversion. */
  videoEncodeSource?: HlsVideoEncodeSource;
  surroundEncodeSource?: HlsSurroundEncodeSource;
  /** Exact selected SubRip track from this pinned reader. Internal remux lane only. */
  subtitleSource?: Readonly<{ type: string; index: number; codec?: string }>;
}

export interface HlsWorkerOptions {
  ffmpegPath: string;
  tempRoot?: string;
  maxConcurrent?: number;
  /** Includes queued-by-the-caller reservations, active jobs and retained jobs. */
  maxArtifacts?: number;
  maxInputBytes?: number;
  maxOutputBytes?: number;
  maxDurationSeconds?: number;
  startupTimeoutMs?: number;
  timeoutMs?: number;
  retainMs?: number;
}

type HlsFailure =
  | 'invalid-options'
  | 'invalid-input'
  | 'unsupported-plan'
  | 'busy'
  | 'closed'
  | 'cancelled'
  | 'input-read'
  | 'input-cleanup-timeout'
  | 'input-limit'
  | 'output-invalid'
  | 'output-limit'
  | 'startup-timeout'
  | 'timeout'
  | 'backend-unavailable'
  | 'backend-failed'
  | 'storage-failed'
  | 'storage-capacity';

export class HlsWorkerError extends Error {
  constructor(readonly code: HlsFailure) {
    super(`HLS packaging: ${code}`);
    this.name = 'HlsWorkerError';
  }
}

export interface HlsFile {
  stream: Readable;
  size: number;
  contentType: string;
}

export interface HlsArtifact {
  playlistName: 'index.m3u8';
  /** Only files admitted by this job's verified playlist or completed internal sidecar. Never a local path. */
  open(name: string): Promise<HlsFile | undefined>;
  /** Stop an unfinished job, reap FFmpeg, close readers and remove staging. */
  release(): Promise<void>;
}

export interface HlsJobLease {
  /** Ends on idle or hard expiry, cancellation, job failure, or worker shutdown. */
  readonly ended: AbortSignal;
  /** Only call after verifying the authenticated owner of this exact job. */
  renew(): boolean;
}

export interface HlsLeaseRequest {
  /** Immutable route deadline on the local performance.now() clock. */
  readonly expiresAt: number;
}

export interface HlsJob {
  /** The first playable playlist. May contain only the produced portion of the timeline. */
  ready: Promise<HlsArtifact>;
  done: Promise<void>;
  release(): Promise<void>;
  /** Exact-job capability, present only for callers explicitly opting in. */
  lease?: HlsJobLease;
}

type Limits = Required<Omit<HlsWorkerOptions, 'ffmpegPath' | 'tempRoot'>>;

const MIB = 1024 * 1024;
const WINDOW = MIB;
const MANIFEST_LIMIT = MIB;
const SUBTITLE_LIMIT = MIB;
const subtitleName = 'subtitle.vtt';
const MAX_FILES = 4096;
const MAX_WRITES = 24;
// The configured byte limit is an upper bound, not a guarantee of free space.
const STORAGE_RESERVE = 1024n ** 3n;
const STORAGE_CHECK_INTERVAL = 8 * MIB;

function assertStorageCapacity(root: string, requiredBytes: bigint): void {
  try {
    const disk = statfsSync(root, { bigint: true });
    if (disk.bavail * disk.bsize < STORAGE_RESERVE + requiredBytes)
      throw new HlsWorkerError('storage-capacity');
  } catch (error) {
    if (error instanceof HlsWorkerError) throw error;
    throw new HlsWorkerError('storage-failed');
  }
}
const MAX_QUEUED_UPLOAD_BYTES = 16 * MIB;
const MAX_READERS = 12;
const INPUT_SHUTDOWN_MS = 1000;
const MAX_LEASE_MS = 4 * 60 * 60 * 1000;
const playlistName = 'index.m3u8' as const;

function limit(value: number, max: number) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new HlsWorkerError('invalid-options');
  }
  return value;
}

function optionsLimits(options: HlsWorkerOptions): Limits {
  const maxConcurrent = limit(options.maxConcurrent ?? 1, 4);
  const maxArtifacts = limit(options.maxArtifacts ?? 2, 8);
  const timeoutMs = limit(options.timeoutMs ?? 900_000, 3_600_000);
  if (maxConcurrent > maxArtifacts) throw new HlsWorkerError('invalid-options');
  return {
    maxConcurrent,
    maxArtifacts,
    maxInputBytes: limit(
      options.maxInputBytes ?? 2 * 1024 * MIB,
      32 * 1024 * MIB
    ),
    maxOutputBytes: limit(options.maxOutputBytes ?? 512 * MIB, 8 * 1024 * MIB),
    maxDurationSeconds: limit(options.maxDurationSeconds ?? 7200, 14400),
    startupTimeoutMs: limit(
      options.startupTimeoutMs ?? Math.min(timeoutMs, 15_000),
      timeoutMs
    ),
    timeoutMs,
    retainMs: limit(options.retainMs ?? 600_000, 3_600_000),
  };
}

function positiveInteger(value: unknown, maximum: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= maximum
  );
}

function ratio(value: ObservedRatio | undefined): value is ObservedRatio {
  return (
    positiveInteger(value?.numerator, 1_000_000) &&
    positiveInteger(value?.denominator, 1_000_000)
  );
}

/** Conservative SDR lane: nominal and average rate are admission evidence, not CFR proof. */
export function isHlsVideoEncodeSource(
  source: HlsVideoEncodeSource | undefined,
  format: HlsInputFormat,
  selectedIndex: number
): boolean {
  if (
    !source ||
    // Only the independently tested input lanes; do not infer HEVC field
    // order when transport-stream metadata is absent.
    !(
      (source.codec === 'mpeg2video' && format === 'mpegts') ||
      (source.codec === 'hevc' && (format === 'matroska' || format === 'mov'))
    ) ||
    source.type !== 'video' ||
    !Number.isSafeInteger(selectedIndex) ||
    selectedIndex < 0 ||
    selectedIndex > 255 ||
    source.index !== selectedIndex ||
    source.profile?.toLowerCase() !== 'main' ||
    source.attachedPic !== false ||
    source.fieldOrder !== 'progressive' ||
    source.pixelFormat !== 'yuv420p' ||
    source.bitDepth !== 8 ||
    source.chromaSubsampling !== '420' ||
    source.colorRange !== 'tv' ||
    source.colorPrimaries !== 'bt709' ||
    source.colorSpace !== 'bt709' ||
    source.colorTransfer !== 'bt709'
  )
    return false;
  const {
    width,
    height,
    sampleAspectRatio: sar,
    displayAspectRatio: dar,
    frameRate: rate,
    averageFrameRate: average,
    reportedVideoSideData: side,
  } = source;
  return (
    positiveInteger(width, HLS_SDR_VIDEO.maxWidth) &&
    width >= 16 &&
    width % 2 === 0 &&
    positiveInteger(height, HLS_SDR_VIDEO.maxHeight) &&
    height >= 16 &&
    height % 2 === 0 &&
    ratio(sar) &&
    sar.numerator === sar.denominator &&
    ratio(dar) &&
    dar.numerator * height === dar.denominator * width &&
    ratio(rate) &&
    ratio(average) &&
    rate.numerator <= rate.denominator * HLS_SDR_VIDEO.maxFramesPerSecond &&
    rate.numerator * average.denominator ===
      average.numerator * rate.denominator &&
    !!side &&
    side.displayMatrixReported === false &&
    side.rotateTagReported === false &&
    side.rotationDegrees === undefined &&
    Array.isArray(side.hdrMarkers) &&
    side.hdrMarkers.length === 0 &&
    Array.isArray(side.types) &&
    side.types.every(
      (type) =>
        typeof type === 'string' && type.toLowerCase() === 'cpb properties'
    )
  );
}

function validate(
  input: HlsInput,
  plan: HlsPlaybackPlan,
  limits: Limits
): void {
  if (
    !['mov', 'matroska', 'mpegts'].includes(input.format) ||
    !Number.isFinite(input.durationSeconds) ||
    input.durationSeconds <= 0 ||
    input.durationSeconds > limits.maxDurationSeconds ||
    !Number.isSafeInteger(input.reader.size) ||
    input.reader.size <= 0
  )
    throw new HlsWorkerError('invalid-input');
  if (input.reader.size > limits.maxInputBytes)
    throw new HlsWorkerError('input-limit');

  const validIndex = (index: number) =>
    Number.isSafeInteger(index) && index >= 0 && index < 256;
  if (
    !['mpegts', 'fmp4'].includes(plan.container) ||
    !validIndex(plan.video.index) ||
    plan.video.codec !== 'h264' ||
    !['copy', 'encode'].includes(plan.video.action) ||
    (plan.audio !== null &&
      (!validIndex(plan.audio.index) ||
        plan.video.index === plan.audio.index ||
        plan.audio.codec !== 'aac' ||
        !['copy', 'encode'].includes(plan.audio.action)))
  )
    throw new HlsWorkerError('unsupported-plan');
  if (
    plan.video.action === 'encode' &&
    !isHlsVideoEncodeSource(
      input.videoEncodeSource,
      input.format,
      plan.video.index
    )
  )
    throw new HlsWorkerError('unsupported-plan');
  if (
    input.surroundEncodeSource &&
    (plan.mode !== 'audio-only' ||
      plan.video.action !== 'copy' ||
      plan.audio.action !== 'encode' ||
      plan.container !== 'mpegts' ||
      !isHlsSurroundEncodeSource(
        input.surroundEncodeSource,
        input.format,
        plan.audio.index
      ))
  )
    throw new HlsWorkerError('unsupported-plan');
  if (
    input.subtitleSource &&
    (input.format !== 'matroska' ||
      plan.mode !== 'remux' ||
      plan.container !== 'mpegts' ||
      plan.video.action !== 'copy' ||
      (plan.audio && plan.audio.action !== 'copy') ||
      input.subtitleSource.type !== 'subtitle' ||
      input.subtitleSource.codec !== 'subrip' ||
      !validIndex(input.subtitleSource.index) ||
      input.subtitleSource.index === plan.video.index ||
      input.subtitleSource.index === plan.audio?.index)
  )
    throw new HlsWorkerError('unsupported-plan');
  if (input.subtitleSource && limits.maxOutputBytes <= SUBTITLE_LIMIT)
    throw new HlsWorkerError('output-limit');
}

function failure(signal: AbortSignal) {
  return signal.reason instanceof HlsWorkerError
    ? signal.reason
    : new HlsWorkerError('cancelled');
}

/** Join opened range promises and the underlying streams, not just loopback sockets. */
function boundedReader(
  reader: FileReader,
  controller: AbortController,
  limitBytes: number
): FileReader & { stop(): Promise<void> } {
  let reserved = 0;
  const readShutdown = new AbortController();
  const ranges = new Set<Promise<void>>();

  async function* read(start: number, end: number, signal: AbortSignal) {
    try {
      for (let offset = start; offset < end;) {
        signal.throwIfAborted();
        const count = Math.min(end - offset, WINDOW, limitBytes - reserved);
        if (count <= 0) throw new HlsWorkerError('input-limit');
        // An early seek can leave bytes buffered upstream: don't refund a reservation.
        reserved += count;
        const next = offset + count;
        const settled = Promise.withResolvers<void>();
        ranges.add(settled.promise);
        let source: Readable | undefined;
        let cleanup: Promise<void> | undefined;
        try {
          source = await reader.open(offset, next, signal);
          cleanup = finished(source, { cleanup: true }).catch(() => {});
          addAbortSignal(signal, source);
          let received = 0;
          for await (const chunk of source) {
            if (
              !(chunk instanceof Uint8Array) ||
              received + chunk.byteLength > next - offset
            )
              throw new HlsWorkerError('input-read');
            received += chunk.byteLength;
            reader.onRead?.(chunk.byteLength);
            yield chunk;
          }
          if (received !== next - offset)
            throw new HlsWorkerError('input-read');
          offset = next;
        } finally {
          // Some streams finish asynchronously after destroy(). Do not release
          // this reservation while the upstream stream is still shutting down.
          source?.destroy();
          await cleanup;
          ranges.delete(settled.promise);
          settled.resolve();
        }
      }
    } catch (error) {
      // FFmpeg can close a range early and seek elsewhere normally.
      if (!signal.aborted) {
        controller.abort(
          error instanceof HlsWorkerError
            ? error
            : new HlsWorkerError('input-read')
        );
      }
      throw new HlsWorkerError('input-read');
    }
  }

  return {
    size: reader.size,
    async open(start, end, connection) {
      const signal = AbortSignal.any([
        connection,
        controller.signal,
        readShutdown.signal,
      ]);
      const body = Readable.from(read(start, end, signal), {
        objectMode: false,
      });
      // The response pipe does not own the source: explicitly close the generator
      // even if it is paused at a yield when the consumer socket is closed.
      body.on('error', () => {});
      return addAbortSignal(signal, body);
    },
    async stop() {
      readShutdown.abort();
      await Promise.all([...ranges]);
    },
  };
}

async function joinInput(cleanup: Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      cleanup,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new HlsWorkerError('input-cleanup-timeout')),
          INPUT_SHUTDOWN_MS
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const segmentExtension = (container: HlsContainer) =>
  container === 'mpegts' ? 'ts' : 'm4s';

function isSegment(name: string, container: HlsContainer) {
  return (
    /^segment-\d{6}\.(ts|m4s)$/.test(name) &&
    name.endsWith(`.${segmentExtension(container)}`)
  );
}

function hasInit(name: string, container: HlsContainer) {
  return container === 'fmp4' && name === 'init.mp4';
}

interface Manifest {
  files: Set<string>;
  duration: number;
  complete: boolean;
}

function manifest(
  data: string,
  container: HlsContainer,
  saved: ReadonlySet<string>
): Manifest {
  const parts = data.trimEnd().split('\n');
  const files = new Set<string>([playlistName]);
  const bad = () => new HlsWorkerError('output-invalid');
  if (parts.shift() !== '#EXTM3U') throw bad();
  let duration = 0;
  let expected: number | undefined;
  let complete = false;
  let segments = 0;

  for (const line of parts) {
    if (complete) throw bad();
    if (line === '#EXT-X-ENDLIST') {
      complete = true;
    } else if (
      line === '#EXT-X-MAP:URI="init.mp4"' &&
      hasInit('init.mp4', container) &&
      saved.has('init.mp4')
    ) {
      files.add('init.mp4');
    } else if (
      /^#EXTINF:\d+(?:\.\d+)?,$/.test(line) &&
      expected === undefined
    ) {
      expected = Number(line.slice(8, -1));
      if (!Number.isFinite(expected) || expected <= 0) throw bad();
    } else if (
      isSegment(line, container) &&
      expected !== undefined &&
      saved.has(line) &&
      !files.has(line)
    ) {
      segments++;
      duration += expected;
      expected = undefined;
      files.add(line);
    } else if (
      !/^#EXT-X-(VERSION:\d+|TARGETDURATION:[1-9]\d*|MEDIA-SEQUENCE:0|PLAYLIST-TYPE:EVENT)$/.test(
        line
      )
    ) {
      throw bad();
    }
  }

  if (
    !segments ||
    expected !== undefined ||
    (container === 'fmp4' && !files.has('init.mp4'))
  )
    throw bad();
  return { files, duration, complete };
}

class Sink {
  private server;
  private readonly prefix = `/${randomBytes(24).toString('hex')}/`;
  private readonly pending = new Set<Promise<void>>();
  private writes: Promise<void> = Promise.resolve();
  private readonly saved = new Set<string>();
  private bytes = 0;
  private nextStorageCheck = 0;
  private queuedUploadBytes = 0;
  private uploaded = 0;
  private finalManifest = Promise.withResolvers<void>();
  private host?: string;
  last?: Manifest;

  constructor(
    private readonly directory: string,
    private readonly container: HlsContainer,
    private readonly inputDuration: number,
    private readonly limits: Limits,
    private readonly controller: AbortController,
    private readonly onPublish: () => void
  ) {
    this.server = createServer({ maxHeaderSize: 4096 }, (req, res) => {
      if (
        req.method !== 'PUT' ||
        req.headers.host !== this.host ||
        !req.url?.startsWith(this.prefix)
      ) {
        res.writeHead(404).end();
        return;
      }
      const name = req.url.slice(this.prefix.length);
      if (
        name !== playlistName &&
        !isSegment(name, this.container) &&
        !hasInit(name, this.container)
      ) {
        res.writeHead(404).end();
        return;
      }
      if (this.pending.size >= MAX_WRITES) {
        this.controller.abort(new HlsWorkerError('output-limit'));
        res.writeHead(503).end();
        return;
      }
      // FFmpeg can send the next PUT before a previous socket is closed. Start
      // streaming each body to disk immediately, but commit in arrival order.
      const partial = join(this.directory, `upload-${this.uploaded++}.part`);
      const stage = this.stage(req, name, partial);
      void stage.catch(() => {});
      const put = this.writes
        .then(async () => {
          await stage;
          await this.put(res, name, partial);
        })
        .catch((error: unknown) => {
          this.controller.abort(
            error instanceof HlsWorkerError
              ? error
              : new HlsWorkerError('storage-failed')
          );
          if (!res.destroyed) res.writeHead(503).end();
        });
      this.writes = put;
      this.pending.add(put);
      void put.finally(() => this.pending.delete(put));
    });
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', resolve);
    });
    this.host = `127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return `http://${this.host}${this.prefix}`;
  }

  private async stage(req: IncomingMessage, name: string, partial: string) {
    const signal = this.controller.signal;
    if (signal.aborted) throw failure(signal);

    const output = createWriteStream(partial, { mode: 0o600, flags: 'wx' });
    const persisted = finished(output, { cleanup: true });
    const drained = Promise.withResolvers<void>();
    let complete = false;
    let stopped = false;
    let fileBytes = 0;
    const contentLength = req.headers['content-length'];
    const stop = (error: Error) => {
      if (stopped) return;
      stopped = true;
      drained.reject(error);
      output.destroy(error);
      // Writing can fail before upload completes. Stop reading immediately.
      if (!complete && !req.destroyed) req.destroy();
    };
    const cancelled = () => stop(failure(signal));
    const disconnected = () => {
      if (!complete) stop(new HlsWorkerError('output-invalid'));
    };
    const chunk = (data: Buffer) => {
      if (stopped) return;
      if (
        this.bytes + data.length > this.limits.maxOutputBytes ||
        this.queuedUploadBytes + data.length > MAX_QUEUED_UPLOAD_BYTES ||
        (name === playlistName && fileBytes + data.length > MANIFEST_LIMIT)
      ) {
        stop(new HlsWorkerError('output-limit'));
        return;
      }
      if (this.bytes + data.length >= this.nextStorageCheck) {
        try {
          assertStorageCapacity(
            this.directory,
            BigInt(
              this.queuedUploadBytes + data.length + STORAGE_CHECK_INTERVAL
            )
          );
          this.nextStorageCheck =
            this.bytes + data.length + STORAGE_CHECK_INTERVAL;
        } catch (error) {
          stop(
            error instanceof Error
              ? error
              : new HlsWorkerError('storage-failed')
          );
          return;
        }
      }
      this.bytes += data.length;
      fileBytes += data.length;
      this.queuedUploadBytes += data.length;
      output.write(data, () => {
        this.queuedUploadBytes -= data.length;
      });
    };
    const end = () => {
      if (stopped) return;
      if (
        !req.complete ||
        fileBytes === 0 ||
        (contentLength !== undefined && Number(contentLength) !== fileBytes)
      ) {
        stop(new HlsWorkerError('output-invalid'));
        return;
      }
      complete = true;
      output.end();
      drained.resolve();
    };

    // FFmpeg may close its final PUT connection after sending the terminator,
    // before a slow disk stream has drained. Keep the HTTP request flowing
    // independently with a shared memory ceiling. Only a normal request end
    // and successful writer close are proof of a complete upload.
    req.once('end', end);
    req.once('close', disconnected);
    req.on('error', disconnected);
    req.on('data', chunk);
    signal.addEventListener('abort', cancelled, { once: true });
    try {
      await Promise.all([drained.promise, persisted]);
    } catch (error) {
      stop(
        error instanceof Error ? error : new HlsWorkerError('storage-failed')
      );
      // Join disk shutdown before clearing staging or accepting a new job.
      await persisted.catch(() => {});
      throw error;
    } finally {
      req.removeListener('data', chunk);
      req.removeListener('end', end);
      req.removeListener('close', disconnected);
      signal.removeEventListener('abort', cancelled);
    }
  }

  private async put(res: ServerResponse, name: string, partial: string) {
    const signal = this.controller.signal;
    if (signal.aborted) throw failure(signal);
    if (this.last?.complete || (name !== playlistName && this.saved.has(name)))
      throw new HlsWorkerError('output-invalid');
    if (!this.saved.has(name) && this.saved.size >= MAX_FILES)
      throw new HlsWorkerError('output-limit');
    const next =
      name === playlistName
        ? manifest(await readFile(partial, 'utf8'), this.container, this.saved)
        : undefined;
    const gap = Math.max(0.25, Math.min(this.inputDuration * 0.05, 0.75));
    if (
      next &&
      (next.duration >
        Math.min(
          this.inputDuration + gap,
          this.limits.maxDurationSeconds + 0.1
        ) ||
        (next.complete && Math.abs(this.inputDuration - next.duration) > gap) ||
        (this.last && [...this.last.files].some((old) => !next.files.has(old))))
    )
      throw new HlsWorkerError('output-invalid');
    await rename(partial, join(this.directory, name));
    this.saved.add(name);
    if (next) {
      this.last = next;
      this.onPublish();
      if (next.complete) this.finalManifest.resolve();
    }
    if (!res.destroyed) res.writeHead(200).end();
  }

  async waitForFinal(): Promise<void> {
    const signal = this.controller.signal;
    if (signal.aborted) throw failure(signal);
    const settled = Promise.withResolvers<void>();
    const fail = () => settled.reject(failure(signal));
    const deadline = setTimeout(
      () => settled.reject(new HlsWorkerError('output-invalid')),
      1000
    ).unref();
    signal.addEventListener('abort', fail, { once: true });
    try {
      await Promise.race([this.finalManifest.promise, settled.promise]);
      await this.drain();
    } finally {
      clearTimeout(deadline);
      signal.removeEventListener('abort', fail);
    }
  }

  async drain() {
    await Promise.all([...this.pending]);
  }

  async close() {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    await this.drain();
  }
}

function ffmpegArgs(
  input: HlsInput,
  plan: HlsPlaybackPlan,
  limits: Limits,
  source: string,
  sink: string
): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-xerror',
    '-max_alloc',
    String(128 * MIB),
    '-protocol_whitelist',
    'http,tcp',
    '-f',
    input.format,
    ...(input.format === 'mov'
      ? ['-enable_drefs', '0', '-use_absolute_path', '0']
      : []),
    '-threads',
    '1',
    ...(plan.video.action === 'encode' ? ['-noautorotate'] : []),
    '-i',
    source,
    '-map',
    `0:${plan.video.index}`,
    ...(plan.audio
      ? [
          '-map',
          `0:${plan.audio.index}`,
          '-c:a',
          plan.audio.action === 'copy' ? 'copy' : 'aac',
          ...(input.surroundEncodeSource
            ? [
                // AAC channel configuration 6 uses back labels for the surround
                // pair. One-to-one mapping avoids implicit layout mixing or PCE.
                '-af',
                'pan=5.1|FL=FL|FR=FR|FC=FC|LFE=LFE|BL=SL|BR=SR',
                '-profile:a',
                'aac_low',
                '-b:a',
                '384k',
              ]
            : []),
        ]
      : ['-an']),
    '-sn',
    '-dn',
    '-map_metadata',
    '-1',
    '-map_chapters',
    '-1',
    '-c:v',
    plan.video.action === 'copy' ? 'copy' : 'libx264',
    ...(plan.video.action === 'encode'
      ? [
          '-threads:v',
          '1',
          '-filter_threads',
          '1',
          '-preset',
          'veryfast',
          '-pix_fmt:v',
          '+yuv420p',
          '-noautoscale',
          '-fps_mode:v',
          'passthrough',
          // Retain input timestamp precision: FFmpeg 7.1 can collapse adjacent
          // HEVC/Matroska DTS values when it rounds to the default frame period.
          ...(input.videoEncodeSource?.codec === 'hevc'
            ? ['-enc_time_base:v', 'demux']
            : []),
          '-profile:v',
          HLS_SDR_VIDEO.profile,
          '-level:v',
          String(HLS_SDR_VIDEO.level),
          '-refs:v',
          '2',
          '-b:v',
          String(HLS_SDR_VIDEO.targetBitRate),
          '-maxrate:v',
          String(HLS_SDR_VIDEO.peakBitRate),
          '-bufsize:v',
          String(HLS_SDR_VIDEO.bufferBits),
          '-x264-params',
          'nal-hrd=vbr',
          '-color_range:v',
          'tv',
          '-colorspace:v',
          'bt709',
          '-color_primaries:v',
          'bt709',
          '-color_trc:v',
          'bt709',
          '-force_key_frames',
          'expr:gte(t,n_forced*2)',
        ]
      : []),
    '-t',
    String(limits.maxDurationSeconds),
    '-f',
    'hls',
    '-hls_segment_type',
    plan.container,
    '-hls_time',
    '2',
    '-hls_playlist_type',
    'event',
    '-method',
    'PUT',
    // Do not leave a previous response outstanding on the connection that
    // carries a final upload. FFmpeg can retire a reused PUT socket before
    // the receiver parses its last chunk. Each local upload must finish on
    // its own connection; the sink still rejects any incomplete body.
    '-http_persistent',
    '0',
    '-hls_fmp4_init_filename',
    'init.mp4',
    '-hls_segment_filename',
    `${sink}segment-%06d.${segmentExtension(plan.container)}`,
    `${sink}${playlistName}`,
    // A second output of the SAME process; never reopen or separately scan
    // the remote media just to obtain its text track.
    ...(input.subtitleSource
      ? [
          '-map',
          `0:${input.subtitleSource.index}`,
          '-vn',
          '-an',
          '-dn',
          '-map_metadata',
          '-1',
          '-map_chapters',
          '-1',
          '-c:s',
          'webvtt',
          '-t',
          String(limits.maxDurationSeconds),
          '-f',
          'webvtt',
          'pipe:1',
        ]
      : []),
  ];
}

async function runFfmpeg(
  path: string,
  args: string[],
  cwd: string,
  controller: AbortController,
  captureSubtitle: boolean
): Promise<Buffer | undefined> {
  const { signal } = controller;
  if (signal.aborted) throw failure(signal);
  const child = spawn(path, args, {
    cwd,
    stdio: captureSubtitle ? ['ignore', 'pipe', 'ignore'] : 'ignore',
    // No inherited proxies, tokens, credentials, or process switches.
    env: { LANG: 'C', LC_ALL: 'C' },
    windowsHide: true,
    shell: false,
  });
  const chunks: Buffer[] = [];
  let bytes = 0;
  if (captureSubtitle) {
    child.stdout!.on('data', (chunk: Buffer) => {
      if (signal.aborted) return;
      if (bytes + chunk.length > SUBTITLE_LIMIT) {
        controller.abort(new HlsWorkerError('output-limit'));
        return;
      }
      bytes += chunk.length;
      chunks.push(chunk);
    });
    child.stdout!.on('error', () =>
      controller.abort(new HlsWorkerError('output-invalid'))
    );
  }
  let spawnFailed = false;
  let kill: NodeJS.Timeout | undefined;
  const stop = () => {
    child.kill('SIGTERM');
    kill = setTimeout(() => child.kill('SIGKILL'), 500).unref();
  };
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', () => {
        spawnFailed = true;
      });
      child.once('close', (code) => {
        if (signal.aborted) reject(failure(signal));
        else if (spawnFailed) reject(new HlsWorkerError('backend-unavailable'));
        else if (code !== 0) reject(new HlsWorkerError('backend-failed'));
        else resolve();
      });
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
    });
  } finally {
    signal.removeEventListener('abort', stop);
    clearTimeout(kill);
  }
  if (!captureSubtitle) return;
  const result = Buffer.concat(chunks, bytes);
  // Only complete, UTF-8 WebVTT from the selected encoder is retained. It is
  // not a browser-facing asset yet; timeline mapping is a separate contract.
  try {
    const body = new TextDecoder('utf-8', { fatal: true }).decode(result);
    if (
      !/^WEBVTT\r?\n(?:\r?\n|$)/.test(body) ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(body)
    )
      throw new Error('invalid WebVTT');
  } catch {
    throw new HlsWorkerError('output-invalid');
  }
  return result;
}

const contentType = (name: string) => {
  if (name === playlistName) return 'application/vnd.apple.mpegurl';
  if (name === subtitleName) return 'text/vtt; charset=utf-8';
  if (name.endsWith('.ts')) return 'video/mp2t';
  return 'video/mp4';
};

function retentionLease(
  ended: AbortSignal,
  owner: AbortSignal,
  hardEnd: number,
  idleMs: number,
  release: () => Promise<void>
) {
  let idleEnd = hardEnd;
  let retained = false;
  let timer: NodeJS.Timeout | undefined;
  const stop = () => {
    void release().catch(() => {});
  };
  const active = () => {
    if (ended.aborted) return false;
    if (owner.aborted || performance.now() >= Math.min(hardEnd, idleEnd)) {
      stop();
      return false;
    }
    return true;
  };
  const schedule = () => {
    clearTimeout(timer);
    const remaining = Math.min(hardEnd, idleEnd) - performance.now();
    timer = setTimeout(
      () => {
        if (active()) schedule();
      },
      Math.max(1, Math.ceil(remaining))
    ).unref();
  };
  const renew = () => {
    if (!active()) return false;
    if (retained) {
      idleEnd = Math.min(performance.now() + idleMs, hardEnd);
      schedule();
    }
    return true;
  };
  ended.addEventListener(
    'abort',
    () => {
      clearTimeout(timer);
      owner.removeEventListener('abort', stop);
    },
    { once: true }
  );
  owner.addEventListener('abort', stop, { once: true });
  schedule();
  return {
    capability: Object.freeze({ ended, renew }),
    active,
    retain() {
      retained = true;
      return renew();
    },
  };
}

class Artifact implements HlsArtifact {
  readonly playlistName = playlistName;
  private readonly readers = new Set<Readable>();
  private released = false;
  private readerSlots = 0;
  private removal?: Promise<void>;
  timer?: NodeJS.Timeout;
  files: ReadonlySet<string> = new Set();

  constructor(
    private readonly directory: string,
    readonly release: () => Promise<void>,
    private readonly leaseActive?: () => boolean
  ) {}

  async open(name: string): Promise<HlsFile | undefined> {
    if (
      this.released ||
      this.leaseActive?.() === false ||
      !this.files.has(name)
    )
      return;
    if (this.readerSlots >= MAX_READERS) throw new HlsWorkerError('busy');
    this.readerSlots++;
    let handedOff = false;
    try {
      const file = await open(join(this.directory, name), 'r');
      try {
        const { size } = await file.stat();
        if (this.released || this.leaseActive?.() === false) {
          await file.close();
          return;
        }
        const stream = file.createReadStream();
        handedOff = true;
        this.readers.add(stream);
        stream.once('close', () => {
          this.readers.delete(stream);
          this.readerSlots--;
        });
        return { stream, size, contentType: contentType(name) };
      } catch (error) {
        await file.close();
        throw error;
      }
    } catch {
      if (!this.released) throw new HlsWorkerError('storage-failed');
    } finally {
      if (!handedOff) this.readerSlots--;
    }
  }

  async clean(): Promise<void> {
    this.released = true;
    clearTimeout(this.timer);
    for (const reader of this.readers) reader.destroy();
    this.removal ??= rm(this.directory, {
      force: true,
      recursive: true,
      maxRetries: 2,
    }).catch(() => {
      this.removal = undefined;
      throw new HlsWorkerError('storage-failed');
    });
    await this.removal;
  }
}

interface JobState {
  controller: AbortController;
  artifact?: Artifact;
  done: Promise<void>;
  pendingReadCleanup?: Promise<void>;
  stagingCleaned?: boolean;
}

/** One bounded local worker per service instance. No credentials, routes, or auth decisions. */
export class HlsWorker {
  private readonly limits: Limits;
  private readonly jobs = new Set<JobState>();
  private active = 0;
  private closed = false;

  private readonly ffmpegPath: string;
  private readonly tempRoot: string;

  constructor(options: HlsWorkerOptions) {
    if (
      !isAbsolute(options.ffmpegPath) ||
      (options.tempRoot !== undefined && !isAbsolute(options.tempRoot))
    ) {
      throw new HlsWorkerError('invalid-options');
    }
    this.limits = optionsLimits(options);
    this.ffmpegPath = options.ffmpegPath;
    this.tempRoot = options.tempRoot ?? tmpdir();
  }

  start(
    input: HlsInput,
    plan: HlsPlaybackPlan,
    external?: AbortSignal,
    leaseRequest?: HlsLeaseRequest
  ): HlsJob {
    if (this.closed) throw new HlsWorkerError('closed');
    if (external?.aborted) throw new HlsWorkerError('cancelled');
    const now = performance.now();
    const hardEnd = leaseRequest?.expiresAt;
    if (leaseRequest && (!external || !Number.isFinite(hardEnd))) {
      throw new HlsWorkerError('invalid-options');
    }
    if (hardEnd !== undefined && hardEnd <= now) {
      throw new HlsWorkerError('cancelled');
    }
    const reader = input.reader;
    input = {
      ...input,
      ...(input.subtitleSource && {
        subtitleSource: { ...input.subtitleSource },
      }),
      reader: {
        size: reader.size,
        open: reader.open.bind(reader),
        onRead: reader.onRead?.bind(reader),
      },
    };
    plan = {
      ...plan,
      video: { ...plan.video },
      audio: plan.audio && { ...plan.audio },
    } as HlsPlaybackPlan;
    validate(input, plan, this.limits);
    if (
      this.active >= this.limits.maxConcurrent ||
      this.jobs.size >= this.limits.maxArtifacts
    )
      throw new HlsWorkerError('busy');
    // Reserve the remaining worst-case output budget of active jobs.
    // Retained files already reduce available filesystem space.
    assertStorageCapacity(
      this.tempRoot,
      BigInt(this.limits.maxOutputBytes) * BigInt(this.active + 1)
    );
    const controller = new AbortController();
    const deferred = Promise.withResolvers<HlsArtifact>();
    const job: JobState = { controller, done: Promise.resolve() };
    this.active++;
    this.jobs.add(job);

    const release = () => this.release(job);
    const lease =
      hardEnd === undefined
        ? undefined
        : retentionLease(
            controller.signal,
            external!,
            Math.min(hardEnd, now + MAX_LEASE_MS),
            this.limits.retainMs,
            release
          );
    job.done = this.run(
      input,
      plan,
      job,
      release,
      deferred.resolve,
      lease ? undefined : external,
      lease
    ).catch((error: unknown) => {
      const safe =
        error instanceof HlsWorkerError
          ? error
          : new HlsWorkerError('storage-failed');
      if (lease) controller.abort(safe);
      deferred.reject(safe);
      throw safe;
    });
    // Either promise may be consumed separately; failures remain available to their caller.
    void deferred.promise.catch(() => {});
    void job.done.catch(() => {});
    return {
      ready: deferred.promise,
      done: job.done,
      release,
      ...(lease ? { lease: lease.capability } : {}),
    };
  }

  private async release(job: JobState): Promise<void> {
    job.controller.abort(new HlsWorkerError('cancelled'));
    await job.done.catch(() => {});
    await job.artifact?.clean();
    job.stagingCleaned = true;
    if (job.pendingReadCleanup)
      throw new HlsWorkerError('input-cleanup-timeout');
    this.jobs.delete(job);
  }

  async package(
    input: HlsInput,
    plan: HlsPlaybackPlan,
    signal?: AbortSignal
  ): Promise<HlsArtifact> {
    const job = this.start(input, plan, signal);
    await job.done;
    return job.ready;
  }

  private async run(
    input: HlsInput,
    plan: HlsPlaybackPlan,
    job: JobState,
    release: () => Promise<void>,
    ready: (artifact: HlsArtifact) => void,
    external?: AbortSignal,
    lease?: ReturnType<typeof retentionLease>
  ) {
    const { controller } = job;
    const { signal } = controller;
    const cancel = () => controller.abort(new HlsWorkerError('cancelled'));
    const startup = setTimeout(
      () => controller.abort(new HlsWorkerError('startup-timeout')),
      this.limits.startupTimeoutMs
    ).unref();
    const timeout = setTimeout(
      () => controller.abort(new HlsWorkerError('timeout')),
      this.limits.timeoutMs
    ).unref();
    external?.addEventListener('abort', cancel, { once: true });
    if (external?.aborted) cancel();
    try {
      const directory = await mkdtemp(join(this.tempRoot, 'venaryo-hls-'));
      const artifact = new Artifact(directory, release, lease?.active);
      job.artifact = artifact;
      const sink = new Sink(
        directory,
        plan.container,
        input.durationSeconds,
        input.subtitleSource
          ? {
              ...this.limits,
              maxOutputBytes: this.limits.maxOutputBytes - SUBTITLE_LIMIT,
            }
          : this.limits,
        controller,
        () => {
          if (signal.aborted || !sink.last) return;
          artifact.files = sink.last.files;
          clearTimeout(startup);
          ready(artifact);
        }
      );
      const reader = boundedReader(
        input.reader,
        controller,
        this.limits.maxInputBytes
      );
      try {
        const destination = await sink.listen();
        const subtitles = await withLoopbackUrl(reader, (url) =>
          runFfmpeg(
            this.ffmpegPath,
            ffmpegArgs(input, plan, this.limits, url, destination),
            directory,
            controller,
            !!input.subtitleSource
          )
        );
        await sink.waitForFinal();
        if (signal.aborted) throw failure(signal);
        if (!sink.last?.complete) throw new HlsWorkerError('output-invalid');
        if (subtitles) {
          if (sink.last.files.size >= MAX_FILES)
            throw new HlsWorkerError('output-limit');
          await writeFile(join(directory, subtitleName), subtitles, {
            flag: 'wx',
            mode: 0o600,
          });
          if (signal.aborted) throw failure(signal);
          artifact.files = new Set([...sink.last.files, subtitleName]);
        }
      } finally {
        const cleanup = reader.stop();
        try {
          await sink.close();
        } finally {
          try {
            await joinInput(cleanup);
          } catch (error) {
            job.pendingReadCleanup = cleanup;
            throw error;
          }
        }
      }
      if (lease) {
        if (!lease.retain()) throw failure(signal);
      } else {
        artifact.timer = setTimeout(() => {
          void release().catch(() => {});
        }, this.limits.retainMs).unref();
      }
    } catch (error) {
      // Join process and HTTP shutdown before removing staging or freeing a slot.
      await job.artifact?.clean();
      job.stagingCleaned = true;
      if (!job.pendingReadCleanup) this.jobs.delete(job);
      throw error;
    } finally {
      if (job.pendingReadCleanup) {
        // Do not declare cleanup complete, or exceed concurrency by replacing a
        // job whose cooperative reader has not released its resources yet.
        void job.pendingReadCleanup.then(() => {
          job.pendingReadCleanup = undefined;
          this.active--;
          if (job.stagingCleaned) this.jobs.delete(job);
        });
      } else {
        this.active--;
      }
      external?.removeEventListener('abort', cancel);
      clearTimeout(startup);
      clearTimeout(timeout);
    }
  }

  /** Drain and reap all active jobs, then remove retained artifacts. */
  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.jobs].map((job) => this.release(job)));
  }
}
