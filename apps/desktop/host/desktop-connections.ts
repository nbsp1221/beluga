import { createHash, randomUUID } from 'node:crypto';
import {
  ATTACHMENT_MIME_TYPES,
  AUTH_PATH,
  DEFAULT_REMOTE_PORT,
  DESKTOP_CONNECTIONS_PATH,
  type DesktopConnectionStreamEvent,
  type DesktopConnectionSummary,
  MESSAGE_REQUEST_MAX_BYTES,
  productRoutes,
} from '@workspace/protocol/host';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { runSshBootstrap } from './ssh-bootstrap.js';
import { discoverSshHosts, validateSshTarget } from './ssh-config.js';
import { SshError, type SshTunnel, isSshAvailable, openSshTunnel } from './ssh-tunnel.js';

const remoteCookie = 'beluga_session';
const lastAddress = 'beluga_remote_address';
const bootstrapTtlMs = 60_000;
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
  status: 'connected' | 'disconnected';
  disconnectReason?: string;
  remoteVersion?: string;
  lingerEnabled?: boolean;
  lifecycle: AbortController;
  tunnel?: SshTunnel;
  unsubscribeTunnel?: () => void;
}

interface PendingBootstrap {
  host: string;
  remotePort: number;
  remoteBind: string;
  remoteOrigin: string;
  sessionToken: string;
  sessionMaxAge: number;
  remoteVersion?: string;
  lingerEnabled?: boolean;
  expiresAt: number;
}

export interface DesktopConnectionsDeps {
  discoverSshHosts?: typeof discoverSshHosts;
  isSshAvailable?: typeof isSshAvailable;
  runSshBootstrap?: typeof runSshBootstrap;
  openSshTunnel?: typeof openSshTunnel;
}

interface ConnectionsState {
  localOrigin: string;
  active: Map<string, Connection>;
  pendingBootstraps: Map<string, PendingBootstrap>;
  lifetime: AbortController;
  bootstrapSsh: typeof runSshBootstrap;
  openTunnel: typeof openSshTunnel;
}

