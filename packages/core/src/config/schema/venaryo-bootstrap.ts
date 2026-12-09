import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import { posix } from 'node:path';
import { EnvError, makeExactValidator } from 'envalid';
import { z } from 'zod';

const MIB = 1024 * 1024;
const MAX_ORIGINS = 32;
const MAX_ORIGIN_CONFIG_BYTES = 24 * 1024;
const SCOPE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HTTPS_ORIGIN = /^https:\/\/[a-z0-9.-]+(?::[0-9]+)?\/?$/i;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const EXCLUDED_TLD = new Set([
  'home',
  'internal',
  'invalid',
  'local',
  'localhost',
  'localdomain',
  'onion',
  'test',
]);

function exactHttpsOrigin(value: string): string | undefined {
  // The grammar rejects credentials, paths, query, fragment, escapes, brackets
  // and wildcards before URL normalization can strip or reinterpret any part.
  if (value !== value.trim() || !HTTPS_ORIGIN.test(value)) return undefined;
  try {
    const parsed = new URL(value);
    const labels = parsed.hostname.split('.');
    if (
      parsed.hostname.length > 253 ||
      parsed.port === '0' ||
      isIP(parsed.hostname) !== 0 ||
      labels.length < 2 ||
      labels.some((label) => !DNS_LABEL.test(label)) ||
      EXCLUDED_TLD.has(labels.at(-1)!)
    )
      return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

const scopeId = z
  .string()
  .refine((value) => value === value.trim() && SCOPE_ID.test(value));
const originGrant = z
  .strictObject({
    principalScope: scopeId,
    credentialScope: scopeId,
    origin: z
      .string()
      .max(266)
      .transform((value, ctx) => {
        const canonical = exactHttpsOrigin(value);
        if (canonical) return canonical;
        ctx.addIssue({
          code: 'custom',
          message: 'Expected an exact HTTPS DNS origin',
        });
        return z.NEVER;
      }),
    tlsCa: z
      .string()
      .max(8192)
      .refine((pem) => {
        if (
          !/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\r?\n?$/.test(
            pem
          )
        )
          return false;
        try {
          new X509Certificate(pem);
          return true;
        } catch {
          return false;
        }
      })
      .optional(),
  })
  .refine(
    (grant) =>
      !grant.tlsCa ||
      (grant.credentialScope === 'public-direct' && !new URL(grant.origin).port)
  );

type OriginGrant = Readonly<z.output<typeof originGrant>>;
const originGrants = z.array(originGrant).max(MAX_ORIGINS);

export const venaryoOriginGrants = makeExactValidator<readonly OriginGrant[]>(
  (input) => {
    const failure = () =>
      new EnvError(
        'Expected at most 32 unique HTTPS origin grants with principalScope, credentialScope, origin and optional public-direct tlsCa'
      );
    if (Buffer.byteLength(input, 'utf8') > MAX_ORIGIN_CONFIG_BYTES)
      throw failure();
    if (input.trim() === '') return Object.freeze([]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(input);
    } catch {
      throw failure();
    }
    const validated = originGrants.safeParse(parsed);
    // Do not pass Zod errors or input values through to the startup reporter.
    if (!validated.success) throw failure();
    const seen = new Set<string>();
    for (const grant of validated.data) {
      const key = JSON.stringify([
        grant.principalScope,
        grant.credentialScope,
        grant.origin,
      ]);
      if (seen.has(key)) throw failure();
      seen.add(key);
      Object.freeze(grant);
    }
    return Object.freeze(validated.data);
  }
);

export const venaryoFfmpegPath = makeExactValidator<string>((value) => {
  if (
    !posix.isAbsolute(value) ||
    value === '/' ||
    value.length > 4096 ||
    value !== value.trim() ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    value.endsWith('/') ||
    posix.normalize(value) !== value
  )
    throw new EnvError('Expected an absolute normalized FFmpeg binary path');
  return value;
});

function boundedPositiveInt(max: number) {
  return makeExactValidator<number>((value) => {
    const number = Number(value);
    if (
      value !== value.trim() ||
      !/^[1-9][0-9]*$/.test(value) ||
      !Number.isSafeInteger(number) ||
      number > max
    )
      throw new EnvError(`Expected a whole number from 1 to ${max}`);
    return number;
  });
}

export const venaryoConcurrentWorkers = boundedPositiveInt(4);
export const venaryoInputLimit = boundedPositiveInt(32 * 1024 * MIB);
export const venaryoOutputLimit = boundedPositiveInt(8 * 1024 * MIB);

const SOFTWARE_MODES = ['audio-only', 'video-only', 'full'] as const;
type SoftwareMode = (typeof SOFTWARE_MODES)[number];

function isSoftwareMode(value: string): value is SoftwareMode {
  return (SOFTWARE_MODES as readonly string[]).includes(value);
}

/** Each entry admits the exact mode only; audio-only plus video-only is not full. */
export const venaryoSoftwareModes = makeExactValidator<readonly SoftwareMode[]>(
  (input) => {
    const fail = () =>
      new EnvError(
        'Expected unique comma-separated modes: audio-only, video-only, full'
      );
    if (input.length > 64) throw fail();
    if (!input.trim()) return Object.freeze([]);
    const modes = input.split(',').map((mode) => mode.trim());
    if (!modes.every(isSoftwareMode) || new Set(modes).size !== modes.length)
      throw fail();
    return Object.freeze(modes);
  }
);
