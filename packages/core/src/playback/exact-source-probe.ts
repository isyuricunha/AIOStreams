import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { addAbortSignal, Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { withLoopbackUrl, type FileReader } from '../media-info/loopback.js';
import type { HlsInputFormat } from './hls-worker.js';
import { HttpSourceError } from './http-source.js';

type Container = 'mp4' | 'mov' | 'mkv' | 'webm' | 'mpegts';

export interface ExactSourceRatio {
  readonly numerator: number;
  readonly denominator: number;
}

type HdrStreamMarker =
  | 'dolby-vision'
  | 'hdr10-plus'
  | 'hdr-vivid'
  | 'mastering-display'
  | 'content-light'
  | 'alternative-transfer'
  | 'ambient-viewing';

/** FFprobe's reported stream-level data, not an inspection of frame side data. */
export interface ExactSourceVideoSideData {
  readonly types: readonly string[];
  readonly displayMatrixReported: boolean;
  readonly rotateTagReported: boolean;
  readonly rotationDegrees?: number;
  /** Positive markers only. An empty list does not establish absence of HDR. */
  readonly hdrMarkers: readonly HdrStreamMarker[];
}

export interface ExactSourceTrack {
  readonly index: number;
  readonly type: 'video' | 'audio' | 'subtitle' | 'data' | 'attachment';
  readonly codec?: string;
  readonly codecTag?: string;
  readonly profile?: string;
  readonly level?: number;
  readonly width?: number;
  readonly height?: number;
  readonly sampleAspectRatio?: ExactSourceRatio;
  readonly displayAspectRatio?: ExactSourceRatio;
  /** FFprobe r_frame_rate; a nominal rate, not evidence of fixed cadence. */
  readonly frameRate?: ExactSourceRatio;
  readonly averageFrameRate?: ExactSourceRatio;
  readonly fieldOrder?: 'progressive' | 'tt' | 'bb' | 'tb' | 'bt';
  readonly pixelFormat?: string;
  /** Positive raw depth and/or a known software pixel descriptor, never a default. */
  readonly bitDepth?: number;
  readonly chromaSubsampling?: '420' | '422' | '444' | '400';
  readonly colorRange?: 'tv' | 'pc';
  /** Does not establish zero rotation or exclude frame-level or dynamic HDR. */
  readonly reportedVideoSideData?: ExactSourceVideoSideData;
  readonly colorPrimaries?: string;
  readonly colorSpace?: string;
  readonly colorTransfer?: string;
  readonly bitRate?: number;
  readonly channels?: number;
  readonly channelLayout?: string;
  readonly sampleRate?: number;
  readonly default?: boolean;
  readonly forced?: boolean;
  readonly attachedPic?: boolean;
}

export interface ExactSourceObservation {
  /** Safe progressive demuxer admitted by an exact byte prefix. */
  readonly format: HlsInputFormat;
  readonly container: Container;
  readonly durationSeconds: number;
  readonly size: number;
  readonly bitRate?: number;
  readonly tracks: readonly ExactSourceTrack[];
}

export interface ExactSourceProberOptions {
  ffprobePath: string;
  timeoutMs?: number;
  maxInputBytes?: number;
  maxRanges?: number;
  maxConcurrent?: number;
}

type ProbeFailure =
  | 'invalid-options'
  | 'invalid-source'
  | 'busy'
  | 'unsupported-media'
  | 'inconclusive'
  | 'input-read'
  | 'input-limit'
  | 'input-cleanup-timeout'
  | 'output-limit'
  | 'backend-unavailable'
  | 'backend-failed'
  | 'cancelled'
  | 'timeout';

export class ExactSourceProbeError extends Error {
  constructor(
    readonly code: ProbeFailure,
    readonly httpReason?: HttpSourceError['reason'],
    readonly httpPolicyDetail?: HttpSourceError['policyDetail'],
    readonly httpStatus?: number
  ) {
    super(`Exact source probe: ${code}`);
    this.name = 'ExactSourceProbeError';
  }
}

const MIB = 1024 * 1024;
const PREFIX_BYTES = 4096;
const MAX_WINDOW = MIB;
const OUTPUT_LIMIT = 256 * 1024;
const CLEANUP_TIMEOUT_MS = 1000;
const MAX_STREAMS = 128;

function integerLimit(value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new ExactSourceProbeError('invalid-options');
  return value;
}

function failure(signal: AbortSignal): ExactSourceProbeError {
  return signal.reason instanceof ExactSourceProbeError
    ? signal.reason
    : new ExactSourceProbeError('cancelled');
}

/** Read exact-byte windows and reserve charge before any upstream request, even a cancelled one. */
class InputBudget {
  private remainingBytes: number;
  private remainingRanges: number;
  private readonly pending = new Set<Promise<void>>();
  private readonly shutdown = new AbortController();
  readonly reader: FileReader;

  constructor(
    reader: FileReader,
    private readonly job: AbortController,
    bytes: number,
    ranges: number
  ) {
    this.remainingBytes = bytes;
    this.remainingRanges = ranges;
    this.reader = {
      size: reader.size,
      open: async (start, end, connection) => {
        const signal = AbortSignal.any([
          connection,
          this.job.signal,
          this.shutdown.signal,
        ]);
        const body = Readable.from(this.read(reader, start, end, signal), {
          objectMode: false,
        });
        body.on('error', () => {});
        return addAbortSignal(signal, body);
      },
    };
  }

  private async *read(
    reader: FileReader,
    start: number,
    end: number,
    signal: AbortSignal
  ) {
    try {
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end > reader.size ||
        start >= end
      )
        throw new ExactSourceProbeError('input-read');

      for (let offset = start; offset < end;) {
        signal.throwIfAborted();
        const count = Math.min(MAX_WINDOW, end - offset, this.remainingBytes);
        if (count <= 0 || this.remainingRanges === 0)
          throw new ExactSourceProbeError('input-limit');
        this.remainingBytes -= count;
        this.remainingRanges--;

        const settled = Promise.withResolvers<void>();
        this.pending.add(settled.promise);
        let stream: Readable | undefined;
        let cleanup: Promise<void> | undefined;
        let bytes = 0;
        try {
          stream = await reader.open(offset, offset + count, signal);
          cleanup = finished(stream, { cleanup: true }).catch(() => {});
          addAbortSignal(signal, stream);
          for await (const chunk of stream) {
            if (!(chunk instanceof Uint8Array) || bytes + chunk.length > count)
              throw new ExactSourceProbeError('input-read');
            bytes += chunk.length;
            reader.onRead?.(chunk.length);
            yield chunk;
          }
          if (bytes !== count) throw new ExactSourceProbeError('input-read');
        } finally {
          stream?.destroy();
          await cleanup;
          this.pending.delete(settled.promise);
          settled.resolve();
        }
        offset += count;
      }
    } catch (error) {
      if (!signal.aborted)
        this.job.abort(
          error instanceof ExactSourceProbeError
            ? error
            : new ExactSourceProbeError(
                'input-read',
                error instanceof HttpSourceError ? error.reason : undefined,
                error instanceof HttpSourceError
                  ? error.policyDetail
                  : undefined,
                error instanceof HttpSourceError ? error.httpStatus : undefined
              )
        );
      throw failure(this.job.signal);
    }
  }

  async prefix(signal: AbortSignal): Promise<Buffer> {
    const stream = await this.reader.open(
      0,
      Math.min(this.reader.size, PREFIX_BYTES),
      signal
    );
    return Buffer.concat(await stream.toArray());
  }

  async stop(): Promise<void> {
    this.shutdown.abort();
    await Promise.all([...this.pending]);
  }
}

