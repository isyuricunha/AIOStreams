import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { WebSocket } from 'ws';

type Fixture = {
  origin: string;
  peerOrigin: string;
  uuid: string;
  password: string;
  current: string;
  next: string;
  sibling: string;
  wrong: string;
  ownerPin: string;
  apiKey: string;
  pinOnly: boolean;
};
type SignedIn = {
  User: { Id: string; aiostreams: { selfPinMinimum?: number } };
  AccessToken: string;
};
function startFixture() {
  const child = fork(
    fileURLToPath(
      new URL('../../../test/fixtures/self-pin.mjs', import.meta.url)
    ),
    ['--two-contexts'],
    { execArgv: ['--import', 'tsx'], silent: true }
  );
  let logs = '';
  child.stdout!.on('data', (chunk) => {
    logs += String(chunk);
  });
  child.stderr!.on('data', (chunk) => {
    logs += String(chunk);
  });
  const exit = once(child, 'exit');
  const ready = Promise.race([
    once(child, 'message').then(([value]) => value as Fixture),
    exit.then(() => {
      throw new Error('PIN fixture exited before startup');
    }),
  ]);
  return {
    child,
    ready,
    logs: () => logs,
    async stop() {
      if (child.connected)
        await new Promise<void>((resolve) =>
          child.send('stop', () => resolve())
        );
      await exit;
    },
  };
}
const authHeader = (token: string) =>
  `MediaBrowser Client="AIOStreams Web", DeviceId="fixture", Token="${token}"`;

function requests(origin: string, fixture: Fixture) {
  const send = (path: string, token?: string, body?: unknown) =>
    fetch(origin + '/jellyfin' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: authHeader(token) } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const signIn = (name: string, pin?: string) =>
    send('/Users/AuthenticateByName', undefined, {
      Username: fixture.uuid + (name ? '/' + name : ''),
      Pw: fixture.password + (pin ? '/' + pin : ''),
    });
  const authenticate = async (name: string, pin?: string) => {
    const response = await signIn(name, pin);
    expect(response.status).toBe(200);
    return (await response.json()) as SignedIn;
  };
  const startQuickConnect = async () => {
    const response = await send('/QuickConnect/Initiate');
    expect(response.status).toBe(200);
    return (await response.json()) as { Code: string; Secret: string };
  };
  const approveQuickConnect = async (code: string, token: string) => {
    const response = await send(
      '/QuickConnect/Authorize?code=' + code,
      token,
      {}
    );
    expect(response.status).toBe(200);
    return (await response.json()) as boolean;
  };
  const quickCode = async (token: string) => {
    const { Code, Secret } = await startQuickConnect();
    expect(await approveQuickConnect(Code, token)).toBe(true);
    return Secret;
  };
  const redeem = (secret: string) =>
    send('/Users/AuthenticateWithQuickConnect', undefined, { Secret: secret });
  return {
    send,
    signIn,
    authenticate,
    quickCode,
    redeem,
    startQuickConnect,
    approveQuickConnect,
  };
}

