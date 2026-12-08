import type { Server as HttpServer, IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  config as appConfig,
  createLogger,
  extractAuth,
  getWatchStateProvider,
  itemIdForWatchRow,
  sharedBackend,
  SharedTx,
  userDataFromRow,
  type WatchScope,
} from '@aiostreams/core';
import {
  JellyfinConfigBusyError,
  resolveAddressCode,
  resolvePickerAlias,
  userForToken,
} from './context.js';
import {
  addClientSocket,
  clientKey,
  frame,
  removeClientSocket,
} from './session-sockets.js';

const logger = createLogger('jellyfin');

const MAX_SOCKETS_PER_USER = 16;
const MAX_SOCKETS_TOTAL = 50_000;
const KEEPALIVE_SECONDS = 60;
const MAX_PENDING_FRAMES = 64;

const SOCKET_PATH =
  /^\/jellyfin(?:\/([^/?]+)\/([^/?]+))?(?:\/(?:emby|mediabrowser))?\/(?:socket|websocket)(?:\?|$)/i;

interface SocketUser {
  /** The rows this socket follows. */
  scope: WatchScope;
  /** The id the client signed in as, stamped on every push so it keeps it. */
  userId: string;
  deviceId: string;
  token: string;
}

function reject(socket: Duplex, status: number, text: string) {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

/** The configuration a mount names, as the HTTP routes find it. */
async function mountUuid(
  first: string,
  second: string
): Promise<string | null> {
  const kind = first.toLowerCase();
  const value = decodeURIComponent(second);
  if (kind === 'u') return (await resolvePickerAlias(value))?.uuid ?? null;
  if (kind === 'p') return (await resolveAddressCode(value))?.uuid ?? null;
  return decodeURIComponent(first);
}

async function authenticateUpgrade(
  req: IncomingMessage
): Promise<SocketUser | null> {
  const url = req.url ?? '';
  const m = SOCKET_PATH.exec(url);
  if (!m) return null;
  const query = new URLSearchParams(url.split('?')[1] ?? '');
  const { token } = extractAuth({
    header: (name) => {
      const value = req.headers[name];
      return Array.isArray(value) ? value[0] : value;
    },
    query: Object.fromEntries(query),
  });
  const apiKey = token ?? query.get('token') ?? '';
  // Nothing here pushes sessions; a tool polls /Sessions once its socket fails.
  const user = apiKey ? await userForToken(apiKey) : null;
  if (!user) return null;
  if (m[1] && m[2]) {
    const mount = await mountUuid(m[1], m[2]);
    if (mount?.toLowerCase() !== user.payload.u.toLowerCase()) return null;
  }
  return {
    scope: user.watch,
    userId: user.userId,
    deviceId: query.get('deviceId') ?? user.payload.d ?? '',
    token: apiKey,
  };
}

function scopeKey(scope: WatchScope): string {
  return `${scope.uuid}|${scope.profile}`;
}

/**
 * Keepalive, `UserDataChanged` pushes for the connected history, and SyncPlay's
 * pushes to each client (see session-sockets).
 */
export function attachJellyfinWebSocket(server: HttpServer): void {
  const wss = new WebSocketServer({ noServer: true });
  type SocketDelivery = { userId: string; send(text: string | Buffer): void };
  const byScope = new Map<string, Map<WebSocket, SocketDelivery>>();

  // Per configuration, or profiles would multiply the cap.
  const socketsOf = (uuid: string): number => {
    let count = 0;
    for (const [key, sockets] of byScope) {
      if (key.startsWith(`${uuid}|`)) count += sockets.size;
    }
    return count;
  };

  // Each replica hears every write and tells the sockets it holds.
  const changes = sharedBackend().records<never>({
    name: 'user-data',
    save: () => null,
    load: () => {
      throw new Error('user data changes keep no records');
    },
    due: () => null,
    tags: () => [],
    receive: (_id, messages) => {
      for (const { to, data } of messages) {
        for (const key of to) {
          const sockets = byScope.get(key);
          if (!sockets?.size) continue;
          const UserDataList = JSON.parse(data.toString()) as unknown[];
          for (const { userId, send } of sockets.values()) {
            send(frame('UserDataChanged', { UserId: userId, UserDataList }));
          }
        }
      }
    },
    lapse: () => undefined,
  });
  const replicated = !!appConfig.bootstrap.redisUri;

  getWatchStateProvider().onChange((scope, rows) => {
    const key = scopeKey(scope);
    if (!replicated && !byScope.get(key)?.size) return;
    const UserDataList = rows.map((row) => {
      const id = itemIdForWatchRow(row);
      return userDataFromRow(id, row, row.snapshot?.runtimeMs);
    });
    const tx = new SharedTx();
    tx.send([key], Buffer.from(JSON.stringify(UserDataList)));
    changes.broadcast(tx);
  });

  wss.on(
    'connection',
    (ws: WebSocket, _req: IncomingMessage, user: SocketUser) => {
      const key = scopeKey(user.scope);
      let sockets = byScope.get(key);
      if (!sockets) {
        sockets = new Map();
        byScope.set(key, sockets);
      }
      // Every frame, including remote commands, follows the same session check
      // as HTTP. Serialize delivery without letting a slow check grow memory.
      let pending = Promise.resolve();
      let queued = 0;
      const send = (text: string | Buffer) => {
        if (ws.readyState !== ws.OPEN) return;
        if (queued >= MAX_PENDING_FRAMES) {
          ws.close(1013);
          return;
        }
        queued++;
        pending = pending
          .then(async () => {
            if (ws.readyState !== ws.OPEN) return;
            const current = await userForToken(user.token);
            if (
              !current ||
              current.userId !== user.userId ||
              scopeKey(current.watch) !== key
            ) {
              ws.close(1008);
              return;
            }
            if (ws.readyState === ws.OPEN) ws.send(text, { binary: false });
          })
          .catch((error) => {
            // No protected frame is sent without a stable authorization check.
            if (ws.readyState === ws.OPEN)
              ws.close(error instanceof JellyfinConfigBusyError ? 1013 : 1011);
          })
          .finally(() => {
            queued--;
          });
      };
      sockets.set(ws, { userId: user.userId, send });
      const client = clientKey(user.userId, user.deviceId);
      addClientSocket(client, ws, send);
      const keepAlive = () => send(frame('ForceKeepAlive', KEEPALIVE_SECONDS));
      keepAlive();
      const timer = setInterval(keepAlive, (KEEPALIVE_SECONDS * 1000) / 2);
      const release = () => {
        clearInterval(timer);
        removeClientSocket(client, ws);
        const s = byScope.get(key);
        if (s) {
          s.delete(ws);
          if (!s.size) byScope.delete(key);
        }
      };
      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(String(raw)) as { MessageType?: string };
          if (msg.MessageType === 'KeepAlive') send(frame('KeepAlive'));
        } catch {}
      });
      ws.on('close', release);
      ws.on('error', release);
    }
  );

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = req.url ?? '';
    if (!SOCKET_PATH.test(url)) return;
    if (!appConfig.jellyfin.enabled) {
      reject(socket, 404, 'Not Found');
      return;
    }
    void authenticateUpgrade(req)
      .then((user) => {
        if (socket.destroyed) return;
        if (!user) {
          reject(socket, 401, 'Unauthorized');
          return;
        }
        if (socketsOf(user.scope.uuid) >= MAX_SOCKETS_PER_USER) {
          reject(socket, 429, 'Too Many Requests');
          return;
        }
        if (wss.clients.size >= MAX_SOCKETS_TOTAL) {
          reject(socket, 503, 'Service Unavailable');
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit('connection', ws, req, user);
        });
      })
      .catch((error) => {
        if (socket.destroyed) return;
        if (error instanceof JellyfinConfigBusyError) {
          reject(socket, 503, 'Service Unavailable');
          return;
        }
        logger.debug(
          { err: error instanceof Error ? error.message : String(error) },
          'websocket upgrade auth failed'
        );
        reject(socket, 500, 'Internal Server Error');
      });
  });
  logger.debug('jellyfin websocket attached');
}