function summarize(connection: Connection): DesktopConnectionSummary {
  const status =
    connection.tunnel && !connection.tunnel.isOpen() ? 'disconnected' : connection.status;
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

function pruneBootstraps(pendingBootstraps: Map<string, PendingBootstrap>) {
  const now = Date.now();
  for (const [key, value] of pendingBootstraps) {
    if (value.expiresAt <= now) {
      pendingBootstraps.delete(key);
    }
  }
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
    pendingBootstraps: new Map<string, PendingBootstrap>(),
    lifetime: new AbortController(),
    bootstrapSsh: deps.runSshBootstrap ?? runSshBootstrap,
    openTunnel: deps.openSshTunnel ?? openSshTunnel,
  };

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
  app.post('/', bodyLimit({ maxSize: 4096 }), (c) => handleConnect(c, state));
  app.post('/:id/reconnect', bodyLimit({ maxSize: 4096 }), (c) => handleReconnect(c, state));

  app.delete('/:id', async (c) => {
    const id = c.req.param('id');
    const connection = state.active.get(id);
    state.active.delete(id);
    if (connection) {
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
      state.pendingBootstraps.clear();
    },
  };
}

async function handleSshBootstrap(c: Context, state: ConnectionsState) {
  const input: unknown = await c.req.json().catch(() => null);
  const {
    host: rawHost,
    remotePort: rawPort,
    allowInstall,
  } = (input ?? {}) as {
    host?: unknown;
    remotePort?: unknown;
    allowInstall?: unknown;
  };
  const host = typeof rawHost === 'string' ? validateSshTarget(rawHost) : undefined;
  const remotePort = parseRemotePort(rawPort);
  if (!host) {
    return c.json({ error: 'Enter a valid SSH host alias or user@hostname.' }, 400);
  }
  if (!remotePort) {
    return c.json({ error: 'Use a remote port between 1 and 65535.' }, 400);
  }

  pruneBootstraps(state.pendingBootstraps);
  const signal = AbortSignal.any([state.lifetime.signal, c.req.raw.signal]);
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (event: DesktopConnectionStreamEvent) => {
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          // Stream already closed.
        }
      };

      try {
        const result = await state.bootstrapSsh({
          host,
          remotePort,
          allowInstall: allowInstall === true,
          signal,
          onStage: (stage, message) => emit({ type: 'stage', stage, message }),
        });
        if (result.outcome === 'node_missing') {
          const detected = result.nodeVersion
            ? `Found Node.js ${result.nodeVersion} on "${host}", but Beluga requires Node.js 24 or newer.`
            : `Node.js 24 or newer was not found on "${host}".`;
          emit({
            type: 'error',
            status: 422,
            message: `${detected} Install Node.js 24 LTS on the remote host (e.g. via nvm, mise, fnm, or nodejs.org) and try again.`,
          });
        } else if (result.outcome === 'consent_required') {
          emit({
            type: 'consent',
            host,
            nodeVersion: result.nodeVersion,
            installDir: result.installDir,
            packageSpec: result.packageSpec,
            message: `"${host}" has Node.js ${result.nodeVersion}, but Beluga is not installed yet. Install ${result.packageSpec} into ${result.installDir} and start the Host?`,
          });
        } else {
          const bootstrapId = randomUUID();
          state.pendingBootstraps.set(bootstrapId, {
            host,
            remotePort,
            remoteBind: result.remoteBind,
            remoteOrigin: result.remoteOrigin,
            sessionToken: result.sessionToken,
            sessionMaxAge: result.sessionMaxAge,
            remoteVersion: result.remoteVersion,
            lingerEnabled: result.lingerEnabled,
            expiresAt: Date.now() + bootstrapTtlMs,
          });
          emit({
            type: 'ready',
            bootstrapId,
            ...(result.remoteVersion ? { remoteVersion: result.remoteVersion } : {}),
            ...(result.lingerEnabled !== undefined ? { lingerEnabled: result.lingerEnabled } : {}),
          });
        }
      } catch (error) {
        if (error instanceof SshError) {
          emit({
            type: 'error',
            status: error.status,
            message: error.message,
            ...(error.details ? { details: error.details } : {}),
          });
        } else {
          emit({
            type: 'error',
            status: 502,
            message: `Could not prepare Beluga on "${host}".`,
          });
        }
      } finally {
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'application/x-ndjson',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

async function handleConnect(c: Context, state: ConnectionsState) {
  const input: unknown = await c.req.json().catch(() => null);
  const body = (input ?? {}) as {
    kind?: unknown;
    address?: unknown;
    host?: unknown;
    remotePort?: unknown;
    code?: unknown;
    bootstrapId?: unknown;
  };
  return body.kind === 'ssh' ? handleSshConnect(c, state, body) : handleUrlConnect(c, state, body);
}

async function handleSshConnect(
  c: Context,
  state: ConnectionsState,
  body: { host?: unknown; remotePort?: unknown; bootstrapId?: unknown },
) {
  const host = typeof body.host === 'string' ? validateSshTarget(body.host) : undefined;
  const remotePort = parseRemotePort(body.remotePort);
  const bootstrapId = typeof body.bootstrapId === 'string' ? body.bootstrapId : undefined;
  if (!host) {
    return c.json({ error: 'Enter a valid SSH host alias or user@hostname.' }, 400);
  }
  if (!remotePort) {
    return c.json({ error: 'Use a remote port between 1 and 65535.' }, 400);
  }

  pruneBootstraps(state.pendingBootstraps);
  const bootstrap = bootstrapId ? state.pendingBootstraps.get(bootstrapId) : undefined;
  if (
    !bootstrapId ||
    !bootstrap ||
    bootstrap.host !== host ||
    bootstrap.remotePort !== remotePort
  ) {
    return c.json({ error: `SSH session setup for "${host}" expired. Try connecting again.` }, 400);
  }
  state.pendingBootstraps.delete(bootstrapId);

  const identity = sshIdentity(host, remotePort);
  const signal = AbortSignal.any([
    state.lifetime.signal,
    c.req.raw.signal,
    AbortSignal.timeout(20_000),
  ]);

  let tunnel: SshTunnel | undefined;
  try {
    tunnel = await state.openTunnel({
      host,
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
      return c.json({ error: authResult.error }, authResult.status);
    }
    signal.throwIfAborted();

    const id = randomUUID();
    const connection: Connection = {
      id,
      kind: 'ssh',
      label: host,
      address: identity,
      identity,
      remotePort,
      transportOrigin: tunnel.transportOrigin,
      remoteOrigin: bootstrap.remoteOrigin,
      token: authResult.session.token,
      status: 'connected',
      remoteVersion: bootstrap.remoteVersion,
      lingerEnabled: bootstrap.lingerEnabled,
      lifecycle: new AbortController(),
      tunnel,
    };
    connection.unsubscribeTunnel = tunnel.onClose((reason) => {
      connection.status = 'disconnected';
      connection.disconnectReason = reason;
    });
    state.active.set(id, connection);
    return c.json(summarize(connection), 201);
  } catch (error) {
    await tunnel?.close();
    if (error instanceof SshError) {
      return c.json(
        { error: error.message, ...(error.details ? { details: error.details } : {}) },
        error.status,
      );
    }
    return c.json(
      {
        error: `SSH connected to "${host}", but no Beluga Host responded on remote port ${remotePort}.`,
      },
      502,
    );
  }
}

async function handleUrlConnect(
  c: Context,
  state: ConnectionsState,
  body: { address?: unknown; code?: unknown },
) {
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
    const id = randomUUID();
    const connection: Connection = {
      id,
      kind: 'url',
      label: origin,
      address: origin,
      identity: origin,
      transportOrigin: origin,
      remoteOrigin: origin,
      token: authResult.session.token,
      status: 'connected',
      lifecycle: new AbortController(),
    };
    state.active.set(id, connection);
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

async function handleReconnect(c: Context, state: ConnectionsState) {
  const id = c.req.param('id');
  const connection = id ? state.active.get(id) : undefined;
  if (!connection) {
    return c.json({ error: 'Connection is no longer available.' }, 404);
  }
  if (connection.kind !== 'ssh' || !connection.remotePort) {
    return c.json({ error: 'Only SSH connections can be reconnected here.' }, 400);
  }

  const signal = AbortSignal.any([
    state.lifetime.signal,
    connection.lifecycle.signal,
    c.req.raw.signal,
    AbortSignal.timeout(30_000),
  ]);

  let tunnel: SshTunnel | undefined;
  try {
    const bootstrap = await state.bootstrapSsh({
      host: connection.label,
      remotePort: connection.remotePort,
      allowInstall: false,
      signal,
    });
    if (bootstrap.outcome !== 'ready') {
      return c.json(
        { error: `Beluga Host on "${connection.label}" is not ready to reconnect.` },
        502,
      );
    }
    tunnel = await state.openTunnel({
      host: connection.label,
      remotePort: connection.remotePort,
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
      return c.json({ error: authResult.error }, authResult.status);
    }
    signal.throwIfAborted();
    if (connection.lifecycle.signal.aborted || state.active.get(connection.id) !== connection) {
      await tunnel.close();
      return c.json({ error: 'Connection is no longer available.' }, 404);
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
    connection.disconnectReason = undefined;
    connection.unsubscribeTunnel = tunnel.onClose((reason) => {
      if (connection.tunnel === tunnel) {
        connection.status = 'disconnected';
        connection.disconnectReason = reason;
      }
    });
    await oldTunnel?.close();
    return c.json(summarize(connection), 200);
  } catch (error) {
    await tunnel?.close();
    if (connection.lifecycle.signal.aborted || state.active.get(connection.id) !== connection) {
      return c.json({ error: 'Connection is no longer available.' }, 404);
    }
    if (error instanceof SshError) {
      return c.json(
        { error: error.message, ...(error.details ? { details: error.details } : {}) },
        error.status,
      );
    }
    return c.json({ error: `Could not reconnect to "${connection.label}".` }, 502);
  }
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
  if (connection.status === 'disconnected' || (connection.tunnel && !connection.tunnel.isOpen())) {
    return c.json(
      {
        error: `SSH tunnel to "${connection.label}" disconnected. Reconnect to resume.`,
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
