import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import type { HlsInputFormat } from './hls-worker.js';
import type { HlsContainer, HlsOutputSupport } from './plan.js';

export interface LocalFfmpegDiscoveryOptions {
  /** Operator-owned executable, never a request parameter. */
  ffmpegPath: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** What this executable positively lists, not proof of a real device play or sample decode. */
export interface LocalFfmpegCapabilities {
  readonly inputFormats: readonly HlsInputFormat[];
  readonly hlsContainers: readonly HlsContainer[];
  readonly softwareEncoders: {
    readonly video?: 'libx264';
    readonly audio?: 'aac';
  };
  readonly softwareDecoderCodecs: {
    readonly video: readonly string[];
    readonly audio: readonly string[];
  };
  readonly bitstreamFilters: {
    readonly h264Mp4ToAnnexB: boolean;
    readonly aacAdtsToAsc: boolean;
  };
}

export interface LocalFfmpegSource {
  readonly format: HlsInputFormat;
  /** Exact selected indexed track codec, as observed by the protected probe. */
  readonly videoCodec?: string;
  /** Explicit null means no selected audio; missing is not positive evidence. */
  readonly audioCodec?: string | null;
}

type DiscoveryFailure =
  | 'invalid-options'
  | 'backend-unavailable'
  | 'backend-failed'
  | 'output-limit'
  | 'cancelled'
  | 'timeout';

export class LocalFfmpegDiscoveryError extends Error {
  constructor(readonly code: DiscoveryFailure) {
    super(`Local FFmpeg capabilities: ${code}`);
    this.name = 'LocalFfmpegDiscoveryError';
  }
}

const MAX_OUTPUT = 256 * 1024;

// These are software implementations of media codecs, not device or driver
// wrappers. A name ending in nvenc/vaapi/qsv/cuda therefore never counts here.
const SOFTWARE_VIDEO = [
  ['h264', ['h264']],
  ['hevc', ['hevc']],
  ['av1', ['av1', 'libdav1d', 'libaom-av1']],
  ['vp8', ['vp8', 'libvpx']],
  ['vp9', ['vp9', 'libvpx-vp9']],
  ['mpeg2video', ['mpeg2video']],
  ['mpeg4', ['mpeg4']],
  ['vc1', ['vc1']],
  ['ffv1', ['ffv1']],
] as const;

const SOFTWARE_AUDIO = [
  ['aac', ['aac', 'aac_fixed', 'libfdk_aac']],
  ['ac3', ['ac3', 'ac3_fixed']],
  ['eac3', ['eac3']],
  ['dts', ['dca']],
  ['truehd', ['truehd']],
  ['flac', ['flac']],
  ['mp3', ['mp3', 'mp3float']],
  ['opus', ['opus', 'libopus']],
  ['vorbis', ['vorbis', 'libvorbis']],
  ['alac', ['alac']],
  ['pcm_s16le', ['pcm_s16le']],
  ['pcm_s24le', ['pcm_s24le']],
  ['pcm_f32le', ['pcm_f32le']],
] as const;

function reason(signal: AbortSignal): LocalFfmpegDiscoveryError {
  return signal.reason instanceof LocalFfmpegDiscoveryError
    ? signal.reason
    : new LocalFfmpegDiscoveryError('cancelled');
}

async function nativeInfo(
  path: string,
  args: readonly string[],
  controller: AbortController
): Promise<string> {
  const { signal } = controller;
  if (signal.aborted) throw reason(signal);
  const child = spawn(path, ['-hide_banner', '-nostdin', ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
    env: { LANG: 'C', LC_ALL: 'C' },
  });
  let spawnFailed = false;
  let kill: NodeJS.Timeout | undefined;
  let bytes = 0;
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const receive = (target: Buffer[]) => (chunk: Buffer) => {
    if (signal.aborted) return;
    if (bytes + chunk.length > MAX_OUTPUT) {
      controller.abort(new LocalFfmpegDiscoveryError('output-limit'));
      return;
    }
    bytes += chunk.length;
    target.push(chunk);
  };
  child.stdout.on('data', receive(stdout));
  child.stderr.on('data', receive(stderr));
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
        if (signal.aborted) reject(reason(signal));
        else if (spawnFailed)
          reject(new LocalFfmpegDiscoveryError('backend-unavailable'));
        else if (code !== 0)
          reject(new LocalFfmpegDiscoveryError('backend-failed'));
        else resolve();
      });
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
    });
  } finally {
    signal.removeEventListener('abort', stop);
    clearTimeout(kill);
  }
  // Keep the documented stdout/stderr variations separate from chunk timing.
  return `${Buffer.concat(stdout).toString('utf8')}\n${Buffer.concat(stderr).toString('utf8')}`;
}

