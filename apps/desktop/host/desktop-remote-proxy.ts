import type { Context } from 'hono';
import {
  ATTACHMENT_MIME_TYPES,
  DESKTOP_CONNECTIONS_PATH,
  productRoutes,
} from '@workspace/protocol/host';

export const remoteCookie = 'beluga_session';
export const tokenPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

const productRoutePattern = (path: string) =>
  new RegExp(
    `^${path
      .split('/')
      .map((segment) =>
        segment.startsWith(':') ? '[^/]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      )
      .join('/')}$`,
  );

export const conversationItem = productRoutePattern(productRoutes.sendMessage.path);
const attachmentItem = productRoutePattern(productRoutes.readAttachment.path);
const attachmentMimeTypes = new Set<string>(ATTACHMENT_MIME_TYPES);
const apiRoutes = Object.values(productRoutes).map(({ method, path }) => ({
  method,
  pattern: productRoutePattern(path),
}));

export interface RemoteProxyConnection {
  kind: 'url' | 'ssh';
  label: string;
  transportOrigin: string;
  remoteOrigin: string;
  token: string;
  status: 'connecting' | 'connected' | 'disconnected';
  disconnectReason?: string;
  lifecycle: AbortController;
  tunnel?: { isOpen(): boolean };
}

export interface RemoteProxyState {
  localOrigin: string;
  active: ReadonlyMap<string, RemoteProxyConnection>;
  lifetime: AbortController;
}

export async function handleProxyRequest(c: Context, state: RemoteProxyState) {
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

export function serverOrigin(value: string) {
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

export function remoteFetch(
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

export function readRemoteSession(response: Response) {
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
