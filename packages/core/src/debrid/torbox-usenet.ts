import {
  Configuration,
  ResponseError,
  TorBoxError,
  UsenetApi,
} from '@torbox/torbox-api';
import { z } from 'zod';
import { setTimeout as delay } from 'node:timers/promises';
import { DebridError, convertStatusCodeToError } from './base.js';

/**
 * TorBox reports the failure kind as a string enum in the `error` field of its
 * JSON body. Fall back to its HTTP status if a code is not recognized.
 */
const TORBOX_ERROR_CODES: Record<string, NonNullable<DebridError['code']>> = {
  AUTH_ERROR: 'UNAUTHORIZED',
  BAD_TOKEN: 'UNAUTHORIZED',
  NO_AUTH: 'UNAUTHORIZED',
  OAUTH_VERIFICATION_ERROR: 'UNAUTHORIZED',
  NOT_ALLOWED: 'FORBIDDEN',
  PLAN_RESTRICTED_FEATURE: 'PAYMENT_REQUIRED',
  ACTIVE_LIMIT: 'STORE_LIMIT_EXCEEDED',
  COOLDOWN_LIMIT: 'STORE_LIMIT_EXCEEDED',
  DOWNLOAD_TOO_LARGE: 'STORE_LIMIT_EXCEEDED',
  MONTHLY_LIMIT: 'STORE_LIMIT_EXCEEDED',
  TOO_MUCH_DATA: 'STORE_LIMIT_EXCEEDED',
  RATE_LIMIT_EXCEEDED: 'TOO_MANY_REQUESTS',
  DOWNLOAD_SERVER_ERROR: 'BAD_GATEWAY',
  BOZO_NZB: 'STORE_MAGNET_INVALID',
  BOZO_TORRENT: 'STORE_MAGNET_INVALID',
  LINK_OFFLINE: 'GONE',
  ENDPOINT_NOT_FOUND: 'NOT_FOUND',
  ITEM_NOT_FOUND: 'NOT_FOUND',
  DUPLICATE_ITEM: 'CONFLICT',
  INVALID_INPUT: 'BAD_REQUEST',
  INVALID_OPTION: 'BAD_REQUEST',
  NO_SERVERS_AVAILABLE_ERROR: 'SERVICE_UNAVAILABLE',
  VENDOR_DISABLED: 'SERVICE_UNAVAILABLE',
  DATABASE_ERROR: 'INTERNAL_SERVER_ERROR',
  UNKNOWN_ERROR: 'INTERNAL_SERVER_ERROR',
};

const fileSchema = z.object({
  id: z.number().nullish(),
  name: z.string().nullish(),
  short_name: z.string().nullish(),
  size: z.number().nullish(),
  mimetype: z.string().nullish(),
});
const downloadSchema = z.object({
  id: z.number().nullish(),
  hash: z.string().nullish(),
  name: z.string().nullish(),
  created_at: z.string().nullish(),
  size: z.number().nullish(),
  files: z.array(fileSchema).nullish(),
  download_finished: z.boolean().nullish(),
  download_present: z.boolean().nullish(),
  download_state: z.string().nullish(),
  progress: z.number().nullish(),
  active: z.boolean().nullish(),
  eta: z.number().nullish(),
});
const cachedSchema = z.object({
  hash: z.string().optional(),
  size: z.number().optional(),
  files: z.array(fileSchema).nullish(),
});
type ApiEnvelope = {
  success: boolean;
  error?: unknown;
  detail?: unknown;
  data?: unknown;
};
function badResponse(detail: string) {
  return new DebridError(detail, {
    statusCode: 502,
    statusText: 'Bad Gateway',
    code: 'BAD_GATEWAY',
    headers: {},
    type: 'api_error',
  });
}
function numericId(value: string) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new DebridError('Invalid TorBox download or file ID', {
      statusCode: 400,
      statusText: 'Bad Request',
      code: 'BAD_REQUEST',
      headers: {},
      type: 'api_error',
    });
  }
  return Number(value);
}

