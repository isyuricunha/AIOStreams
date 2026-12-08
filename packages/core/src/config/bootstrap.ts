import { Env } from '../utils/env.js';

/**
 * Bootstrap config - env-only values needed *before* the DB-backed
 * `SettingsStore` is initialised.
 */
export const bootstrap = {
  nodeEnv: Env.NODE_ENV,
  port: Env.PORT,
  baseUrl: Env.BASE_URL,
  internalUrl: Env.INTERNAL_URL,
  internalSecret: Env.INTERNAL_SECRET,
  databaseUri: Env.DATABASE_URI,
  diskCacheDir: Env.DISK_CACHE_DIR,
  redisUri: Env.REDIS_URI,
  redisTimeout: Env.REDIS_TIMEOUT,
  databasePoolSize: Env.DATABASE_POOL_SIZE,
  settingsRefreshInterval: Env.SETTINGS_REFRESH_INTERVAL,
  secretKey: Env.SECRET_KEY,
  auth: Env.AIOSTREAMS_AUTH,
  authAdmins: Env.AIOSTREAMS_AUTH_ADMINS,
  authProxy: Env.AIOSTREAMS_AUTH_PROXY,
  authPermissions: Env.AIOSTREAMS_AUTH_PERMISSIONS,
  logBufferMaxBytes: Env.LOG_BUFFER_MAX_BYTES,
  logBufferMaxEntries: Env.LOG_BUFFER_MAX_ENTRIES,
  version: Env.VERSION,
  tag: Env.TAG,
  channel: Env.CHANNEL,
  description: Env.DESCRIPTION,
  gitCommit: Env.GIT_COMMIT,
  buildTime: Env.BUILD_TIME,
  buildCommitTime: Env.BUILD_COMMIT_TIME,
  systemLifecycleEnabled: Env.SYSTEM_LIFECYCLE_ENABLED,
  // Operator-only: no values are read from or exposed through SettingsStore.
  venaryoDirectMediaBrowserGateEnabled:
    Env.VENARYO_DIRECT_MEDIA_BROWSER_GATE_ENABLED,
  venaryoPrivateMediaHeaders: Env.VENARYO_PRIVATE_MEDIA_HEADERS,
  venaryoPlayback: Object.freeze({
    enabled: Env.VENARYO_HTTP_PLAYBACK_ENABLED,
    origins: Env.VENARYO_HTTP_PLAYBACK_ORIGINS,
    ffmpegPath: Env.VENARYO_FFMPEG_PATH,
    maxConcurrent: Env.VENARYO_FFMPEG_MAX_CONCURRENT,
    maxArtifacts: 2 * Env.VENARYO_FFMPEG_MAX_CONCURRENT,
    maxInputBytes: Env.VENARYO_FFMPEG_MAX_INPUT_BYTES,
    maxOutputBytes: Env.VENARYO_FFMPEG_MAX_OUTPUT_BYTES,
  }),
  // This startup gate is not a per-viewer grant or permission for direct delivery.
  venaryoAutoMediatedSelectionEnabled:
    Env.VENARYO_AUTO_MEDIATED_SELECTION_ENABLED &&
    Env.VENARYO_HTTP_PLAYBACK_ENABLED &&
    Env.VENARYO_HTTP_PLAYBACK_ORIGINS.some(
      ({ credentialScope, origin }) =>
        credentialScope === 'public-direct' ||
        (Env.VENARYO_PRIVATE_MEDIA_HEADERS &&
          origin === Env.BASE_URL &&
          credentialScope === 'private-sidecar')
    ),
  venaryoSoftwareTranscode: Object.freeze({
    modes: Env.VENARYO_SOFTWARE_TRANSCODE_MODES,
    // Encoding consumes one slot inside the ordinary HLS worker budget, not outside it.
    maxConcurrent: 1,
  }),
} as const;

export type BootstrapConfig = typeof bootstrap;
