import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { initialiseConfig } from '../../config/index.js';
import { closeDb, getDb, initDb } from '../db.js';
import { sql } from '../sql.js';
import { DirectMediaSessionRepository as sessions } from './direct-media-sessions.js';
import { UserRepository } from './users.js';

let directory: string;
let dbUrl: string;
let uuid: string;
const day = 86_400_000;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'venaryo-media-session-test-'));
  dbUrl = 'sqlite://' + join(directory, 'fixture.sqlite');
  await initDb(dbUrl);
  await initialiseConfig();
  ({ uuid } = await UserRepository.createUser(
    {
      presets: [],
      checkOwned: true,
      formatter: { id: 'gdrive' },
      sortCriteria: { global: [] },
    },
    'local disposable fixture'
  ));
});
after(async () => {
  await closeDb();
  if (directory) await rm(directory, { recursive: true, force: true });
});

it('logout is persistent and isolated to a single sign-in', async () => {
  const now = Date.now();
  const first = await sessions.create(uuid, now);
  const other = await sessions.create(uuid, now);
  assert.notEqual(first, other);
  assert(await sessions.renew(first, now));
  await sessions.revoke(first);
  await sessions.revoke(first);
  await closeDb();
  await initDb(dbUrl);
  assert(!(await sessions.isActive(first, now)));
  assert(!(await sessions.renew(first, now)));
  assert(await sessions.isActive(other, now));
  assert(!(await sessions.isActive(undefined, now)));
  assert(!(await sessions.isActive('not-a-session', now)));
});

it('only live records are renewable, expired rows are reclaimed at sign-in', async () => {
  const now = Date.now();
  const expired = await sessions.create(uuid, now);
  const active = await sessions.create(uuid, now);
  assert(await sessions.renew(active, now + 89 * day));
  assert(!(await sessions.renew(expired, now + 90 * day)));
  assert(!(await sessions.isActive(expired, now + 90 * day)));
  assert(await sessions.isActive(active, now + 91 * day));
  await sessions.create(uuid, now + 91 * day);
  assert.equal(
    await getDb().count(
      sql`SELECT COUNT(*) FROM direct_media_sessions WHERE id = ${expired}`
    ),
    0
  );
  assert(await sessions.isActive(active, now + 91 * day));
});
