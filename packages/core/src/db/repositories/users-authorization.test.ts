import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { config, initialiseConfig } from '../../config/index.js';
import {
  deriveKey,
  encryptString,
  getSimpleTextHash,
  getTextHash,
} from '../../utils/crypto.js';
import { closeDb, getDb, initDb } from '../db.js';
import { sql } from '../sql.js';
import { UserRepository } from './users.js';

const uuid = '6f47b27b-2e50-4715-a25b-f57930474a10';
const anotherUuid = '8dd70dcb-7582-43fb-89b7-fffbc30eaf43';
const password = 'fixture-only config credential';
const oldTimestamp = '2030-01-01 10:00:00';
const accessedAt = '2000-01-01 00:00:00';

let directory: string;
let key: Buffer;
let salt: string;
let passwordHash: string;
let pinHash: string;

async function saveConfig(value: unknown, uuidToSave = uuid) {
  const encrypted = encryptString(JSON.stringify(value), key);
  assert(encrypted.success);
  await getDb().exec(sql`
    INSERT INTO users (uuid, config, config_salt, password_hash, updated_at, accessed_at)
    VALUES (${uuidToSave}, ${encrypted.data}, ${salt}, ${passwordHash}, ${oldTimestamp}, ${accessedAt})
    ON CONFLICT (uuid) DO UPDATE SET config = excluded.config,
      config_salt = excluded.config_salt, password_hash = excluded.password_hash,
      updated_at = excluded.updated_at, accessed_at = excluded.accessed_at
  `);
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'venaryo-auth-revision-'));
  await initDb(`sqlite://${join(directory, 'db.sqlite')}`);
  await initialiseConfig();
  ({ key, salt } = await deriveKey(
    `${password}:${config.bootstrap.secretKey}`
  ));
  passwordHash = await getTextHash(password);
  pinHash = await getTextHash('1234');
});