it('changes only the signed-in profile and invalidates HTTP, Quick Connect and WebSocket authorization in a second process', async () => {
  const running = startFixture();
  const sockets: WebSocket[] = [];
  try {
    const f = await running.ready;
    const main = requests(f.origin, f);
    const peer = requests(f.peerOrigin, f);
    const viewer = await main.authenticate('viewer', f.current);
    const second = await main.authenticate('viewer', f.current);
    const sibling = await main.authenticate('sibling', f.sibling);
    const open = await main.authenticate('open');
    const owner = await main.authenticate('', f.ownerPin);
    expect(f.pinOnly).toBe(true);
    expect(viewer.User.aiostreams.selfPinMinimum).toBe(6);
    expect(owner.User.aiostreams.selfPinMinimum).toBe(4);
    expect(open.User.aiostreams.selfPinMinimum).toBeUndefined();
    for (const u of [viewer, second, sibling]) {
      expect((await peer.send('/Users/Me', u.AccessToken)).status).toBe(200);
    }
    const socketFor = async (token: string) => {
      const ws = new WebSocket(
        f.peerOrigin.replace('http:', 'ws:') + '/jellyfin/socket',
        {
          headers: { Authorization: authHeader(token) },
        }
      );
      sockets.push(ws);
      const [frame] = await once(ws, 'message');
      expect(JSON.parse(String(frame)).MessageType).toBe('ForceKeepAlive');
      return ws;
    };
    const viewerSocket = await socketFor(viewer.AccessToken);
    const siblingSocket = await socketFor(sibling.AccessToken);
    const oldApproval = await peer.quickCode(viewer.AccessToken);
    const siblingApproval = await peer.quickCode(sibling.AccessToken);
    const removedApproval = await main.quickCode(open.AccessToken);

    const path = '/Users/Me/Pin';
    const pinForm = {
      currentPin: f.current,
      newPin: f.next,
      confirmPin: f.next,
    };
    expect((await main.send(path, undefined, pinForm)).status).toBe(401);
    expect((await main.send(path, f.apiKey, pinForm)).status).toBe(403);
    expect((await main.send(path, open.AccessToken, pinForm)).status).toBe(403);
    expect((await main.send(path, sibling.AccessToken, pinForm)).status).toBe(
      403
    );
    expect(
      (
        await main.send(
          path + '?api_key=' + encodeURIComponent(viewer.AccessToken),
          undefined,
          pinForm
        )
      ).status
    ).toBe(403);
    expect(
      (
        await main.send(path, viewer.AccessToken, {
          ...pinForm,
          profileId: 'sibling',
        })
      ).status
    ).toBe(400);
    expect(
      (
        await main.send(path, viewer.AccessToken, {
          ...pinForm,
          currentPin: f.wrong,
        })
      ).status
    ).toBe(403);
    expect(
      (
        await main.send(path, viewer.AccessToken, {
          ...pinForm,
          confirmPin: f.wrong,
        })
      ).status
    ).toBe(400);
    expect(
      (
        await main.send(path, viewer.AccessToken, {
          ...pinForm,
          newPin: '1234',
          confirmPin: '1234',
        })
      ).status
    ).toBe(400);
    const candidates = await Promise.all(
      [viewer, second].map((u) => main.send(path, u.AccessToken, pinForm))
    );
    expect(
      candidates.filter((response) => response.status === 204)
    ).toHaveLength(1);
    expect(
      candidates.every((response) =>
        [204, 401, 403, 409].includes(response.status)
      )
    ).toBe(true);
    expect((await peer.send('/Users/Me', viewer.AccessToken)).status).toBe(401);
    expect((await peer.send('/Users/Me', second.AccessToken)).status).toBe(401);
    expect((await peer.send('/Users/Me', sibling.AccessToken)).status).toBe(
      200
    );
    expect((await main.signIn('viewer', f.current)).status).toBe(401);
    const fresh = await main.authenticate('viewer', f.next);
    expect((await peer.send('/Users/Me', fresh.AccessToken)).status).toBe(200);

    expect((await peer.redeem(oldApproval)).status).toBe(401);
    const siblingRedeemed = await peer.redeem(siblingApproval);
    expect(siblingRedeemed.status).toBe(200);
    expect(((await siblingRedeemed.json()) as SignedIn).User.Id).toBe(
      sibling.User.Id
    );
    const viewerRedeemed = await peer.redeem(
      await peer.quickCode(fresh.AccessToken)
    );
    expect(viewerRedeemed.status).toBe(200);
    expect(((await viewerRedeemed.json()) as SignedIn).User.Id).toBe(
      viewer.User.Id
    );

    const keepAlive = '{"MessageType":"KeepAlive"}';
    const revoked = new Promise<number>((resolve, reject) => {
      viewerSocket.once('close', resolve);
      viewerSocket.once('message', () =>
        reject(new Error('Revoked viewer received a frame'))
      );
    });
    viewerSocket.send(keepAlive);
    expect(await revoked).toBe(1008);
    const pending = once(siblingSocket, 'message');
    siblingSocket.send(keepAlive);
    expect(JSON.parse(String((await pending)[0])).MessageType).toBe(
      'KeepAlive'
    );
    siblingSocket.terminate();

    for (let i = 0; i < 5; i++)
      expect(
        (
          await main.send(path, fresh.AccessToken, {
            ...pinForm,
            currentPin: f.wrong,
          })
        ).status
      ).toBe(403);
    expect(
      (
        await main.send(path, fresh.AccessToken, {
          currentPin: f.next,
          newPin: f.current,
          confirmPin: f.current,
        })
      ).status
    ).toBe(403);
    // Leading zeroes and the ordinary owner PIN minimum survive the change.
    expect(
      (
        await main.send(path, owner.AccessToken, {
          currentPin: f.ownerPin,
          newPin: '0034',
          confirmPin: '0034',
        })
      ).status
    ).toBe(204);
    expect((await peer.signIn('', '0034')).status).toBe(200);

    running.child.send('remove-open');
    expect((await once(running.child, 'message'))[0]).toBe('removed');
    expect((await main.redeem(removedApproval)).status).toBe(401);
    await running.stop();
    expect(
      [
        f.password,
        f.current,
        f.next,
        f.wrong,
        f.sibling,
        f.ownerPin,
        viewer.AccessToken,
        second.AccessToken,
        fresh.AccessToken,
      ].some((secret) => running.logs().includes(secret))
    ).toBe(false);
  } finally {
    for (const ws of sockets) if (ws.readyState < ws.CLOSING) ws.terminate();
    await running.stop();
  }
}, 60_000);

