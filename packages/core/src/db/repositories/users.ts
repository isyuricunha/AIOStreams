import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import {
  type UserData,
  PROFILE_PIN_PATTERN,
  isProfileLockHash,
} from '../schemas.js';
import { getDb } from '../db.js';
import { sql } from '../sql.js';
import { config as appConfig } from '../../config/index.js';
import {
  Cache,
  decryptString,
  deriveKey,
  encryptString,
  generateUUID,
  getTextHash,
  getSimpleTextHash,
  createLogger,
  constants,
  Env,
  verifyHash,
  validateConfig,
  applyMigrations,
  mergeConfigs,
  assertConfigAccessKey,
} from '../../utils/index.js';
import { ConfigProfileRepository } from './config-profiles.js';
import { ConfigSessionRepository } from './config-sessions.js';
import { JellyfinAddressRepository } from './jellyfin-addresses.js';
import { LinkedAccountRepository } from './linked-accounts.js';
import { isConfigUuid } from '../../utils/config-alias.js';
import {
  migrateProfiles,
  preserveProfilePins,
  profileById,
  profilesOf,
  type ProfilePinState,
} from '../../utils/profiles.js';

const APIError = constants.APIError;
const logger = createLogger('users');

interface UserRow {
  uuid: string;
  password_hash: string;
  config: string;
  config_salt: string;
  config_revision: string;
  media_pin_revisions: string | null;
  created_at: string | Date;
  updated_at?: string | Date;
  accessed_at?: string | Date;
  [k: string]: unknown;
}

function dbError(err: unknown, fallback = constants.ErrorCode.DATABASE_ERROR) {
  if (err instanceof constants.APIError) return err;
  return new APIError(fallback);
}