after(async () => {
  try {
    await closeDb();
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

describe('Venaryo authorization configuration snapshots', () => {
  it('supports a read-only maintenance lookup without updating activity', async () => {
    await saveConfig({ presets: [] });
    assert(await UserRepository.getRawUser(uuid, password, false));
    assert(await UserRepository.getUser(uuid, password, false));
    const row = await getDb().one<{ accessed_at: string }>(
      sql`SELECT accessed_at FROM users WHERE uuid = ${uuid}`
    );
    assert.equal(row.accessed_at, accessedAt);
    await assert.rejects(
      UserRepository.getRawUser(uuid, 'wrong-password', false)
    );
  });

  it('uses the verified loaded profile and PIN claim without touching the row or leaking revision inputs', async () => {
    await saveConfig({
      profiles: [{ id: 'viewer', name: 'Viewer', lock: pinHash }],
    });
    const claim = getSimpleTextHash(pinHash).slice(0, 12);
    const snapshot = await UserRepository.getUserWithAuthorizationRevision(
      uuid,
      password,
      'viewer',
      claim
    );
    assert(snapshot);
    assert.equal(snapshot.userData.profiles?.[0]?.id, 'viewer');
    assert.match(snapshot.revision, /^[a-f0-9]{64}$/);
    assert(!snapshot.revision.includes(passwordHash));
    assert(!snapshot.revision.includes(salt));
    assert.equal(
      await UserRepository.isAuthorizationRevisionCurrent(
        uuid,
        'viewer',
        snapshot.revision
      ),
      true
    );
    const row = await getDb().one<{ accessed_at: string }>(
      sql`SELECT accessed_at FROM users WHERE uuid = ${uuid}`
    );
    assert.equal(row.accessed_at, accessedAt);
    assert.equal(
      await UserRepository.getUserWithAuthorizationRevision(
        uuid,
        password,
        'viewer',
        ''
      ),
      null
    );
    assert.equal(
      await UserRepository.getUserWithAuthorizationRevision(
        uuid,
        'wrong password',
        'viewer',
        claim
      ),
      null
    );
    assert.equal(
      await UserRepository.getUserWithAuthorizationRevision(
        uuid,
        password,
        'removed-viewer',
        claim
      ),
      null
    );
  });

  it('shares revisions across replicas of one instance and invalidates them on secret rotation', async () => {
    await saveConfig({ profiles: [{ id: 'viewer', name: 'Viewer' }] });
    const snapshot = await UserRepository.getUserWithAuthorizationRevision(
      uuid,
      password,
      'viewer',
      ''
    );
    assert(snapshot);
    const probe = `
      import { initialiseConfig } from './src/config/index.ts';
      import { initDb, closeDb } from './src/db/db.ts';
      import { UserRepository } from './src/db/repositories/users.ts';
      try {
        await initDb(process.env.DATABASE_URI);
        await initialiseConfig();
        process.stdout.write('fixture-revision:' + await UserRepository.isAuthorizationRevisionCurrent(process.env.PROBE_UUID, 'viewer', process.env.PROBE_REVISION));
      } finally { await closeDb(); }
      process.exit(0);
    `;
    for (const [secret, expected] of [
      [config.bootstrap.secretKey, 'true'],
      [randomBytes(32).toString('hex'), 'false'],
    ]) {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '--eval', probe],
        {
          cwd: new URL('../../../', import.meta.url),
          env: {
            ...process.env,
            SECRET_KEY: secret,
            DATABASE_URI: 'sqlite://' + join(directory, 'db.sqlite'),
            PROBE_UUID: uuid,
            PROBE_REVISION: snapshot.revision,
          },
          timeout: 30_000,
        }
      );
      assert(stdout.includes('fixture-revision:' + expected));
    }
  });

  it('rejects a profile edit made at the same timestamp as the loaded authorization', async () => {
    await saveConfig({ profiles: [{ id: 'viewer', name: 'Viewer' }] });
    const snapshot = await UserRepository.getUserWithAuthorizationRevision(
      uuid,
      password,
      'viewer',
      ''
    );
    assert(snapshot);
    await saveConfig({
      profiles: [{ id: 'another-viewer', name: 'Replacement' }],
    });
    const row = await getDb().one<{ updated_at: string }>(
      sql`SELECT updated_at FROM users WHERE uuid = ${uuid}`
    );
    assert.equal(row.updated_at, oldTimestamp);
    assert.equal(
      await UserRepository.isAuthorizationRevisionCurrent(
        uuid,
        'viewer',
        snapshot.revision
      ),
      false
    );
    assert.equal(
      await UserRepository.getUserWithAuthorizationRevision(
        uuid,
        password,
        'viewer',
        ''
      ),
      null
    );
  });

  it('invalidates a witness on credential version changes and binds it to one configuration and profile', async () => {
    const fixture = {
      profiles: [
        { id: 'viewer', name: 'Viewer' },
        { id: 'other', name: 'Other' },
      ],
    };
    await saveConfig(fixture);
    await saveConfig(fixture, anotherUuid);
    const snapshot = await UserRepository.getUserWithAuthorizationRevision(
      uuid,
      password,
      'viewer',
      ''
    );
    assert(snapshot);
    assert.equal(
      await UserRepository.isAuthorizationRevisionCurrent(
        anotherUuid,
        'viewer',
        snapshot.revision
      ),
      false
    );
    assert.equal(
      await UserRepository.isAuthorizationRevisionCurrent(
        uuid,
        'other',
        snapshot.revision
      ),
      false
    );
    await getDb().exec(
      sql`UPDATE users SET password_hash = ${await getTextHash('another fixture password')} WHERE uuid = ${uuid}`
    );
    assert.equal(
      await UserRepository.isAuthorizationRevisionCurrent(
        uuid,
        'viewer',
        snapshot.revision
      ),
      false
    );
    await getDb().exec(sql`DELETE FROM users WHERE uuid = ${uuid}`);
    assert.equal(
      await UserRepository.isAuthorizationRevisionCurrent(
        uuid,
        'viewer',
        snapshot.revision
      ),
      false
    );
  });

  it('does not mint a witness when inherited configuration rows are unresolved', async () => {
    await saveConfig({
      parentConfig: { uuid: anotherUuid, password },
      profiles: [{ id: 'viewer' }],
    });
    assert.equal(
      await UserRepository.getUserWithAuthorizationRevision(
        uuid,
        password,
        'viewer',
        ''
      ),
      null
    );
    await saveConfig({});
    const owner = await UserRepository.getUserWithAuthorizationRevision(
      uuid,
      password,
      '',
      ''
    );
    assert(owner);
    assert.equal(
      await UserRepository.isAuthorizationRevisionCurrent(
        uuid,
        '',
        owner.revision
      ),
      true
    );
  });
});
