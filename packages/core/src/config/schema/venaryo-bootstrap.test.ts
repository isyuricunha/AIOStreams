import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { rootCertificates } from 'node:tls';
import { cleanEnv, type RequiredValidatorSpec } from 'envalid';
import {
  venaryoConcurrentWorkers,
  venaryoFfmpegPath,
  venaryoInputLimit,
  venaryoOriginGrants,
  venaryoOutputLimit,
  venaryoSoftwareModes,
} from './venaryo-bootstrap.js';

function parse<T>(raw: string, validator: RequiredValidatorSpec<T>): T {
  return cleanEnv(
    { TEST: raw },
    { TEST: validator },
    {
      reporter: ({ errors }) => {
        if (errors.TEST) throw errors.TEST;
      },
    }
  ).TEST;
}

const valid = {
  principalScope: 'JF-profile_1',
  credentialScope: 'origin-account:2',
  origin: 'HTTPS://MEDIA.Example.com:443/',
};

const grants = (items: unknown[]) =>
  parse(JSON.stringify(items), venaryoOriginGrants());

test('accepts bounded exact grants, canonicalizes origin, and freezes results', () => {
  assert.deepEqual(parse('', venaryoOriginGrants()), []);
  const result = grants([
    valid,
    { ...valid, origin: 'https://media.example.com:8443' },
  ]);
  assert.deepEqual(result, [
    { ...valid, origin: 'https://media.example.com' },
    { ...valid, origin: 'https://media.example.com:8443' },
  ]);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result[0]));
  assert.throws(() =>
    grants([valid, { ...valid, origin: 'https://media.example.com' }])
  );
  assert.throws(() =>
    grants(
      Array.from({ length: 33 }, (_, i) => ({
        ...valid,
        principalScope: `profile-${i}`,
      }))
    )
  );
});

test('rejects grants containing credential fields, non-exact destinations or unsafe identifiers', () => {
  for (const origin of [
    'http://media.example.com',
    'https://media.example.com:0',
    'https://media.example.com/asset',
    'https://media.example.com/?token=do-not-show',
    'https://media.example.com?',
    'https://media.example.com/#',
    'https://media.example.com\n',
    'https://user:do-not-show@media.example.com',
    'https://*.example.com',
    'https://media.example.com.',
    'https://media%2Eexample.com',
    'https://localhost',
    'https://inside.localhost',
    'https://inside.local',
    'https://127.0.0.1',
    'https://[::1]',
  ]) {
    assert.throws(
      () => grants([{ ...valid, origin }]),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(
          error.message,
          /Expected at most 32 unique HTTPS origin grants/
        );
        assert.doesNotMatch(error.message, /do-not-show/);
        return true;
      },
      origin
    );
  }
  for (const grant of [
    { ...valid, headers: { Authorization: 'do-not-show' } },
    { ...valid, pinnedAddress: '127.0.0.1' },
    { ...valid, allowInsecureHttp: true },
    { ...valid, principalScope: '*' },
    { ...valid, principalScope: 'JF-profile_1\n' },
    { ...valid, credentialScope: 'token&access=do-not-show' },
    { ...valid, credentialScope: '' },
    { ...valid, credentialScope: 'x'.repeat(129) },
  ])
    assert.throws(() => grants([grant]));
  assert.throws(() => parse(`${' '.repeat(24577)}[]`, venaryoOriginGrants()));
  assert.throws(
    () => parse('do-not-show', venaryoOriginGrants()),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /do-not-show/);
      return true;
    }
  );
});

test('enforces absolute worker executable path and typed hard limits', () => {
  assert.equal(
    parse('/opt/ffmpeg/bin/ffmpeg', venaryoFfmpegPath()),
    '/opt/ffmpeg/bin/ffmpeg'
  );
  for (const path of [
    'ffmpeg',
    './ffmpeg',
    '/',
    '//bin/ffmpeg',
    '/opt/../bin/ffmpeg',
    '/usr/bin/ffmpeg\n',
    '/tmp/ffmpeg\u0000',
  ])
    assert.throws(() => parse(path, venaryoFfmpegPath()));
  assert.equal(parse('4', venaryoConcurrentWorkers()), 4);
  assert.equal(parse('34359738368', venaryoInputLimit()), 34359738368);
  assert.equal(parse('8589934592', venaryoOutputLimit()), 8589934592);
  for (const limit of ['0', '5', '-1', '1.5', '1e0', '1\n'])
    assert.throws(() => parse(limit, venaryoConcurrentWorkers()));
  assert.throws(() => parse('34359738369', venaryoInputLimit()));
  assert.throws(() => parse('8589934593', venaryoOutputLimit()));
});

test('software conversion uses an exact immutable allowlist with no implied full mode', () => {
  assert.deepEqual(parse('', venaryoSoftwareModes()), []);
  const modes = parse('audio-only, video-only', venaryoSoftwareModes());
  assert.deepEqual(modes, ['audio-only', 'video-only']);
  assert.ok(Object.isFrozen(modes));
  assert.deepEqual(parse('full', venaryoSoftwareModes()), ['full']);
  for (const invalid of [
    '*',
    'remux',
    'gpu',
    'true',
    'audio-only,audio-only',
    'audio-only,',
    'audio-only,private-not-for-logs',
    'x'.repeat(65),
  ])
    assert.throws(() => parse(invalid, venaryoSoftwareModes()), {
      message:
        'Expected unique comma-separated modes: audio-only, video-only, full',
    });
});

