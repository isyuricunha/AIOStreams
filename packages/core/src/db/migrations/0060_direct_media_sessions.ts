import type { Migration } from './types.js';

// Positive authorization, never a permanent denylist of old Jellyfin tokens.
const ddl = `
  CREATE TABLE IF NOT EXISTS direct_media_sessions (
    id TEXT PRIMARY KEY,
    uuid TEXT NOT NULL REFERENCES users(uuid) ON DELETE CASCADE,
    expires_at BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_direct_media_sessions_expires
    ON direct_media_sessions (expires_at);
  CREATE INDEX IF NOT EXISTS idx_direct_media_sessions_uuid
    ON direct_media_sessions (uuid);
`;

export const directMediaSessions: Migration = {
  id: 60,
  name: 'direct_media_sessions',
  up: { sqlite: ddl, postgres: ddl },
};
