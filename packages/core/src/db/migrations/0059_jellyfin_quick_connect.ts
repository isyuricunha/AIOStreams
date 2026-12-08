import type { Migration } from './types.js';

// One authoritative approval per code and secret, even across different replicas.
const ddl = `
  CREATE TABLE IF NOT EXISTS jellyfin_quick_connect (
    secret_hash TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    device_id TEXT NOT NULL,
    device_name TEXT NOT NULL,
    app_name TEXT NOT NULL,
    app_version TEXT NOT NULL,
    date_added TEXT NOT NULL,
    expires_at BIGINT NOT NULL,
    uuid TEXT REFERENCES users(uuid) ON DELETE CASCADE,
    encrypted_password TEXT,
    profile TEXT,
    pin_tag TEXT,
    CHECK (
      (uuid IS NULL AND encrypted_password IS NULL AND profile IS NULL AND pin_tag IS NULL)
      OR
      (uuid IS NOT NULL AND encrypted_password IS NOT NULL AND profile IS NOT NULL AND pin_tag IS NOT NULL)
    )
  );
  CREATE INDEX IF NOT EXISTS idx_jellyfin_quick_connect_expires
    ON jellyfin_quick_connect (expires_at);
  CREATE INDEX IF NOT EXISTS idx_jellyfin_quick_connect_uuid
    ON jellyfin_quick_connect (uuid) WHERE uuid IS NOT NULL;
`;

export const jellyfinQuickConnect: Migration = {
  id: 59,
  name: 'jellyfin_quick_connect',
  up: { sqlite: ddl, postgres: ddl },
};
