import type { Profile } from '@aiostreams/core';
import {
  OWNER_ID,
  preserveProfilePins,
  type ProfilePinState,
} from '../../../core/src/utils/profiles';

/** Sync confirmed locks without dropping a newer draft edit during the save. */
export function reconcileRestoredProfilePins(
  current: Profile[] | undefined,
  submitted: readonly ProfilePinState[] | undefined,
  saved: readonly ProfilePinState[]
): Profile[] | undefined {
  const before = new Map(submitted?.map((profile) => [profile.id, profile]));
  const after = new Map(current?.map((profile) => [profile.id, profile]));
  return preserveProfilePins(
    current,
    saved.filter(({ id }) => {
      const draft = after.get(id);
      const original = before.get(id);
      return draft && original
        ? draft.lock === original.lock
        : id === OWNER_ID && !draft && !original;
    })
  );
}
