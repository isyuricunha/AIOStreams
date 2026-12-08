import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { config, initialiseConfig } from '../../config/index.js';
import {
  APIError,
  constants,
  deriveKey,
  encryptString,
  verifyHash,
} from '../../utils/index.js';
import { closeDb, getDb, initDb } from '../db.js';
import type { UserData } from '../schemas.js';
import { sql } from '../sql.js';
import { UserRepository } from './users.js';

const password = 'disposable config password';
const oldPin = '123456';
const newPin = '234567';
const ownerPin = '456789';
const conflict = (e: Error) =>
  e instanceof APIError && e.code === constants.ErrorCode.USER_CONFIG_CONFLICT;

let directory: string;
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'venaryo-user-pin-writers-'));
  await initDb(`sqlite://${join(directory, 'fixture.sqlite')}`);
  await initialiseConfig();
});
after(async () => {
  try {
    await closeDb();
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

async function setup() {
  const { uuid } = await UserRepository.createUser(
    {
      presets: [],
      checkOwned: true,
      formatter: { id: 'gdrive' },
      sortCriteria: { global: [] },
      profiles: [
        { id: '', name: 'Fixture owner', lock: ownerPin },
        { id: 'viewer', name: 'Viewer', lock: oldPin },
      ],
    },
    password
  );
  const saved = await UserRepository.getRawUser(uuid, password);
  assert(saved);
  const original = saved.profiles?.find((p) => p.id === 'viewer')?.lock;
  assert(original);
  const rotate = () =>
    UserRepository.replaceProfilePin(
      uuid,
      password,
      'viewer',
      original,
      newPin
    );
  const read = (credential = password) =>
    UserRepository.getRawUser(uuid, credential);
  return { uuid, saved, rotate, read };
}

async function assertPin(saved: UserData | null, pin: string) {
  assert(saved);
  const lock = saved.profiles?.find((p) => p.id === 'viewer')?.lock;
  assert(lock && (await verifyHash(pin, lock)));
  const ownerLock = saved.profiles?.find((p) => p.id === '')?.lock;
  assert(ownerLock && (await verifyHash(ownerPin, ownerLock)));
}

function withStagedTransaction() {
  const db = getDb();
  const tx = db.tx.bind(db);
  const hit = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  db.tx = async (fn) => {
    db.tx = tx;
    hit.resolve();
    await resume.promise;
    return tx(fn);
  };
  return {
    ready: hit.promise,
    release() {
      db.tx = tx;
      resume.resolve();
    },
  };
}

function legacyDraft(saved: UserData) {
  const { profiles, ...rest } = structuredClone(saved);
  return {
    ...rest,
    jellyfin: {
      ...rest.jellyfin,
      primary: profiles?.find((p) => !p.id),
      personas: profiles?.filter((p) => p.id),
    },
  };
}

it(
  'declines a concurrent config writer but accepts its changes after a fresh read',
  async () => {
    const { uuid, saved, rotate, read } = await setup();
    const pending = withStagedTransaction();
    const writer = UserRepository.updateUser(uuid, password, saved);
    const rejected = assert.rejects(writer, conflict);
    try {
      await Promise.race([writer, pending.ready]);
      assert(await rotate());
    } finally {
      pending.release();
    }
    await rejected;
    await assertPin(await read(), newPin);

    const fresh = (await read())!;
    fresh.profiles!.find((p) => p.id === 'viewer')!.name = 'Fresh name';
    await UserRepository.updateUser(uuid, password, fresh);
    assert.equal(
      (await read())?.profiles?.find((p) => p.id === 'viewer')?.name,
      'Fresh name'
    );
    await assertPin(await read(), newPin);
  },
  { timeout: 10_000 }
);

it(
  'declines a concurrent password writer and preserves the new PIN when it retries',
  async () => {
    const { uuid, rotate, read } = await setup();
    const replacement = 'disposable replacement password';
    const pending = withStagedTransaction();
    const writer = UserRepository.changePassword(uuid, password, replacement);
    const rejected = assert.rejects(writer, conflict);
    try {
      await Promise.race([writer, pending.ready]);
      assert(await rotate());
    } finally {
      pending.release();
    }
    await rejected;
    await assertPin(await read(), newPin);
    await assert.rejects(read(replacement));
    await UserRepository.changePassword(uuid, password, replacement);
    await assertPin(await read(replacement), newPin);
    await assert.rejects(read());
  },
  { timeout: 10_000 }
);

it(
  'protects an existing PIN from a stale legacy draft but still accepts explicit changes by the owner',
  async () => {
    const { uuid, saved, rotate, read } = await setup();
    const legacy = legacyDraft(saved);
    assert(await rotate());
    const revision = await UserRepository.getConfigRevision(uuid);
    await assert.rejects(
      UserRepository.updateUser(uuid, password, structuredClone(saved)),
      conflict
    );
    await assert.rejects(
      UserRepository.updateUser(uuid, password, legacy),
      conflict
    );
    assert.equal(await UserRepository.getConfigRevision(uuid), revision);
    await assertPin(await read(), newPin);

    const refreshed = legacyDraft((await read())!);
    await UserRepository.updateUser(uuid, password, structuredClone(refreshed));
    await assertPin(await read(), newPin);
    const viewer = refreshed.jellyfin.personas!.find((p) => p.id === 'viewer')!;
    viewer.lock = '345678';
    await UserRepository.updateUser(uuid, password, refreshed);
    await assertPin(await read(), '345678');
  },
  { timeout: 10_000 }
);

it(
  'replaces an existing PIN even when the stored profile uses the legacy schema',
  async () => {
    const { uuid, saved, rotate, read } = await setup();
    const { config_salt } = await getDb().one<{ config_salt: string }>(
      sql`SELECT config_salt FROM users WHERE uuid = ${uuid}`
    );
    const { key } = await deriveKey(
      `${password}:${config.bootstrap.secretKey}`,
      config_salt
    );
    const legacy = encryptString(JSON.stringify(legacyDraft(saved)), key);
    assert(legacy.success);
    await getDb().exec(
      sql`UPDATE users SET config = ${legacy.data} WHERE uuid = ${uuid}`
    );
    await assertPin(await read(), oldPin);
    assert(await rotate());
    await assertPin(await read(), newPin);
  },
  { timeout: 10_000 }
);

it(
  'restores settings while keeping existing PINs, even when a backup omits the owner',
  async () => {
    const { uuid, saved, rotate, read } = await setup();
    const backup = structuredClone(saved);
    const archived = backup.profiles!.find(
      (profile) => profile.id === 'viewer'
    )!;
    archived.name = 'Restored display name';
    backup.profiles = [
      archived,
      { id: 'new-profile', name: 'New profile', lock: oldPin },
    ];
    backup.addonName = 'Restored settings';
    const hold = withStagedTransaction();
    const writer = UserRepository.updateUser(
      uuid,
      password,
      structuredClone(backup),
      'restore'
    );
    const rejected = assert.rejects(writer, conflict);
    try {
      await Promise.race([writer, hold.ready]);
      assert(await rotate());
    } finally {
      hold.release();
    }
    await rejected;
    await assertPin(await read(), newPin);

    const preserved = await UserRepository.updateUser(
      uuid,
      password,
      backup,
      'restore'
    );
    const restored = (await read())!;
    await assertPin(restored, newPin);
    assert.deepEqual(
      preserved,
      restored
        .profiles!.filter((p) => p.id !== 'new-profile')
        .map(({ id, lock }) => ({ id, lock }))
    );
    assert.equal(
      restored.profiles!.find((p) => p.id === 'viewer')?.name,
      archived.name
    );
    assert.equal(restored.addonName, 'Restored settings');
    assert(
      await verifyHash(
        oldPin,
        restored.profiles!.find((p) => p.id === 'new-profile')!.lock!
      )
    );
  },
  { timeout: 10_000 }
);
