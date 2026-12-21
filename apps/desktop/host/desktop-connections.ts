import { createHash, randomUUID } from 'node:crypto';
import {
  ATTACHMENT_MIME_TYPES,
  AUTH_PATH,
  DEFAULT_REMOTE_PORT,
  DESKTOP_CONNECTIONS_PATH,
  type DesktopConnectionStreamEvent,
  type DesktopConnectionSummary,
  MESSAGE_REQUEST_MAX_BYTES,
  type SshInstallScope,
  productRoutes,
  sshInstallScopeSchema,
} from '@workspace/protocol/host';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { type SavedConnectionsStore, createSavedConnectionsStore } from './saved-connections.js';
import { runSshBootstrap } from './ssh-bootstrap.js';
import { discoverSshHosts, validateSshTarget } from './ssh-config.js';
import { SshError, type SshTunnel, isSshAvailable, openSshTunnel } from './ssh-tunnel.js';

const remoteCookie = 'beluga_session';
const lastAddress = 'beluga_remote_address';

const cookieOptions = {
  path: DESKTOP_CONNECTIONS_PATH,
  httpOnly: true,
  secure: true,
  sameSite: 'Strict',
} as const;
const tokenPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

const productRoutePattern = (path: string) =>
  new RegExp(
    `^${path
      .split('/')
      .map((segment) =>
        segment.startsWith(':') ? '[^/]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      )
      .join('/')}$`,
  );

const conversationItem = productRoutePattern(productRoutes.sendMessage.path);
const attachmentItem = productRoutePattern(productRoutes.readAttachment.path);
const attachmentMimeTypes = new Set<string>(ATTACHMENT_MIME_TYPES);
const apiRoutes = Object.values(productRoutes).map(({ method, path }) => ({
  method,
  pattern: productRoutePattern(path),
}));

type SshOptions = {
  signal: AbortSignal;
  installScope?: SshInstallScope;
  onStage?: Parameters<typeof runSshBootstrap>[0]['onStage'];
};

type ReconnectOutcome =
  | { ok: true; summary: DesktopConnectionSummary }
  | {
      ok: false;
      status: 400 | 401 | 404 | 422 | 429 | 500 | 502 | 504;
      error: string;
      details?: string;
      consent?: Extract<DesktopConnectionStreamEvent, { type: 'consent' }>;
    };

interface Connection {
  id: string;
  kind: 'url' | 'ssh';
  label: string;
  address: string;
  identity: string;
  remotePort?: number;
  transportOrigin: string;
  remoteOrigin: string;
  token: string;
  status: 'connecting' | 'connected' | 'disconnected';
  retained: boolean;
  disconnectReason?: string;
  remoteVersion?: string;
  lingerEnabled?: boolean;
  lifecycle: AbortController;
  tunnel?: SshTunnel;
  unsubscribeTunnel?: () => void;
  attempt?: ReturnType<typeof startSshAttempt>;
}

export interface DesktopConnectionsDeps {
  dataDir?: string;
  discoverSshHosts?: typeof discoverSshHosts;
  isSshAvailable?: typeof isSshAvailable;
  runSshBootstrap?: typeof runSshBootstrap;
  openSshTunnel?: typeof openSshTunnel;
}

interface ConnectionsState {
  localOrigin: string;
  active: Map<string, Connection>;

  lifetime: AbortController;
  savedStore: SavedConnectionsStore;
  bootstrapSsh: typeof runSshBootstrap;
  openTunnel: typeof openSshTunnel;
}

function summarize(connection: Connection): DesktopConnectionSummary {
  const status =
    connection.status === 'connecting'
      ? 'connecting'
      : connection.tunnel && !connection.tunnel.isOpen()
        ? 'disconnected'
        : connection.status;
  return {
    id: connection.id,
    kind: connection.kind,
    label: connection.label,
    address: connection.address,
    identity: connection.identity,
    ...(connection.remotePort !== undefined ? { remotePort: connection.remotePort } : {}),
    status,
    ...(status === 'disconnected' && connection.disconnectReason
      ? { disconnectReason: connection.disconnectReason }
      : {}),
    ...(connection.remoteVersion ? { remoteVersion: connection.remoteVersion } : {}),
    ...(connection.lingerEnabled !== undefined ? { lingerEnabled: connection.lingerEnabled } : {}),
  };
}

