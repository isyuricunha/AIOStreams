import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** Use only the verified `req.jf` context, never a context rebuilt from a memo. */
interface SignedInPlaybackContext {
  readonly uuid: string;
  readonly token: string;
  readonly profile: { readonly id: string };
  readonly apiKey: object | null;
}

interface PlaybackTarget {
  readonly itemId: string;
  readonly sourceId: string;
}

interface PlaybackResource extends PlaybackTarget {
  readonly playSessionId: string;
}

interface IssuedPlaybackResource extends PlaybackResource {
  /** Relative to the Jellyfin API mount, not an absolute URL or a credential. */
  readonly manifestPath: string;
  /** Server-only capability bound to this exact allocation, never returned to clients. */
  retire(): boolean;
}

/** Proven by the regular Jellyfin authentication path, never a request field. */
export interface VenaryoWebEntitlement {
  readonly uuid: string;
  readonly profileId: string;
  readonly revision: string;
}

interface WebTransport {
  /** Configured, canonical HTTPS origin, not a value trusted from Origin/Host. */
  readonly serverOrigin: string;
  /** Canonical Jellyfin router mount from the validated request. */
  readonly mountPath: string;
  readonly secure: boolean;
  readonly originHeader?: string;
  readonly fetchSite?: string;
}

interface WebHandoffRequest extends WebTransport {
  /** True only for an explicit request by the first-party web HLS player. */
  readonly optedIn: boolean;
}

interface WebAssetRequest extends WebTransport {
  readonly method: string;
  readonly pathname: string;
  readonly asset: string;
  readonly cookieHeader?: string;
  /** If normal auth was supplied, it must verify and match the grant as well. */
  readonly headerAuth?: SignedInPlaybackContext | null;
}

interface WebAccess {
  readonly origin: string;
  readonly mountPath: string;
  readonly cookieHash: Buffer;
  readonly expiresAt: number;
}

interface SessionEntry extends PlaybackTarget {
  readonly uuid: string;
  readonly profileId: string;
  readonly tokenHash: Buffer;
  readonly expiresAt: number;
  readonly revision?: string;
  webAccess?: WebAccess;
  previousWebAccess?: { access: WebAccess; expiresAt: number };
}

const MAX_SESSIONS = 128;
const MAX_TTL_MS = 4 * 60 * 60 * 1000;
const CANONICAL_ID = /^[0-9a-f]{32}$/;
const WEB_HLS_COOKIE = '__Secure-venaryo-hls';
const WEB_HLS_MAX_AGE_SECONDS = 120;
const WEB_HLS_REFRESH_GRACE_MS = 10_000;
const WEB_HLS_COOKIE_VALUE = /^[0-9a-f]{64}$/;
// Only mounts without configuration credentials in the path are supported.
const WEB_HLS_MOUNT = /^\/jellyfin(?:\/(?:p|u)\/[a-z0-9][a-z0-9_-]{0,63})?$/;
const HLS_ASSET =
  /^(?:index\.m3u8|source\.mp4|init\.mp4|segment-\d{6}\.(?:ts|m4s))$/;

