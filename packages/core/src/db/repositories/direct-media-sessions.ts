import { randomBytes } from 'node:crypto';
import { getDb } from '../db.js';
import { sql } from '../sql.js';

const sessionId = /^[0-9a-f]{64}$/;
const day = 86_400_000;
const idleLimit = 90 * day;

/** Shared by all replicas. An ID is a lookup key, not an authentication credential. */
export class DirectMediaSessionRepository {
  /** Call only after a new user sign-in, never on grant refresh or profile switch. */
  static async create(uuid: string, now = Date.now()): Promise<string> {
    const id = randomBytes(32).toString('hex');
    await getDb().tx(async (db) => {
      // Each login removes more expired rows than it inserts. No growing tombstones.
      await db.exec(sql`DELETE FROM direct_media_sessions WHERE id IN (
        SELECT id FROM direct_media_sessions WHERE expires_at <= ${now}
        ORDER BY expires_at LIMIT 128)`);
      await db.exec(sql`INSERT INTO direct_media_sessions (id, uuid, expires_at)
        VALUES (${id}, ${uuid}, ${now + idleLimit})`);
    });
    return id;
  }

  static async isActive(
    id: string | undefined,
    now = Date.now()
  ): Promise<boolean> {
    if (!id || !sessionId.test(id)) return false;
    return !!(await getDb()
      .maybeOne(sql`SELECT 1 AS active FROM direct_media_sessions
      WHERE id = ${id} AND expires_at > ${now}`));
  }

  /** Only extend an existing live record. A late renewal cannot recreate a logout. */
  static async renew(
    id: string | undefined,
    now = Date.now()
  ): Promise<boolean> {
    if (!id || !sessionId.test(id)) return false;
    if (
      await getDb().maybeOne(sql`SELECT 1 AS active FROM direct_media_sessions
      WHERE id = ${id} AND expires_at > ${now + idleLimit - day}`)
    )
      return true;
    const result = await getDb().exec(sql`UPDATE direct_media_sessions
      SET expires_at = ${now + idleLimit} WHERE id = ${id} AND expires_at > ${now}`);
    return result.rowCount === 1;
  }

  static async revoke(id: string | undefined): Promise<void> {
    if (id && sessionId.test(id))
      await getDb().exec(
        sql`DELETE FROM direct_media_sessions WHERE id = ${id}`
      );
  }
}