async function awaitAbort<T>(
  work: Promise<T>,
  signal: AbortSignal
): Promise<T> {
  if (signal.aborted) throw failure(signal);
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(failure(signal));
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([work, cancelled.promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function ebmlValue(
  buf: Buffer,
  at: number,
  stripMarker: boolean
): { value: number; end: number } | undefined {
  if (at >= buf.length) return;
  let marker = 0x80;
  let width = 1;
  while (marker && !(buf[at] & marker)) {
    marker >>= 1;
    width++;
  }
  // Only small, bounded EBML header elements are needed for DocType.
  if (!marker || width > 4 || at + width > buf.length) return;
  let value = stripMarker ? buf[at] & (marker - 1) : buf[at];
  for (let i = 1; i < width; i++) value = value * 256 + buf[at + i];
  if (stripMarker && value === 2 ** (7 * width) - 1) return;
  return { value, end: at + width };
}

function ebmlContainer(prefix: Buffer): 'mkv' | 'webm' | undefined {
  const size = ebmlValue(prefix, 4, true);
  if (!size || size.end + size.value > prefix.length) return;
  const stop = size.end + size.value;
  let container: 'mkv' | 'webm' | undefined;
  for (let at = size.end; at < stop;) {
    const id = ebmlValue(prefix, at, false);
    const field = id && ebmlValue(prefix, id.end, true);
    if (!id || !field || field.end + field.value > stop) return;
    if (id.value === 0x4282) {
      if (container) return;
      const value = prefix.toString(
        'latin1',
        field.end,
        field.end + field.value
      );
      if (value !== 'matroska' && value !== 'webm') return;
      container = value === 'matroska' ? 'mkv' : 'webm';
    }
    at = field.end + field.value;
  }
  return container;
}

function classify(
  prefix: Buffer
): Pick<ExactSourceObservation, 'container' | 'format'> {
  if (prefix.length >= 16 && prefix.toString('latin1', 4, 8) === 'ftyp') {
    const size = prefix.readUInt32BE(0);
    const brand = prefix.toString('latin1', 8, 12);
    if (size >= 16 && size <= prefix.length) {
      if (brand === 'qt  ') return { container: 'mov', format: 'mov' };
      if (/^(isom|iso[2-9]|mp4[12]|avc1|M4V )$/.test(brand))
        return { container: 'mp4', format: 'mov' };
    }
  } else if (prefix.length >= 8 && prefix.readUInt32BE(0) === 0x1a45dfa3) {
    const container = ebmlContainer(prefix);
    if (container) return { container, format: 'matroska' };
  } else if (
    [0, 188, 376, 564, 752].every((offset) => prefix[offset] === 0x47)
  ) {
    return { container: 'mpegts', format: 'mpegts' };
  }
  throw new ExactSourceProbeError('unsupported-media');
}

const streamEntries = [
  'index,codec_type,codec_name,codec_tag_string,profile,level,width,height,pix_fmt,bits_per_raw_sample',
  'color_primaries,color_space,color_transfer,color_range,bit_rate,channels,channel_layout,sample_rate',
  'sample_aspect_ratio,display_aspect_ratio,r_frame_rate,avg_frame_rate,field_order',
].join(',');
// Select fixed names, not arbitrary metadata or unspecified side-data contents.
const probeEntries = [
  'format=format_name,duration,size,bit_rate',
  `stream=${streamEntries}`,
  'stream_disposition=attached_pic,default,forced',
  'stream_side_data=side_data_type,rotation',
  'stream_tags=rotate,ROTATE',
].join(':');

async function runNative(
  path: string,
  input: string,
  format: HlsInputFormat,
  maxInputBytes: number,
  controller: AbortController
): Promise<unknown> {
  const { signal } = controller;
  if (signal.aborted) throw failure(signal);
  const child = spawn(
    path,
    [
      '-v',
      'error',
      '-max_alloc',
      String(64 * MIB),
      '-protocol_whitelist',
      'http,tcp',
      '-f',
      format,
      ...(format === 'mov'
        ? ['-enable_drefs', '0', '-use_absolute_path', '0']
        : []),
      '-max_streams',
      String(MAX_STREAMS),
      '-probesize',
      String(Math.min(maxInputBytes, 5 * MIB)),
      '-analyzeduration',
      '2000000',
      '-threads',
      '1',
      '-show_entries',
      probeEntries,
      '-of',
      'json',
      '-i',
      input,
    ],
    {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { LANG: 'C', LC_ALL: 'C' },
      shell: false,
      windowsHide: true,
    }
  );
  let spawnFailed = false;
  let size = 0;
  let kill: NodeJS.Timeout | undefined;
  const chunks: Buffer[] = [];
  const stop = () => {
    child.kill('SIGTERM');
    kill = setTimeout(() => child.kill('SIGKILL'), 500).unref();
  };
  child.stdout.on('data', (chunk: Buffer) => {
    if (signal.aborted) return;
    if (size + chunk.length > OUTPUT_LIMIT) {
      controller.abort(new ExactSourceProbeError('output-limit'));
      return;
    }
    size += chunk.length;
    chunks.push(chunk);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', () => {
        spawnFailed = true;
      });
      child.once('close', (code) => {
        if (signal.aborted) reject(failure(signal));
        else if (spawnFailed)
          reject(new ExactSourceProbeError('backend-unavailable'));
        else if (code !== 0)
          reject(new ExactSourceProbeError('backend-failed'));
        else resolve();
      });
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
    });
    try {
      return JSON.parse(
        Buffer.concat(chunks, size).toString('utf8')
      ) as unknown;
    } catch {
      throw new ExactSourceProbeError('inconclusive');
    }
  } finally {
    signal.removeEventListener('abort', stop);
    clearTimeout(kill);
  }
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function positive(value: unknown): number | undefined {
  const number =
    typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)
      ? Number(value)
      : value;
  return typeof number === 'number' &&
    Number.isFinite(number) &&
    number > 0 &&
    number <= Number.MAX_SAFE_INTEGER
    ? number
    : undefined;
}

