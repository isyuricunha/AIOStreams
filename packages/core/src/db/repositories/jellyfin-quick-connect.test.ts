import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { initialiseConfig } from '../../config/index.js';
import { closeDb, getDb, initDb } from '../db.js';
import { sql } from '../sql.js';
import { JellyfinQuickConnectRepository as QuickConnect } from './jellyfin-quick-connect.js';
import { UserRepository } from './users.js';

let directory: string;
let claim: {
  uuid: string;
  encryptedPassword: string;
  profile: string;
  pinTag: string;
};
const minute = 60_000;
const issuedAt = Date.now();
const request = (code: number, now = issuedAt) => ({
  secret: randomBytes(24).toString('base64url'),
  code: String(code).padStart(6, '0'),
  deviceId: 'fixture',
  deviceName: 'Fixture TV',
  appName: 'Fixture client',
  appVersion: '3',
  dateAdded: new Date(now).toISOString(),
});

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'venaryo-quick-connect-'));
  await initDb(`sqlite://${join(directory, 'fixture.sqlite')}`);
  await initialiseConfig();
  const { uuid, encryptedPassword } = await UserRepository.createUser(
    {
      presets: [],
      checkOwned: true,
      formatter: { id: 'gdrive' },
      sortCriteria: { global: [] },
    },
    'disposable quick connect password'
  );
  claim = { uuid, encryptedPassword, profile: '', pinTag: '' };
});
after(async () => {
  try {
    await closeDb();
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

it('respects both Quick Connect lifetimes and stores only a hash of the join secret', async () => {
  const pending = request(1);
  assert(await QuickConnect.issue(pending, issuedAt));
  assert.equal(
    await QuickConnect.issue(request(1), issuedAt),
    false,
    'an active code is never reassigned'
  );
  const old = issuedAt + 10 * minute;
  assert(await QuickConnect.bySecret(pending.secret, old - 1));
  assert.equal(await QuickConnect.bySecret(pending.secret, old), undefined);
  assert.equal(await QuickConnect.byCode(pending.code, old), undefined);
  assert.equal(await QuickConnect.approve(pending.code, claim, old), null);

  const another = request(2);
  assert(await QuickConnect.issue(another, issuedAt));
  assert(await QuickConnect.approve(another.code, claim, old - minute));
  const approved = await QuickConnect.bySecret(another.secret, old);
  assert(approved);
  const stored = await getDb().one<{ secret_hash: string }>(
    sql`SELECT secret_hash FROM jellyfin_quick_connect WHERE code = ${another.code}`
  );
  assert.equal(
    stored.secret_hash,
    createHash('sha256').update(another.secret).digest('hex')
  );
  assert.equal(await QuickConnect.consume(approved, old + 9 * minute), false);
  assert.equal(await QuickConnect.prune(old + 9 * minute), 2);
});

it('prunes a bounded batch and keeps still-valid approvals', async () => {
  const now = issuedAt + 30 * minute;
  for (let index = 1; index <= 258; index++) {
    const expired = request(index + 2, issuedAt);
    assert(await QuickConnect.issue(expired, issuedAt));
  }
  const live = request(400, now);
  assert(await QuickConnect.issue(live, now));
  assert(await QuickConnect.approve(live.code, claim, now));
  assert.equal(await QuickConnect.prune(now), 256);
  assert.equal(await QuickConnect.prune(now), 2);
  assert.equal(await QuickConnect.prune(now), 0);
  const approved = await QuickConnect.bySecret(live.secret, now);
  assert(approved);
  assert(await QuickConnect.consume(approved, now));
  assert.equal(await QuickConnect.bySecret(live.secret, now), undefined);
});
