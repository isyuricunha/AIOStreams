import { encodeSignedPayload, readToken } from '@aiostreams/core';

export const privateAsset =
  /^\/af\/(?:master\/[a-f0-9]{32}\.m3u8|r\/[a-f0-9]{32}\.(?:mp4|m3u8|m4s))$/;
export const workerScheme = 'VenaryoWorker ';
export const lifetime = 4 * 60 * 60 * 1000;

export function privateMediaPath(
  value: string,
  origin: string
): string | undefined {
  const url = URL.parse(value);
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.origin !== origin ||
    !privateAsset.test(url.pathname) ||
    value !== origin + url.pathname
  )
    return undefined;
  return url.pathname;
}

export interface PrivateMediaActor {
  uuid: string;
  profileId: string;
  revision: string;
  session: string;
}

export function privateMediaActor(
  owner: {
    uuid: string;
    profile: { id: string };
    token: string;
    apiKey: unknown;
  },
  revision: string
): PrivateMediaActor | undefined {
  if (owner.apiKey !== null) return undefined;
  const token = readToken(owner.token);
  if (
    !token ||
    token.a ||
    token.u !== owner.uuid ||
    (token.k ?? '') !== owner.profile.id ||
    !token.s
  )
    return undefined;
  return {
    uuid: owner.uuid,
    profileId: owner.profile.id,
    session: token.s,
    revision,
  };
}

export interface WorkerGrant extends PrivateMediaActor {
  use: 'venaryo-private-reader-v1';
  path: string;
  until: number;
}

/** Internal reader only, never included in a client response. */
export function workerMediaHeader(
  path: string,
  actor: PrivateMediaActor
): string {
  if (!privateAsset.test(path) || !path.endsWith('.mp4'))
    throw new Error('Unsupported private media input');
  const grant: WorkerGrant = {
    ...actor,
    use: 'venaryo-private-reader-v1',
    path,
    until: Date.now() + lifetime,
  };
  return workerScheme + encodeSignedPayload(grant);
}
