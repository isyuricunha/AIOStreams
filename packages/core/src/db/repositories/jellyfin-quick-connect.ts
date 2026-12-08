import { createHash } from 'node:crypto';
import { getDb } from '../db.js';
import { sql } from '../sql.js';

export interface QuickConnectApproval {
  uuid: string;
  encryptedPassword: string;
  profile: string;
  pinTag: string;
}

export interface QuickConnectEntry extends Partial<QuickConnectApproval> {
  code: string;
  deviceId: string;
  deviceName: string;
  appName: string;
  appVersion: string;
  dateAdded: string;
}

export type QuickConnectSecretEntry = QuickConnectEntry & { secret: string };

interface QuickConnectRow extends Record<string, unknown> {
  code: string;
  device_id: string;
  device_name: string;
  app_name: string;
  app_version: string;
  date_added: string;
  uuid: string | null;
  encrypted_password: string | null;
  profile: string | null;
  pin_tag: string | null;
}

const COLUMNS = sql`code, device_id, device_name, app_name, app_version,
  date_added, uuid, encrypted_password, profile, pin_tag`;
const CODE = /^\d{6}$/;
const SECRET = /^[A-Za-z0-9_-]{32}$/;
const TTL_MS = 10 * 60 * 1000;
const PRUNE_BATCH = 256;

function digest(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

function entry(row: QuickConnectRow): QuickConnectEntry {
  return {
    code: row.code,
    deviceId: row.device_id,
    deviceName: row.device_name,
    appName: row.app_name,
    appVersion: row.app_version,
    dateAdded: row.date_added,
    uuid: row.uuid ?? undefined,
    encryptedPassword: row.encrypted_password ?? undefined,
    profile: row.profile ?? undefined,
    pinTag: row.pin_tag ?? undefined,
  };
}

/** The database is the only source of truth for a short-lived approval. */
export class JellyfinQuickConnectRepository {
  static async issue(
    request: QuickConnectSecretEntry,
    now = Date.now()
  ): Promise<boolean> {
    const {
      secret,
      code,
      deviceId,
      deviceName,
      appName,
      appVersion,
      dateAdded,
    } = request;
    const result = await getDb().exec(
      sql`INSERT INTO jellyfin_quick_connect
            (secret_hash, code, device_id, device_name, app_name, app_version,
             date_added, expires_at)
          VALUES
            (${digest(secret)}, ${code}, ${deviceId}, ${deviceName}, ${appName},
             ${appVersion}, ${dateAdded}, ${now + TTL_MS})
          ON CONFLICT DO NOTHING`
    );
    return result.rowCount === 1;
  }

  static async bySecret(
    secret: string,
    now = Date.now()
  ): Promise<QuickConnectSecretEntry | undefined> {
    if (!SECRET.test(secret)) return undefined;
    const row = await getDb().maybeOne<QuickConnectRow>(
      sql`SELECT ${COLUMNS} FROM jellyfin_quick_connect
           WHERE secret_hash = ${digest(secret)} AND expires_at > ${now}`
    );
    return row ? { ...entry(row), secret } : undefined;
  }

  static async byCode(
    code: string,
    now = Date.now()
  ): Promise<QuickConnectEntry | undefined> {
    if (!CODE.test(code)) return undefined;
    const row = await getDb().maybeOne<QuickConnectRow>(
      sql`SELECT ${COLUMNS} FROM jellyfin_quick_connect
           WHERE code = ${code} AND expires_at > ${now}`
    );
    return row ? entry(row) : undefined;
  }

  /** Only a pending, unexpired request can become approved. */
  static async approve(
    code: string,
    claim: QuickConnectApproval,
    now = Date.now()
  ): Promise<QuickConnectEntry | null> {
    if (!CODE.test(code)) return null;
    const row = await getDb().maybeOne<QuickConnectRow>(
      sql`UPDATE jellyfin_quick_connect
           SET uuid = ${claim.uuid}, encrypted_password = ${claim.encryptedPassword},
               profile = ${claim.profile}, pin_tag = ${claim.pinTag},
               expires_at = ${now + TTL_MS}
           WHERE code = ${code} AND uuid IS NULL AND expires_at > ${now}
           RETURNING ${COLUMNS}`
    );
    return row ? entry(row) : null;
  }

  /** A validated approval is claimed by one request, by removing the exact row. */
  static async consume(
    approval: QuickConnectSecretEntry,
    now = Date.now()
  ): Promise<boolean> {
    const { secret, code, uuid, encryptedPassword, profile, pinTag } = approval;
    if (
      !SECRET.test(secret) ||
      !uuid ||
      !encryptedPassword ||
      profile === undefined ||
      pinTag === undefined
    )
      return false;
    const result = await getDb().exec(
      sql`DELETE FROM jellyfin_quick_connect
           WHERE secret_hash = ${digest(secret)} AND code = ${code}
             AND uuid = ${uuid} AND encrypted_password = ${encryptedPassword}
             AND profile = ${profile} AND pin_tag = ${pinTag}
             AND expires_at > ${now}`
    );
    return result.rowCount === 1;
  }

  static async prune(now = Date.now()): Promise<number> {
    const result = await getDb().exec(
      sql`DELETE FROM jellyfin_quick_connect
           WHERE expires_at <= ${now} AND secret_hash IN (
             SELECT secret_hash FROM jellyfin_quick_connect
             WHERE expires_at <= ${now}
             ORDER BY expires_at LIMIT ${PRUNE_BATCH}
           )`
    );
    return result.rowCount;
  }
}