function tokenHash(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

function isSignedIn(
  context: SignedInPlaybackContext | undefined
): context is SignedInPlaybackContext {
  // API keys can impersonate users and cannot own a playback session.
  return context?.apiKey === null && !!context.token && !!context.uuid;
}

function belongsTo(
  entry: SessionEntry,
  context: SignedInPlaybackContext,
  signedInTokenHash: Buffer
): boolean {
  return (
    entry.uuid === context.uuid &&
    entry.profileId === context.profile.id &&
    timingSafeEqual(entry.tokenHash, signedInTokenHash)
  );
}

function isCanonicalId(value: unknown): value is string {
  return typeof value === 'string' && CANONICAL_ID.test(value);
}

function isRevision(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && !!value.trim();
}

function isPlaybackTarget(target: PlaybackTarget): boolean {
  return (
    isCanonicalId(target.itemId) &&
    isCanonicalId(target.sourceId) &&
    target.itemId !== target.sourceId
  );
}

function assetDirectory(resource: PlaybackResource): string {
  return `/Videos/${resource.itemId}/Venaryo/${resource.sourceId}/${resource.playSessionId}/`;
}

function isSameOriginWeb(request: WebTransport): boolean {
  if (
    request.secure !== true ||
    request.fetchSite !== 'same-origin' ||
    !WEB_HLS_MOUNT.test(request.mountPath)
  )
    return false;
  const origin = URL.parse(request.serverOrigin);
  return (
    origin?.protocol === 'https:' &&
    origin.origin === request.serverOrigin &&
    (request.originHeader === undefined ||
      request.originHeader === request.serverOrigin)
  );
}

function readWebCookie(header?: string): string | undefined {
  if (!header || header.length > 16_384) return undefined;
  let value: string | undefined;
  for (const field of header.split(';')) {
    const separator = field.indexOf('=');
    if (separator < 0 || field.slice(0, separator).trim() !== WEB_HLS_COOKIE)
      continue;
    if (value !== undefined) return undefined;
    value = field.slice(separator + 1).trim();
    if (!WEB_HLS_COOKIE_VALUE.test(value)) return undefined;
  }
  return value;
}

function matchingAccess(
  entry: SessionEntry,
  hash: Buffer,
  now: number
): WebAccess | undefined {
  const current = entry.webAccess;
  if (
    current &&
    current.expiresAt > now &&
    timingSafeEqual(current.cookieHash, hash)
  )
    return current;
  const previous = entry.previousWebAccess;
  if (
    previous &&
    previous.expiresAt > now &&
    timingSafeEqual(previous.access.cookieHash, hash)
  )
    return previous.access;
  return undefined;
}

/**
 * Authorization only: does not resolve sources, start jobs, or own media files.
 * Instance-local; sharing a playback memo or watch history never grants access.
 */
export class VenaryoPlaybackSessions {
  readonly #sessions = new Map<string, SessionEntry>();
  readonly #maxSessions: number;
  readonly #ttlMs: number;
  readonly #now: () => number;

  constructor({
    maxSessions,
    ttlMs,
    now = () => performance.now(),
  }: {
    readonly maxSessions: number;
    readonly ttlMs: number;
    readonly now?: () => number;
  }) {
    if (
      !Number.isSafeInteger(maxSessions) ||
      maxSessions < 1 ||
      maxSessions > MAX_SESSIONS ||
      !Number.isSafeInteger(ttlMs) ||
      ttlMs < 1 ||
      ttlMs > MAX_TTL_MS
    ) {
      throw new RangeError('Invalid Venaryo playback session limits');
    }
    this.#maxSessions = maxSessions;
    this.#ttlMs = ttlMs;
    this.#now = now;
  }

  /** The caller must validate the exact selected source and supply the same loaded config revision for web access. */
  issue(
    context: SignedInPlaybackContext | undefined,
    target: PlaybackTarget,
    revision?: string
  ): IssuedPlaybackResource | undefined {
    if (
      !isSignedIn(context) ||
      !isPlaybackTarget(target) ||
      (revision !== undefined && !isRevision(revision))
    )
      return undefined;
    const now = this.#now();
    for (const [id, entry] of this.#sessions) {
      if (entry.expiresAt <= now) this.#sessions.delete(id);
    }
    if (this.#sessions.size >= this.#maxSessions) return undefined;
    const playSessionId = randomBytes(16).toString('hex');
    if (this.#sessions.has(playSessionId)) return undefined;
    const { itemId, sourceId } = target;
    const entry: SessionEntry = {
      itemId,
      sourceId,
      uuid: context.uuid,
      profileId: context.profile.id,
      tokenHash: tokenHash(context.token),
      expiresAt: now + this.#ttlMs,
      revision,
    };
    this.#sessions.set(playSessionId, entry);
    const resource = { itemId, sourceId, playSessionId };
    return {
      ...resource,
      manifestPath: `${assetDirectory(resource)}index.m3u8`,
      retire: () =>
        this.#sessions.get(playSessionId) === entry &&
        this.#sessions.delete(playSessionId),
    };
  }

  permits(
    context: SignedInPlaybackContext | undefined,
    resource: PlaybackResource
  ): boolean {
    if (!isSignedIn(context)) return false;
    const entry = this.#entry(resource);
    return (
      entry !== undefined && belongsTo(entry, context, tokenHash(context.token))
    );
  }

  /** For an authenticated same-origin POST; revision must come from the loaded profile's config. */
  issueWebAccess(
    context: SignedInPlaybackContext | undefined,
    resource: PlaybackResource,
    request: WebHandoffRequest,
    revision: string
  ): { readonly setCookie: string } | undefined {
    if (
      request.optedIn !== true ||
      !isSameOriginWeb(request) ||
      request.originHeader !== request.serverOrigin ||
      !isRevision(revision) ||
      !this.permits(context, resource)
    )
      return undefined;
    const entry = this.#entry(resource);
    if (entry?.revision !== revision) return undefined;
    // A grant's origin and mount cannot change on renewal.
    if (
      entry.webAccess &&
      (entry.webAccess.origin !== request.serverOrigin ||
        entry.webAccess.mountPath !== request.mountPath)
    )
      return undefined;
    const now = this.#now();
    const maxAge = Math.min(
      WEB_HLS_MAX_AGE_SECONDS,
      Math.floor((entry.expiresAt - now) / 1000)
    );
    if (maxAge < 1) return undefined;
    const secret = randomBytes(32).toString('hex');
    const previous = entry.webAccess;
    entry.previousWebAccess =
      previous && previous.expiresAt > now
        ? {
            access: previous,
            expiresAt: Math.min(
              previous.expiresAt,
              now + WEB_HLS_REFRESH_GRACE_MS
            ),
          }
        : undefined;
    entry.webAccess = {
      origin: request.serverOrigin,
      mountPath: request.mountPath,
      cookieHash: tokenHash(secret),
      expiresAt: now + maxAge * 1000,
    };
    const path = request.mountPath + assetDirectory(resource);
    // Cookie Path limits browser delivery only. Every GET/HEAD still verifies the tuple.
    return {
      setCookie: `${WEB_HLS_COOKIE}=${secret}; Path=${path}; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Strict`,
    };
  }

  /** For only the HLS asset route, with a fail-closed check of the still-current profile entitlement. */
  async permitsWebAsset(
    resource: PlaybackResource,
    request: WebAssetRequest,
    isCurrent: (
      entitlement: VenaryoWebEntitlement
    ) => boolean | Promise<boolean>
  ): Promise<boolean> {
    if (
      (request.method !== 'GET' && request.method !== 'HEAD') ||
      !isSameOriginWeb(request) ||
      !HLS_ASSET.test(request.asset) ||
      (request.headerAuth !== undefined &&
        (!request.headerAuth || !this.permits(request.headerAuth, resource)))
    )
      return false;
    const entry = this.#entry(resource);
    if (
      !entry ||
      entry.revision === undefined ||
      request.pathname !==
        request.mountPath + assetDirectory(resource) + request.asset
    )
      return false;
    const secret = readWebCookie(request.cookieHeader);
    if (!secret) return false;
    const hash = tokenHash(secret);
    const access = matchingAccess(entry, hash, this.#now());
    if (
      !access ||
      access.origin !== request.serverOrigin ||
      access.mountPath !== request.mountPath
    )
      return false;
    try {
      if (
        (await isCurrent({
          uuid: entry.uuid,
          profileId: entry.profileId,
          revision: entry.revision,
        })) !== true
      )
        return false;
    } catch {
      return false;
    }
    // Revocation and expiry apply while checking the live row. An owner renewal
    // may move this same access to the bounded overlap rather than break it.
    return (
      this.#entry(resource) === entry &&
      matchingAccess(entry, hash, this.#now()) === access
    );
  }

  /** Reopening the same version creates a different grant; stopping the old one never stops the new one. */
  revoke(
    context: SignedInPlaybackContext | undefined,
    resource: PlaybackResource
  ): boolean {
    return (
      this.permits(context, resource) &&
      this.#sessions.delete(resource.playSessionId)
    );
  }

  /** For authenticated logout; grants from another sign-in are untouched. */
  revokeViewer(context: SignedInPlaybackContext | undefined): void {
    if (!isSignedIn(context)) return;
    const hash = tokenHash(context.token);
    for (const [id, entry] of this.#sessions) {
      if (belongsTo(entry, context, hash)) this.#sessions.delete(id);
    }
  }

  #entry(resource: PlaybackResource): SessionEntry | undefined {
    if (!isPlaybackTarget(resource) || !isCanonicalId(resource.playSessionId))
      return undefined;
    const entry = this.#sessions.get(resource.playSessionId);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.#now()) {
      this.#sessions.delete(resource.playSessionId);
      return undefined;
    }
    return entry.itemId === resource.itemId &&
      entry.sourceId === resource.sourceId
      ? entry
      : undefined;
  }
}