function count(value: unknown): number | undefined {
  const number = positive(value);
  return Number.isSafeInteger(number) ? number : undefined;
}

function observed(value: unknown): string | undefined {
  return typeof value === 'string' &&
    /^[a-z\d][a-z\d ._+-]{0,79}$/i.test(value) &&
    !/^(unknown|n\/a)$/i.test(value)
    ? value
    : undefined;
}

const flag = (value: unknown) =>
  value === 1 ? true : value === 0 ? false : undefined;

/** Use canonical exact rationals and reject zeros, placeholders and unbounded values. */
function ratio(
  value: unknown,
  separator: ':' | '/'
): ExactSourceRatio | undefined {
  if (typeof value !== 'string') return;
  const pieces = value.split(separator);
  if (
    pieces.length !== 2 ||
    pieces.some((part) => !/^[1-9]\d{0,6}$/.test(part))
  )
    return;
  const [numerator, denominator] = pieces.map(Number);
  if (numerator > 1_000_000 || denominator > 1_000_000) return;
  let a = numerator;
  let b = denominator;
  while (b) [a, b] = [b, a % b];
  return Object.freeze({
    numerator: numerator / a,
    denominator: denominator / a,
  });
}

function pixelFacts(pixelFormat: string | undefined, rawDepth: unknown) {
  const planar =
    /^yuv(420|422|444)p(?:(9|10|12|14|16)(?:le|be))?$/.exec(
      pixelFormat ?? ''
    ) ?? /^yuvj(420|422|444)p$/.exec(pixelFormat ?? '');
  const gray = /^gray(?:(9|10|12|14|16)(?:le|be))?$/.exec(pixelFormat ?? '');
  const describedDepth = planar
    ? Number(planar[2] ?? 8)
    : gray
      ? Number(gray[1] ?? 8)
      : undefined;
  const reportedDepth = count(rawDepth);
  const bitDepth =
    reportedDepth === undefined
      ? describedDepth
      : reportedDepth <= 32 &&
          (describedDepth === undefined || reportedDepth === describedDepth)
        ? reportedDepth
        : undefined;
  const chroma = planar?.[1];
  const chromaSubsampling =
    chroma === '420' || chroma === '422' || chroma === '444'
      ? chroma
      : gray
        ? ('400' as const)
        : undefined;
  return { bitDepth, chromaSubsampling };
}

