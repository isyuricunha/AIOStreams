import { X509Certificate } from 'node:crypto';
import { getCACertificates } from 'node:tls';
import { lookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { addAbortSignal, Readable } from 'node:stream';
import {
  mkdtemp,
  open,
  unlink,
  rmdir,
  statfs,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool, type Dispatcher } from 'undici';
import type { AuthorizedProbeTransport, HealthSource } from './health.js';
import { tlsFailure, type TlsFailure } from './tls-evidence.js';

/** Operator-owned configuration. Never construct a grant from a discovered source. */
export interface HttpSourceGrant {
  principalScope: string;
  credentialScope: string;
  /** Exact origin, not a URL prefix, wildcard, or hostname suffix. */
  origin: string;
  /** Optional exact unicast address, required for private routing. TLS still verifies the origin. */
  pinnedAddress?: string;
  allowInsecureHttp?: boolean;
  /** Independently approved CA/certificate, for this exact public HTTPS origin only. */
  tlsCa?: string;
  /** Source headers allowed to travel to this origin, for this principal and credential set. */
  headers?: readonly string[];
}

export interface HttpSourceOptions {
  timeoutMs?: number;
  maxConcurrent?: number;
  maxRangeBytes?: number;
  /** Credentialed, exact-representation readers must never follow a redirect. */
  rejectRedirects?: boolean;
  /** Internal resolved-source lane; never enable for client-submitted URLs. */
  resolvedPublic?: {
    readonly excludedOrigin: string;
    /** Operator opt-in, only for the server-resolved public media lane. */
    readonly tlsCompatibility?: boolean;
    readonly onTlsCompatibility?: (reason: TlsFailure) => void;
  };
}

export interface ProgressiveHttpReader {
  readonly size: number;
  open(start: number, end: number, signal: AbortSignal): Promise<Readable>;
}

export interface SequentialHttpReader extends ProgressiveHttpReader {
  /** Unlock reads beyond the bounded metadata window only when a worker starts. */
  enablePlayback(): void;
  close(): Promise<void>;
}

export interface HttpSequentialOpeningOptions {
  readonly signal: AbortSignal;
  readonly maxBytes: number;
  readonly probeBytes: number;
  /** Worst-case shared temporary filesystem budget for worker artifacts. */
  readonly reservedOutputBytes?: number;
}

export interface HttpProgressiveOpeningOptions {
  /** Cancels inspection before it returns an admitted representation. */
  readonly signal: AbortSignal;
  /** Owns future range reads; defaults to the opening signal. */
  readonly leaseSignal?: AbortSignal;
}

export type HttpProgressiveOpening =
  | { readonly kind: 'opened'; readonly reader: ProgressiveHttpReader }
  | {
      readonly kind: 'inconclusive';
      readonly reason: HttpSourceError['reason'];
    };

export interface HttpSourceReader {
  probeTransport: AuthorizedProbeTransport;
  openProgressiveReader(
    source: HealthSource,
    signal: AbortSignal
  ): Promise<ProgressiveHttpReader>;
  /**
   * Inspects the actual opening once. An opened reader binds the representation,
   * not decodability or downstream compatibility. An origin grant authorizes the
   * destination, not a provider-specific proof of absence.
   */
  inspectProgressiveOpening(
    source: HealthSource,
    options: HttpProgressiveOpeningOptions
  ): Promise<HttpProgressiveOpening>;
  /** Explicit playback only; one finite public representation, never a health probe. */
  openSequentialReader(
    source: HealthSource,
    options: HttpSequentialOpeningOptions
  ): Promise<SequentialHttpReader>;
  close(): Promise<void>;
}

/** Stable, non-sensitive evidence. These codes describe policy decisions,
 * not upstream content availability or permission to relax a policy. */
export type HttpSourcePolicyDetail =
  | 'invalid-url'
  | 'unsafe-url'
  | 'dns-host-mismatch'
  | 'dns-resolution-failed'
  | 'dns-nonpublic'
  | 'dns-family-unavailable'
  | 'public-scope-invalid'
  | 'public-origin-excluded'
  | 'public-port-disallowed'
  | 'public-address-nonpublic'
  | 'header-count'
  | 'header-disallowed'
  | 'header-duplicate'
  | 'header-invalid'
  | 'grant-missing'
  | 'redirect-disabled'
  | 'redirect-location-missing'
  | 'redirect-limit'
  | 'redirect-origin-disallowed'
  | 'redirect-downgrade'
  | 'sequential-not-public';

export class HttpSourceError extends Error {
  constructor(
    readonly reason:
      | 'not-authorized'
      | 'busy'
      | 'cancelled'
      | 'timeout'
      | 'transport'
      | 'invalid-range'
      | 'range-ignored'
      | 'sequential-limit'
      | 'missing-validator'
      | 'access-denied'
      | 'missing'
      | 'http-status'
      | 'error-document'
      | 'changed'
      | 'unsupported-media'
      | TlsFailure,
    readonly policyDetail?: HttpSourcePolicyDetail,
    readonly httpStatus?: number
  ) {
    super(`HTTP media source: ${reason}`);
    this.name = 'HttpSourceError';
  }
}

const HEADER_ALLOWLIST = new Set([
  'authorization',
  'cookie',
  'referer',
  'origin',
  'user-agent',
  'x-api-key',
]);
const MAX_GRANTS = 32;
const PROBE_LIMIT = 4096;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const PUBLIC_V6 = new BlockList();
PUBLIC_V6.addSubnet('2000::', 3, 'ipv6');
const RESERVED_V6 = new BlockList();
for (const [address, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const) {
  RESERVED_V6.addSubnet(address, prefix, 'ipv6');
}
const RESERVED_V4 = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const) {
  RESERVED_V4.addSubnet(address, prefix, 'ipv4');
}
const PRIVATE_UNICAST = new BlockList();
for (const [address, prefix] of [
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
] as const) {
  PRIVATE_UNICAST.addSubnet(address, prefix, 'ipv4');
}
PRIVATE_UNICAST.addSubnet('fc00::', 7, 'ipv6');

function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !RESERVED_V4.check(address, 'ipv4');
    case 6:
      return (
        PUBLIC_V6.check(address, 'ipv6') && !RESERVED_V6.check(address, 'ipv6')
      );
    default:
      return false;
  }
}