function listedFormats(text: string) {
  const inputs = new Set<string>();
  const outputs = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    // FFmpeg 6.1 prints D/E only. FFmpeg 7.1 can add a third device flag;
    // a blank newer flag is indistinguishable from column spacing.
    const match =
      /^[ \t]([D ])([E ])([d.]?)[ \t]+([a-z0-9_-]+(?:,[a-z0-9_-]+)*)(?:[ \t]|$)/.exec(
        line
      );
    if (!match || match[3] === 'd') continue;
    for (const name of match[4].split(',')) {
      if (match[1] === 'D') inputs.add(name);
      if (match[2] === 'E') outputs.add(name);
    }
  }
  return { inputs, outputs };
}

function listedCodecs(text: string) {
  const video = new Set<string>();
  const audio = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s([VA])[A-Z.]{5}\s+([a-z0-9_-]+)(?:\s|$)/.exec(line);
    if (match) (match[1] === 'V' ? video : audio).add(match[2]);
  }
  return { video, audio };
}

function hasDuplexHttp(text: string): boolean {
  const input = new Set<string>();
  const output = new Set<string>();
  let section: Set<string> | undefined;
  for (const line of text.split(/\r?\n/)) {
    const name = line.trim();
    if (name === 'Input:') section = input;
    else if (name === 'Output:') section = output;
    else if (/^[a-z0-9_]+$/.test(name)) section?.add(name);
  }
  return ['http', 'tcp'].every((name) => input.has(name) && output.has(name));
}

function hlsVariants(opts: string, formats: Set<string>): HlsContainer[] {
  const rows = opts.split(/\r?\n/);
  const option = (name: string) =>
    rows.some((line) => line.trimStart().startsWith(`-${name} `));
  const value = (name: string) =>
    rows.some((line) =>
      new RegExp(`^\\s+${name}\\s+\\d+\\s+E[.A-Z]+\\s`).test(line)
    );
  if (
    !/^Muxer hls\s/m.test(opts) ||
    !value('event') ||
    ![
      'hls_segment_type',
      'hls_playlist_type',
      'hls_segment_filename',
      'hls_time',
      'method',
      'http_persistent',
      'hls_fmp4_init_filename',
    ].every(option)
  )
    return [];
  const variants: HlsContainer[] = [];
  if (value('mpegts') && formats.has('mpegts')) variants.push('mpegts');
  if (value('fmp4') && formats.has('mp4')) variants.push('fmp4');
  return variants;
}

function listedDecoderCodecs(
  discovered: Set<string>,
  known: readonly (readonly [string, readonly string[]])[]
): readonly string[] {
  return Object.freeze(
    known
      .filter(([, names]) => names.some((name) => discovered.has(name)))
      .map(([codec]) => codec)
  );
}

/**
 * Inspect an operator binary with one cumulative deadline. This never inspects
 * media, inherits proxy/credential environment, starts hardware, or claims
 * runtime compatibility. The caller should reuse a snapshot for a binary rather
 * than probe it for every request.
 */
