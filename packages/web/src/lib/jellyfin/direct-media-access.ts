import type { JellyfinClient } from './client';

function authorizationUrl(base: string): string | undefined {
  const url = URL.parse(base);
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.origin !== window.location.origin ||
    !/^\/jellyfin(?:\/(?:p|u)\/[a-z0-9][a-z0-9_-]*)?$/.test(url.pathname)
  )
    return undefined;
  return `${url.href}/Venaryo/DirectMediaAccess`;
}

const pending = new WeakMap<JellyfinClient, Promise<void>>();

function renewDirectMediaAccess(
  client: JellyfinClient,
  url: string
): Promise<void> {
  const existing = pending.get(client);
  if (existing) return existing;
  const request = fetch(url, {
    method: 'POST',
    headers: { Authorization: client.authorization },
    credentials: 'same-origin',
    mode: 'same-origin',
    redirect: 'error',
    referrerPolicy: 'origin',
    signal: AbortSignal.timeout(4000),
  })
    .then(
      () => undefined,
      () => undefined
    )
    .finally(() => pending.delete(client));
  pending.set(client, request);
  return request;
}

/** Ensure a grant has arrived before the media element's first request. */
export function authorizeDirectMedia(
  client: JellyfinClient,
  mediaUrl: string
): Promise<void> | undefined {
  const endpoint = authorizationUrl(client.base);
  const media = URL.parse(mediaUrl, window.location.origin);
  if (
    !endpoint ||
    !client.token ||
    media?.origin !== window.location.origin ||
    !/^\/af\/(?:master\/[0-9a-f]{32}\.m3u8|r\/[0-9a-f]{32}\.(?:m3u8|mp4|m4s))$/.test(
      media.pathname
    ) ||
    media.search ||
    media.hash
  )
    return undefined;
  return renewDirectMediaAccess(client, endpoint);
}

export function startDirectMediaAccess(client: JellyfinClient): () => void {
  const url = authorizationUrl(client.base);
  if (!url || !client.token) return () => undefined;
  const renew = () => void renewDirectMediaAccess(client, url);
  const timer = setInterval(renew, 120_000);
  return () => clearInterval(timer);
}

export function clearDirectMediaAccess(base: string): void {
  const url = authorizationUrl(base);
  if (!url) return;
  void fetch(url, {
    method: 'DELETE',
    mode: 'same-origin',
    credentials: 'same-origin',
    redirect: 'error',
    referrerPolicy: 'origin',
    keepalive: true,
  }).catch(() => undefined);
}
