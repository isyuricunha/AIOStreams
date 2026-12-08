import type { Profile, UserData } from '../db/schemas.js';

/** Stored rows are keyed by it, so it never changes. */
export const OWNER_ID = '';

type WithProfiles = Pick<UserData, 'profiles'>;

export function isOwner(profile: Pick<Profile, 'id'>): boolean {
  return profile.id === OWNER_ID;
}

/** Kept apart from the other profiles. A hidden owner is only off the picker. */
export function isSeparate(profile: Profile): boolean {
  return !isOwner(profile) && !!profile.hidden;
}

/** The owner first, even when none is stored. */
export function profilesOf(userData: WithProfiles): Profile[] {
  const profiles = userData.profiles ?? [];
  const owner = profiles.find(isOwner) ?? { id: OWNER_ID };
  return [owner, ...profiles.filter((p) => !isOwner(p))];
}

export function ownerOf(userData: WithProfiles): Profile {
  return profilesOf(userData)[0];
}

export function profileById(
  userData: WithProfiles,
  id: string
): Profile | null {
  return profilesOf(userData).find((p) => p.id === id) ?? null;
}

export type ProfilePinState = Pick<Profile, 'id' | 'lock'>;

/** A backup restores settings, not the existing locks of its profiles. */
export function preserveProfilePins(
  profiles: Profile[] | undefined,
  existing: readonly ProfilePinState[]
): Profile[] | undefined {
  if (profiles !== undefined && !Array.isArray(profiles)) return profiles;
  const locks = new Map(existing.map(({ id, lock }) => [id, lock]));
  const restored = profiles?.map((profile) =>
    profile && locks.has(profile.id)
      ? { ...profile, lock: locks.get(profile.id) }
      : profile
  );
  // An omitted owner still exists; keep its lock even if the backup has no row.
  const ownerPin = locks.get(OWNER_ID);
  if (ownerPin && !restored?.some((profile) => profile?.id === OWNER_ID))
    return [{ id: OWNER_ID, lock: ownerPin }, ...(restored ?? [])];
  return restored;
}

export function migrateProfiles(config: any): void {
  const jellyfin = config?.jellyfin;
  if (!jellyfin || (!jellyfin.primary && !jellyfin.personas)) return;
  const { primary, personas, ...rest } = jellyfin;
  config.jellyfin = rest;
  if (config.profiles) return;
  config.profiles = [
    { ...primary, id: OWNER_ID },
    ...(Array.isArray(personas) ? personas : []),
  ];
}