it('restores the official configuration backup without applying an old profile PIN', async () => {
  const running = startFixture();
  try {
    const f = await running.ready;
    const main = requests(f.origin, f);
    const configRequest = (path: string, body?: object) =>
      fetch(f.origin + '/api/v1/user' + path, {
        method: body === undefined ? 'GET' : 'PUT',
        headers: {
          Authorization:
            'Basic ' +
            Buffer.from(f.uuid + ':' + f.password).toString('base64'),
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const archive = await configRequest('?raw=true');
    expect(archive.status).toBe(200);
    type Backup = {
      addonName: string;
      profiles: { id: string; lock?: string }[];
    };
    const {
      data: { userData: backup },
    } = (await archive.json()) as { data: { userData: Backup } };
    backup.addonName = 'Restored fixture preferences';
    const viewer = await main.authenticate('viewer', f.current);
    expect(
      (
        await main.send('/Users/Me/Pin', viewer.AccessToken, {
          currentPin: f.current,
          newPin: f.next,
          confirmPin: f.next,
        })
      ).status
    ).toBe(204);

    expect((await configRequest('', { config: backup })).status).toBe(409);
    const restored = await configRequest('', {
      config: backup,
      restoreBackup: true,
    });
    expect(restored.status).toBe(200);
    const after = await configRequest('?raw=true');
    expect(after.status).toBe(200);
    const body = (await after.json()) as { data: { userData: Backup } };
    expect(body.data.userData.addonName).toBe(backup.addonName);
    expect(
      body.data.userData.profiles.find((p) => p.id === 'viewer')?.lock ===
        backup.profiles.find((p) => p.id === 'viewer')?.lock
    ).toBe(false);
    expect((await main.signIn('viewer', f.current)).status).toBe(401);
    await main.authenticate('viewer', f.next);
    await main.authenticate('sibling', f.sibling);
  } finally {
    await running.stop();
  }
}, 60_000);

it('retries a cold sibling session across PIN rotation and treats persistent changes as temporary on HTTP and WebSocket', async () => {
  const running = startFixture();
  const sockets: WebSocket[] = [];
  try {
    const f = await running.ready;
    const main = requests(f.origin, f);
    const peer = requests(f.peerOrigin, f);
    const viewer = await main.authenticate('viewer', f.current);
    const sibling = await main.authenticate('sibling', f.sibling);
    const token = sibling.AccessToken;
    const event = (name: string) =>
      once(running.child, 'message', {
        signal: AbortSignal.timeout(10_000),
      }).then(([message]) => expect(message).toBe(name));
    const command = (
      message: string | { type: string; count: number },
      ack: string
    ) => {
      const reported = event(ack);
      running.child.send(message);
      return reported;
    };
    const arm = (count: number) =>
      command({ type: 'hold-config-reads', count }, 'config-reads-armed');
    const bumpConfig = () => command('bump-config', 'config-bumped');
    const release = () => running.child.send('release-config-read');
    const coldRead = () => event('config-read-held');

    await arm(1);
    const held = coldRead();
    const originalRequest = peer.send('/Users/Me', token);
    await held;
    expect(
      (
        await main.send('/Users/Me/Pin', viewer.AccessToken, {
          currentPin: f.current,
          newPin: f.next,
          confirmPin: f.next,
        })
      ).status
    ).toBe(204);
    release();
    const siblingReply = await originalRequest;
    expect(siblingReply.status).toBe(200);
    expect(await siblingReply.json()).toMatchObject({ Id: sibling.User.Id });
    expect((await peer.send('/Users/Me', viewer.AccessToken)).status).toBe(401);
    const updatedViewer = await peer.authenticate('viewer', f.next);

    const churn = async <T>(begin: () => Promise<T>) => {
      await bumpConfig(); // Invalidate the peer's local entry without changing any PIN.
      await arm(3);
      let next = coldRead();
      const result = begin();
      for (let index = 0; index < 3; index++) {
        await next;
        await bumpConfig();
        if (index < 2) next = coldRead();
        release();
      }
      return result;
    };
    const issued = await fetch(f.origin + '/api/v1/user/session', {
      method: 'POST',
      headers: {
        Authorization:
          'Basic ' + Buffer.from(f.uuid + ':' + f.password).toString('base64'),
      },
    });
    expect(issued.status).toBe(200);
    const cookie = issued.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    expect(cookie.includes('aiostreams.config-session=')).toBe(true);
    const webToken = (pin?: string) =>
      fetch(f.peerOrigin + '/api/v1/jellyfin/web/token', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: pin ? JSON.stringify({ pin }) : undefined,
      });
    const busyBoot = await churn(() => webToken());
    expect(busyBoot.status).toBe(503);
    expect(busyBoot.headers.get('Retry-After')).toBe('1');
    expect(busyBoot.headers.get('Cache-Control')).toBe('no-store');
    expect(await busyBoot.json()).toMatchObject({
      success: false,
      data: null,
      error: { code: 'SERVICE_UNAVAILABLE' },
    });
    const unlockedPrompt = await webToken();
    expect(unlockedPrompt.status).toBe(200);
    expect(await unlockedPrompt.json()).toMatchObject({
      success: true,
      data: { needsPin: true },
    });
    expect((await webToken(f.wrong)).status).toBe(401);
    expect((await webToken(f.ownerPin)).status).toBe(200);

    // The code is shared by two processes, and only the first legitimate
    // approval selects the profile. A temporary busy read leaves it available.
    const { Code, Secret } = await main.startQuickConnect();
    const approvals = await Promise.all([
      main.approveQuickConnect(Code, token),
      peer.approveQuickConnect(Code, updatedViewer.AccessToken),
    ]);
    expect(approvals.filter(Boolean)).toHaveLength(1);
    const expectedUser = approvals[0] ? sibling.User : updatedViewer.User;
    const busyRedemption = await churn(() => peer.redeem(Secret));
    expect(busyRedemption.status).toBe(503);
    expect(busyRedemption.headers.get('Retry-After')).toBe('1');
    const redemptions = await Promise.all([
      main.redeem(Secret),
      peer.redeem(Secret),
    ]);
    expect(redemptions.map(({ status }) => status).sort()).toEqual([200, 401]);
    const accepted = redemptions.find(({ status }) => status === 200)!;
    expect(await accepted.json()).toMatchObject({
      User: { Id: expectedUser.Id },
    });
    expect(await main.approveQuickConnect(Code, token)).toBe(false);
    expect((await peer.redeem(Secret)).status).toBe(401);

    const busy = await churn(() => peer.send('/Users/Me', token));
    expect(busy.status).toBe(503);
    expect(busy.headers.get('Retry-After')).toBe('1');
    expect(busy.headers.get('Cache-Control')).toBe('no-store');
    expect((await peer.send('/Users/Me', token)).status).toBe(200);

    const socketForSibling = () => {
      const socket = new WebSocket(
        f.peerOrigin.replace('http', 'ws') + '/jellyfin/socket',
        {
          headers: { Authorization: authHeader(token) },
        }
      );
      sockets.push(socket);
      return socket;
    };
    const timing = { signal: AbortSignal.timeout(10_000) };
    const socket = socketForSibling();
    await once(socket, 'message', timing); // The initial ForceKeepAlive.
    const closed = await churn(() => {
      const done = once(socket, 'close', timing);
      socket.send(JSON.stringify({ MessageType: 'KeepAlive' }));
      return done;
    });
    expect(closed[0]).toBe(1013);
    expect((await peer.send('/Users/Me', token)).status).toBe(200);
    const nextSocket = socketForSibling();
    const [frame] = await once(nextSocket, 'message', timing);
    expect(JSON.parse(String(frame))).toMatchObject({
      MessageType: 'ForceKeepAlive',
    });
  } finally {
    for (const socket of sockets) socket.terminate();
    await running.stop();
  }
}, 60_000);