test('bootstrap forwards disabled, empty and bounded settings without changing units', () => {
  const env = {
    ...process.env,
    VENARYO_HTTP_PLAYBACK_ENABLED: 'false',
    VENARYO_MEDIA_TLS_COMPATIBILITY: 'true',
    VENARYO_HTTP_PLAYBACK_ORIGINS: '',
    VENARYO_SOFTWARE_TRANSCODE_MODES: 'audio-only,video-only',
    VENARYO_FFMPEG_PATH: '/usr/local/bin/ffmpeg',
    VENARYO_FFMPEG_MAX_CONCURRENT: '1',
    VENARYO_FFMPEG_MAX_INPUT_BYTES: '2147483648',
    VENARYO_FFMPEG_MAX_OUTPUT_BYTES: '536870912',
  };
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--import',
      './test/setup.ts',
      '--input-type=module',
      '-e',
      'import { bootstrap } from "./src/config/bootstrap.ts"; console.log(JSON.stringify([bootstrap.venaryoPlayback, bootstrap.venaryoSoftwareTranscode]));',
    ],
    { env, encoding: 'utf8', timeout: 10000 }
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').at(-1)!), [
    {
      enabled: false,
      origins: [],
      tlsCompatibility: true,
      ffmpegPath: '/usr/local/bin/ffmpeg',
      maxConcurrent: 1,
      maxArtifacts: 2,
      maxInputBytes: 2 * 1024 ** 3,
      maxOutputBytes: 512 * 1024 ** 2,
    },
    { modes: ['audio-only', 'video-only'], maxConcurrent: 1 },
  ]);
});

test('automatic mediated selection honors explicit operator overrides independently of static grants', () => {
  const publicGrant = JSON.stringify([
    { ...valid, credentialScope: 'public-direct' },
  ]);
  const otherGrant = JSON.stringify([valid]);
  const cases = [
    { auto: 'false', http: 'true', grants: publicGrant, enabled: false },
    { auto: 'true', http: 'false', grants: publicGrant, enabled: false },
    { auto: 'true', http: 'true', grants: '', enabled: true },
    { auto: 'true', http: 'true', grants: otherGrant, enabled: true },
    { auto: 'true', http: 'true', grants: publicGrant, enabled: true },
  ];
  for (const { auto, http, grants, enabled } of cases) {
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--import',
        './test/setup.ts',
        '--input-type=module',
        '-e',
        'import { bootstrap } from "./src/config/bootstrap.ts"; console.log(bootstrap.venaryoAutoMediatedSelectionEnabled);',
      ],
      {
        env: {
          ...process.env,
          VENARYO_AUTO_MEDIATED_SELECTION_ENABLED: auto,
          VENARYO_HTTP_PLAYBACK_ENABLED: http,
          VENARYO_HTTP_PLAYBACK_ORIGINS: grants,
        },
        encoding: 'utf8',
        timeout: 10000,
      }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim().split('\n').at(-1), String(enabled));
  }
});

test('native processing defaults enable all modes without static source grants', () => {
  const env = { ...process.env };
  delete env.VENARYO_HTTP_PLAYBACK_ENABLED;
  delete env.VENARYO_MEDIA_TLS_COMPATIBILITY;
  delete env.VENARYO_AUTO_MEDIATED_SELECTION_ENABLED;
  delete env.VENARYO_HTTP_PLAYBACK_ORIGINS;
  delete env.VENARYO_SOFTWARE_TRANSCODE_MODES;
  delete env.VENARYO_FFMPEG_MAX_INPUT_BYTES;
  delete env.VENARYO_FFMPEG_MAX_OUTPUT_BYTES;
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--import',
      './test/setup.ts',
      '--input-type=module',
      '-e',
      'import dotenv from "dotenv"; dotenv.config = () => ({}); const { bootstrap } = await import("./src/config/bootstrap.ts"); console.log(JSON.stringify([bootstrap.venaryoPlayback.enabled, bootstrap.venaryoPlayback.origins, bootstrap.venaryoAutoMediatedSelectionEnabled, bootstrap.venaryoSoftwareTranscode.modes, bootstrap.venaryoPlayback.maxInputBytes, bootstrap.venaryoPlayback.maxOutputBytes, bootstrap.venaryoPlayback.tlsCompatibility]));',
    ],
    { env, encoding: 'utf8', timeout: 10000 }
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').at(-1)!), [
    true,
    [],
    true,
    ['audio-only', 'video-only', 'full'],
    8 * 1024 ** 3,
    6 * 1024 ** 3,
    false,
  ]);
});

test('accepts a single explicit public-direct CA only at the standard HTTPS origin', () => {
  const tlsCa = rootCertificates[0];
  const scoped = { ...valid, credentialScope: 'public-direct', tlsCa };
  assert.equal(grants([scoped])[0].tlsCa, tlsCa);
  for (const input of [
    { ...scoped, credentialScope: 'private-sidecar' },
    { ...scoped, origin: 'https://media.example.com:8443' },
    { ...scoped, tlsCa: 'invalid' },
    { ...scoped, tlsCa: tlsCa + '\n' + tlsCa },
  ])
    assert.throws(() => grants([input]));
});
