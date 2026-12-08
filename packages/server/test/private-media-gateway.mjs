// Run explicitly: node --import tsx test/private-media-gateway.mjs
// Requires caddy, openssl and ffmpeg. Only an isolated SQLite DB, loopback
// services and generated media are used. No live credentials or DNS required.
import assert from 'node:assert/strict';
import { execFile, fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { request as tlsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
const run = promisify(execFile);
const mode = process.argv[2] ?? 'enabled';
assert(['enabled', 'app-only', 'gate-without-app-opt-in'].includes(mode));
const browserGate = mode === 'enabled';
const gatewayConfigured = mode !== 'app-only';
const dir = await mkdtemp(join(tmpdir(), 'venaryo-media-gateway-'));
const id = (n) => n.toString(16).padStart(32, '0');
const master = '/af/master/' + id(1) + '.m3u8',
  child = '/af/r/' + id(2) + '.m3u8',
  init = '/af/r/' + id(3) + '.mp4',
  segment = '/af/r/' + id(4) + '.m4s',
  mp4 = '/af/r/' + id(5) + '.mp4';
const assets = new Map(),
  seen = new Set();
let dirty = false;
const sidecar = createServer((req, res) => {
  for (const key of [
    'authorization',
    'cookie',
    'x-emby-token',
    'x-emby-authorization',
    'x-mediabrowser-token',
  ])
    if (req.headers[key]) dirty = true;
  const entry = assets.get(req.url);
  if (!entry) {
    res.writeHead(404).end();
    return;
  }
  seen.add(req.url);
  const [type, data] = entry;
  if (req.headers.range === 'bytes=0-15') {
    res
      .writeHead(206, {
        'Content-Type': type,
        'Content-Length': 16,
        'Content-Range': `bytes 0-15/${data.length}`,
      })
      .end(data.subarray(0, 16));
    return;
  }
  res
    .writeHead(200, { 'Content-Type': type, 'Content-Length': data.length })
    .end(req.method === 'HEAD' ? undefined : data);
});
let app, caddy, appExit, caddyExit;
try {
  await run(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      'key.pem',
      '-out',
      'cert.pem',
    ],
    { cwd: dir }
  );
  await run(
    'ffmpeg',
    [
      '-nostdin',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=64x64:r=6',
      '-frames:v',
      '6',
      '-c:v',
      'libx264',
      '-threads',
      '1',
      '-g',
      '6',
      '-f',
      'hls',
      '-hls_time',
      '1',
      '-hls_segment_type',
      'fmp4',
      '-hls_segment_filename',
      'clip-%d.m4s',
      'short.m3u8',
    ],
    { cwd: dir }
  );
  const initBytes = await readFile(join(dir, 'init.mp4')),
    segBytes = await readFile(join(dir, 'clip-0.m4s'));
  assets.set(master, [
    'application/vnd.apple.mpegurl',
    Buffer.from('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=24000\n' + child + '\n'),
  ]);
  assets.set(child, [
    'application/vnd.apple.mpegurl',
    Buffer.from(
      (await readFile(join(dir, 'short.m3u8'), 'utf8'))
        .replace('init.mp4', init)
        .replace('clip-0.m4s', segment)
    ),
  ]);
  assets.set(init, ['video/mp4', initBytes]);
  assets.set(segment, ['video/iso.segment', segBytes]);
  assets.set(mp4, ['video/mp4', Buffer.concat([initBytes, segBytes])]);
  sidecar.listen(0, '127.0.0.1');
  await once(sidecar, 'listening');
  const reserve = createServer();
  reserve.listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const origin = 'https://127.0.0.1:' + reserve.address().port;
  await new Promise((done) => reserve.close(done));
  app = fork(
    fileURLToPath(new URL('./fixtures/self-pin.mjs', import.meta.url)),
    [
      '--gateway-fixture',
      ...(browserGate ? ['--browser-gate', '--private-media'] : []),
    ],
    {
      silent: true,
      execArgv: ['--import', 'tsx'],
      env: { ...process.env, TEST_MEDIA_ORIGIN: origin },
    }
  );
  app.stdout.resume();
  app.stderr.resume();
  appExit = once(app, 'exit');
  const f = await Promise.race([
    once(app, 'message').then(([v]) => v),
    appExit.then(() => {
      throw new Error('Disposable app did not start');
    }),
  ]);
  const fragment = (
    await readFile(
      new URL(
        '../../../docs/examples/venaryo-private-media.caddy',
        import.meta.url
      ),
      'utf8'
    )
  ).replace('venaryo:3000', f.origin.slice(7));
  await writeFile(
    join(dir, 'Caddyfile'),
    `{
    admin off
    auto_https disable_redirects
}
${origin} {
    bind 127.0.0.1
    tls ${dir}/cert.pem ${dir}/key.pem
    handle /af/* {
        ${gatewayConfigured ? fragment : ''}
        reverse_proxy 127.0.0.1:${sidecar.address().port}
    }
    handle {
        reverse_proxy ${f.origin.slice(7)}
    }
}
`
  );
  const env = {
    ...process.env,
    XDG_DATA_HOME: dir,
    XDG_CONFIG_HOME: dir,
    HOME: dir,
  };
  await run('caddy', ['validate', '--config', 'Caddyfile'], { cwd: dir, env });
  caddy = spawn('caddy', ['run', '--config', 'Caddyfile'], {
    cwd: dir,
    env,
    stdio: 'ignore',
  });
  caddyExit = once(caddy, 'exit');
  const ca = await readFile(join(dir, 'cert.pem'));
  const native = async (path, { method = 'GET', body, headers = {} } = {}) => {
    const dest = new URL(path, origin);
    if (dest.origin !== origin)
      throw new Error(
        'Refused to send fixture credential outside the player origin'
      );
    return new Promise((resolve, reject) => {
      const q = tlsRequest(
        dest,
        {
          method,
          ca,
          timeout: 10000,
          headers: {
            ...(body && { 'Content-Type': 'application/json' }),
            ...headers,
          },
        },
        (r) => {
          const chunks = [];
          r.on('data', (c) => chunks.push(c));
          r.on('error', reject);
          r.on('end', () =>
            resolve({
              status: r.statusCode,
              headers: r.headers,
              body: Buffer.concat(chunks),
            })
          );
        }
      );
      q.on('error', reject);
      q.on('timeout', () => q.destroy(new Error('Timeout')));
      q.end(body && JSON.stringify(body));
    });
  };
  let ready = false;
  for (let i = 0; i < 50; i++) {
    try {
      if ((await native(master)).status === (gatewayConfigured ? 401 : 200)) {
        ready = true;
        break;
      }
    } catch {}
    await delay(100);
  }
  assert(ready, 'Gateway did not become ready');
  const control = '/jellyfin/Venaryo/DirectMediaAccess';
  const browserHeaders = {
    Origin: origin,
    'Sec-Fetch-Site': 'same-origin',
  };
  const browserAuth = (token) => ({
    ...browserHeaders,
    Authorization:
      'MediaBrowser Client="AIOStreams Web", DeviceId="isolated-browser", Token="' +
      token +
      '"',
  });
  // An existing session can browse against the upgraded app; only a deliberately
  // installed gate needs a new sign-in for protected media.
  assert.equal(
    (
      await native('/jellyfin/Users/Me', {
        headers: browserAuth(f.legacyToken),
      })
    ).status,
    200
  );
  const oldGrant = await native(control, {
    method: 'POST',
    headers: browserAuth(f.legacyToken),
  });
  assert.equal(oldGrant.status, browserGate ? 401 : 404);
  assert.equal(oldGrant.headers['set-cookie'], undefined);
  if (!browserGate) {
    assert.equal(
      JSON.parse(oldGrant.body).Code,
      'VENARYO_DIRECT_MEDIA_GATE_DISABLED'
    );
    assert.equal(oldGrant.headers['cache-control'], 'private, no-store');
    assert.equal((await native(control)).status, 401);
    for (const method of ['GET', 'HEAD']) {
      assert.equal(
        (await native(mp4, { method })).status,
        gatewayConfigured ? 401 : 200
      );
    }
    if (gatewayConfigured) assert.equal(seen.size, 0);
    console.log(
      'PASS: ' +
        mode +
        ', legacy sign-in preserved and no accidental grant issued.'
    );
  } else {
    assert.equal(seen.size, 0);
    const browserLogin = await native('/jellyfin/Users/AuthenticateByName', {
      method: 'POST',
      headers: {
        ...browserHeaders,
        Authorization:
          'MediaBrowser Client="AIOStreams Web", DeviceId="isolated-browser"',
      },
      body: { Username: f.uuid + '/viewer', Pw: f.password + '/' + f.current },
    });
    assert.equal(browserLogin.status, 200);
    const browserToken = JSON.parse(browserLogin.body).AccessToken;
    assert(browserToken);
    const browserGrant = await native(control, {
      method: 'POST',
      headers: browserAuth(browserToken),
    });
    assert.equal(browserGrant.status, 204);
    const cookieHeaders = {
      Cookie: browserGrant.headers['set-cookie'][0].split(';')[0],
    };
    assert.equal(
      (await native(master, { headers: cookieHeaders })).status,
      200
    );
    assert.equal(
      (await native(segment, { headers: cookieHeaders })).status,
      200
    );
    assert.equal(
      (
        await native(control, {
          method: 'DELETE',
          headers: browserAuth(browserToken),
        })
      ).status,
      204
    );
    assert.equal(
      (await native(master, { headers: cookieHeaders })).status,
      401
    );
    assert.equal(
      (
        await native(control, {
          method: 'POST',
          headers: browserAuth(browserToken),
        })
      ).status,
      401
    );
    const login = await native('/jellyfin/Users/AuthenticateByName', {
      method: 'POST',
      headers: {
        Authorization:
          'MediaBrowser Client="Native fixture", DeviceId="isolated"',
      },
      body: { Username: f.uuid + '/viewer', Pw: f.password + '/' + f.current },
    });
    assert.equal(login.status, 200);
    const token = JSON.parse(login.body).AccessToken;
    assert(token);
    const delivery = once(app, 'message');
    app.send({ type: 'fixture-worker-header', token });
    const [{ header }] = await Promise.race([
      delivery,
      appExit.then(() => {
        throw new Error('Disposable app stopped');
      }),
    ]);
    const worker = { Authorization: header, Range: 'bytes=0-15' };
    assert.equal((await native(mp4, { headers: worker })).status, 206);
    assert.equal((await native(master, { headers: worker })).status, 401);
    const headers = {
      'X-Emby-Token': token,
      Cookie: 'fixture=must-not-reach-sidecar',
    };
    const get = async (path) => {
      const reply = await native(path, { headers });
      assert.equal(reply.status, 200);
      return reply.body;
    };
    const top = (await get(master)).toString();
    const variant = top.split('\n').find((v) => v.startsWith('/af/'));
    assert.equal(variant, child);
    const media = (await get(variant)).toString();
    const map = media.match(/#EXT-X-MAP:URI="(\/af\/[^"]+)"/)?.[1];
    const part = media.split('\n').find((v) => v.startsWith('/af/'));
    assert.equal(map, init);
    assert.equal(part, segment);
    const decoded = Buffer.concat([await get(map), await get(part)]);
    await writeFile(join(dir, 'received.mp4'), decoded);
    const frames = await run(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-i',
        'received.mp4',
        '-map',
        '0:v:0',
        '-f',
        'framemd5',
        '-',
      ],
      { cwd: dir }
    );
    assert.equal(
      frames.stdout.split('\n').filter((l) => /^0,/.test(l)).length,
      6
    );
    const range = await native(mp4, {
      headers: { ...headers, Range: 'bytes=0-15' },
    });
    assert.equal(range.status, 206);
    assert.equal(range.body.length, 16);
    assert.equal((await native(mp4, { method: 'HEAD', headers })).status, 200);
    for (const name of [
      'Authorization',
      'X-Emby-Authorization',
      'X-MediaBrowser-Token',
    ]) {
      const value = name.endsWith('Authorization')
        ? 'MediaBrowser Client="Native fixture", Token="' + token + '"'
        : token;
      assert.equal(
        (await native(master, { headers: { [name]: value } })).status,
        200
      );
    }
    assert.equal(
      (
        await native('/jellyfin/Sessions/Logout', {
          method: 'POST',
          headers,
          body: {},
        })
      ).status,
      204
    );
    for (const path of [master, child, init, segment, mp4]) {
      assert.equal((await native(path, { headers })).status, 401);
      assert.equal((await native(path)).status, 401);
    }
    assert.equal((await native(mp4, { headers: worker })).status, 401);
    assert.equal(seen.size, 5);
    assert.equal(
      dirty,
      false,
      'Authentication material reached the fixture sidecar'
    );
    console.log(
      'PASS: real TLS Caddy + browser opt-in/revocation + native playback + scoped worker Range/HEAD, six H.264 frames, stripped credentials, logout denial.'
    );
  }
} finally {
  if (caddy && caddy.exitCode === null && caddy.signalCode === null)
    caddy.kill('SIGTERM');
  if (app?.connected) app.send('stop');
  await Promise.all([caddyExit, appExit]);
  if (sidecar.listening) {
    sidecar.closeAllConnections();
    await new Promise((done) => sidecar.close(done));
  }
  await rm(dir, { recursive: true, force: true });
}
