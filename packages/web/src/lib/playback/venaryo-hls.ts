interface Connection {
  readonly base: string;
  readonly token: string | null;
  readonly authorization: string;
}

interface ChosenSource {
  readonly Id?: string | null;
  readonly RequiresOpening?: boolean | null;
  readonly IsInfiniteStream?: boolean | null;
  readonly aiostreams?: {
    readonly id?: string;
    readonly externalUrl?: string;
    readonly ytId?: string;
    readonly torrent?: unknown;
    readonly usenet?: unknown;
  };
}

export interface VenaryoHlsRequest {
  readonly client: Connection;
  readonly pageUrl: string;
  /** True only for opted-in playback through the first-party browser engine. */
  readonly enabled: boolean;
  /** VenaryoWebHls from authenticated System/Info, not the public server info. */
  readonly capability?: unknown;
  readonly itemId: string;
  readonly source: ChosenSource;
  readonly deviceProfile: object;
  readonly audioStreamIndex?: number;
  /** Abort on source changes, player teardown or identity changes. */
  readonly signal?: AbortSignal;
  /** Let the existing player handle fallback; no new source is chosen here. */
  readonly onLeaseFailure: () => void;
}

export interface VenaryoHlsPlayback {
  readonly url: string;
  /** Best-effort release. This grant is not a Jellyfin playback reporting session. */
  close(): Promise<void>;
}

interface BrowserTransport {
  fetch: typeof fetch;
  page?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
}

const ID = /^[0-9a-f]{32}$/;
const MOUNT =
  /^\/jellyfin(?:\/p\/[a-z0-9]{10,32}|\/u\/[a-z0-9][a-z0-9_-]{0,62}[a-z0-9])?$/;
const DISCOVERY_TIMEOUT_MS = 2_500;
const PREPARE_TIMEOUT_MS = 25_000;
const CONTROL_TIMEOUT_MS = 12_000;
// The scoped cookie lives for at most 120 seconds. Renew it, not the
// server-side job's absolute lifetime.
const RENEW_AFTER_MS = 60_000;

/**
 * Native remux uses its own signed-in server capability, not Jellyfin's general
 * transcoding permission. A non-original device quality cap is still honored.
 */
export function allowsVenaryoBrowserFallback({
  host,
  appPlayer,
  quality,
}: {
  host: string;
  appPlayer: boolean;
  quality: number;
}): boolean {
  return host === 'browser' && appPlayer && quality === 0;
}

function firstPartyBase(base: string, pageUrl: string): string | undefined {
  try {
    const api = new URL(base);
    const page = new URL(pageUrl);
    if (
      page.protocol !== 'https:' ||
      page.origin !== api.origin ||
      base !== api.origin + api.pathname ||
      !MOUNT.test(api.pathname) ||
      page.username ||
      page.password
    ) {
      return undefined;
    }
    const web = api.pathname + '/web';
    if ([web, web + '/', web + '/index.html'].includes(page.pathname))
      return base;
  } catch {
    return undefined;
  }
}

function defaultTransport(): BrowserTransport {
  return {
    fetch: (input, init) => globalThis.fetch(input, init),
    page: typeof window === 'undefined' ? undefined : window,
  };
}

function authenticatedRequests(
  transport: BrowserTransport,
  authorization: string
) {
  return async function request<T>(
    method: 'GET' | 'POST' | 'DELETE',
    url: string,
    timeoutMs: number,
    accept: (response: Response) => Promise<T> | T,
    signal?: AbortSignal,
    body?: object
  ): Promise<T | undefined> {
    if (signal?.aborted) return undefined;
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timeout = setTimeout(abort, timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const response = await transport.fetch(url, {
        method,
        mode: 'same-origin',
        credentials: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        // Disclose only the origin, and let browsers emit the matching
        // Origin for authenticated POST/DELETE. 'no-referrer' can emit null.
        referrerPolicy: 'origin',
        headers: body
          ? { Authorization: authorization, 'Content-Type': 'application/json' }
          : { Authorization: authorization },
        signal: controller.signal,
        keepalive: method === 'DELETE',
        body: body && JSON.stringify(body),
      });
      try {
        if (response.redirected || controller.signal.aborted) return undefined;
        return await accept(response);
      } finally {
        if (!response.bodyUsed) void response.body?.cancel().catch(() => {});
      }
    } catch {
      // Unsupported/old server: keep the existing playback path. No upstream
      // body, location, or authentication details belong in UI messages/logs.
      return undefined;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    }
  };
}

