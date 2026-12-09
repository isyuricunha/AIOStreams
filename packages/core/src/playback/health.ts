import { createHmac, randomBytes } from 'node:crypto';
import { HttpSourceError } from './http-source.js';
import type { TlsFailure } from './tls-evidence.js';

/** Opaque scopes must change when the principal, upstream credentials, or outbound policy changes. */
export interface HealthSource {
  readonly principalScope: string;
  readonly credentialScope: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * The caller supplies an authorized transport, not an arbitrary URL fetcher.
 * It owns destination, redirect, credential and network policies, requests only
 * the prefix (Range: bytes=0-(byteLimit-1), identity encoding), and honors abort.
 * Never expand playlists in this request.
 */
export type AuthorizedProbeTransport = (
  source: HealthSource,
  request: { byteLimit: number; signal: AbortSignal }
) => Promise<Response>;

type Medium = 'iso-bmff' | 'ebml' | 'mpeg-ts' | 'hls';
type Classification =
  | {
      verdict: 'reachable-media-candidate';
      reason: 'media-prefix';
      medium: Medium;
    }
  | {
      verdict: 'unavailable';
      reason: 'access-denied' | 'missing' | 'error-document';
    }
  | {
      verdict: 'inconclusive';
      reason:
        | 'cancelled'
        | 'timeout'
        | 'busy'
        | 'transport'
        | TlsFailure
        | 'http-status'
        | 'invalid-range'
        | 'unrecognized';
    };

export type StreamHealth = Readonly<
  Classification & {
    range: 'supported' | 'ignored' | 'unknown';
    /** Only a safe disposition category, never an upstream filename. */
    disposition?: 'inline' | 'attachment';
    observedAt: number;
    latencyMs: number;
  }
>;

export interface HealthOptions {
  maxConcurrent?: number;
  maxEntries?: number;
  byteLimit?: number;
  timeoutMs?: number;
  positiveTtlMs?: number;
  negativeTtlMs?: number;
}

const busy = { verdict: 'inconclusive', reason: 'busy' } as const;
const cancelled = { verdict: 'inconclusive', reason: 'cancelled' } as const;
const timedOut = { verdict: 'inconclusive', reason: 'timeout' } as const;
const invalidRange = {
  verdict: 'inconclusive',
  reason: 'invalid-range',
} as const;
const unsupported = {
  verdict: 'inconclusive',
  reason: 'unrecognized',
} as const;

function observed(
  start: number,
  value: Classification,
  range: StreamHealth['range'] = 'unknown',
  disposition?: StreamHealth['disposition']
): StreamHealth {
  return Object.freeze({
    ...value,
    range,
    ...(disposition ? { disposition } : {}),
    observedAt: Date.now(),
    latencyMs: Math.max(0, Math.round(performance.now() - start)),
  });
}

function bounded(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  const result = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(result) || result < min || result > max)
    throw new RangeError('Invalid stream health limit');
  return result;
}