function parsedAddress(address: string): LookupAddress | undefined {
  const family = isIP(address);
  if (family === 0 || address.includes('%')) return undefined;
  if (
    !isPublicAddress(address) &&
    !PRIVATE_UNICAST.check(address, family === 4 ? 'ipv4' : 'ipv6')
  )
    return undefined;
  // Preserve ordinary literals; Node's URL gives one canonical form for IPv6.
  // The public policy does not allow IPv4-mapped IPv6 aliases.
  if (family === 6 && /^(::ffff:|::\d)/i.test(address)) return undefined;
  const canonical =
    family === 4
      ? address
      : new URL(`http://[${address}]`).hostname.slice(1, -1);
  if (canonical.startsWith('::ffff:')) return undefined;
  return { address: canonical, family };
}

function limit(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  const number = value ?? fallback;
  if (!Number.isSafeInteger(number) || number < min || number > max)
    throw new RangeError('Invalid HTTP media limit');
  return number;
}

function mediaUrl(value: string, base?: URL): URL {
  if (typeof value !== 'string' || value.length === 0 || value.length > 16384)
    throw new HttpSourceError('not-authorized', 'invalid-url');
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    throw new HttpSourceError('not-authorized', 'invalid-url');
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.hash ||
    host === 'localhost' ||
    host.endsWith('.localhost')
  )
    throw new HttpSourceError('not-authorized', 'unsafe-url');
  return url;
}

function sameWireHost(a: string, b: string): boolean {
  return (
    a.replace(/^\[|\]$/g, '').toLowerCase() ===
    b.replace(/^\[|\]$/g, '').toLowerCase()
  );
}

function restrictedLookup(origin: URL, pinned?: LookupAddress): LookupFunction {
  return (hostname, options, resolve) => {
    const refuse = (detail: HttpSourcePolicyDetail) =>
      resolve(new HttpSourceError('not-authorized', detail), '', 0);
    if (!sameWireHost(hostname, origin.hostname))
      return refuse('dns-host-mismatch');
    const deliver = (addresses: LookupAddress[]) => {
      const compatible = options.family
        ? addresses.filter((a) => a.family === options.family)
        : addresses;
      if (!compatible.length) return refuse('dns-family-unavailable');
      if (options.all) resolve(null, compatible);
      else resolve(null, compatible[0].address, compatible[0].family);
    };
    if (pinned) return deliver([pinned]);
    // Check every result in the lookup consumed by the socket, not a separate preflight DNS query.
    lookup(hostname, { all: true }, (error, addresses) => {
      if (error || !addresses.length) return refuse('dns-resolution-failed');
      if (addresses.some((a) => !isPublicAddress(a.address)))
        return refuse('dns-nonpublic');
      deliver(addresses);
    });
  };
}

interface Grant {
  origin: URL;
  principalScope: string;
  credentialScope: string;
  headers: Set<string>;
  pinned?: LookupAddress;
  resolvedPublic?: true;
  tlsCa?: string;
}

function approvedGrant(input: HttpSourceGrant): Grant {
  const origin = mediaUrl(input.origin);
  const pinned =
    input.pinnedAddress === undefined
      ? undefined
      : parsedAddress(input.pinnedAddress);
  const address = origin.hostname.replace(/^\[|\]$/g, '');
  if (
    origin.pathname !== '/' ||
    origin.search ||
    (input.pinnedAddress !== undefined && !pinned) ||
    (origin.protocol === 'http:' &&
      (input.allowInsecureHttp !== true || !pinned)) ||
    (isIP(address) !== 0 &&
      (pinned ? pinned.address !== address : !isPublicAddress(address))) ||
    !input.principalScope ||
    input.principalScope.length > 256 ||
    !input.credentialScope ||
    input.credentialScope.length > 256
  ) {
    throw new HttpSourceError('not-authorized');
  }
  if (input.tlsCa !== undefined) {
    if (
      input.credentialScope !== 'public-direct' ||
      origin.protocol !== 'https:' ||
      origin.port ||
      pinned ||
      typeof input.tlsCa !== 'string' ||
      input.tlsCa.length > 8192 ||
      !/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\r?\n?$/.test(
        input.tlsCa
      )
    )
      throw new HttpSourceError('not-authorized');
    try {
      new X509Certificate(input.tlsCa);
    } catch {
      throw new HttpSourceError('not-authorized');
    }
  }
  const names = input.headers ?? [];
  if (names.length > HEADER_ALLOWLIST.size)
    throw new HttpSourceError('not-authorized');
  const headers = new Set(names.map((name) => name.toLowerCase()));
  if ([...headers].some((name) => !HEADER_ALLOWLIST.has(name)))
    throw new HttpSourceError('not-authorized');
  return {
    origin,
    pinned,
    ...(input.tlsCa && { tlsCa: input.tlsCa }),
    principalScope: input.principalScope,
    credentialScope: input.credentialScope,
    headers,
  };
}

type WireBody = AsyncIterable<Buffer> & {
  destroy(): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
};
interface WireResponse {
  statusCode: number;
  headers: Dispatcher.ResponseData['headers'];
  body: WireBody;
}
type Send = (
  grant: Grant,
  url: URL,
  headers: Record<string, string>,
  signal: AbortSignal
) => Promise<WireResponse>;

function discard(body: WireBody): void {
  body.on('error', () => {});
  body.destroy();
}

function publicStatusError(status: number): HttpSourceError {
  return new HttpSourceError(
    status === 401 || status === 403
      ? 'access-denied'
      : status === 404 || status === 410
        ? 'missing'
        : status === 412
          ? 'changed'
          : 'http-status',
    undefined,
    status
  );
}

