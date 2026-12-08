import type { JellyfinClient } from './client';

function parseUrl(value: string, base?: string): URL | undefined {
  try {
    return new URL(value, base);
  } catch {
    return undefined;
  }
}

function authorizationUrl(base: string): string | undefined {
  const url = parseUrl(base);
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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  const request = fetch(url, {
    method: 'POST',
    headers: { Authorization: client.authorization },
    credentials: 'same-origin',
    mode: 'same-origin',
    redirect: 'error',
    referrerPolicy: 'origin',
    signal: controller.signal,
  })
    .then(
      () => undefined,
      () => undefined
    )
    .finally(() => {
      clearTimeout(timer);
      pending.delete(client);
    });
  pending.set(client, request);
  return request;
}

/** Ensure a grant has arrived before the media element's first request. */
export function authorizeDirectMedia(
  client: JellyfinClient,
  mediaUrl: string
): Promise<void> | undefined {
  const endpoint = authorizationUrl(client.base);
  const media = parseUrl(mediaUrl, window.location.origin);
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

export async function clearDirectMediaAccess(
  client: JellyfinClient,
  signal: AbortSignal
): Promise<boolean> {
  const url = authorizationUrl(client.base);
  if (!url || !client.token) return false;
  return fetch(url, {
    method: 'DELETE',
    headers: { Authorization: client.authorization },
    mode: 'same-origin',
    credentials: 'same-origin',
    redirect: 'error',
    referrerPolicy: 'origin',
    keepalive: true,
    signal,
  }).then(
    (response) => response.ok,
    () => false
  );
}
