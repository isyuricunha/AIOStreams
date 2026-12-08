// Disposable real Venaryo app server(s) for the HTTP and Chromium PIN tests.
import { fork } from 'node:child_process';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const peerOnly = process.argv.includes('--peer');
const directory = peerOnly
  ? undefined
  : await mkdtemp(join(tmpdir(), 'venaryo-pin-'));
if (directory)
  Object.assign(process.env, {
    NODE_ENV: 'test',
    SECRET_KEY: randomBytes(32).toString('hex'),
    DATABASE_URI: `sqlite://${join(directory, 'fixture.sqlite')}`,
    DATA_FOLDER: directory,
    BASE_URL:
      process.argv.includes('--gateway-fixture') &&
      /^https:\/\/127\.0\.0\.1:\d{1,5}$/.test(
        process.env.TEST_MEDIA_ORIGIN ?? ''
      )
        ? process.env.TEST_MEDIA_ORIGIN
        : process.argv.includes('--media-control')
          ? 'https://player.example.test'
          : 'http://127.0.0.1:3000',
    VENARYO_DIRECT_MEDIA_BROWSER_GATE_ENABLED:
      process.argv.includes('--browser-gate') ||
      process.argv.includes('--media-control')
        ? 'true'
        : 'false',
    VENARYO_PRIVATE_MEDIA_HEADERS: process.argv.includes('--private-media')
      ? 'true'
      : 'false',
    LOG_LEVEL: 'info',
    JELLYFIN_PIN_SIGN_IN: 'true',
  });
if (
  process.argv.includes('--gateway-fixture') &&
  !process.argv.includes('--browser-gate')
)
  delete process.env.VENARYO_DIRECT_MEDIA_BROWSER_GATE_ENABLED;
const { initDb, initialiseConfig, closeDb, UserRepository, mintToken, config } =
  await import('@aiostreams/core');
let server;
let peer;
let peerExit;
try {
  await initDb(process.env.DATABASE_URI);
  await initialiseConfig();
  const { default: app } = await import('../../src/app.ts');
  const { attachJellyfinWebSocket } =
    await import('../../src/routes/jellyfin/ws.ts');
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  attachJellyfinWebSocket(server);
  const origin = `http://127.0.0.1:${server.address().port}`;
  if (peerOnly) {
    // Test-only gate after the peer loads a committed row, before the route
    // checks that revision. The real database, cache and HTTP stack are used.
    const readUser = UserRepository.getUser.bind(UserRepository);
    let readsToHold = 0;
    let releaseRead;
    UserRepository.getUser = async (...args) => {
      const result = await readUser(...args);
      if (readsToHold > 0) {
        readsToHold--;
        const gate = Promise.withResolvers();
        releaseRead = gate.resolve;
        process.send?.('config-read-held');
        await gate.promise;
      }
      return result;
    };
    process.on('message', (command) => {
      if (command?.type === 'hold-config-reads') {
        readsToHold = command.count;
        process.send?.('config-reads-armed');
      }
      if (command === 'release-config-read') {
        releaseRead?.();
        releaseRead = undefined;
      }
    });
    process.once('disconnect', () => releaseRead?.());
    process.send?.({ origin });
  } else {
    const pin = (prefix) =>
      String(randomInt(prefix * 10_000_000 + 1, (prefix + 1) * 10_000_000 - 1));
    const current = pin(1),
      next = pin(2),
      sibling = pin(3),
      wrong = pin(4),
      ownerPin = pin(5);
    const password = randomBytes(20).toString('hex');
    const apiKeyId = randomUUID().replaceAll('-', '');
    const { uuid, encryptedPassword } = await UserRepository.createUser(
      {
        presets: [],
        checkOwned: true,
        formatter: { id: 'gdrive' },
        sortCriteria: { global: [] },
        jellyfin: {
          apiKeys: [
            {
              id: apiKeyId,
              name: 'Fixture key',
              createdAt: new Date().toISOString(),
            },
          ],
        },
        profiles: [
          { id: '', name: 'Fixture owner', lock: ownerPin },
          { id: 'viewer', name: 'Viewer', lock: current },
          { id: 'sibling', name: 'Sibling', lock: sibling },
          { id: 'open', name: 'Open' },
        ],
      },
      password
    );
    const apiKey = mintToken({ u: uuid, p: encryptedPassword, a: apiKeyId });
    const legacyToken = process.argv.includes('--gateway-fixture')
      ? mintToken({
          u: uuid,
          p: encryptedPassword,
          k: 'open',
          d: 'legacy-fixture',
        })
      : undefined;
    let peerOrigin;
    if (process.argv.includes('--two-contexts')) {
      peer = fork(process.argv[1], ['--peer'], {
        stdio: ['ignore', 1, 2, 'ipc'],
      });
      peerExit = once(peer, 'exit');
      const [message] = await Promise.race([
        once(peer, 'message'),
        peerExit.then(() => {
          throw new Error('PIN peer did not start');
        }),
      ]);
      peerOrigin = message.origin;
      peer.on('message', (message) => process.send?.(message));
    }
    process.send?.({
      origin,
      peerOrigin,
      uuid,
      password,
      current,
      next,
      sibling,
      wrong,
      ownerPin,
      apiKey,
      legacyToken,
      pinOnly: config.jellyfin.pinSignIn,
    });
    let configSave = 0;
    process.on('message', async (command) => {
      if (command === 'stop') process.disconnect();
      if (
        command?.type === 'hold-config-reads' ||
        command === 'release-config-read'
      )
        peer?.send(command);
      if (
        process.argv.includes('--private-media') &&
        command?.type === 'fixture-worker-header'
      ) {
        // Test IPC only; the real fixture's own owner, profile and fixed MP4.
        const { readToken } = await import('@aiostreams/core');
        const { privateMediaActor, workerMediaHeader } =
          await import('../../src/routes/jellyfin/venaryo-private-media-grants.ts');
        const claim = readToken(command.token);
        if (claim?.u !== uuid || claim?.k !== 'viewer')
          throw new Error('Unexpected fixture identity');
        const account = await UserRepository.getUserWithAuthorizationRevision(
          uuid,
          password,
          'viewer',
          claim.l
        );
        const actor = privateMediaActor(
          {
            uuid,
            profile: { id: 'viewer' },
            token: command.token,
            apiKey: null,
          },
          account.revision
        );
        process.send?.({
          header: workerMediaHeader(
            '/af/r/' + '5'.padStart(32, '0') + '.mp4',
            actor
          ),
        });
      }
      if (command === 'bump-config') {
        const saved = await UserRepository.getRawUser(uuid, password);
        saved.addonName = `Concurrent preference ${++configSave}`;
        await UserRepository.updateUser(uuid, password, saved);
        process.send?.('config-bumped');
      }
      if (command === 'remove-open') {
        const saved = await UserRepository.getRawUser(uuid, password);
        saved.profiles = saved.profiles.filter((p) => p.id !== 'open');
        await UserRepository.updateUser(uuid, password, saved);
        process.send?.('removed');
      }
    });
  }
  await once(process, 'disconnect');
} finally {
  if (peer?.connected) peer.disconnect();
  await peerExit;
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await closeDb();
  if (directory) await rm(directory, { recursive: true, force: true });
}
process.exit(0);
