import type { SourceInfo, MediaStream } from '@/lib/jellyfin/types';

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

interface PreparationOptions {
  readonly client: Connection;
  readonly pageUrl: string;
  /** True only for opted-in playback through the first-party browser engine. */
  readonly enabled: boolean;
  readonly automaticCapability?: true;
  readonly itemId: string;
  readonly deviceProfile: object;
  readonly signal?: AbortSignal;
}
export interface VenaryoHlsRequest extends PreparationOptions {
  /** VenaryoWebHls from authenticated System/Info, not the public server info. */
  readonly capability?: unknown;
  readonly directRelay?: true | 'prefer';
  /** Only a negotiated exact-source audio-only repair. */
  readonly audioRepair?: true;
  readonly source: ChosenSource;
  readonly audioStreamIndex?: number;
  /** Let the existing player handle fallback; no new source is chosen here. */
  readonly onLeaseFailure: () => void;
}
export interface AutomaticVenaryoHlsPlayback extends VenaryoHlsPlayback {
  readonly sourceId: string;
  readonly source: SourceInfo;
  readonly diagnostic?: { session: string; offer: string };
  /** Only a real renewal failure aborts this signal, never caller cancellation. */
  readonly lost: AbortSignal;
  /** A short-lived grant is used by exactly one engine load. */
  claim(): boolean;
}