function classify(prefix: Buffer, mime: string): Classification {
  const ascii = prefix.toString('latin1');
  let medium: Medium | undefined;
  // Hints only: an initialization box, header or playlist is not proof of decodability.
  if (
    prefix.length >= 16 &&
    ascii.slice(4, 8) === 'ftyp' &&
    prefix.readUInt32BE(0) >= 16
  )
    medium = 'iso-bmff';
  else if (prefix.length >= 8 && prefix.readUInt32BE(0) === 0x1a45dfa3)
    medium = 'ebml';
  else if (prefix[0] === 0x47 && prefix[188] === 0x47 && prefix[376] === 0x47)
    medium = 'mpeg-ts';
  else if (/^#EXTM3U\r?\n/.test(ascii) && /^#EXT-X-[A-Z]/m.test(ascii))
    medium = 'hls';
  if (medium)
    return {
      verdict: 'reachable-media-candidate',
      reason: 'media-prefix',
      medium,
    };
  const text = prefix.toString('utf8').trimStart();
  if (
    /^<(?:!doctype\s+html\b|html\b|head\b|body\b)/i.test(text) ||
    /^(?:\{\s*(?:"|\})|\[\s*(?:\{|\]|"))/.test(text) ||
    (mime === 'application/json' && /^[{[]/.test(text))
  ) {
    return { verdict: 'unavailable', reason: 'error-document' };
  }
  return unsupported;
}

function discard(response: Response) {
  void response.body?.cancel().catch(() => {});
}

/** Do not wait for the next chunk once the prefix is full, including exact-size reads. */
async function readPrefix(
  response: Response,
  budget: number,
  signal: AbortSignal,
  deadline: number
): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  const out = Buffer.alloc(budget);
  let written = 0;
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (
      written < budget &&
      !signal.aborted &&
      performance.now() < deadline
    ) {
      const { value, done } = await reader.read();
      if (done) break;
      const length = Math.min(budget - written, value.length);
      out.set(value.subarray(0, length), written);
      written += length;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
  return out.subarray(0, written);
}

async function inspect(
  response: Response,
  byteLimit: number,
  signal: AbortSignal,
  start: number,
  deadline: number
): Promise<StreamHealth> {
  if (performance.now() >= deadline) {
    discard(response);
    return observed(start, timedOut);
  }
  const status = response.status;
  if (signal.aborted || (status !== 200 && status !== 206)) {
    discard(response);
    if (signal.aborted) return observed(start, cancelled);
    if (status === 401 || status === 403)
      return observed(start, {
        verdict: 'unavailable',
        reason: 'access-denied',
      });
    if (status === 404 || status === 410)
      return observed(start, { verdict: 'unavailable', reason: 'missing' });
    return observed(start, { verdict: 'inconclusive', reason: 'http-status' });
  }
  const range = status === 206 ? 'supported' : 'ignored';
  let budget = byteLimit;
  if (status === 206) {
    const match = /^bytes 0-(\d+)\/(\d+|\*)$/i.exec(
      response.headers.get('content-range') ?? ''
    );
    const end = match ? Number(match[1]) : NaN;
    const total = match?.[2] === '*' ? Infinity : Number(match?.[2]);
    if (
      !Number.isSafeInteger(end) ||
      end >= byteLimit ||
      (match?.[2] !== '*' && !Number.isSafeInteger(total)) ||
      !(end < total)
    ) {
      discard(response);
      return observed(start, invalidRange);
    }
    budget = end + 1;
  }
  const prefix = await readPrefix(response, budget, signal, deadline);
  if (performance.now() >= deadline) return observed(start, timedOut);
  if (signal.aborted) return observed(start, cancelled);
  if (status === 206 && prefix.length !== budget)
    return observed(start, invalidRange);
  const disposition = response.headers
    .get('content-disposition')
    ?.split(';')[0]
    .trim()
    .toLowerCase();
  return observed(
    start,
    classify(
      prefix,
      (response.headers.get('content-type') ?? '')
        .split(';')[0]
        .trim()
        .toLowerCase()
    ),
    range,
    disposition === 'attachment' || disposition === 'inline'
      ? disposition
      : undefined
  );
}

type Subscriber = (result: StreamHealth) => void;
interface Flight {
  controller: AbortController;
  subscribers: Set<Subscriber>;
  started: number;
}

export class StreamHealthEngine {
  private readonly secret = randomBytes(32);
  private readonly flights = new Map<string, Flight>();
  private readonly cache = new Map<
    string,
    { result: StreamHealth; expires: number }
  >();
  private readonly limits: Required<HealthOptions>;
  private readonly transport: AuthorizedProbeTransport;

  constructor(
    transport: AuthorizedProbeTransport,
    options: HealthOptions = {}
  ) {
    this.transport = transport;
    this.limits = {
      maxConcurrent: bounded(options.maxConcurrent, 4, 1, 32),
      maxEntries: bounded(options.maxEntries, 256, 0, 4096),
      byteLimit: bounded(options.byteLimit, 4096, 16, 16384),
      timeoutMs: bounded(options.timeoutMs, 2000, 1, 10000),
      positiveTtlMs: bounded(options.positiveTtlMs, 20000, 0, 300000),
      negativeTtlMs: bounded(options.negativeTtlMs, 4000, 0, 60000),
    };
  }

  probe(input: HealthSource, signal?: AbortSignal): Promise<StreamHealth> {
    const start = performance.now();
    if (signal?.aborted) return Promise.resolve(observed(start, cancelled));
    if (!input.principalScope || !input.credentialScope)
      throw new TypeError('Missing stream health scope');
    // Snapshot once: changing a URL or headers after lookup must not change the observation.
    const source = Object.freeze({
      principalScope: input.principalScope,
      credentialScope: input.credentialScope,
      url: input.url,
      headers: Object.freeze({ ...input.headers }),
    });
    // Preserve order too: differently cased repeats can be combined in order on the wire.
    const orderedHeaders = Object.entries(source.headers);
    const key = createHmac('sha256', this.secret)
      .update(
        JSON.stringify([
          source.principalScope,
          source.credentialScope,
          source.url,
          orderedHeaders,
        ])
      )
      .digest('hex');
    const cached = this.cache.get(key);
    if (cached && cached.expires > start) return Promise.resolve(cached.result);
    if (cached) this.cache.delete(key);

    let flight = this.flights.get(key);
    if (!flight && this.flights.size >= this.limits.maxConcurrent)
      return Promise.resolve(observed(start, busy));
    if (
      flight &&
      (flight.controller.signal.aborted || flight.subscribers.size >= 32)
    )
      return Promise.resolve(observed(start, busy));
    if (!flight) {
      flight = {
        controller: new AbortController(),
        subscribers: new Set(),
        started: start,
      };
      this.flights.set(key, flight);
      // Subscribe before the transport can settle or synchronously reject.
      const pending = this.subscribe(flight, signal);
      void this.run(key, source, flight);
      return pending;
    }
    return this.subscribe(flight, signal);
  }

  private subscribe(
    flight: Flight,
    signal?: AbortSignal
  ): Promise<StreamHealth> {
    return new Promise((resolve) => {
      const finish: Subscriber = (result) => {
        signal?.removeEventListener('abort', onAbort);
        flight.subscribers.delete(finish);
        resolve(result);
      };
      const onAbort = () => {
        finish(observed(flight.started, cancelled));
        if (!flight.subscribers.size) flight.controller.abort();
      };
      flight.subscribers.add(finish);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async run(
    key: string,
    source: HealthSource,
    flight: Flight
  ): Promise<void> {
    const { controller, started, subscribers } = flight;
    const finish = (result: StreamHealth) => {
      for (const subscriber of subscribers) subscriber(result);
    };
    const timer = setTimeout(() => {
      controller.abort();
      finish(observed(started, timedOut));
    }, this.limits.timeoutMs);
    try {
      const response = await this.transport(source, {
        byteLimit: this.limits.byteLimit,
        signal: controller.signal,
      });
      const result = await inspect(
        response,
        this.limits.byteLimit,
        controller.signal,
        started,
        started + this.limits.timeoutMs
      );
      if (!controller.signal.aborted) {
        const ttl =
          result.verdict === 'reachable-media-candidate'
            ? this.limits.positiveTtlMs
            : result.verdict === 'unavailable'
              ? this.limits.negativeTtlMs
              : 0;
        if (ttl && this.limits.maxEntries) {
          if (this.cache.size >= this.limits.maxEntries)
            this.cache.delete(this.cache.keys().next().value!);
          this.cache.set(key, { result, expires: performance.now() + ttl });
        }
        finish(result);
      }
    } catch (error) {
      const reason =
        error instanceof HttpSourceError &&
        (error.reason === 'tls-untrusted' ||
          error.reason === 'tls-expired' ||
          error.reason === 'tls-identity' ||
          error.reason === 'tls-invalid')
          ? error.reason
          : 'transport';
      if (!controller.signal.aborted)
        finish(observed(started, { verdict: 'inconclusive', reason }));
    } finally {
      clearTimeout(timer);
      // A transport ignoring its abort keeps its slot until it settles. Releasing
      // early would turn repeated timeouts into unbounded background operations.
      this.flights.delete(key);
    }
  }
}