function fieldOrder(value: unknown): ExactSourceTrack['fieldOrder'] {
  return value === 'progressive' ||
    value === 'tt' ||
    value === 'bb' ||
    value === 'tb' ||
    value === 'bt'
    ? value
    : undefined;
}

function hdrMarker(type: string): HdrStreamMarker | undefined {
  if (/dolby vision|\bdovi\b/i.test(type)) return 'dolby-vision';
  if (/smpte[ _-]*2094[ _-]*40|hdr10\+/i.test(type)) return 'hdr10-plus';
  if (/cuva|hdr vivid/i.test(type)) return 'hdr-vivid';
  if (/mastering display/i.test(type)) return 'mastering-display';
  if (/content light/i.test(type)) return 'content-light';
  if (/alternative transfer/i.test(type)) return 'alternative-transfer';
  if (/ambient viewing/i.test(type)) return 'ambient-viewing';
}

function degrees(value: unknown): number | undefined {
  const number =
    typeof value === 'string' && /^-?\d{1,3}(?:\.\d{1,6})?$/.test(value)
      ? Number(value)
      : value;
  if (
    typeof number === 'number' &&
    Number.isFinite(number) &&
    Math.abs(number) <= 360
  )
    return number === 0 ? 0 : number;
}

function videoSideData(
  item: Record<string, unknown>
): ExactSourceVideoSideData | undefined {
  // FFprobe omits the optional JSON array when no stream side data is reported.
  // That does not mean no transform or HDR data exists outside these entries.
  const list = item.side_data_list === undefined ? [] : item.side_data_list;
  if (!Array.isArray(list) || list.length > 24) return;
  const types: string[] = [];
  const markers = new Set<HdrStreamMarker>();
  const rotations: (number | undefined)[] = [];
  let displayMatrixReported = false;
  for (const raw of list) {
    const side = record(raw);
    const type = side.side_data_type;
    if (
      typeof type !== 'string' ||
      !/^[a-zA-Z][a-zA-Z0-9 ._+()/,:-]{0,95}$/.test(type)
    )
      return;
    if (!types.includes(type)) types.push(type);
    if (/^display matrix$/i.test(type)) {
      displayMatrixReported = true;
      rotations.push(degrees(side.rotation));
    }
    const marker = hdrMarker(type);
    if (marker) markers.add(marker);
  }
  const rotationTags = Object.entries(record(item.tags)).filter(
    ([name]) => name.toLowerCase() === 'rotate'
  );
  for (const [, value] of rotationTags) rotations.push(degrees(value));
  const rotation = rotations[0];
  return Object.freeze({
    types: Object.freeze(types),
    displayMatrixReported,
    rotateTagReported: rotationTags.length !== 0,
    rotationDegrees:
      rotation !== undefined && rotations.every((value) => value === rotation)
        ? rotation
        : undefined,
    hdrMarkers: Object.freeze([...markers]),
  });
}