// TorBox's official generated methods own paths, query encoding, and request
// bodies. Configure the transport explicitly: the previous client made three
// attempts only for HTTP 408/5xx, with a fresh 30 s timeout for each attempt.
function transport(fetcher: typeof fetch): typeof fetch {
  return async (input, init) => {
    for (let attempt = 1; ; attempt++) {
      const timeout = AbortSignal.timeout(30_000);
      const signal = init?.signal
        ? AbortSignal.any([init.signal, timeout])
        : timeout;
      const response = await fetcher(input, { ...init, signal });
      if (attempt === 3 || !(response.status === 408 || response.status >= 500))
        return response;
      await response.body?.cancel();
      await delay(150, undefined, { signal: init?.signal ?? undefined });
    }
  };
}

export class TorboxUsenetClient {
  private readonly api: UsenetApi;
  constructor(
    private readonly token: string,
    fetcher: typeof fetch = fetch
  ) {
    this.api = new UsenetApi(
      new Configuration({
        basePath: 'https://api.torbox.app',
        accessToken: token,
        fetchApi: transport(fetcher),
      })
    );
  }

  private async call<T>(
    request: () => Promise<ApiEnvelope>,
    schema: z.ZodType<T>
  ): Promise<T> {
    try {
      const envelope = await request();
      if (!envelope || typeof envelope.success !== 'boolean')
        throw badResponse('Invalid TorBox response');
      if (!envelope.success || envelope.error) {
        throw new TorBoxError(
          null,
          typeof envelope.error === 'string' ? envelope.error : null,
          typeof envelope.detail === 'string'
            ? envelope.detail
            : 'TorBox request failed'
        );
      }
      const parsed = schema.safeParse(envelope.data);
      if (!parsed.success)
        throw badResponse('Unexpected data in TorBox response');
      return parsed.data;
    } catch (error) {
      if (error instanceof DebridError) throw error;
      const apiError =
        error instanceof ResponseError
          ? await TorBoxError.fromResponse(error.response)
          : error;
      if (apiError instanceof TorBoxError) {
        const status = apiError.status ?? 500;
        const safeCode =
          apiError.error && /^[A-Z][A-Z0-9_]{0,63}$/.test(apiError.error)
            ? apiError.error
            : undefined;
        // Upstream detail, arbitrary headers and signed URLs can include
        // a user's credentials. Retain only the stable code and retry hint.
        const retry = apiError.headers?.get('retry-after');
        const mapped =
          safeCode && Object.hasOwn(TORBOX_ERROR_CODES, safeCode)
            ? TORBOX_ERROR_CODES[safeCode]
            : undefined;
        const rateLimit =
          typeof apiError.detail === 'string' &&
          /rate limit/i.test(apiError.detail);
        const code =
          mapped ??
          (rateLimit ? 'TOO_MANY_REQUESTS' : convertStatusCodeToError(status));
        const label = mapped ? safeCode! : 'TorBox request failed';
        throw new DebridError(label, {
          statusCode: status,
          statusText: label,
          code,
          headers:
            retry && /^\d{1,10}$/.test(retry) ? { 'retry-after': retry } : {},
          type: 'api_error',
        });
      }
      throw badResponse('Could not read the TorBox response');
    }
  }

  remove(id: string) {
    return this.call(
      () =>
        this.api.controlUsenetDownload({
          ControlUsenetDownload: {
            usenet_id: numericId(id),
            operation: 'delete',
          },
        }),
      z.unknown()
    );
  }
  check(hashes: string[]) {
    return this.call(
      () =>
        this.api.getUsenetCachedAvailabilityBatch({
          CheckCached: { hashes },
          format: 'list',
          list_files: true,
        }),
      z.array(cachedSchema)
    );
  }
  async create(link: string, name: string) {
    const data = await this.call(
      () => this.api.createUsenetDownload({ link, name }),
      z.object({ usenetdownload_id: z.number().int().nonnegative() })
    );
    return data.usenetdownload_id;
  }
  async get(id: string) {
    return this.call(
      () => this.api.getUsenetList({ id: numericId(id), bypass_cache: true }),
      downloadSchema
    );
  }
  async page(limit: number, offset: number) {
    const data = await this.call(
      () => this.api.getUsenetList({ limit, offset }),
      z.union([z.array(downloadSchema), downloadSchema])
    );
    return Array.isArray(data) ? data : [data];
  }
  link(id: string, fileId?: string, userIp?: string) {
    return this.call(
      () =>
        this.api.requestUsenetDownloadLink({
          token: this.token,
          usenet_id: numericId(id),
          file_id: fileId === undefined ? undefined : numericId(fileId),
          user_ip: userIp,
          redirect: false,
        }),
      z.string().min(1)
    );
  }
}