function singleHeader(
  response: WireResponse,
  name: string
): string | undefined {
  const value = response.headers[name];
  if (Array.isArray(value)) throw new HttpSourceError('invalid-range');
  return value;
}

type RepresentationValidator =
  | { readonly kind: 'etag'; readonly value: string }
  | { readonly kind: 'last-modified'; readonly value: string };

type MediaRange = {
  size: number;
  length: number;
  validator?: RepresentationValidator;
};

/** Accept only canonical IMF-fixdate. Never rely on Date.parse's permissive input formats. */
function httpDate(value: string | undefined): number | undefined {
  if (
    !value ||
    !/^[A-Z][a-z]{2}, [0-9]{2} [A-Z][a-z]{2} [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$/.test(
      value
    )
  )
    return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toUTCString() === value
    ? time
    : undefined;
}

function representationValidator(
  response: WireResponse,
  publicSource: boolean
): RepresentationValidator | undefined {
  const tag = singleHeader(response, 'etag');
  if (tag && /^"[\x21\x23-\x7e]{1,254}"$/.test(tag))
    return { kind: 'etag', value: tag };
  // A weak or malformed ETag is not permission to downgrade the validator.
  // The private/explicit-grant lane continues to require a strong ETag.
  if (!publicSource || tag !== undefined) return undefined;
  const modified = singleHeader(response, 'last-modified');
  const last = httpDate(modified);
  const date = httpDate(singleHeader(response, 'date'));
  // RFC 9110 §8.8.2.2 permits a sufficiently separated Date/Last-Modified
  // pair as a strong validator. Use a conservative 60-second margin.
  if (last === undefined || date === undefined || date - last < 60_000)
    return undefined;
  return { kind: 'last-modified', value: modified! };
}
function validRange(
  response: WireResponse,
  start: number,
  end: number,
  publicSource = false,
  inspectValidator = true
): MediaRange {
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(
    singleHeader(response, 'content-range') ?? ''
  );
  const size = Number(range?.[3]);
  const length = Math.min(end, size) - start;
  const advertisedLength = singleHeader(response, 'content-length');
  if (
    response.statusCode !== 206 ||
    !range ||
    !Number.isSafeInteger(size) ||
    size <= start ||
    Number(range[1]) !== start ||
    Number(range[2]) !== start + length - 1 ||
    (advertisedLength !== undefined &&
      (!/^\d+$/.test(advertisedLength) || Number(advertisedLength) !== length))
  ) {
    throw new HttpSourceError('invalid-range');
  }
  return {
    size,
    length,
    ...(inspectValidator && {
      validator: representationValidator(response, publicSource),
    }),
  };
}

function mime(response: WireResponse): string | undefined {
  return singleHeader(response, 'content-type')
    ?.split(';')[0]
    .trim()
    .toLowerCase();
}
function isManifest(contentType?: string): boolean {
  return (
    contentType === 'application/vnd.apple.mpegurl' ||
    contentType === 'application/x-mpegurl' ||
    contentType === 'audio/mpegurl' ||
    contentType === 'audio/x-mpegurl' ||
    contentType === 'application/dash+xml'
  );
}
function isProgressive(prefix: Buffer): boolean {
  return (
    (prefix.length >= 16 &&
      prefix.toString('latin1', 4, 8) === 'ftyp' &&
      prefix.readUInt32BE(0) >= 16) ||
    (prefix.length >= 8 && prefix.readUInt32BE(0) === 0x1a45dfa3) ||
    (prefix[0] === 0x47 && prefix[188] === 0x47 && prefix[376] === 0x47)
  );
}

function resolvedPublicGrant(
  source: HealthSource,
  url: URL,
  excludedOrigin: string
): Grant {
  const address = url.hostname.replace(/^\[|\]$/g, '');
  if (
    source.credentialScope !== 'public-direct' ||
    !source.principalScope ||
    source.principalScope.length > 256
  )
    throw new HttpSourceError('not-authorized', 'public-scope-invalid');
  if (
    url.hostname.replace(/\.$/, '') ===
    new URL(excludedOrigin).hostname.replace(/\.$/, '')
  )
    throw new HttpSourceError('not-authorized', 'public-origin-excluded');
  if (url.port)
    throw new HttpSourceError('not-authorized', 'public-port-disallowed');
  if (isIP(address) !== 0 && !isPublicAddress(address))
    throw new HttpSourceError('not-authorized', 'public-address-nonpublic');
  // The socket's restrictedLookup rejects all non-public DNS answers.
  return {
    origin: new URL(url.origin),
    principalScope: source.principalScope,
    credentialScope: source.credentialScope,
    headers: url.protocol === 'https:' ? HEADER_ALLOWLIST : new Set(),
    resolvedPublic: true,
  };
}

function validatedHeaders(
  source: HealthSource,
  grant: Grant
): Record<string, string> {
  const headers: Record<string, string> = Object.create(null);
  const supplied = Object.entries(source.headers ?? {});
  if (supplied.length > HEADER_ALLOWLIST.size)
    throw new HttpSourceError('not-authorized', 'header-count');
  for (const [key, value] of supplied) {
    const name = key.toLowerCase();
    if (!grant.headers.has(name))
      throw new HttpSourceError('not-authorized', 'header-disallowed');
    if (headers[name] !== undefined)
      throw new HttpSourceError('not-authorized', 'header-duplicate');
    if (
      typeof value !== 'string' ||
      value.length > 8192 ||
      /[\x00-\x1f\x7f\u0100-\uffff]/.test(value)
    )
      throw new HttpSourceError('not-authorized', 'header-invalid');
    headers[name] = value;
  }
  return headers;
}

/** Static eligibility only. No DNS lookup, grant issuance, or network request. */
export function canUseResolvedPublicHttpSource(
  source: HealthSource,
  excludedOrigin: string
): boolean {
  try {
    const url = mediaUrl(source.url);
    validatedHeaders(source, resolvedPublicGrant(source, url, excludedOrigin));
    return true;
  } catch {
    return false;
  }
}

type Authorized = { grant: Grant; url: URL; headers: Record<string, string> };
type Connection = { response: WireResponse; finalUrl: string };
type Scope = { signal: AbortSignal; release(): void };

function safeError(
  error: unknown,
  signal: AbortSignal,
  deadline: AbortSignal
): HttpSourceError {
  if (deadline.aborted) return new HttpSourceError('timeout');
  if (signal.aborted) return new HttpSourceError('cancelled');
  // Undici/socket wrappers may carry our restricted-lookup error as a cause.
  // Inspect only typed, bounded causes; never surface a transport message.
  let cause = error;
  for (let depth = 0; depth < 4; depth++) {
    if (cause instanceof HttpSourceError) return cause;
    if (!(cause instanceof Error)) break;
    cause = cause.cause;
  }
  return new HttpSourceError(tlsFailure(error) ?? 'transport');
}

/** Internal test seam for the single outbound hop. Production always uses the pool below. */
export function createHttpSourceOperations(
  grants: readonly HttpSourceGrant[],
  options: HttpSourceOptions,
  send: Send
): Omit<HttpSourceReader, 'close'> & {
  closeSequentialReader(): Promise<void>;
} {
  if (grants.length > MAX_GRANTS)
    throw new RangeError('Too many HTTP media grants');
  const approved = grants.map(approvedGrant);
  if (
    new Set(
      approved.map((g) =>
        JSON.stringify([g.principalScope, g.credentialScope, g.origin.origin])
      )
    ).size !== approved.length
  )
    throw new HttpSourceError('not-authorized');
  const timeoutMs = limit(options.timeoutMs, 10_000, 1, 30_000);
  const maxConcurrent = limit(options.maxConcurrent, 4, 1, 16);
  const maxRangeBytes = limit(
    options.maxRangeBytes,
    4 * 1024 * 1024,
    PROBE_LIMIT,
    16 * 1024 * 1024
  );
  function resolvePublic(
    source: HealthSource,
    url: URL,
    excludedOrigin: string
  ) {
    const grant = resolvedPublicGrant(source, url, excludedOrigin);
    const tlsCa = approved.find(
      (entry) =>
        entry.principalScope === grant.principalScope &&
        entry.credentialScope === grant.credentialScope &&
        entry.origin.origin === grant.origin.origin
    )?.tlsCa;
    // Copy only the trust anchor, never address pins or header permissions.
    return tlsCa ? { ...grant, tlsCa } : grant;
  }
  let active = 0;
  let closeSequential: (() => Promise<void>) | undefined;
  function authorize(source: HealthSource): Authorized {
    const url = mediaUrl(source.url);
    const grant =
      options.resolvedPublic && source.credentialScope === 'public-direct'
        ? resolvePublic(source, url, options.resolvedPublic.excludedOrigin)
        : approved.find(
            (g) =>
              g.principalScope === source.principalScope &&
              g.credentialScope === source.credentialScope &&
              g.origin.origin === url.origin
          );
    if (!grant) throw new HttpSourceError('not-authorized', 'grant-missing');
    const headers = validatedHeaders(source, grant);
    return { grant, url, headers };
  }
  function scope(parent: AbortSignal): Scope & { deadline: AbortSignal } {
    if (parent.aborted) throw new HttpSourceError('cancelled');
    if (active >= maxConcurrent) throw new HttpSourceError('busy');
    active++;
    const deadline = AbortSignal.timeout(timeoutMs);
    let released = false;
    return {
      deadline,
      signal: AbortSignal.any([parent, deadline]),
      release() {
        if (!released) {
          released = true;
          active--;
        }
      },
    };
  }
  async function connect(
    source: Authorized,
    start: number | undefined,
    end: number | undefined,
    signal: AbortSignal,
    validator?: {
      readonly url: string;
      readonly value: RepresentationValidator;
    }
  ): Promise<Connection> {
    let current = source.url;
    let grant = source.grant;
    const range: Record<string, string> =
      start !== undefined && end !== undefined
        ? { range: `bytes=${start}-${end - 1}` }
        : {};
    let headers: Record<string, string> = {
      ...source.headers,
      'accept-encoding': 'identity',
      ...range,
    };
    for (let hop = 0; ; hop++) {
      signal.throwIfAborted();
      const response = await send(
        grant,
        current,
        {
          ...headers,
          ...(validator?.url === current.href
            ? validator.value.kind === 'etag'
              ? { 'if-match': validator.value.value }
              : { 'if-unmodified-since': validator.value.value }
            : {}),
        },
        signal
      );
      if (!REDIRECTS.has(response.statusCode))
        return { response, finalUrl: current.href };
      discard(response.body);
      const location = singleHeader(response, 'location');
      if (options.rejectRedirects)
        throw new HttpSourceError('not-authorized', 'redirect-disabled');
      if (!location)
        throw new HttpSourceError(
          'not-authorized',
          'redirect-location-missing'
        );
      if (hop >= 2)
        throw new HttpSourceError('not-authorized', 'redirect-limit');
      const next = mediaUrl(location, current);
      if (next.origin !== grant.origin.origin) {
        if (!grant.resolvedPublic || !options.resolvedPublic)
          throw new HttpSourceError(
            'not-authorized',
            'redirect-origin-disallowed'
          );
        if (current.protocol === 'https:' && next.protocol !== 'https:')
          throw new HttpSourceError('not-authorized', 'redirect-downgrade');
        grant = resolvePublic(
          {
            principalScope: grant.principalScope,
            credentialScope: grant.credentialScope,
            url: next.href,
          },
          next,
          options.resolvedPublic.excludedOrigin
        );
        // Never forward provider credentials, referer, or other supplied headers
        // across an origin boundary (including a later redirect back).
        headers = {
          'accept-encoding': 'identity',
          ...range,
        };
      }
      current = next;
    }
  }

  async function collect(
    source: Authorized,
    bytes: number,
    signal: AbortSignal,
    requireRange: boolean
  ) {
    const lifetime = scope(signal);
    let body: WireBody | undefined;
    try {
      const { response, finalUrl } = await connect(
        source,
        0,
        bytes,
        lifetime.signal
      );
      body = response.body;
      if (response.statusCode !== 200 && response.statusCode !== 206) {
        if (requireRange) {
          if (!source.grant.resolvedPublic)
            throw new HttpSourceError('invalid-range');
          throw publicStatusError(response.statusCode);
        }
        if (response.statusCode < 200 || response.statusCode > 599)
          throw new HttpSourceError('transport');
        return { status: response.statusCode, prefix: undefined };
      }
      const encoding = singleHeader(response, 'content-encoding');
      if (encoding && encoding.toLowerCase() !== 'identity')
        throw new HttpSourceError('unsupported-media');
      const contentType = mime(response);
      if (
        isManifest(contentType) &&
        (requireRange || !source.grant.resolvedPublic)
      )
        throw new HttpSourceError('unsupported-media');
      const range =
        response.statusCode === 206
          ? validRange(
              response,
              0,
              bytes,
              source.grant.resolvedPublic === true,
              requireRange
            )
          : undefined;
      if (requireRange && !range?.validator && !source.grant.resolvedPublic)
        throw new HttpSourceError('invalid-range');
      const prefix = Buffer.alloc(range?.length ?? bytes);
      let written = 0;
      for await (const chunk of body) {
        lifetime.signal.throwIfAborted();
        const take = Math.min(prefix.length - written, chunk.length);
        if (range && take !== chunk.length)
          throw new HttpSourceError('invalid-range');
        prefix.set(chunk.subarray(0, take), written);
        written += take;
        // Only a 200 is a prefix sample; a 206 must end at its declared boundary.
        if (!range && written === prefix.length) break;
      }
      lifetime.signal.throwIfAborted();
      if (range && written !== range.length)
        throw new HttpSourceError('invalid-range');
      const sample = prefix.subarray(0, written);
      // Public health probes may recognize a playlist prefix, but never
      // expand it or admit it to the progressive FFmpeg reader.
      if (
        (requireRange || !source.grant.resolvedPublic) &&
        /^\s*#EXTM3U\b/i.test(sample.toString('utf8'))
      )
        throw new HttpSourceError('unsupported-media');
      if (requireRange && source.grant.resolvedPublic) {
        const text = sample.toString('utf8').trimStart();
        if (
          !isProgressive(sample) &&
          (/^<(?:!doctype\s+html\b|html\b|head\b|body\b)/i.test(text) ||
            /^(?:\{\s*(?:"|\})|\[\s*(?:\{|\]|"))/.test(text))
        )
          throw new HttpSourceError('error-document');
        if (!isProgressive(sample))
          throw new HttpSourceError('unsupported-media');
        if (!range) throw new HttpSourceError('range-ignored');
        if (!range.validator) throw new HttpSourceError('missing-validator');
      }
      // Advisory metadata must never prevent otherwise valid playback.
      const rawDisposition = response.headers['content-disposition'];
      const disposition =
        typeof rawDisposition === 'string'
          ? rawDisposition.split(';')[0].trim().toLowerCase()
          : undefined;
      return {
        status: response.statusCode,
        prefix: sample,
        range,
        contentType,
        disposition:
          disposition === 'attachment' || disposition === 'inline'
            ? disposition
            : undefined,
        finalUrl,
      };
    } catch (error) {
      throw safeError(error, lifetime.signal, lifetime.deadline);
    } finally {
      if (body) discard(body);
      lifetime.release();
    }
  }

  async function openProgressive(
    source: HealthSource,
    openingSignal: AbortSignal,
    leaseSignal: AbortSignal
  ): Promise<ProgressiveHttpReader> {
    const authorized = authorize(source);
    const result = await collect(authorized, PROBE_LIMIT, openingSignal, true);
    if (
      !result.prefix ||
      !isProgressive(result.prefix) ||
      !result.range?.validator ||
      !result.finalUrl
    )
      throw new HttpSourceError('unsupported-media');
    const { size, validator } = result.range;
    const expectedUrl = result.finalUrl;
    return Object.freeze({
      size,
      async open(start: number, end: number, rangeSignal: AbortSignal) {
        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start < 0 ||
          end <= start ||
          end > size ||
          end - start > maxRangeBytes
        )
          throw new HttpSourceError('invalid-range');
        const lifetime = scope(AbortSignal.any([leaseSignal, rangeSignal]));
        let body: WireBody | undefined;
        try {
          const connection = await connect(
            authorized,
            start,
            end,
            lifetime.signal,
            { url: expectedUrl, value: validator }
          );
          const response = connection.response;
          body = response.body;
          if (
            response.statusCode === 412 ||
            connection.finalUrl !== expectedUrl
          )
            throw new HttpSourceError('changed');
          if (authorized.grant.resolvedPublic && response.statusCode !== 206)
            throw response.statusCode === 200
              ? new HttpSourceError('range-ignored')
              : publicStatusError(response.statusCode);
          const observed = validRange(
            response,
            start,
            end,
            authorized.grant.resolvedPublic === true
          );
          if (
            observed.size !== size ||
            observed.validator?.kind !== validator.kind ||
            observed.validator.value !== validator.value
          )
            throw new HttpSourceError('changed');
          const encoding = singleHeader(response, 'content-encoding');
          if (
            (encoding && encoding.toLowerCase() !== 'identity') ||
            isManifest(mime(response))
          )
            throw new HttpSourceError('unsupported-media');
          const bytes = body;
          async function* bounded() {
            let written = 0;
            try {
              for await (const chunk of bytes) {
                lifetime.signal.throwIfAborted();
                written += chunk.length;
                if (written > end - start)
                  throw new HttpSourceError('invalid-range');
                yield chunk;
              }
              if (written !== end - start)
                throw new HttpSourceError('invalid-range');
            } catch (error) {
              throw safeError(error, lifetime.signal, lifetime.deadline);
            }
          }
          const stream = Readable.from(bounded(), { objectMode: false });
          // Covers consumers that cancel (or never start pulling), not just a generator that completes.
          const release = () => {
            discard(bytes);
            lifetime.release();
            lifetime.signal.removeEventListener('abort', abort);
          };
          const abort = () =>
            stream.destroy(
              safeError(undefined, lifetime.signal, lifetime.deadline)
            );
          stream.once('close', release);
          stream.on('error', () => {});
          lifetime.signal.addEventListener('abort', abort, { once: true });
          if (lifetime.signal.aborted) abort();
          return stream;
        } catch (error) {
          if (body) discard(body);
          lifetime.release();
          throw safeError(error, lifetime.signal, lifetime.deadline);
        }
      },
    });
  }

  async function openSequential(
    source: HealthSource,
    {
      signal,
      maxBytes,
      probeBytes,
      reservedOutputBytes = 512 * 1024 ** 2,
    }: HttpSequentialOpeningOptions
  ): Promise<SequentialHttpReader> {
    const authorized = authorize(source);
    if (!authorized.grant.resolvedPublic)
      throw new HttpSourceError('not-authorized', 'sequential-not-public');
    if (signal.aborted) throw new HttpSourceError('cancelled');
    if (closeSequential || active >= maxConcurrent)
      throw new HttpSourceError('busy');
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < PROBE_LIMIT ||
      maxBytes > 32 * 1024 ** 3 ||
      !Number.isSafeInteger(probeBytes) ||
      probeBytes < PROBE_LIMIT ||
      probeBytes > maxBytes ||
      !Number.isSafeInteger(reservedOutputBytes) ||
      reservedOutputBytes < 0 ||
      reservedOutputBytes > 64 * 1024 ** 3
    )
      throw new HttpSourceError('sequential-limit');

    // One response and one anonymous file per transport. The file is unlinked
    // immediately; closing the descriptor (including a process crash) frees it.
    const controller = new AbortController();
    const abort = () => controller.abort();
    let expired = false;
    let bodyFailed = false;
    const failureReason = (): HttpSourceError['reason'] =>
      signal.aborted
        ? 'cancelled'
        : expired
          ? 'timeout'
          : bodyFailed
            ? 'transport'
            : controller.signal.aborted
              ? 'cancelled'
              : 'transport';
    const checkAborted = () => {
      if (controller.signal.aborted) throw new HttpSourceError(failureReason());
    };
    const expire = () => {
      expired = true;
      abort();
    };
    signal.addEventListener('abort', abort, { once: true });
    let body: WireBody | undefined;
    let file: FileHandle | undefined;
    let iterator: AsyncIterator<Buffer> | undefined;
    let queue: Promise<void> = Promise.resolve();
    let written = 0;
    let size = 0;
    let pending: Buffer = Buffer.alloc(0);
    let limit = probeBytes;
    let closing: Promise<void> | undefined;
    const opening = Promise.withResolvers<void>();
    active++;
    const cleanup = () => {
      if (closing) return closing;
      closing = opening.promise.then(async () => {
        if (body) discard(body);
        await queue.catch(() => {});
        try {
          pending = Buffer.alloc(0);
          iterator = undefined;
          await file?.close();
        } finally {
          signal.removeEventListener('abort', abort);
          controller.signal.removeEventListener('abort', onAbort);
          closeSequential = undefined;
          active--;
        }
      });
      abort();
      return closing;
    };
    const onAbort = () => {
      if (body) discard(body);
      void cleanup().catch(() => {});
    };
    closeSequential = cleanup;
    controller.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(expire, timeoutMs);
    if (signal.aborted) abort();

    async function pullTo(end: number, rangeSignal?: AbortSignal) {
      // Serialized demand-driven reads; retain at most one incoming chunk
      // between demands rather than downloading the whole input in advance.
      checkAborted();
      if (end > limit) throw new HttpSourceError('sequential-limit');
      if (rangeSignal?.aborted) return;
      if (written >= end && (end !== size || !iterator)) return;
      // Each active demand has its own deadline, including queue wait. A
      // cancelled demand leaves the pending iterator read reusable.
      const readDeadline = setTimeout(expire, timeoutMs);
      const stopDeadline = () => clearTimeout(readDeadline);
      rangeSignal?.addEventListener('abort', stopDeadline, { once: true });
      const task = queue
        .then(async () => {
          checkAborted();
          if (rangeSignal?.aborted) return;
          if (written >= end && (end !== size || !iterator)) return;
          try {
            // Other workloads can consume free space after opening. Check
            // again for each demand before extending the anonymous spool.
            const disk = await statfs(tmpdir(), { bigint: true });
            if (
              disk.bavail * disk.bsize <
              BigInt(end - written) + BigInt(reservedOutputBytes) + 1024n ** 3n
            )
              throw new HttpSourceError('sequential-limit');
            while (written < end) {
              checkAborted();
              if (rangeSignal?.aborted) return;
              if (!pending.length) {
                const next = await iterator!.next();
                if (next.done || !Buffer.isBuffer(next.value))
                  throw new HttpSourceError('changed');
                if (next.value.length > size - written)
                  throw new HttpSourceError('changed');
                pending = next.value;
                if (!pending.length) continue;
              }
              if (rangeSignal?.aborted) return;
              const count = Math.min(end - written, pending.length);
              let offset = 0;
              while (offset < count) {
                const { bytesWritten } = await file!.write(
                  pending,
                  offset,
                  count - offset,
                  written + offset
                );
                if (bytesWritten <= 0) throw new HttpSourceError('transport');
                offset += bytesWritten;
              }
              written += count;
              pending = pending.subarray(count);
            }
            if (written === size && iterator) {
              // Validate framing/EOF before exposing the final bytes.
              for (;;) {
                const next = await iterator.next();
                if (next.done) break;
                if (next.value.length) throw new HttpSourceError('changed');
              }
              iterator = undefined;
            }
          } finally {
            stopDeadline();
          }
        })
        .finally(() => {
          stopDeadline();
          rangeSignal?.removeEventListener('abort', stopDeadline);
        });
      queue = task.catch(() => {});
      try {
        await task;
      } catch (error) {
        const failure =
          error instanceof HttpSourceError
            ? error
            : new HttpSourceError(failureReason());
        if (failure.reason !== 'sequential-limit') abort();
        throw failure;
      }
    }

    try {
      const { response } = await connect(
        authorized,
        undefined,
        undefined,
        controller.signal
      );
      body = response.body;
      body.on('error', () => {
        if (!controller.signal.aborted) {
          bodyFailed = true;
          abort();
        }
      });
      checkAborted();
      if (response.statusCode !== 200)
        throw publicStatusError(response.statusCode);
      if (singleHeader(response, 'content-range') !== undefined)
        throw new HttpSourceError('invalid-range');
      const encoding = singleHeader(response, 'content-encoding');
      if (
        (encoding && encoding.toLowerCase() !== 'identity') ||
        isManifest(mime(response))
      )
        throw new HttpSourceError('unsupported-media');
      const length = singleHeader(response, 'content-length');
      size = Number(length);
      if (
        !length ||
        !/^\d+$/.test(length) ||
        !Number.isSafeInteger(size) ||
        size < 16 ||
        size > maxBytes
      )
        throw new HttpSourceError('sequential-limit');

      const root = tmpdir();
      const disk = await statfs(root, { bigint: true });
      // Reserve capacity for the input without preallocating it. Leave room
      // for the OS and other work; the HLS worker has its own output bound.
      if (
        disk.bavail * disk.bsize <
        BigInt(size) + BigInt(reservedOutputBytes) + 1024n ** 3n
      )
        throw new HttpSourceError('sequential-limit');
      const directory = await mkdtemp(join(root, 'venaryo-input-'));
      const path = join(directory, 'source');
      try {
        file = await open(path, 'wx+', 0o600);
        await unlink(path);
      } finally {
        // Only our newly created directory, never recurse into other paths.
        await rmdir(directory);
      }
      iterator = body[Symbol.asyncIterator]();
      const prefixLength = Math.min(PROBE_LIMIT, size);
      await pullTo(prefixLength);
      const prefix = Buffer.alloc(prefixLength);
      if (
        (await file.read(prefix, 0, prefix.length, 0)).bytesRead !==
          prefixLength ||
        !isProgressive(prefix)
      )
        throw new HttpSourceError('unsupported-media');
      checkAborted();
      return Object.freeze({
        size,
        enablePlayback() {
          limit = maxBytes;
        },
        close: cleanup,
        async open(start: number, end: number, rangeSignal: AbortSignal) {
          if (
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(end) ||
            start < 0 ||
            end <= start ||
            end > size ||
            end - start > maxRangeBytes
          )
            throw new HttpSourceError('invalid-range');
          if (end > limit) throw new HttpSourceError('sequential-limit');
          if (rangeSignal.aborted) throw new HttpSourceError('cancelled');
          checkAborted();
          // FFprobe/FFmpeg can close a loopback request while seeking. A
          // cancelled range must not destroy the one upstream representation.
          // Finish at most the currently pending read, then stop pulling.
          const cancelled = Promise.withResolvers<never>();
          const cancel = () =>
            cancelled.reject(new HttpSourceError('cancelled'));
          rangeSignal.addEventListener('abort', cancel, { once: true });
          try {
            if (rangeSignal.aborted) cancel();
            await Promise.race([pullTo(end, rangeSignal), cancelled.promise]);
          } finally {
            rangeSignal.removeEventListener('abort', cancel);
          }
          const lifetime = AbortSignal.any([rangeSignal, controller.signal]);
          checkAborted();
          if (rangeSignal.aborted) throw new HttpSourceError('cancelled');
          async function* read() {
            for (let offset = start; offset < end;) {
              checkAborted();
              if (rangeSignal.aborted) throw new HttpSourceError('cancelled');
              const chunk = Buffer.alloc(Math.min(64 * 1024, end - offset));
              const { bytesRead } = await file!.read(
                chunk,
                0,
                chunk.length,
                offset
              );
              if (!bytesRead) throw new HttpSourceError('changed');
              offset += bytesRead;
              yield chunk.subarray(0, bytesRead);
            }
          }
          const stream = Readable.from(read(), { objectMode: false });
          stream.on('error', () => {});
          return addAbortSignal(lifetime, stream);
        },
      });
    } catch (error) {
      const failure =
        error instanceof HttpSourceError
          ? error
          : new HttpSourceError(failureReason());
      void cleanup().catch(() => {});
      throw failure;
    } finally {
      clearTimeout(timer);
      opening.resolve();
    }
  }

  return {
    openSequentialReader: openSequential,
    closeSequentialReader: async () => {
      await closeSequential?.();
    },
    probeTransport: async (source, options) => {
      const byteLimit = limit(options.byteLimit, PROBE_LIMIT, 16, 16_384);
      const result = await collect(
        authorize(source),
        byteLimit,
        options.signal,
        false
      );
      return new Response(
        result.prefix ? new Uint8Array(result.prefix) : null,
        {
          status: result.status,
          headers: {
            ...(result.range
              ? {
                  'content-range': `bytes 0-${result.range.length - 1}/${result.range.size}`,
                }
              : {}),
            ...(result.contentType
              ? { 'content-type': result.contentType }
              : {}),
            ...(result.disposition
              ? { 'content-disposition': result.disposition }
              : {}),
          },
        }
      );
    },
    openProgressiveReader: (source, signal) =>
      openProgressive(source, signal, signal),
    async inspectProgressiveOpening(source, { signal, leaseSignal = signal }) {
      const openingSignal =
        leaseSignal === signal
          ? signal
          : AbortSignal.any([signal, leaseSignal]);
      if (openingSignal.aborted)
        return { kind: 'inconclusive', reason: 'cancelled' };
      try {
        const reader = await openProgressive(
          source,
          openingSignal,
          leaseSignal
        );
        if (openingSignal.aborted)
          return { kind: 'inconclusive', reason: 'cancelled' };
        return { kind: 'opened', reader };
      } catch (error) {
        if (openingSignal.aborted)
          return { kind: 'inconclusive', reason: 'cancelled' };
        // Neither an error status nor rejected metadata proves a media source
        // absent. This transport has no exact native issuer/tombstone contract.
        return {
          kind: 'inconclusive',
          reason: error instanceof HttpSourceError ? error.reason : 'transport',
        };
      }
    },
  };
}

