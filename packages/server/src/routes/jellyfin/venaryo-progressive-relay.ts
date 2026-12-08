import { Readable } from 'node:stream';
import type { ProgressiveHttpReader } from '@aiostreams/core';

/** Keep every upstream range within the existing transport's default bound. */
const CHUNK_BYTES = 4 * 1024 * 1024;

export interface RelayRange {
  readonly start: number;
  readonly end: number;
  readonly partial: boolean;
}

/** RFC 9110 single byte ranges only. End is exclusive internally. */
export function relayRange(
  size: number,
  value: string | undefined
): RelayRange | undefined {
  if (!Number.isSafeInteger(size) || size <= 0) return;
  if (value === undefined) return { start: 0, end: size, partial: false };
  if (value.length > 64) return;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return;
    return { start: Math.max(0, size - suffix), end: size, partial: true };
  }
  const start = Number(match[1]);
  const last = match[2] ? Number(match[2]) : size - 1;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(last) ||
    start >= size ||
    last < start
  )
    return;
  return { start, end: Math.min(size - 1, last) + 1, partial: true };
}

/** Open the first upstream range before sending response headers. Each subsequent
 * read is bounded, with backpressure, cancellation and exact-length checks. */
export async function openRelayRange(
  reader: ProgressiveHttpReader,
  range: RelayRange,
  signal: AbortSignal,
  authorizeNext?: () => Promise<boolean>
): Promise<Readable> {
  const { start, end } = range;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start ||
    end > reader.size
  )
    throw new RangeError('Invalid media range');
  signal.throwIfAborted();
  const controller = new AbortController();
  const lifetime = AbortSignal.any([signal, controller.signal]);
  let upstream: Readable | undefined;
  let offset = start;
  let stop = Math.min(end, start + CHUNK_BYTES);
  upstream = await reader.open(offset, stop, lifetime);
  const initial = upstream;
  async function* read() {
    try {
      while (offset < end) {
        lifetime.throwIfAborted();
        const current = upstream!;
        let count = 0;
        try {
          for await (const value of current) {
            lifetime.throwIfAborted();
            if (!Buffer.isBuffer(value)) throw new Error('Invalid media bytes');
            count += value.length;
            if (count > stop - offset) throw new Error('Invalid media length');
            yield value;
          }
          if (count !== stop - offset) throw new Error('Truncated media range');
        } finally {
          current.destroy();
        }
        offset = stop;
        if (offset < end) {
          if (authorizeNext && !(await authorizeNext()))
            throw new Error('Media session ended');
          lifetime.throwIfAborted();
          stop = Math.min(end, offset + CHUNK_BYTES);
          upstream = await reader.open(offset, stop, lifetime);
        }
      }
    } finally {
      upstream?.destroy();
    }
  }
  const stream = Readable.from(read(), { objectMode: false });
  const abort = () => stream.destroy(new Error('Media request cancelled'));
  stream.on('error', () => {});
  stream.once('close', () => {
    controller.abort();
    initial.destroy();
    upstream?.destroy();
    signal.removeEventListener('abort', abort);
  });
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  return stream;
}
