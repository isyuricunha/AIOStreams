import type { Migration } from './types.js';

const ddl = (ifNotExists: string) => `
  ALTER TABLE users ADD COLUMN ${ifNotExists} config_revision TEXT NOT NULL DEFAULT '';
  ALTER TABLE users ADD COLUMN ${ifNotExists} media_pin_revisions TEXT;
`;

export const userConfigRevision: Migration = {
  id: 58,
  name: 'user_config_revision',
  up: { sqlite: ddl(''), postgres: ddl('IF NOT EXISTS') },
};
