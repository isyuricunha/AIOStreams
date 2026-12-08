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
  return url.href + controlPath;
}

const controlPath = '/Venaryo/DirectMediaAccess';

type AccessResult =
  'granted' | 'not-required' | 'signed-out' | 'forbidden' | 'unavailable';

export type DirectMediaAccessFailure = Exclude<
  AccessResult,
  'granted' | 'not-required'
>;

async function accessResult(response: Response): Promise<AccessResult> {
  if (response.status === 204) return 'granted';
  if (response.status === 401) return 'signed-out';
  if (response.status === 403) return 'forbidden';
  // Only a deliberate opt-out or the exact old Venaryo dispatcher response
  // can waive preflight. An arbitrary proxy error is not an opt-out.
  if (
    response.status === 404 &&
    response.headers
      .get('Content-Type')
      ?.split(';', 1)[0]
      ?.trim()
      .toLowerCase() === 'application/json'
  ) {
    const body = (await response.json()) as {
      Code?: unknown;
      Message?: unknown;
    } | null;
    if (
      body?.Code === 'VENARYO_DIRECT_MEDIA_GATE_DISABLED' ||
      body?.Message === `Unsupported Jellyfin endpoint: POST ${controlPath}`
    )
      return 'not-required';
  }
  return 'unavailable';
}

const pending = new WeakMap<JellyfinClient, Promise<AccessResult>>();

function renewDirectMediaAccess(
  client: JellyfinClient,
  url: string
): Promise<AccessResult> {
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
    .then(accessResult)
    .catch((): AccessResult => 'unavailable')
    .finally(() => {
      clearTimeout(timer);
      pending.delete(client);
    });
  pending.set(client, request);
  return request;
}

/** Ensure a grant has arrived before the media element's first request. */
function authorizeDirectMedia(
  client: JellyfinClient,
  mediaUrl: string
): Promise<AccessResult> | undefined {
  const endpoint = authorizationUrl(client.base);
  const media = parseUrl(mediaUrl, window.location.origin);
  if (
    !endpoint ||
    media?.origin !== window.location.origin ||
    !/^\/af\/(?:master\/[0-9a-f]{32}\.m3u8|r\/[0-9a-f]{32}\.(?:m3u8|mp4|m4s))$/.test(
      media.pathname
    ) ||
    media.search ||
    media.hash
  )
    return undefined;
  return client.token
    ? renewDirectMediaAccess(client, endpoint)
    : Promise.resolve('signed-out');
}

/** Load only after a grant or explicit confirmation that the server does not require one. */
export function withDirectMediaAccess(
  client: JellyfinClient,
  mediaUrl: string,
  allowed: () => void,
  blocked: (failure: DirectMediaAccessFailure) => void
): void {
  const access = authorizeDirectMedia(client, mediaUrl);
  if (!access) return allowed();
  void access.then((result) => {
    if (result === 'granted' || result === 'not-required') allowed();
    else blocked(result);
  });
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
