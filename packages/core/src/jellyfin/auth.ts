import { randomBytes, randomInt } from 'crypto';
import { config as appConfig } from '../config/index.js';
import {
  JellyfinQuickConnectRepository,
  type QuickConnectApproval,
  type QuickConnectEntry,
  type QuickConnectSecretEntry,
} from '../db/repositories/jellyfin-quick-connect.js';
import {
  decryptString,
  encryptString,
  getSimpleTextHash,
} from '../utils/crypto.js';

export interface TokenPayload {
  u: string;
  p: string;
  d?: string;
  /** Opaque direct-media session ID issued by a real login; absent on older tokens. */
  s?: string;
  /** Profile id; absent on tokens minted before profiles existed. */
  k?: string;
  /** API key id; the token then acts for every user. */
  a?: string;
  /** Set on a user session that began with the configuration password. */
  o?: 1;
  /** Tags the PIN the user had when signed in, so changing it signs them out. */
  l?: string;
  iat: number;
}

export function mintToken(payload: Omit<TokenPayload, 'iat'>): string {
  const res = encryptString(JSON.stringify({ ...payload, iat: Date.now() }));
  if (!res.success || !res.data) throw new Error('Failed to create token');
  return res.data;
}

export function readToken(token: string): TokenPayload | null {
  const res = decryptString(token);
  if (!res.success || !res.data) return null;
  try {
    const parsed = JSON.parse(res.data);
    if (
      parsed &&
      typeof parsed.u === 'string' &&
      typeof parsed.p === 'string'
    ) {
      return parsed as TokenPayload;
    }
  } catch {}
  return null;
}

/** One id for the whole instance, identical on every replica. */
export function serverId(): string {
  return getSimpleTextHash(
    `jellyfin-server:${appConfig.bootstrap.secretKey}`
  ).slice(0, 32);
}

/** Form-decoded: a client may send spaces as `+`. */
function decodeValue(v: string): string {
  try {
    return decodeURIComponent(v.replace(/\+/g, ' '));
  } catch {
    return v;
  }
}

/**
 * `Authorization: MediaBrowser Token="x", Client="y"` with quoted or unquoted
 * values in any order. Keys are lower-cased.
 */
export function parseMediaBrowserHeader(
  value: string | undefined
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value) return out;
  const body = value.replace(/^(MediaBrowser|Emby)\s+/i, '');
  const re = /([A-Za-z]+)\s*=\s*"([^"]*)"|([A-Za-z]+)\s*=\s*([^,\s]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    const k = (m[1] ?? m[3]).toLowerCase();
    out[k] = decodeValue(m[2] ?? m[4] ?? '');
  }
  return out;
}

export interface ClientInfo {
  name: string;
  device: string;
  deviceId: string;
  version: string;
}

export interface AuthInput {
  header(name: string): string | undefined;
  query: Record<string, unknown>;
}

export function extractAuth(req: AuthInput): {
  token?: string;
  client: ClientInfo;
} {
  const mb = parseMediaBrowserHeader(
    req.header('authorization') ?? req.header('x-emby-authorization')
  );
  const q = (name: string) => {
    for (const [k, v] of Object.entries(req.query)) {
      if (k.toLowerCase() === name && typeof v === 'string' && v) return v;
    }
    return undefined;
  };
  const token =
    mb.token ||
    req.header('x-emby-token') ||
    req.header('x-mediabrowser-token') ||
    q('apikey') ||
    q('api_key');
  return {
    token: token || undefined,
    client: {
      name: mb.client || 'Unknown',
      device: mb.device || 'Unknown',
      deviceId: mb.deviceid || 'unknown',
      version: mb.version || '0',
    },
  };
}

export type {
  QuickConnectEntry,
  QuickConnectSecretEntry,
} from '../db/repositories/jellyfin-quick-connect.js';

export async function quickConnectInitiate(
  client: ClientInfo
): Promise<QuickConnectSecretEntry> {
  await JellyfinQuickConnectRepository.prune();
  for (let attempt = 0; attempt < 5; attempt++) {
    const entry: QuickConnectSecretEntry = {
      secret: randomBytes(24).toString('base64url'),
      code: String(randomInt(0, 1_000_000)).padStart(6, '0'),
      deviceId: client.deviceId,
      deviceName: client.device,
      appName: client.name,
      appVersion: client.version,
      dateAdded: new Date().toISOString(),
    };
    if (await JellyfinQuickConnectRepository.issue(entry)) return entry;
  }
  throw new Error('Could not start Quick Connect. Try again shortly.');
}

export function quickConnectBySecret(
  secret: string
): Promise<QuickConnectSecretEntry | undefined> {
  return JellyfinQuickConnectRepository.bySecret(secret);
}

export function quickConnectByCode(
  code: string
): Promise<QuickConnectEntry | undefined> {
  return JellyfinQuickConnectRepository.byCode(code);
}

export function quickConnectAuthorize(
  code: string,
  approval: QuickConnectApproval
): Promise<QuickConnectEntry | null> {
  return JellyfinQuickConnectRepository.approve(code, approval);
}

export function quickConnectConsume(
  approval: QuickConnectSecretEntry
): Promise<boolean> {
  return JellyfinQuickConnectRepository.consume(approval);
}

export function pruneQuickConnect(): Promise<number> {
  return JellyfinQuickConnectRepository.prune();
}