function track(raw: unknown): ExactSourceTrack {
  const item = record(raw);
  const type = item.codec_type;
  const index = item.index;
  if (
    typeof index !== 'number' ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index >= MAX_STREAMS ||
    (type !== 'video' &&
      type !== 'audio' &&
      type !== 'subtitle' &&
      type !== 'data' &&
      type !== 'attachment')
  ) {
    throw new ExactSourceProbeError('inconclusive');
  }
  const disposition = record(item.disposition);
  const pixelFormat = observed(item.pix_fmt);
  const video =
    type === 'video'
      ? ({
          sampleAspectRatio: ratio(item.sample_aspect_ratio, ':'),
          displayAspectRatio: ratio(item.display_aspect_ratio, ':'),
          frameRate: ratio(item.r_frame_rate, '/'),
          averageFrameRate: ratio(item.avg_frame_rate, '/'),
          fieldOrder: fieldOrder(item.field_order),
          ...pixelFacts(pixelFormat, item.bits_per_raw_sample),
          colorRange:
            item.color_range === 'tv' || item.color_range === 'pc'
              ? item.color_range
              : undefined,
          reportedVideoSideData: videoSideData(item),
        } as const)
      : {};
  return Object.freeze({
    index,
    type,
    codec: observed(item.codec_name),
    codecTag: observed(item.codec_tag_string),
    profile: observed(item.profile),
    level: count(item.level),
    width: count(item.width),
    height: count(item.height),
    pixelFormat,
    ...video,
    colorPrimaries: observed(item.color_primaries),
    colorSpace: observed(item.color_space),
    colorTransfer: observed(item.color_transfer),
    bitRate: count(item.bit_rate),
    channels: count(item.channels),
    ...(type === 'audio' && {
      channelLayout:
        item.channel_layout === '5.1(side)'
          ? '5.1(side)'
          : observed(item.channel_layout),
      sampleRate: count(item.sample_rate),
    }),
    default: flag(disposition.default),
    forced: flag(disposition.forced),
    attachedPic: flag(disposition.attached_pic),
  });
}

