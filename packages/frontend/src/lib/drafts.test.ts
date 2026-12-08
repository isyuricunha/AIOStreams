import type { UserData } from '@aiostreams/core';
import { afterEach, expect, it, vi } from 'vitest';
import { readDraftFor, writeLocalDraft, writeSessionDraft } from './drafts';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

afterEach(() => vi.unstubAllGlobals());

it('keeps backup restore intent in both storage tiers, scoped to the same configuration', () => {
  vi.stubGlobal('sessionStorage', memoryStorage());
  vi.stubGlobal('localStorage', memoryStorage());
  const data: UserData = {
    presets: [],
    checkOwned: true,
    formatter: { id: 'gdrive' },
    sortCriteria: { global: [] },
  };
  writeSessionDraft(data, 'first-config', 'Fixture', true);
  writeLocalDraft(data, 'first-config', 'Fixture', true);
  expect(readDraftFor('first-config')?.restoreBackup).toBe(true);
  expect(readDraftFor('other-config')).toBeNull();
  vi.stubGlobal('sessionStorage', memoryStorage());
  expect(readDraftFor('first-config')?.restoreBackup).toBe(true);
  writeSessionDraft(data, 'first-config', 'Ordinary draft');
  expect(readDraftFor('first-config')?.restoreBackup).toBeUndefined();
  writeSessionDraft(data, null, 'Anonymous import', true);
  expect(readDraftFor(null)?.restoreBackup).toBeUndefined();
});