function toDateString(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

interface ConfigKeyEntry {
  /** Row values the entry was derived from; a change to either invalidates it. */
  passwordHash: string;
  configSalt: string;
  /** Hex, so the entry survives serialisation as a plain value. */
  key: string;
}

type AuthorizationRow = Pick<
  UserRow,
  | 'config'
  | 'config_salt'
  | 'password_hash'
  | 'config_revision'
  | 'media_pin_revisions'
>;

interface MediaPinRevisions {
  /** The exact encrypted configuration this transition accompanies. */
  config: string;
  /** Digest from the last write that was not solely a profile PIN change. */
  base: string;
  profiles: [profileId: string, revision: string][];
}

type ConfigChange =
  | { credentials: { hash: string; salt: string }; mediaPinRevisions?: never }
  | { credentials?: never; mediaPinRevisions: MediaPinRevisions };

const AUTHORIZATION_PROFILE_ID = /^(?:[a-z0-9][a-z0-9_-]{0,31})?$/;
const AUTHORIZATION_REVISION = /^[a-f0-9]{64}$/;
let authorizationRevisionKey: Buffer | undefined;

function mediaPinRevisions(row: AuthorizationRow): MediaPinRevisions {
  const config = getSimpleTextHash(row.config);
  if (row.media_pin_revisions) {
    try {
      const stored: MediaPinRevisions | null = JSON.parse(
        row.media_pin_revisions
      );
      if (
        stored?.config === config &&
        typeof stored.base === 'string' &&
        AUTHORIZATION_REVISION.test(stored.base) &&
        Array.isArray(stored.profiles) &&
        stored.profiles.every(
          (entry) =>
            Array.isArray(entry) &&
            entry.length === 2 &&
            typeof entry[0] === 'string' &&
            AUTHORIZATION_PROFILE_ID.test(entry[0]) &&
            typeof entry[1] === 'string' &&
            AUTHORIZATION_REVISION.test(entry[1])
        )
      )
        return stored;
    } catch {
      // Unreadable metadata must not prolong old playback grants.
    }
  }
  // An ordinary write or a ciphertext changed without matching metadata starts a new base.
  return { config, base: config, profiles: [] };
}

function authorizationRevision(
  uuid: string,
  profileId: string,
  row: AuthorizationRow
) {
  if (
    [row.config, row.config_salt, row.password_hash].some(
      (field) => typeof field !== 'string' || !field
    )
  )
    return undefined;
  const { base, profiles } = mediaPinRevisions(row);
  const profileRevision = profiles.find(([id]) => id === profileId)?.[1] ?? '';
  const digest = createHmac(
    'sha256',
    (authorizationRevisionKey ??= createHmac(
      'sha256',
      Buffer.from(appConfig.bootstrap.secretKey, 'hex')
    )
      .update('venaryo:authorization-revision:key:v1')
      .digest())
  ).update('venaryo-authorization-row-v2\0');
  for (const field of [
    uuid,
    profileId,
    base,
    row.config_salt,
    row.password_hash,
    profileRevision,
  ]) {
    digest.update(`${Buffer.byteLength(field)}:`).update(field);
  }
  return digest.digest('hex');
}

const CONFIG_KEY_CACHE_TTL = 24 * 60 * 60;

const configKeyCache = Cache.getInstance<string, string>('config-key', 50000);
/** Sign-ins with the same password share one check and derivation, which run on the libuv pool. */
const derivingConfigKeys = new Map<string, Promise<Buffer>>();

let trustedUuidsSource: string | null | undefined;
let trustedUuidPatterns: RegExp[] = [];

/** Recompiles only when the configured list changes, not per request. */
export function isTrustedUuid(uuid: string): boolean {
  const source = appConfig.userLimits.trusted.uuids;
  if (source !== trustedUuidsSource) {
    trustedUuidsSource = source;
    trustedUuidPatterns = source
      ? source.split(',').map((pattern) => new RegExp(pattern))
      : [];
  }
  return trustedUuidPatterns.some((pattern) => pattern.test(uuid));
}

export class UserRepository {
  static async createUser(
    config: UserData,
    password: string
  ): Promise<{ uuid: string; encryptedPassword: string }> {
    if (password.length < 6) {
      throw new APIError(constants.ErrorCode.USER_NEW_PASSWORD_TOO_SHORT);
    }
    assertConfigAccessKey(config);
    config.trusted = false;
    config.ip = undefined;
    config.activeVariants = undefined;
    config.autoVariants = undefined;
    config.healthResults = undefined;
    config.variantSelectorLocation = undefined;

    let configToValidate: UserData = config;
    if (config.parentConfig?.uuid) {
      let parent: UserData;
      try {
        const rawParent = await this.getRawUser(
          config.parentConfig.uuid,
          config.parentConfig.password
        );
        if (!rawParent) throw new Error('Parent config not found');
        parent = rawParent;
      } catch (error) {
        throw new APIError(
          constants.ErrorCode.PARENT_CONFIG_UNAVAILABLE,
          undefined,
          error instanceof APIError ? error.message : String(error)
        );
      }
      const merged = mergeConfigs(parent, config);
      merged.trusted = parent.trusted || config.trusted;
      configToValidate = merged;
    }

    let validatedConfig: UserData;
    try {
      validatedConfig = await validateConfig(configToValidate, {
        skipErrorsFromAddonsOrProxies: false,
        decryptValues: false,
        increasedManifestTimeout: true,
        bypassManifestCache: true,
      });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      logger.error(`Invalid config for new user: ${msg}`);
      throw new APIError(
        constants.ErrorCode.USER_INVALID_CONFIG,
        undefined,
        msg
      );
    }

    const uuid = await this.generateUUID();
    const { encryptedConfig, salt: configSalt } = await this.encryptConfig(
      config.parentConfig?.uuid ? config : validatedConfig,
      password
    );
    const hashedPassword = await getTextHash(password);

    const { success, data } = encryptString(password);
    if (!success) {
      throw new APIError(constants.ErrorCode.ENCRYPTION_ERROR);
    }
    const encryptedPassword = data;

    try {
      await getDb().tx(async (tx) => {
        await tx.exec(
          sql`INSERT INTO users (uuid, password_hash, config, config_salt, config_revision)
              VALUES (${uuid}, ${hashedPassword}, ${encryptedConfig}, ${configSalt}, ${randomUUID()})`
        );
        await JellyfinAddressRepository.syncForUuid(
          tx,
          uuid,
          encryptedPassword,
          validatedConfig.profiles ?? []
        );
      });
      logger.info(`Created a new user with UUID: ${uuid}`);
      return { uuid, encryptedPassword };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      logger.error(`Failed to create user: ${msg}`);
      throw dbError(error);
    }
  }

  static async checkUserExists(uuid: string): Promise<boolean> {
    try {
      const row = await getDb().maybeOne(
        sql`SELECT uuid FROM users WHERE uuid = ${uuid}`
      );
      return row !== null;
    } catch (error) {
      logger.error(`Error checking user existence: ${error}`);
      throw new APIError(constants.ErrorCode.DATABASE_ERROR);
    }
  }

  static async getRawUser(
    uuid: string,
    password: string,
    touch = true
  ): Promise<UserData | null> {
    try {
      const config = await this.loadRawUser(uuid, password, touch);
      logger.info(`Retrieved raw configuration for user ${uuid}`);
      return config;
    } catch (error) {
      if (error instanceof APIError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      logger.error(`Error retrieving user ${uuid}: ${msg}`);
      throw new APIError(constants.ErrorCode.DATABASE_ERROR);
    }
  }

  static async getUser(
    uuid: string,
    password: string,
    touch = true
  ): Promise<UserData | null> {
    try {
      let config = await this.loadRawUser(uuid, password, touch);

      if (config.parentConfig?.uuid) {
        try {
          const parent = await this.loadRawUser(
            config.parentConfig.uuid,
            config.parentConfig.password,
            touch
          );
          config = mergeConfigs(parent, config);
          // mergeConfigs starts from the child, so trust has to be carried
          // over by hand, the way both save paths already do it.
          config.trusted = parent.trusted || config.trusted;
          logger.info(
            `Merged parent config ${config.parentConfig!.uuid} for user ${uuid}`
          );
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          logger.warn(
            `Could not load parent config ${config.parentConfig!.uuid} for user ${uuid}: ${msg}`
          );
        }
      }

      logger.info(`Retrieved configuration for user ${uuid}`);
      return config;
    } catch (error) {
      if (error instanceof APIError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      logger.error(`Error retrieving user ${uuid}: ${msg}`);
      throw new APIError(constants.ErrorCode.DATABASE_ERROR);
    }
  }

  /**
   * Read-only snapshot for short-lived Jellyfin media grants. The caller must
   * verify the signed user token before supplying its credential and claims.
   * No witness is issued while inherited rows cannot be validated together.
   */
  static async getUserWithAuthorizationRevision(
    uuid: string,
    password: string,
    profileId: string,
    lockClaim: string
  ): Promise<Readonly<{ userData: UserData; revision: string }> | null> {
    if (!isConfigUuid(uuid) || !AUTHORIZATION_PROFILE_ID.test(profileId))
      return null;
    try {
      const row = await this.readAuthorizationRow(uuid);
      if (!row || !(await verifyHash(password, row.password_hash))) return null;
      const decrypted = await this.decryptConfig(
        row.config,
        password,
        row.config_salt
      );
      const userData = this.prepareLoadedConfig(decrypted, uuid);
      if (userData.parentConfig != null) return null;
      const profile = profileById(userData, profileId);
      if (!profile) return null;
      const loadedLock = profile.lock
        ? getSimpleTextHash(profile.lock).slice(0, 12)
        : '';
      if (lockClaim !== loadedLock) return null;
      const revision = authorizationRevision(uuid, profileId, row);
      return revision === undefined ? null : { userData, revision };
    } catch {
      return null;
    }
  }

  /** Re-read durable authorization state; a coarse updated_at is not a witness. */
  static async isAuthorizationRevisionCurrent(
    uuid: string,
    profileId: string,
    revision: string
  ): Promise<boolean> {
    if (
      !isConfigUuid(uuid) ||
      !AUTHORIZATION_PROFILE_ID.test(profileId) ||
      !AUTHORIZATION_REVISION.test(revision)
    )
      return false;
    try {
      const row = await this.readAuthorizationRow(uuid);
      const current = row && authorizationRevision(uuid, profileId, row);
      return (
        !!current &&
        timingSafeEqual(
          Buffer.from(current, 'hex'),
          Buffer.from(revision, 'hex')
        )
      );
    } catch {
      return false;
    }
  }

  /** A committed revision for caches. An empty value denotes a pre-migration row. */
  static async getConfigRevision(uuid: string): Promise<string | null> {
    const row = await getDb().maybeOne<{ config_revision: string }>(
      sql`SELECT config_revision FROM users WHERE uuid = ${uuid}`
    );
    return row?.config_revision ?? null;
  }

  /** Rotate only the stored lock that was verified by the session and PIN check. */
  static async replaceProfilePin(
    uuid: string,
    password: string,
    profileId: string,
    expectedLock: string,
    nextPin: string
  ): Promise<boolean> {
    if (
      !isConfigUuid(uuid) ||
      !AUTHORIZATION_PROFILE_ID.test(profileId) ||
      !isProfileLockHash(expectedLock) ||
      !PROFILE_PIN_PATTERN.test(nextPin)
    )
      return false;
    const row = await this.readAuthorizationRow(uuid);
    if (!row) return false;
    const key = await this.resolveConfigKey(uuid, password, row);
    const raw = this.decryptConfigWithKey(row.config, key);
    migrateProfiles(raw);
    // Do not materialize a synthetic or inherited profile.
    const profile = raw.profiles?.find(({ id }) => id === profileId);
    if (!profile || profile.lock !== expectedLock) return false;
    profile.lock = await getTextHash(nextPin);
    const changed = encryptString(JSON.stringify(raw), key);
    if (!changed.success)
      throw new APIError(constants.ErrorCode.ENCRYPTION_ERROR);
    const revisions = mediaPinRevisions(row);
    const profiles = new Map(revisions.profiles);
    profiles.set(profileId, randomBytes(32).toString('hex'));
    return this.writeConfig(getDb(), uuid, row, changed.data, {
      mediaPinRevisions: {
        config: getSimpleTextHash(changed.data),
        base: revisions.base,
        profiles: [...profiles.entries()],
      },
    });
  }

  private static readAuthorizationRow(
    uuid: string
  ): Promise<AuthorizationRow | null> {
    return getDb().maybeOne<AuthorizationRow>(
      sql`SELECT config, config_salt, password_hash, config_revision, media_pin_revisions
          FROM users WHERE uuid = ${uuid}`
    );
  }

  /** All writers compare the same original state and commit atomically. */
  private static async writeConfig(
    db: Pick<ReturnType<typeof getDb>, 'exec'>,
    uuid: string,
    original: AuthorizationRow,
    config: string,
    change?: ConfigChange
  ): Promise<boolean> {
    const mediaRevisions = change?.mediaPinRevisions;
    const result = await db.exec(sql`UPDATE users
      SET config = ${config},
          password_hash = ${change?.credentials?.hash ?? original.password_hash},
          config_salt = ${change?.credentials?.salt ?? original.config_salt},
          config_revision = ${randomUUID()},
          media_pin_revisions = ${mediaRevisions ? JSON.stringify(mediaRevisions) : null},
          updated_at = CURRENT_TIMESTAMP
      WHERE uuid = ${uuid}
        AND config_revision = ${original.config_revision}
        AND config = ${original.config}
        AND password_hash = ${original.password_hash}
        AND config_salt = ${original.config_salt}`);
    return result.rowCount === 1;
  }

  private static async loadRawUser(
    uuid: string,
    password: string,
    touch = true
  ): Promise<UserData> {
    const db = getDb();
    const row = await db.maybeOne<UserRow>(
      sql`SELECT config, config_salt, password_hash FROM users WHERE uuid = ${uuid}`
    );

    if (!row || !row.config) {
      throw new APIError(constants.ErrorCode.USER_INVALID_DETAILS);
    }

    const key = await this.resolveConfigKey(uuid, password, row);

    if (touch)
      await db.exec(
        sql`UPDATE users SET accessed_at = CURRENT_TIMESTAMP
           WHERE uuid = ${uuid}
             AND (accessed_at IS NULL OR accessed_at < ${db.intervalAgo(1, 'hours')})`
      );

    return this.prepareLoadedConfig(
      this.decryptConfigWithKey(row.config, key),
      uuid
    );
  }

  private static prepareLoadedConfig(
    decryptedConfig: UserData,
    uuid: string
  ): UserData {
    decryptedConfig.trusted = isTrustedUuid(uuid);
    decryptedConfig.uuid = uuid;
    decryptedConfig.ip = undefined;
    decryptedConfig.activeVariants = undefined;
    decryptedConfig.autoVariants = undefined;
    decryptedConfig.healthResults = undefined;
    decryptedConfig.variantSelectorLocation = undefined;
    return applyMigrations(decryptedConfig);
  }

  /**
   * Verifies the password and returns the key its config is encrypted with.
   */
  private static async resolveConfigKey(
    uuid: string,
    password: string,
    row: Pick<UserRow, 'password_hash' | 'config_salt'>
  ): Promise<Buffer> {
    const cacheKey = `${uuid}:${getSimpleTextHash(
      `${password}:${appConfig.bootstrap.secretKey}`
    )}`;
    const cached = await this.readCachedConfigKey(cacheKey, row);
    if (cached) {
      return cached;
    }

    const derivationKey = `${cacheKey}:${row.password_hash}:${row.config_salt}`;
    let pending = derivingConfigKeys.get(derivationKey);
    if (!pending) {
      pending = this.deriveConfigKey(cacheKey, password, row).finally(() =>
        derivingConfigKeys.delete(derivationKey)
      );
      derivingConfigKeys.set(derivationKey, pending);
    }
    return pending;
  }

  private static async deriveConfigKey(
    cacheKey: string,
    password: string,
    row: Pick<UserRow, 'password_hash' | 'config_salt'>
  ): Promise<Buffer> {
    const isValid = await verifyHash(password, row.password_hash);
    if (!isValid) {
      await configKeyCache.delete(cacheKey);
      throw new APIError(constants.ErrorCode.USER_INVALID_DETAILS);
    }

    const { key } = await deriveKey(
      `${password}:${appConfig.bootstrap.secretKey}`,
      row.config_salt
    );

    const entry: ConfigKeyEntry = {
      passwordHash: row.password_hash,
      configSalt: row.config_salt,
      key: key.toString('hex'),
    };
    const encrypted = encryptString(JSON.stringify(entry));
    if (encrypted.success) {
      await configKeyCache.set(cacheKey, encrypted.data, CONFIG_KEY_CACHE_TTL);
    }

    return key;
  }

  /**
   * Returns the cached key only when it still matches the stored row. Anything
   * unreadable is dropped rather than reported.
   */
  private static async readCachedConfigKey(
    cacheKey: string,
    row: Pick<UserRow, 'password_hash' | 'config_salt'>
  ): Promise<Buffer | undefined> {
    const cached = await configKeyCache.get(cacheKey);
    if (!cached) return undefined;

    try {
      const { success, data } = decryptString(cached);
      if (!success || !data) {
        await configKeyCache.delete(cacheKey);
        return undefined;
      }
      const entry = JSON.parse(data) as ConfigKeyEntry;
      if (
        entry.passwordHash !== row.password_hash ||
        entry.configSalt !== row.config_salt
      ) {
        return undefined;
      }
      return Buffer.from(entry.key, 'hex');
    } catch {
      await configKeyCache.delete(cacheKey);
      return undefined;
    }
  }

  static async verifyUser(
    uuid: string,
    password: string
  ): Promise<{ createdAt: string }> {
    try {
      const row = await getDb().maybeOne<UserRow>(
        sql`SELECT password_hash, created_at FROM users WHERE uuid = ${uuid}`
      );

      if (!row) {
        throw new APIError(constants.ErrorCode.USER_INVALID_DETAILS);
      }

      const isValid = await verifyHash(password, row.password_hash);
      if (!isValid) {
        throw new APIError(constants.ErrorCode.USER_INVALID_DETAILS);
      }

      return { createdAt: toDateString(row.created_at) };
    } catch (error) {
      if (error instanceof APIError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      logger.error(`Error verifying user ${uuid}: ${msg}`);
      throw new APIError(constants.ErrorCode.DATABASE_ERROR);
    }
  }

  static async updateUser(
    uuid: string,
    password: string,
    config: UserData,
    mode: 'save' | 'restore' = 'save'
  ): Promise<ProfilePinState[] | undefined> {
    // Do async pre-work (validation, parent fetch, encryption) outside the
    // transaction. The transaction itself is fast and synchronous-ish.

    if (config.parentConfig?.uuid === uuid) {
      throw new APIError(constants.ErrorCode.PARENT_CONFIG_SELF_REFERENCE);
    }
    assertConfigAccessKey(config);
    config.trusted = isTrustedUuid(uuid);
    config.ip = undefined;
    config.activeVariants = undefined;
    config.autoVariants = undefined;
    config.healthResults = undefined;
    config.variantSelectorLocation = undefined;

    const db = getDb();
    const current = await this.readAuthorizationRow(uuid);
    if (!current) throw new APIError(constants.ErrorCode.USER_INVALID_DETAILS);
    const key = await this.resolveConfigKey(uuid, password, current);
    const stored = this.prepareLoadedConfig(
      this.decryptConfigWithKey(current.config, key),
      uuid
    );
    migrateProfiles(config);
    let preservedPins: ProfilePinState[] | undefined;
    if (mode === 'restore') {
      const savedProfiles = profilesOf(stored);
      const draft = config.profiles;
      if (draft === undefined || Array.isArray(draft)) {
        config.profiles = preserveProfilePins(draft, savedProfiles);
        const restoredIds = new Set(
          config.profiles?.map((profile) => profile?.id)
        );
        preservedPins = savedProfiles
          .filter(({ id }) => restoredIds.has(id))
          .map(({ id, lock }) => ({ id, lock }));
      }
    } else if (Array.isArray(config.profiles)) {
      // A saved hash is not an explicit PIN edit, even in a legacy draft.
      for (const profile of config.profiles) {
        if (
          typeof profile?.lock !== 'string' ||
          !isProfileLockHash(profile.lock)
        )
          continue;
        const saved = stored.profiles?.find(({ id }) => id === profile.id);
        if (saved && saved.lock !== profile.lock)
          throw new APIError(constants.ErrorCode.USER_CONFIG_CONFLICT);
      }
    }

    let configToValidate: UserData = config;
    if (config.parentConfig?.uuid) {
      const rawParent = await this.getRawUser(
        config.parentConfig.uuid,
        config.parentConfig.password
      );
      if (!rawParent) {
        throw new APIError(constants.ErrorCode.PARENT_CONFIG_UNAVAILABLE);
      }
      const merged = mergeConfigs(rawParent, config);
      merged.trusted = rawParent.trusted || config.trusted;
      configToValidate = merged;
    }

    let validatedConfig: UserData;
    try {
      validatedConfig = await validateConfig(configToValidate, {
        skipErrorsFromAddonsOrProxies: false,
        decryptValues: false,
        increasedManifestTimeout: true,
        bypassManifestCache: true,
      });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new APIError(
        constants.ErrorCode.USER_INVALID_CONFIG,
        undefined,
        msg
      );
    }

    const { encryptedConfig } = await this.encryptConfig(
      config.parentConfig?.uuid ? config : validatedConfig,
      password,
      current.config_salt
    );

    const encryptedPassword = encryptString(password);
    if (!encryptedPassword.success) {
      throw new APIError(constants.ErrorCode.ENCRYPTION_ERROR);
    }

    try {
      await db.tx(async (tx) => {
        if (!(await this.writeConfig(tx, uuid, current, encryptedConfig)))
          throw new APIError(constants.ErrorCode.USER_CONFIG_CONFLICT);
        await JellyfinAddressRepository.syncForUuid(
          tx,
          uuid,
          encryptedPassword.data,
          validatedConfig.profiles ?? []
        );
      });
      logger.info(`Updated user ${uuid} with an updated configuration`);
      return preservedPins;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      logger.error(`Failed to update user ${uuid}: ${msg}`);
      throw dbError(error);
    }
  }

  static async getUserCount(): Promise<number> {
    try {
      return await getDb().count(sql`SELECT COUNT(*) AS count FROM users`);
    } catch (error) {
      logger.error(`Error getting user count: ${error}`);
      throw new APIError(constants.ErrorCode.DATABASE_ERROR);
    }
  }

  static async deleteUser(uuid: string, password: string): Promise<void> {
    const db = getDb();
    try {
      await db.tx(async (tx) => {
        const row = await tx.maybeOne<UserRow>(
          sql`SELECT password_hash FROM users WHERE uuid = ${uuid}`
        );
        if (!row) {
          throw new APIError(constants.ErrorCode.USER_INVALID_DETAILS);
        }
        const isValid = await verifyHash(password, row.password_hash);
        if (!isValid) {
          throw new APIError(constants.ErrorCode.USER_INVALID_DETAILS);
        }
        await tx.exec(sql`DELETE FROM users WHERE uuid = ${uuid}`);
      });
      logger.info(`Deleted user ${uuid}`);
    } catch (error) {
      if (error instanceof APIError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      logger.error(`Failed to delete user ${uuid}: ${msg}`);
      throw new APIError(constants.ErrorCode.DATABASE_ERROR);
    }
  }

  static async pruneUsers(maxDays: number = 30): Promise<number> {
    if (maxDays < 0) {
      return 0;
    }
    try {
      const db = getDb();
      const result = await db.exec(
        sql`DELETE FROM users WHERE accessed_at < ${db.intervalAgo(maxDays, 'days')}`
      );
      const deletedCount = result.rowCount;
      logger.info(`Pruned ${deletedCount} users older than ${maxDays} days`);
      return deletedCount;
    } catch (error) {
      logger.error('Failed to prune users:', error);
      throw new APIError(constants.ErrorCode.DATABASE_ERROR);
    }
  }

  static async changePassword(
    uuid: string,
    currentPassword: string,
    newPassword: string
  ): Promise<{ encryptedPassword: string }> {
    if (newPassword.length < 6) {
      throw new APIError(constants.ErrorCode.USER_NEW_PASSWORD_TOO_SHORT);
    }

    const db = getDb();

    // Load + verify + decrypt outside the transaction.
    const row = await this.readAuthorizationRow(uuid);
    if (!row) {
      throw new APIError(constants.ErrorCode.USER_INVALID_DETAILS);
    }
    if (!(await verifyHash(currentPassword, row.password_hash))) {
      throw new APIError(constants.ErrorCode.USER_INVALID_DETAILS);
    }
    if (await verifyHash(newPassword, row.password_hash)) {
      throw new APIError(
        constants.ErrorCode.USER_NEW_PASSWORD_TOO_SIMPLE,
        undefined,
        'New password cannot be the same as the current password'
      );
    }

    const currentConfig = await this.decryptConfig(
      row.config,
      currentPassword,
      row.config_salt
    );

    const { encryptedConfig, salt: newConfigSalt } = await this.encryptConfig(
      currentConfig,
      newPassword
    );
    const newPasswordHash = await getTextHash(newPassword);
    const { success, data: newEncryptedPasswordToken } =
      encryptString(newPassword);
    if (!success) {
      throw new APIError(constants.ErrorCode.ENCRYPTION_ERROR);
    }

    try {
      await db.tx(async (tx) => {
        if (
          !(await this.writeConfig(tx, uuid, row, encryptedConfig, {
            credentials: { hash: newPasswordHash, salt: newConfigSalt },
          }))
        )
          throw new APIError(constants.ErrorCode.USER_CONFIG_CONFLICT);
        // Saved configurations hold the same blob as the install URL, so they
        // break on the next password change unless rotated with it.
        await ConfigProfileRepository.reencryptForUuid(
          tx,
          uuid,
          newEncryptedPasswordToken
        );
        await LinkedAccountRepository.rewriteManifestUrlsForUuid(
          tx,
          uuid,
          newEncryptedPasswordToken
        );
        await JellyfinAddressRepository.reencryptForUuid(
          tx,
          uuid,
          newEncryptedPasswordToken
        );
        // Not rotated like the above: a password change ends them everywhere.
        await ConfigSessionRepository.deleteAllForUuid(uuid, tx);
      });
      logger.info(`Changed password for user ${uuid}`);
      return { encryptedPassword: newEncryptedPasswordToken };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      logger.error(`Failed to change password for user ${uuid}: ${msg}`);
      throw dbError(error);
    }
  }

  // --- helpers (unchanged from v2) ---

  private static async encryptConfig(
    config: UserData,
    password: string,
    salt?: string
  ): Promise<{ encryptedConfig: string; salt: string }> {
    // Every stored config passes here, so a PIN is never kept plain.
    for (const profile of config.profiles ?? []) {
      if (profile.lock && !isProfileLockHash(profile.lock))
        profile.lock = await getTextHash(profile.lock);
    }
    const { key, salt: saltUsed } = await deriveKey(
      `${password}:${appConfig.bootstrap.secretKey}`,
      salt
    );
    const configString = JSON.stringify(config);
    const { success, data } = encryptString(configString, key);
    if (!success) {
      throw new APIError(constants.ErrorCode.ENCRYPTION_ERROR);
    }
    return { encryptedConfig: data, salt: saltUsed };
  }

  private static async decryptConfig(
    encryptedConfig: string,
    password: string,
    salt: string
  ): Promise<UserData> {
    const { key } = await deriveKey(
      `${password}:${appConfig.bootstrap.secretKey}`,
      salt
    );
    return this.decryptConfigWithKey(encryptedConfig, key);
  }

  private static decryptConfigWithKey(
    encryptedConfig: string,
    key: Buffer
  ): UserData {
    const { success, data: decryptedString } = decryptString(
      encryptedConfig,
      key
    );
    if (!success || !decryptedString) {
      throw new APIError(constants.ErrorCode.ENCRYPTION_ERROR);
    }
    return JSON.parse(decryptedString);
  }

  private static async generateUUID(count = 1): Promise<string> {
    if (count > 10) {
      throw new APIError(
        constants.ErrorCode.DATABASE_ERROR,
        undefined,
        'Failed to generate a unique UUID'
      );
    }
    const uuid = generateUUID();
    const existing = await this.checkUserExists(uuid);
    return existing ? this.generateUUID(count + 1) : uuid;
  }
}
