import {
  DESKTOP_CONNECTIONS_PATH,
  type DesktopConnectionStreamEvent,
  MESSAGE_REQUEST_MAX_BYTES,
  sshInstallScopeSchema,
} from '@workspace/protocol/host';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import {
  type Connection,
  type ConnectionsState,
  handleUrlConnect,
  lastAddress,
  parseRemotePort,
  reconnectSshConnection,
  sshConnection,
  summarize,
} from './desktop-remote-auth.js';
import { conversationItem, handleProxyRequest } from './desktop-remote-proxy.js';
import { createSavedConnectionsStore } from './saved-connections.js';
import { runSshBootstrap } from './ssh-bootstrap.js';
import { discoverSshHosts, validateSshTarget } from './ssh-config.js';
import { isSshAvailable, openSshTunnel } from './ssh-tunnel.js';

export interface DesktopConnectionsDeps {
  dataDir?: string;
  discoverSshHosts?: typeof discoverSshHosts;
  isSshAvailable?: typeof isSshAvailable;
  runSshBootstrap?: typeof runSshBootstrap;
  openSshTunnel?: typeof openSshTunnel;
}

export function createDesktopConnections(
  localOrigin: string,
  authenticate: (request: Request) => boolean | Promise<boolean>,
  deps: DesktopConnectionsDeps = {},
) {
  const discover = deps.discoverSshHosts ?? discoverSshHosts;
  const checkSsh = deps.isSshAvailable ?? isSshAvailable;
  const state: ConnectionsState = {
    localOrigin,
    active: new Map<string, Connection>(),
    lifetime: new AbortController(),
    savedStore: createSavedConnectionsStore(deps.dataDir),
    bootstrapSsh: deps.runSshBootstrap ?? runSshBootstrap,
    openTunnel: deps.openSshTunnel ?? openSshTunnel,
  };

  // Seed saved SSH connections as connecting and restore them asynchronously without blocking startup.
  for (const saved of state.savedStore.load()) {
    const connection = sshConnection(state, saved.host, saved.remotePort, true);
    void reconnectSshConnection(connection, state, { signal: AbortSignal.timeout(15_000) });
  }

  const app = new Hono().basePath(DESKTOP_CONNECTIONS_PATH);
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    if (!(await authenticate(c.req.raw))) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    if (c.req.method !== 'GET' && c.req.header('Origin') !== localOrigin) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    await next();
  });

  app.get('/ssh-hosts', async (c) => {
    const sshAvailable = checkSsh();
    const { hosts, configPath } = await discover();
    return c.json({ hosts, sshAvailable, configPath });
  });

  app.get('/', (c) =>
    c.json({
      address: getCookie(c, lastAddress) ?? '',
      connections: [...state.active.values()].map(summarize),
    }),
  );

  app.post('/ssh/bootstrap', bodyLimit({ maxSize: 4096 }), (c) => handleSshBootstrap(c, state));
  app.post('/', bodyLimit({ maxSize: 4096 }), (c) => handleUrlConnect(c, state));
  app.post('/:id/reconnect', bodyLimit({ maxSize: 4096 }), (c) => handleReconnect(c, state));

  app.delete('/:id', async (c) => {
    const id = c.req.param('id');
    const connection = state.active.get(id);
    if (connection) {
      if (connection.kind === 'ssh' && connection.remotePort !== undefined) {
        try {
          state.savedStore.remove(connection.label, connection.remotePort);
        } catch {
          return c.json(
            {
              error: 'Could not forget the saved SSH host. Check storage and try Disconnect again.',
            },
            500,
          );
        }
      }
      state.active.delete(id);
      connection.lifecycle.abort();
      connection.unsubscribeTunnel?.();
      await connection.tunnel?.close();
    }
    return c.body(null, 204);
  });

  const standardBodyLimit = bodyLimit({ maxSize: 256 * 1024 });
  const messageBodyLimit = bodyLimit({ maxSize: MESSAGE_REQUEST_MAX_BYTES });

  app.all(
    '/:id/*',
    async (c, next) => {
      const id = c.req.param('id');
      const path = id
        ? new URL(c.req.url).pathname.slice(DESKTOP_CONNECTIONS_PATH.length + id.length + 1)
        : '';
      const limit =
        c.req.method === 'POST' && conversationItem.test(path)
          ? messageBodyLimit
          : standardBodyLimit;
      return limit(c, next);
    },
    (c) => handleProxyRequest(c, state),
  );

  return {
    handle(request: Request) {
      const { pathname } = new URL(request.url);
      if (
        pathname === DESKTOP_CONNECTIONS_PATH ||
        pathname.startsWith(DESKTOP_CONNECTIONS_PATH + '/')
      ) {
        return app.fetch(request);
      }
    },
    stop() {
      state.lifetime.abort();
      for (const connection of state.active.values()) {
        connection.lifecycle.abort();
        connection.unsubscribeTunnel?.();
        void connection.tunnel?.close();
      }
      state.active.clear();
    },
  };
}

const sshBootstrapBodySchema = z
  .object({
    host: z.unknown().optional(),
    remotePort: z.unknown().optional(),
    installScope: sshInstallScopeSchema.optional(),
  })
  .catch({});

async function handleSshBootstrap(c: Context, state: ConnectionsState) {
  const {
    host: rawHost,
    remotePort: rawPort,
    installScope,
  } = sshBootstrapBodySchema.parse(await c.req.json().catch(() => null));
  const host = typeof rawHost === 'string' ? validateSshTarget(rawHost) : undefined;
  const remotePort = parseRemotePort(rawPort);
  if (!host) {
    return c.json({ error: 'Enter a valid SSH host alias or user@hostname.' }, 400);
  }
  if (!remotePort) {
    return c.json({ error: 'Use a remote port between 1 and 65535.' }, 400);
  }

  return streamSSE(c, async (stream) => {
    const emit = (event: DesktopConnectionStreamEvent) =>
      stream.writeSSE({ data: JSON.stringify(event) });

    const connection = sshConnection(state, host, remotePort);
    const closed = new AbortController();
    stream.onAbort(() => closed.abort());
    const outcome = await reconnectSshConnection(connection, state, {
      installScope,
      signal: AbortSignal.any([c.req.raw.signal, closed.signal, AbortSignal.timeout(140_000)]),
      onStage: (stage, message) => {
        void emit({ type: 'stage', stage, message });
      },
    });
    if (outcome.ok) {
      await emit({ type: 'connected', connection: outcome.summary });
    } else {
      await emit(
        outcome.consent ?? {
          type: 'error',
          status: outcome.status,
          message: outcome.error,
          details: outcome.details,
        },
      );
    }
  });
}

async function handleReconnect(c: Context, state: ConnectionsState) {
  const id = c.req.param('id');
  const connection = id ? state.active.get(id) : undefined;
  if (!connection) {
    return c.json({ error: 'Connection is no longer available.' }, 404);
  }
  const outcome = await reconnectSshConnection(connection, state, {
    signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(30_000)]),
  });
  if (outcome.ok) {
    return c.json(outcome.summary, 200);
  }
  return c.json(
    { error: outcome.error, ...(outcome.details ? { details: outcome.details } : {}) },
    outcome.status,
  );
}