export async function discoverLocalFfmpegCapabilities(
  options: LocalFfmpegDiscoveryOptions
): Promise<LocalFfmpegCapabilities> {
  const { ffmpegPath, signal } = options;
  const timeout = options.timeoutMs ?? 5000;
  if (
    !isAbsolute(ffmpegPath) ||
    !Number.isSafeInteger(timeout) ||
    timeout < 1 ||
    timeout > 20_000
  )
    throw new LocalFfmpegDiscoveryError('invalid-options');
  if (signal?.aborted) throw new LocalFfmpegDiscoveryError('cancelled');
  const controller = new AbortController();
  const abort = () =>
    controller.abort(new LocalFfmpegDiscoveryError('cancelled'));
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new LocalFfmpegDiscoveryError('timeout')),
    timeout
  );
  const inspect = (...args: string[]) =>
    nativeInfo(ffmpegPath, args, controller);
  try {
    const formats = listedFormats(await inspect('-formats'));
    const protocols = hasDuplexHttp(await inspect('-protocols'));
    const encoders = listedCodecs(await inspect('-encoders'));
    const decoders = listedCodecs(await inspect('-decoders'));
    const filters = (await inspect('-bsfs'))
      .split(/\r?\n/)
      .map((line) => line.trim());
    const containers =
      protocols && formats.outputs.has('hls')
        ? hlsVariants(await inspect('-h', 'muxer=hls'), formats.outputs)
        : [];
    const allowlisted: readonly HlsInputFormat[] = [
      'mov',
      'matroska',
      'mpegts',
    ];
    return Object.freeze({
      inputFormats: Object.freeze(
        allowlisted.filter((format) => formats.inputs.has(format))
      ),
      hlsContainers: Object.freeze(containers),
      softwareEncoders: Object.freeze({
        ...(encoders.video.has('libx264') && { video: 'libx264' as const }),
        ...(encoders.audio.has('aac') && { audio: 'aac' as const }),
      }),
      softwareDecoderCodecs: Object.freeze({
        video: listedDecoderCodecs(decoders.video, SOFTWARE_VIDEO),
        audio: listedDecoderCodecs(decoders.audio, SOFTWARE_AUDIO),
      }),
      bitstreamFilters: Object.freeze({
        h264Mp4ToAnnexB: filters.includes('h264_mp4toannexb'),
        aacAdtsToAsc: filters.includes('aac_adtstoasc'),
      }),
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

/**
 * Project the discovered worker capabilities onto a single observed source.
 * This is an upper bound, not permission to advertise a transform. Verify
 * profile, tracks, backend runtime health and client playback separately.
 */
export function localFfmpegOutputs(
  capabilities: LocalFfmpegCapabilities,
  source: LocalFfmpegSource
): Readonly<Partial<Record<HlsContainer, HlsOutputSupport>>> {
  const outputs: Partial<Record<HlsContainer, HlsOutputSupport>> = {};
  if (
    !capabilities.inputFormats.includes(source.format) ||
    !source.videoCodec ||
    source.audioCodec === undefined
  )
    return Object.freeze(outputs);
  const lanes = (supported: boolean, codec: string) =>
    Object.freeze(supported ? [codec] : []);
  for (const container of capabilities.hlsContainers) {
    const requiresAnnexB = container === 'mpegts' && source.format !== 'mpegts';
    const requiresAsc = container === 'fmp4' && source.format === 'mpegts';
    outputs[container] = Object.freeze({
      videoCopy: lanes(
        source.videoCodec === 'h264' &&
          (!requiresAnnexB || capabilities.bitstreamFilters.h264Mp4ToAnnexB),
        'h264'
      ),
      audioCopy: lanes(
        source.audioCodec === 'aac' &&
          (!requiresAsc || capabilities.bitstreamFilters.aacAdtsToAsc),
        'aac'
      ),
      videoEncode: lanes(
        capabilities.softwareEncoders.video === 'libx264' &&
          capabilities.softwareDecoderCodecs.video.includes(source.videoCodec),
        'h264'
      ),
      audioEncode: lanes(
        capabilities.softwareEncoders.audio === 'aac' &&
          !!source.audioCodec &&
          capabilities.softwareDecoderCodecs.audio.includes(source.audioCodec),
        'aac'
      ),
    });
  }
  return Object.freeze(outputs);
}