function exactSessionPath(
  body: unknown,
  itemId: string,
  sourceId: string
): string | undefined {
  if (
    !body ||
    typeof body !== 'object' ||
    !('PlaySessionId' in body) ||
    typeof body.PlaySessionId !== 'string' ||
    !ID.test(body.PlaySessionId) ||
    !('TranscodingUrl' in body)
  ) {
    return undefined;
  }
  const session = `/Videos/${itemId}/Venaryo/${sourceId}/${body.PlaySessionId}`;
  if (body.TranscodingUrl === session + '/index.m3u8') return session;
}

/** Prepare cookie-only HLS for exactly one source, or leave legacy playback untouched. */
export async function openVenaryoHls(
  options: VenaryoHlsRequest,
  transport: BrowserTransport = defaultTransport()
): Promise<VenaryoHlsPlayback | undefined> {
  const { client, source, itemId, deviceProfile, audioStreamIndex, signal } =
    options;
  const sourceId = source.Id;
  const extension = source.aiostreams;
  if (
    options.enabled !== true ||
    ('capability' in options && options.capability !== true) ||
    signal?.aborted ||
    !client.token ||
    !ID.test(itemId) ||
    typeof sourceId !== 'string' ||
    !ID.test(sourceId) ||
    sourceId === itemId ||
    extension?.id !== sourceId ||
    source.RequiresOpening ||
    source.IsInfiniteStream ||
    extension.externalUrl ||
    extension.ytId ||
    extension.torrent ||
    extension.usenet ||
    !deviceProfile ||
    typeof deviceProfile !== 'object' ||
    Array.isArray(deviceProfile) ||
    (audioStreamIndex !== undefined &&
      (!Number.isSafeInteger(audioStreamIndex) || audioStreamIndex < 0))
  ) {
    return undefined;
  }
  const base = firstPartyBase(client.base, options.pageUrl);
  if (!base) return undefined;

  const request = authenticatedRequests(transport, client.authorization);
  const lifetime = new AbortController();
  const abort = () => lifetime.abort();
  signal?.addEventListener('abort', abort, { once: true });
  transport.page?.addEventListener('pagehide', abort, { once: true });
  function forgetLifetime() {
    signal?.removeEventListener('abort', abort);
    transport.page?.removeEventListener('pagehide', abort);
  }
  if (!('capability' in options)) {
    const supported = await request(
      'GET',
      `${base}/System/Info`,
      DISCOVERY_TIMEOUT_MS,
      async (response) => {
        if (response.status !== 200) return false;
        const body: unknown = await response.json();
        return (
          !!body &&
          typeof body === 'object' &&
          'VenaryoWebHls' in body &&
          body.VenaryoWebHls === true
        );
      },
      lifetime.signal
    );
    if (!supported) {
      forgetLifetime();
      return undefined;
    }
  }
  const body = await request<unknown>(
    'POST',
    `${base}/Items/${itemId}/Venaryo/Prepare`,
    PREPARE_TIMEOUT_MS,
    (response) => (response.status === 200 ? response.json() : undefined),
    lifetime.signal,
    {
      IsPlayback: true,
      VenaryoWebHls: true,
      MediaSourceId: sourceId,
      DeviceProfile: deviceProfile,
      SubtitleStreamIndex: -1,
      ...(audioStreamIndex !== undefined && {
        AudioStreamIndex: audioStreamIndex,
      }),
    }
  );
  const session = exactSessionPath(body, itemId, sourceId);
  if (!session || (base + session).includes(client.token)) {
    forgetLifetime();
    return undefined;
  }
  const sessionUrl = base + session;
  let nextRenewal: ReturnType<typeof setTimeout> | undefined;
  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    if (closing) return closing;
    // Set the shared promise before aborting callbacks or issuing a network call.
    closing = Promise.resolve().then(async () => {
      await request('DELETE', sessionUrl, CONTROL_TIMEOUT_MS, () => undefined);
    });
    clearTimeout(nextRenewal);
    forgetLifetime();
    lifetime.signal.removeEventListener('abort', close);
    lifetime.abort();
    return closing;
  }

  if (lifetime.signal.aborted) {
    await close();
    return undefined;
  }

  const schedule = () => {
    nextRenewal = setTimeout(() => void renew(), RENEW_AFTER_MS);
  };
  async function renew() {
    const success = await request(
      'POST',
      sessionUrl + '/Lease',
      CONTROL_TIMEOUT_MS,
      (response) => response.status === 204,
      lifetime.signal
    );
    if (lifetime.signal.aborted) return;
    if (success) schedule();
    else {
      void close();
      options.onLeaseFailure();
    }
  }
  lifetime.signal.addEventListener('abort', close, { once: true });
  schedule();
  return { url: sessionUrl + '/index.m3u8', close };
}