function observation(
  raw: unknown,
  media: Pick<ExactSourceObservation, 'container' | 'format'>,
  size: number
): ExactSourceObservation {
  const root = record(raw);
  const format = record(root.format);
  const durationSeconds = positive(format.duration);
  if (
    typeof format.format_name !== 'string' ||
    !format.format_name.split(',').includes(media.format) ||
    count(format.size) !== size ||
    !durationSeconds ||
    !Array.isArray(root.streams) ||
    root.streams.length > MAX_STREAMS
  )
    throw new ExactSourceProbeError('inconclusive');
  const tracks = root.streams.map(track);
  if (
    new Set(tracks.map((item) => item.index)).size !== tracks.length ||
    !tracks.some(
      (item) =>
        item.type === 'video' && item.attachedPic === false && item.codec
    )
  ) {
    throw new ExactSourceProbeError('inconclusive');
  }
  return Object.freeze({
    ...media,
    size,
    durationSeconds,
    bitRate: count(format.bit_rate),
    tracks: Object.freeze(tracks),
  });
}

/**
 * Read metadata from one already-authorized, consistent source-byte lease.
 * No source URL or global media cache is accepted. This is bounded observation,
 * not proof that the playback backend supports the source or its constraints.
 */
export class ExactSourceProber {
  private readonly path: string;
  private readonly timeoutMs: number;
  private readonly maxInputBytes: number;
  private readonly maxRanges: number;
  private readonly maxConcurrent: number;
  private active = 0;

  constructor(options: ExactSourceProberOptions) {
    if (!isAbsolute(options.ffprobePath))
      throw new ExactSourceProbeError('invalid-options');
    this.path = options.ffprobePath;
    this.timeoutMs = integerLimit(options.timeoutMs ?? 8000, 1, 20_000);
    this.maxInputBytes = integerLimit(
      options.maxInputBytes ?? 24 * MIB,
      PREFIX_BYTES,
      64 * MIB
    );
    this.maxRanges = integerLimit(options.maxRanges ?? 64, 1, 128);
    this.maxConcurrent = integerLimit(options.maxConcurrent ?? 2, 1, 4);
  }

  async probe(
    reader: FileReader,
    signal?: AbortSignal
  ): Promise<ExactSourceObservation> {
    const size = reader.size;
    if (
      !Number.isSafeInteger(size) ||
      size < 1 ||
      typeof reader.open !== 'function'
    )
      throw new ExactSourceProbeError('invalid-source');
    const exactReader = {
      size,
      open: reader.open.bind(reader),
      onRead: reader.onRead?.bind(reader),
    };
    if (signal?.aborted) throw new ExactSourceProbeError('cancelled');
    if (this.active >= this.maxConcurrent)
      throw new ExactSourceProbeError('busy');
    this.active++;
    const controller = new AbortController();
    const cancelled = () =>
      controller.abort(new ExactSourceProbeError('cancelled'));
    const timer = setTimeout(
      () => controller.abort(new ExactSourceProbeError('timeout')),
      this.timeoutMs
    );
    signal?.addEventListener('abort', cancelled, { once: true });
    const input = new InputBudget(
      exactReader,
      controller,
      this.maxInputBytes,
      this.maxRanges
    );
    let cleanupTimer: NodeJS.Timeout | undefined;
    let trackCleanup = false;
    try {
      const prefix = await awaitAbort(
        input.prefix(controller.signal),
        controller.signal
      );
      const media = classify(prefix);
      const result = await withLoopbackUrl(input.reader, (url) =>
        runNative(this.path, url, media.format, this.maxInputBytes, controller)
      );
      if (controller.signal.aborted) throw failure(controller.signal);
      return observation(result, media, input.reader.size);
    } catch (error) {
      if (controller.signal.aborted) throw failure(controller.signal);
      if (error instanceof ExactSourceProbeError) throw error;
      if (error instanceof HttpSourceError)
        throw new ExactSourceProbeError(
          'input-read',
          error.reason,
          error.policyDetail,
          error.httpStatus
        );
      throw new ExactSourceProbeError('inconclusive');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancelled);
      const cleanup = input.stop();
      try {
        await Promise.race([
          cleanup,
          new Promise<never>((_resolve, reject) => {
            cleanupTimer = setTimeout(
              () => reject(new ExactSourceProbeError('input-cleanup-timeout')),
              CLEANUP_TIMEOUT_MS
            );
          }),
        ]);
      } catch (error) {
        trackCleanup = true;
        void cleanup.then(() => {
          this.active--;
        });
        throw error;
      } finally {
        clearTimeout(cleanupTimer);
        if (!trackCleanup) this.active--;
      }
    }
  }
}