function sshIdentity(host: string, remotePort: number) {
  return `ssh://${host}:${remotePort}`;
}

function parseRemotePort(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') {
    return DEFAULT_REMOTE_PORT;
  }
  const num = typeof value === 'number' ? value : Number(value);
  if (Number.isInteger(num) && num >= 1 && num <= 65535) {
    return num;
  }
  return undefined;
}

function remoteCookieName(identity: string) {
  return 'beluga_remote_' + createHash('sha256').update(identity).digest('hex');
}

function sshConnection(
  state: ConnectionsState,
  host: string,
  remotePort: number,
  retained = false,
) {
  const identity = sshIdentity(host, remotePort);
  const existing = [...state.active.values()].find((item) => item.identity === identity);
  if (existing) {
    if (retained) {
      existing.retained = true;
    }
    return existing;
  }
  const connection: Connection = {
    id: randomUUID(),
    kind: 'ssh',
    label: host,
    address: identity,
    identity,
    remotePort,
    transportOrigin: '',
    remoteOrigin: '',
    token: '',
    status: 'connecting',
    retained,
    lifecycle: new AbortController(),
  };
  state.active.set(connection.id, connection);
  return connection;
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

async function handleUrlConnect(c: Context, state: ConnectionsState) {
  const body = z
    .object({ address: z.string(), code: z.string() })
    .catch({ address: '', code: '' })
    .parse(await c.req.json().catch(() => null));
  const origin = typeof body.address === 'string' ? serverOrigin(body.address) : undefined;
  if (!origin || typeof body.code !== 'string') {
    return c.json({ error: 'Enter an HTTP or HTTPS server address without a path.' }, 400);
  }

  const cookieName = remoteCookieName(origin);
  const previous = getCookie(c, cookieName);
  const saved = previous && tokenPattern.test(previous) ? previous : undefined;
  if (!body.code && !saved) {
    return c.json({ error: 'Enter this server’s access code.' }, 401);
  }

  const signal = AbortSignal.any([
    state.lifetime.signal,
    c.req.raw.signal,
    AbortSignal.timeout(10_000),
  ]);
  try {
    const authResult = await authenticateRemote({
      transportOrigin: origin,
      remoteOrigin: origin,
      code: body.code,
      savedToken: saved,
      signal,
    });
    if (!authResult.ok) {
      if (authResult.clearSavedCookie) {
        deleteCookie(c, cookieName, cookieOptions);
      }
      return c.json({ error: authResult.error }, authResult.status);
    }
    signal.throwIfAborted();
    const existing = [...state.active.values()].find(
      (item) => item.kind === 'url' && item.identity === origin,
    );
    let connection: Connection;
    if (existing) {
      existing.token = authResult.session.token;
      existing.status = 'connected';
      existing.disconnectReason = undefined;
      connection = existing;
    } else {
      const id = randomUUID();
      connection = {
        id,
        kind: 'url',
        label: origin,
        address: origin,
        identity: origin,
        transportOrigin: origin,
        remoteOrigin: origin,
        token: authResult.session.token,
        status: 'connected',
        retained: true,
        lifecycle: new AbortController(),
      };
      state.active.set(id, connection);
    }
    setCookie(c, cookieName, authResult.session.token, {
      ...cookieOptions,
      maxAge: authResult.session.maxAge,
    });
    setCookie(c, lastAddress, origin, { ...cookieOptions, maxAge: authResult.session.maxAge });
    return c.json(summarize(connection), 201);
  } catch {
    return c.json({ error: 'Could not reach the server at this address.' }, 502);
  }
}

function interrupted(host: string, signal: AbortSignal): ReconnectOutcome {
  return signal.reason instanceof Error && signal.reason.name === 'TimeoutError'
    ? { ok: false, status: 504, error: `SSH connection to "${host}" timed out.` }
    : { ok: false, status: 502, error: `SSH connection to "${host}" was cancelled.` };
}

async function reconnectSshConnection(
  connection: Connection,
  state: ConnectionsState,
  options: SshOptions,
): Promise<ReconnectOutcome> {
  const remotePort = connection.remotePort;
  if (connection.kind !== 'ssh' || !remotePort) {
    return { ok: false, status: 400, error: 'Only SSH connections can be reconnected here.' };
  }
  const installScope = options.installScope ?? 'none';
  const current = connection.attempt;
  // A different permission cannot join or keep an installation alive. Serialize it
  // behind the existing work and reuse a successful connection.
  if (current && (current.installScope !== installScope || current.signal.aborted)) {
    const outcome = await current.wait(options, false);
    if (outcome.ok || options.signal.aborted || connection.lifecycle.signal.aborted) {
      return outcome;
    }
    return reconnectSshConnection(
      sshConnection(state, connection.label, remotePort),
      state,
      options,
    );
  }
  connection.attempt ??= startSshAttempt(connection, state, remotePort, installScope);
  return connection.attempt.wait(options, true);
}

type StageListener = NonNullable<SshOptions['onStage']>;

function startSshAttempt(
  connection: Connection,
  state: ConnectionsState,
  remotePort: number,
  installScope: SshInstallScope,
) {
  const wasConnected = summarize(connection).status === 'connected';
  if (!wasConnected) {
    connection.status = 'connecting';
    connection.disconnectReason = undefined;
  }
  const controller = new AbortController();
  const signal = AbortSignal.any([connection.lifecycle.signal, controller.signal]);
  const callers = new Set<SshOptions>();
  let lastStage: Parameters<StageListener> | undefined;

  const publish: StageListener = (...stage) => {
    lastStage = stage;
    for (const caller of callers) {
      caller.onStage?.(...stage);
    }
  };

  const result = runSshAttempt(
    connection,
    state,
    remotePort,
    installScope,
    wasConnected,
    signal,
    publish,
  ).then((outcome) => {
    connection.attempt = undefined;
    if (connection.lifecycle.signal.aborted) {
      return { ok: false, status: 404, error: 'Connection is no longer available.' } as const;
    }
    if (!outcome.ok && !(wasConnected && connection.status === 'connected')) {
      connection.status = 'disconnected';
      connection.disconnectReason = outcome.error;
      if (!connection.retained) {
        state.active.delete(connection.id);
      }
    }
    return outcome;
  });

  // Request deadlines belong to their subscribers. Only the last departure
  // cancels the underlying SSH process. Disconnect always aborts the lifetime.
  function wait(caller: SshOptions, join: boolean): Promise<ReconnectOutcome> {
    if (join) {
      callers.add(caller);
      if (lastStage) {
        caller.onStage?.(...lastStage);
      }
    }
    return new Promise((resolve) => {
      const cancel = () => {
        if (callers.delete(caller) && callers.size === 0) {
          controller.abort(caller.signal.reason);
        } else {
          resolve(interrupted(connection.label, caller.signal));
        }
      };

      if (caller.signal.aborted) {
        cancel();
      } else {
        caller.signal.addEventListener('abort', cancel, { once: true });
      }
      void result.then((outcome) => {
        caller.signal.removeEventListener('abort', cancel);
        resolve(outcome);
      });
    });
  }

  return { installScope, signal, wait };
}

async function runSshAttempt(
  connection: Connection,
  state: ConnectionsState,
  remotePort: number,
  installScope: SshInstallScope,
  wasConnected: boolean,
  signal: AbortSignal,
  onStage: StageListener,
): Promise<ReconnectOutcome> {
  let tunnel: SshTunnel | undefined;
  try {
    if (wasConnected) {
      const checkedToken = connection.token;
      const probeDeadline = AbortSignal.timeout(3_000);
      let verified: AuthOutcome | undefined;
      try {
        verified = await verifySshSession(
          connection.transportOrigin,
          connection.remoteOrigin,
          checkedToken,
          AbortSignal.any([signal, probeDeadline]),
        );
      } catch {
        verified = undefined;
      }
      if (connection.lifecycle.signal.aborted || state.active.get(connection.id) !== connection) {
        return { ok: false, status: 404, error: 'Connection is no longer available.' };
      }
      if (signal.aborted) {
        return interrupted(connection.label, signal);
      }
      if (verified?.ok && summarize(connection).status === 'connected') {
        if (connection.token === checkedToken) {
          connection.token = verified.session.token;
        }
        return { ok: true, summary: summarize(connection) };
      }
      connection.status = 'connecting';
      connection.disconnectReason = undefined;
    }

    const bootstrap = await state.bootstrapSsh({
      host: connection.label,
      remotePort,
      installScope,
      onStage,
      signal,
    });
    if (bootstrap.outcome !== 'ready') {
      if (bootstrap.outcome === 'node_missing') {
        throw new SshError(
          `Install Node.js 24 or newer on "${connection.label}" before connecting.`,
          422,
        );
      }
      const message =
        bootstrap.target === 'service'
          ? `Install the remote beluga.service systemd unit on "${connection.label}" and start the Host?`
          : `Install ${bootstrap.packageSpec} into ${bootstrap.installDir} on "${connection.label}" and start the Host?`;
      return {
        ok: false,
        status: 422,
        error: message,
        consent: {
          type: 'consent',
          target: bootstrap.target,
          host: connection.label,
          nodeVersion: bootstrap.nodeVersion,
          packageSpec: bootstrap.packageSpec,
          installDir: bootstrap.installDir,
          message,
        },
      };
    }
    onStage('tunneling', `Opening secure tunnel to ${connection.label}…`);
    tunnel = await state.openTunnel({
      host: connection.label,
      remotePort,
      remoteBind: bootstrap.remoteBind,
      signal,
    });
    const authResult = await verifySshSession(
      tunnel.transportOrigin,
      bootstrap.remoteOrigin,
      bootstrap.sessionToken,
      signal,
    );
    if (!authResult.ok) {
      await tunnel.close();
      return { ok: false, status: authResult.status, error: authResult.error };
    }
    signal.throwIfAborted();
    try {
      state.savedStore.upsert(connection.label, remotePort);
    } catch {
      throw new SshError('Could not save the SSH connection. Check storage and try again.', 502);
    }
    const oldTunnel = connection.tunnel;
    connection.unsubscribeTunnel?.();
    connection.tunnel = tunnel;
    connection.transportOrigin = tunnel.transportOrigin;
    connection.remoteOrigin = bootstrap.remoteOrigin;
    connection.token = authResult.session.token;
    connection.remoteVersion = bootstrap.remoteVersion ?? connection.remoteVersion;
    connection.lingerEnabled = bootstrap.lingerEnabled ?? connection.lingerEnabled;
    connection.status = 'connected';
    connection.retained = true;
    connection.disconnectReason = undefined;
    connection.unsubscribeTunnel = tunnel.onClose((reason) => {
      if (connection.tunnel === tunnel) {
        connection.status = 'disconnected';
        connection.disconnectReason = reason;
      }
    });

    await oldTunnel?.close();
    return { ok: true, summary: summarize(connection) };
  } catch (error) {
    await tunnel?.close();
    if (connection.lifecycle.signal.aborted || state.active.get(connection.id) !== connection) {
      return { ok: false, status: 404, error: 'Connection is no longer available.' };
    }
    if (signal.aborted) {
      return interrupted(connection.label, signal);
    }
    if (error instanceof SshError) {
      return { ok: false, status: error.status, error: error.message, details: error.details };
    }
    return { ok: false, status: 502, error: `Could not reconnect to "${connection.label}".` };
  }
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

async function handleProxyRequest(c: Context, state: ConnectionsState) {
  const id = c.req.param('id');
  const connection = id ? state.active.get(id) : undefined;
  if (!id || !connection) {
    return c.json({ error: 'Connection is no longer available.' }, 404);
  }
  const url = new URL(c.req.url);
  const path = url.pathname.slice(DESKTOP_CONNECTIONS_PATH.length + id.length + 1);
  if (
    /%2f|%5c/i.test(path) ||
    !apiRoutes.some(({ method, pattern }) => method === c.req.method && pattern.test(path))
  ) {
    return c.json({ error: 'Unknown Beluga API route.' }, 404);
  }
  if (
    connection.status !== 'connected' ||
    !connection.transportOrigin ||
    !connection.token ||
    (connection.tunnel && !connection.tunnel.isOpen())
  ) {
    return c.json(
      {
        error:
          connection.status === 'connecting'
            ? `Connecting to "${connection.label}". Try again in a moment.`
            : `SSH tunnel to "${connection.label}" disconnected. Reconnect to resume.`,
      },
      503,
    );
  }

  const requestToken = connection.token;
  try {
    const body = c.req.raw.body ? await c.req.text() : undefined;
    const response = await remoteFetch(
      connection.transportOrigin,
      connection.remoteOrigin,
      requestToken,
      path + url.search,
      {
        method: c.req.method,
        body,
        headers: c.req.raw.headers,
        signal: AbortSignal.any([
          state.lifetime.signal,
          connection.lifecycle.signal,
          c.req.raw.signal,
        ]),
      },
    );
    if (response.status === 401) {
      await response.body?.cancel();
      if (connection.kind === 'ssh' && connection.token === requestToken) {
        connection.status = 'disconnected';
        connection.disconnectReason = 'Remote session expired. Reconnect to resume.';
      }
      return c.json({ error: 'Remote session expired. Reconnect in Settings → Connections.' }, 401);
    }
    const receipt =
      c.req.method === 'POST' && response.status === 202 && conversationItem.test(path);
    const allowAttachment = c.req.method === 'GET' && attachmentItem.test(path);
    return await productResponse(
      response,
      receipt ? state.localOrigin + url.pathname : undefined,
      allowAttachment,
    );
  } catch {
    return c.json({ error: 'The remote Host is unavailable.' }, 502);
  }
}

type AuthOutcome =
  | { ok: true; session: { token: string; maxAge: number } }
  | { ok: false; status: 401 | 429 | 502; error: string; clearSavedCookie?: boolean };

async function verifySshSession(
  transportOrigin: string,
  remoteOrigin: string,
  sessionToken: string,
  signal: AbortSignal,
): Promise<AuthOutcome> {
  if (!tokenPattern.test(sessionToken)) {
    return { ok: false, status: 502, error: 'Remote SSH bootstrap returned an invalid session.' };
  }
  const result = await attemptRemoteAuth(
    transportOrigin,
    remoteOrigin,
    { token: sessionToken },
    signal,
  );
  if (!result.ok && result.status === 401) {
    return {
      ok: false,
      status: 502,
      error:
        'The remote Beluga Host rejected the SSH session. Check the remote Host configuration and try again.',
    };
  }
  return result;
}

async function authenticateRemote({
  transportOrigin,
  remoteOrigin,
  code,
  savedToken,
  signal,
}: {
  transportOrigin: string;
  remoteOrigin: string;
  code: string;
  savedToken?: string;
  signal: AbortSignal;
}): Promise<AuthOutcome> {
  if (code) {
    return attemptRemoteAuth(transportOrigin, remoteOrigin, { code }, signal);
  }
  if (savedToken) {
    return attemptRemoteAuth(
      transportOrigin,
      remoteOrigin,
      { token: savedToken, isSavedCookie: true },
      signal,
    );
  }
  return { ok: false, status: 401, error: 'Enter this server’s access code.' };
}

async function attemptRemoteAuth(
  transportOrigin: string,
  remoteOrigin: string,
  credential: { code: string } | { token: string; isSavedCookie?: boolean },
  signal: AbortSignal,
): Promise<AuthOutcome> {
  const isLogin = 'code' in credential;
  const response = await remoteFetch(
    transportOrigin,
    remoteOrigin,
    isLogin ? undefined : credential.token,
    AUTH_PATH + (isLogin ? '/login' : '/visit'),
    {
      method: 'POST',
      signal,
      ...(isLogin ? { body: JSON.stringify({ code: credential.code }) } : {}),
    },
  );
  await response.body?.cancel();
  if (response.status === 401) {
    return {
      ok: false,
      status: 401,
      error: isLogin ? 'The access code is incorrect.' : 'Enter this server’s access code.',
      clearSavedCookie: !isLogin && Boolean(credential.isSavedCookie),
    };
  }
  if (response.status === 429) {
    return { ok: false, status: 429, error: 'Too many attempts. Try again in a minute.' };
  }
  const session = response.status === 204 ? readRemoteSession(response) : undefined;
  if (!session) {
    return { ok: false, status: 502, error: 'The server did not return a Beluga session.' };
  }
  return { ok: true, session };
}

function serverOrigin(value: string) {
  try {
    const url = new URL(value.trim());
    if (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash
    ) {
      return url.origin;
    }
  } catch {
    return undefined;
  }
}

function remoteFetch(
  transportOrigin: string,
  remoteOrigin: string,
  token: string | undefined,
  path: string,
  init: RequestInit,
) {
  const url = new URL(path, transportOrigin);
  if (url.origin !== transportOrigin || !url.pathname.startsWith('/api/')) {
    throw new Error('Invalid remote API URL.');
  }
  const headers = new Headers({ Origin: remoteOrigin });
  if (token) {
    headers.set('Cookie', `${remoteCookie}=${token}`);
  }
  if (init.body) {
    headers.set('Content-Type', 'application/json');
  }
  const requestHeaders = new Headers(init.headers);
  const validator = requestHeaders.get('If-None-Match');
  if (validator) {
    headers.set('If-None-Match', validator);
  }
  const accept = requestHeaders.get('Accept');
  if (accept) {
    headers.set('Accept', accept);
  }
  return fetch(url, { ...init, headers, redirect: 'error' });
}

function readRemoteSession(response: Response) {
  const cookie = response.headers
    .getSetCookie()
    .find((value) => value.startsWith(remoteCookie + '='));
  const token = cookie?.slice(remoteCookie.length + 1).split(';')[0];
  const maxAge = Number(cookie?.match(/;\s*max-age=(\d+)(?:;|$)/i)?.[1]);
  if (token && tokenPattern.test(token) && Number.isSafeInteger(maxAge) && maxAge > 0) {
    return { token, maxAge };
  }
}

async function productResponse(upstream: Response, streamUrl?: string, allowAttachment = false) {
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
  for (const name of [
    'Stream-Next-Offset',
    'Stream-Up-To-Date',
    'Stream-Closed',
    'Stream-Cursor',
    'Flue-Error-Ref',
    'ETag',
    ...(allowAttachment ? ['Content-Disposition'] : []),
  ]) {
    const value = upstream.headers.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }
  const contentType = upstream.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase();
  if (upstream.body === null) {
    return new Response(null, { status: upstream.status, headers });
  }
  const allowedType =
    contentType === 'application/json' ||
    contentType === 'text/event-stream' ||
    (allowAttachment && Boolean(contentType && attachmentMimeTypes.has(contentType)));
  if (!allowedType || !contentType) {
    await upstream.body.cancel();
    return Response.json(
      { error: 'The remote Host returned an unsupported response.' },
      {
        status: 502,
        headers,
      },
    );
  }
  if (streamUrl) {
    const receipt: unknown = await upstream.json();
    if (!receipt || typeof receipt !== 'object') {
      throw new Error('Invalid Flue admission.');
    }
    return Response.json({ ...receipt, streamUrl }, { status: upstream.status, headers });
  }
  if (allowAttachment && upstream.ok && attachmentMimeTypes.has(contentType)) {
    headers.set('Cache-Control', 'private, max-age=31536000, immutable');
  }
  headers.set('Content-Type', contentType);
  return new Response(upstream.body, { status: upstream.status, headers });
}
