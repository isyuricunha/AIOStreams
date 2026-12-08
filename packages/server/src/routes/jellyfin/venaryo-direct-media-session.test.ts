import { fork } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

interface Fixture {
  origin: string;
  peerOrigin: string;
  uuid: string;
  password: string;
  current: string;
  sibling: string;
}

const control = '/Venaryo/DirectMediaAccess';
function call(
  base: string,
  path: string,
  method: string,
  token?: string,
  body?: object,
  cookie?: string
) {
  return new Promise<{
    status: number;
    cookie?: string;
    json: { AccessToken?: string; User?: { Id: string } };
  }>((resolve, reject) => {
    const payload = body && JSON.stringify(body);
    const q = request(
      base + '/jellyfin' + path,
      {
        method,
        headers: {
          Host: 'player.example.test',
          'X-Forwarded-Proto': 'https',
          Origin: 'https://player.example.test',
          'Sec-Fetch-Site': 'same-origin',
          Authorization: `MediaBrowser Client="AIOStreams Web", DeviceId="fixture"${token ? ', Token="' + token + '"' : ''}`,
          ...(cookie ? { Cookie: cookie } : {}),
          ...(payload
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              }
            : {}),
        },
      },
      (res) => {
        let result = '';
        res.on('data', (chunk) => {
          result += chunk;
        });
        res.once('error', reject);
        res.once('end', () => {
          try {
            resolve({
              status: res.statusCode!,
              cookie: res.headers['set-cookie']?.[0].split(';')[0],
              json: result ? JSON.parse(result) : {},
            });
          } catch {
            reject(new Error('Expected JSON from the disposable server'));
          }
        });
      }
    );
    q.once('error', reject);
    q.end(payload);
  });
}

it('standard logout immediately removes direct-media access on a second replica without affecting independent sign-ins', async () => {
  const child = fork(
    fileURLToPath(
      new URL('../../../test/fixtures/self-pin.mjs', import.meta.url)
    ),
    ['--two-contexts', '--media-control'],
    {
      execArgv: ['--import', 'tsx'],
      silent: true,
    }
  );
  // Consume private fixture output without including any account material in test logs.
  child.stdout?.resume();
  child.stderr?.resume();
  const exit = once(child, 'exit');
  try {
    const f = await Promise.race([
      once(child, 'message').then(([m]) => m as Fixture),
      exit.then(() => {
        throw new Error('Disposable HTTP fixture did not start');
      }),
    ]);
    const login = async (profile: string, pin: string) => {
      const res = await call(
        f.origin,
        '/Users/AuthenticateByName',
        'POST',
        undefined,
        { Username: f.uuid + '/' + profile, Pw: f.password + '/' + pin }
      );
      expect(res.status).toBe(200);
      if (!res.json.AccessToken || !res.json.User?.Id)
        throw new Error('Disposable sign-in response omitted session fields');
      return { token: res.json.AccessToken, user: res.json.User.Id };
    };
    const first = await login('viewer', f.current);
    const second = await login('viewer', f.current);
    const sibling = await login('sibling', f.sibling);
    const minted = await call(f.origin, control, 'POST', first.token);
    expect(minted.status).toBe(204);
    expect(minted.cookie).toBeTruthy();
    expect(
      (
        await call(
          f.peerOrigin,
          control,
          'GET',
          undefined,
          undefined,
          minted.cookie
        )
      ).status
    ).toBe(204);
    expect(
      (await call(f.peerOrigin, '/Sessions/Logout', 'POST', first.token, {}))
        .status
    ).toBe(204);
    expect(
      (
        await call(
          f.origin,
          control,
          'GET',
          undefined,
          undefined,
          minted.cookie
        )
      ).status
    ).toBe(401);
    expect((await call(f.origin, control, 'POST', first.token)).status).toBe(
      401
    );
    // Profile switching is not an independent login. A refreshed token cannot
    // resurrect its old direct-media session even on a different process.
    const switched = await call(
      f.origin,
      '/AIOStreams/Token',
      'POST',
      first.token,
      { UserId: first.user, Pw: f.current }
    );
    if (switched.status === 200)
      expect(
        (await call(f.peerOrigin, control, 'POST', switched.json.AccessToken))
          .status
      ).toBe(401);
    else expect([401, 403]).toContain(switched.status);
    for (const session of [second, sibling]) {
      expect(
        (await call(f.peerOrigin, control, 'POST', session.token)).status
      ).toBe(204);
    }
    expect((await call(f.origin, control, 'DELETE', second.token)).status).toBe(
      204
    );
    expect(
      (await call(f.peerOrigin, control, 'POST', second.token)).status
    ).toBe(401);
    const newSignIn = await login('viewer', f.current);
    expect(
      (await call(f.peerOrigin, control, 'POST', newSignIn.token)).status
    ).toBe(204);
  } finally {
    if (child.connected) child.send('stop');
    await exit;
  }
}, 120_000);