export interface VenaryoHlsPlayback {
  readonly url: string;
  readonly runtimeTicks?: number;
  readonly delivery?: 'proxy';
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
// Bound optional first-Play work from the HTTP request start, including addon resolution.
const AUTOMATIC_PREPARE_TIMEOUT_MS = 5_000;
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

export function firstPartyBase(
  base: string,
  pageUrl: string
): string | undefined {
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
  sourceId: string,
  directRelay?: true | 'prefer'
): { path: string; proxy: boolean } | undefined {
  if (
    !body ||
    typeof body !== 'object' ||
    !('PlaySessionId' in body) ||
    typeof body.PlaySessionId !== 'string' ||
    !ID.test(body.PlaySessionId)
  ) {
    return undefined;
  }
  const session = `/Videos/${itemId}/Venaryo/${sourceId}/${body.PlaySessionId}`;
  if (directRelay) {
    if (
      'VenaryoDirectUrl' in body &&
      body.VenaryoDirectUrl === session + '/source.mp4'
    )
      return { path: session, proxy: true };
  }
  if (
    directRelay !== true &&
    'TranscodingUrl' in body &&
    body.TranscodingUrl === session + '/index.m3u8'
  )
    return { path: session, proxy: false };
}

/** Prepare cookie-only HLS for exactly one source, or leave legacy playback untouched. */
export async function openVenaryoHls(
  options: VenaryoHlsRequest,
  transport: BrowserTransport = defaultTransport()
): Promise<VenaryoHlsPlayback | undefined> {
  const { source, itemId, audioStreamIndex } = options;
  if ('capability' in options && options.capability !== true) return undefined;
  const sourceId = source.Id;
  const extension = source.aiostreams;
  if (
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
    (options.audioRepair &&
      (options.directRelay || audioStreamIndex !== undefined)) ||
    (audioStreamIndex !== undefined &&
      (!Number.isSafeInteger(audioStreamIndex) || audioStreamIndex < 0))
  )
    return undefined;
  const opened = await prepareVenaryoHls(
    options,
    {
      sourceId,
      audioStreamIndex,
      capability: options.capability,
      directRelay: options.directRelay,
      audioRepair: options.audioRepair,
    },
    transport,
    options.onLeaseFailure
  );
  return (
    opened && {
      url: opened.url,
      close: opened.close,
      ...(opened.delivery && { delivery: opened.delivery }),
      ...(opened.runtimeTicks !== undefined && {
        runtimeTicks: opened.runtimeTicks,
      }),
    }
  );
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function index(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function preparedSource(
  value: unknown,
  sourceId: string,
  deviceProfile: object
): SourceInfo | undefined {
  const profile = object(deviceProfile);
  const surround =
    profile?.VenaryoAacSurround === true &&
    Array.isArray(profile.TranscodingProfiles) &&
    profile.TranscodingProfiles.some((entry: unknown) => {
      const row = object(entry);
      return (
        (row?.Container === 'ts' || row?.Container === 'mpegts') &&
        (row.MaxAudioChannels === '6' || row.MaxAudioChannels === 6)
      );
    });
  const source = object(value);
  if (
    !source ||
    source.Id !== sourceId ||
    object(source.aiostreams)?.id !== sourceId ||
    source.Type !== 'Default' ||
    source.Container !== 'ts' ||
    !index(source.RunTimeTicks) ||
    source.RunTimeTicks === 0 ||
    source.DefaultSubtitleStreamIndex !== -1 ||
    !Array.isArray(source.MediaStreams) ||
    source.MediaStreams.length < 1 ||
    source.MediaStreams.length > 2
  )
    return undefined;

  const streams: MediaStream[] = [];
  for (const entry of source.MediaStreams) {
    const track = object(entry);
    if (
      !track ||
      !index(track.Index) ||
      streams.some((seen) => seen.Index === track.Index)
    )
      return undefined;
    if (
      track.Type === 'Video' &&
      track.Codec === 'h264' &&
      index(track.Width) &&
      track.Width > 0 &&
      track.Width <= 1920 &&
      index(track.Height) &&
      track.Height > 0 &&
      track.Height <= 1080
    ) {
      streams.push({
        Type: 'Video',
        Codec: 'h264',
        Index: track.Index,
        Width: track.Width,
        Height: track.Height,
      });
    } else if (
      track.Type === 'Audio' &&
      track.Codec === 'aac' &&
      (track.Channels === 1 ||
        track.Channels === 2 ||
        (track.Channels === 6 && surround)) &&
      track.Index === source.DefaultAudioStreamIndex
    ) {
      streams.push({
        Type: 'Audio',
        Codec: 'aac',
        Index: track.Index,
        Channels: track.Channels,
      });
    } else return undefined;
  }
  if (
    streams.filter((track) => track.Type === 'Video').length !== 1 ||
    (!streams.some((track) => track.Type === 'Audio') &&
      source.DefaultAudioStreamIndex !== undefined)
  )
    return undefined;

  // Do not spread wire DTOs: control paths and bare media credentials are never
  // allowed to become player URLs, stream headers, or subtitle destinations.
  return {
    Id: sourceId,
    Type: 'Default',
    Container: 'ts',
    RunTimeTicks: source.RunTimeTicks,
    DefaultAudioStreamIndex: streams.find((track) => track.Type === 'Audio')
      ?.Index,
    DefaultSubtitleStreamIndex: -1,
    MediaStreams: streams,
    aiostreams: {
      id: sourceId,
      type: 'http',
      name: '',
      description: '',
      addon: '',
      visualTags: [],
      audioTags: [],
      audioChannels: [],
      languages: [],
    },
  };
}

/** Background discovery, never awaited by a Play action. The server reauthorizes Prepare. */
export async function discoverVenaryoAutomatic(
  client: Connection,
  pageUrl: string,
  signal: AbortSignal
): Promise<boolean> {
  const base = firstPartyBase(client.base, pageUrl);
  if (!base || !client.token) return false;
  const request = authenticatedRequests(
    defaultTransport(),
    client.authorization
  );
  return (
    (await request(
      'GET',
      `${base}/System/Info`,
      DISCOVERY_TIMEOUT_MS,
      async (response) => {
        if (response.status !== 200) return false;
        const body: unknown = await response.json();
        return object(body)?.VenaryoAutomaticMediated === true;
      },
      signal
    )) === true
  );
}

/** One authenticated Prepare, not an availability API or an independent media request. */
export async function openAutomaticVenaryoHls(
  options: PreparationOptions,
  transport: BrowserTransport = defaultTransport()
): Promise<AutomaticVenaryoHlsPlayback | undefined> {
  const lost = new AbortController();
  const opened = await prepareVenaryoHls(options, undefined, transport, () =>
    lost.abort()
  );
  if (!opened) return undefined;
  const source = preparedSource(
    opened.descriptor,
    opened.sourceId,
    options.deviceProfile
  );
  if (!source) {
    void opened.close();
    return undefined;
  }
  const observation = object(opened.observation);
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const diagnostic =
    typeof observation?.SessionId === 'string' &&
    uuid.test(observation.SessionId) &&
    typeof observation.OfferId === 'string' &&
    uuid.test(observation.OfferId)
      ? { session: observation.SessionId, offer: observation.OfferId }
      : undefined;
  let claimed = false;
  return {
    url: opened.url,
    sourceId: opened.sourceId,
    source,
    diagnostic,
    lost: lost.signal,
    claim() {
      if (claimed || lost.signal.aborted || options.signal?.aborted)
        return false;
      claimed = true;
      return true;
    },
    close() {
      claimed = true;
      return opened.close();
    },
  };
}

async function prepareVenaryoHls(
  options: PreparationOptions,
  named:
    | {
        sourceId: string;
        audioStreamIndex?: number;
        capability?: unknown;
        directRelay?: true | 'prefer';
        audioRepair?: true;
      }
    | undefined,
  transport: BrowserTransport,
  onLeaseFailure: () => void
): Promise<
  | (VenaryoHlsPlayback & {
      sourceId: string;
      descriptor?: unknown;
      observation?: unknown;
    })
  | undefined
> {
  const { client, itemId, deviceProfile, signal } = options;
  if (
    options.enabled !== true ||
    (named?.capability !== undefined && named.capability !== true) ||
    signal?.aborted ||
    !client.token ||
    !ID.test(itemId) ||
    !deviceProfile ||
    typeof deviceProfile !== 'object' ||
    Array.isArray(deviceProfile)
  )
    return undefined;
  const base = firstPartyBase(client.base, options.pageUrl);
  if (!base) return undefined;

  let directRelay = named?.directRelay;
  let requestProfile = deviceProfile;
  const request = authenticatedRequests(transport, client.authorization);
  const lifetime = new AbortController();
  const abort = () => lifetime.abort();
  signal?.addEventListener('abort', abort, { once: true });
  transport.page?.addEventListener('pagehide', abort, { once: true });
  function forgetLifetime() {
    signal?.removeEventListener('abort', abort);
    transport.page?.removeEventListener('pagehide', abort);
  }
  if (
    named?.audioRepair ||
    (named?.capability !== true &&
      (named || options.automaticCapability !== true))
  ) {
    const capability = named ? 'VenaryoWebHls' : 'VenaryoAutomaticMediated';
    const supported = await request(
      'GET',
      `${base}/System/Info`,
      DISCOVERY_TIMEOUT_MS,
      async (response) => {
        if (response.status !== 200) return undefined;
        const body = object(await response.json());
        return body?.[capability] === true &&
          (!named?.audioRepair || body.VenaryoAudioRepair === true)
          ? body
          : undefined;
      },
      lifetime.signal
    );
    if (!supported) {
      forgetLifetime();
      return undefined;
    }
    if (directRelay === 'prefer' && supported.VenaryoDirectRelay !== true) {
      // An older server can still convert using its existing named protocol.
      directRelay = undefined;
      requestProfile = { ...deviceProfile, DirectPlayProfiles: [] };
    }
  }
  const body = await request<unknown>(
    'POST',
    `${base}/Items/${itemId}/Venaryo/Prepare`,
    named ? PREPARE_TIMEOUT_MS : AUTOMATIC_PREPARE_TIMEOUT_MS,
    (response) => (response.status === 200 ? response.json() : undefined),
    lifetime.signal,
    {
      IsPlayback: true,
      VenaryoWebHls: true,
      DeviceProfile: requestProfile,
      SubtitleStreamIndex: -1,
      ...(named
        ? {
            MediaSourceId: named.sourceId,
            ...(directRelay && { VenaryoDirectRelay: directRelay }),
            ...(named.audioRepair && { VenaryoAudioRepair: true }),
            ...(named.audioStreamIndex !== undefined && {
              AudioStreamIndex: named.audioStreamIndex,
            }),
          }
        : { VenaryoAutomaticMediated: true }),
    }
  );
  const receivedId =
    body && typeof body === 'object' && 'MediaSourceId' in body
      ? body.MediaSourceId
      : undefined;
  const sourceId = named ? named.sourceId : receivedId;
  const session =
    typeof sourceId === 'string' && ID.test(sourceId) && sourceId !== itemId
      ? exactSessionPath(body, itemId, sourceId, directRelay)
      : undefined;
  if (
    !session ||
    typeof sourceId !== 'string' ||
    (base + session.path).includes(client.token)
  ) {
    forgetLifetime();
    return undefined;
  }
  const sessionUrl = base + session.path;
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
      onLeaseFailure();
    }
  }
  lifetime.signal.addEventListener('abort', close, { once: true });
  schedule();
  const runtimeTicks = object(body)?.VenaryoRuntimeTicks;
  return {
    url: sessionUrl + (session.proxy ? '/source.mp4' : '/index.m3u8'),
    ...(session.proxy && { delivery: 'proxy' as const }),
    ...(named && index(runtimeTicks) && runtimeTicks > 0 && { runtimeTicks }),
    sourceId,
    close,
    ...(!named && {
      descriptor: object(body)?.MediaSource,
      observation: object(body)?.VenaryoObservation,
    }),
  };
}