/** Keep normal certificate chain, validity and hostname verification. */
export function mediaTlsOptions(tlsCa?: string) {
  return {
    rejectUnauthorized: true as const,
    ...(tlsCa && { ca: [...getCACertificates('default'), tlsCa] }),
  };
}

/** Retry only a certificate failure, never an HTTP status, transport error
 * or cancellation. Keep authentication-bearing headers on verified TLS. */
export async function requestWithMediaTlsCompatibility<T>(
  request: (compatibility: boolean) => Promise<T>,
  options: {
    enabled: boolean;
    signal: AbortSignal;
    headers: Readonly<Record<string, string>>;
    onFallback?: (reason: TlsFailure) => void;
  }
): Promise<T> {
  try {
    return await request(false);
  } catch (error) {
    const reason = tlsFailure(error);
    if (
      !options.enabled ||
      options.signal.aborted ||
      (reason !== 'tls-untrusted' &&
        reason !== 'tls-expired' &&
        reason !== 'tls-identity') ||
      Object.keys(options.headers).some((key) =>
        ['authorization', 'cookie', 'x-api-key'].includes(key.toLowerCase())
      )
    )
      throw error;
    options.onFallback?.(reason);
    return request(true);
  }
}

/** An empty grant list denies requests unless the internal resolved-public lane is enabled. */
export function createHttpSourceReader(
  grants: readonly HttpSourceGrant[],
  options: HttpSourceOptions = {}
): HttpSourceReader {
  const pools = new Map<Grant, Pool>();
  const publicPools = new Map<string, { pool: Pool; active: number }>();
  const retiring = new Set<Promise<void>>();
  const maxPublicPools = 16;
  let closed = false;
  function makePool(grant: Grant, compatibility = false) {
    return new Pool(grant.origin, {
      connections: 2,
      pipelining: 1,
      maxHeaderSize: 8192,
      keepAliveTimeout: 10_000,
      keepAliveMaxTimeout: 30_000,
      connect: {
        lookup: restrictedLookup(grant.origin, grant.pinned),
        ...mediaTlsOptions(grant.tlsCa),
        ...(compatibility && { rejectUnauthorized: false }),
        timeout: 5000,
        allowH2: false,
      },
    });
  }
  function acquirePublic(grant: Grant, compatibility: boolean) {
    const key = JSON.stringify([
      grant.principalScope,
      grant.origin.origin,
      compatibility,
    ]);
    let entry = publicPools.get(key);
    if (!entry) {
      if (publicPools.size >= maxPublicPools) {
        const idle = [...publicPools].find(([, value]) => value.active === 0);
        if (!idle || retiring.size >= maxPublicPools)
          throw new HttpSourceError('busy');
        publicPools.delete(idle[0]);
        const cleanup = idle[1].pool.destroy().catch(() => {});
        retiring.add(cleanup);
        void cleanup.finally(() => retiring.delete(cleanup));
      }
      entry = { pool: makePool(grant, compatibility), active: 0 };
    }
    // Insertion order is the bounded LRU; never evict an in-flight response.
    publicPools.delete(key);
    publicPools.set(key, entry);
    entry.active++;
    return entry;
  }
  const reader = createHttpSourceOperations(
    grants,
    options,
    async (grant, url, headers, signal) => {
      if (closed) throw new HttpSourceError('cancelled');
      // Do not use global dispatchers, proxy routing, internal auth injection or URL rewrites.
      async function send(compatibility: boolean) {
        if (closed || signal.aborted) throw new HttpSourceError('cancelled');
        const publicEntry = grant.resolvedPublic
          ? acquirePublic(grant, compatibility)
          : undefined;
        let activePool = publicEntry?.pool ?? pools.get(grant);
        if (!activePool) {
          activePool = makePool(grant);
          pools.set(grant, activePool);
        }
        let released = false;
        const release = () => {
          if (!publicEntry || released) return;
          released = true;
          publicEntry.active--;
        };
        try {
          const response = await activePool.request({
            path: url.href.slice(url.origin.length),
            method: 'GET',
            headers,
            signal,
          });
          if (publicEntry) {
            response.body.once('end', release);
            response.body.once('close', release);
            response.body.once('error', release);
          }
          return response;
        } catch (error) {
          release();
          throw error;
        }
      }
      try {
        return await requestWithMediaTlsCompatibility(send, {
          enabled:
            options.resolvedPublic?.tlsCompatibility === true &&
            grant.resolvedPublic === true &&
            grant.origin.protocol === 'https:' &&
            !grant.tlsCa,
          signal,
          headers,
          onFallback: options.resolvedPublic?.onTlsCompatibility,
        });
      } catch (error) {
        const certificateFailure = tlsFailure(error);
        throw certificateFailure
          ? new HttpSourceError(certificateFailure)
          : error;
      }
    }
  );
  return {
    ...reader,
    async close() {
      closed = true;
      const results = await Promise.allSettled([
        reader.closeSequentialReader(),
        ...[
          ...pools.values(),
          ...[...publicPools.values()].map((entry) => entry.pool),
        ].map((pool) => pool.destroy()),
        ...retiring,
      ]);
      pools.clear();
      publicPools.clear();
      retiring.clear();
      if (results.some((result) => result.status === 'rejected'))
        throw new HttpSourceError('transport');
    },
  };
}
