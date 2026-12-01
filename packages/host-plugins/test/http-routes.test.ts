import { type Plugin, createRuntime } from '@workspace/runtime';
import { expect, test } from 'vitest';
import { connectionHost } from '../src/connection/host.js';
import { authenticatedHttpHost, httpHost } from '../src/http/host.js';

function createStubAuth(allow: () => boolean): Plugin {
  return {
    id: 'test-auth',
    provides: ['auth'],
    setup(context) {
      context.provide('auth', {
        authenticate: () => allow(),
        http: {
          fetch: () => Response.json({ ok: true }),
        },
      });
    },
  };
}

test('rejects duplicate HTTP route ids and respects registration order', async ({
  onTestFinished,
}) => {
  const fallback: Plugin = {
    id: 'fallback',
    requires: ['httpRoutes'],
    setup(context) {
      context.onDispose(
        context.get('httpRoutes').register({
          id: 'fallback',
          order: 100,
          match: (pathname) => pathname.startsWith('/api/items/'),
          fetch: () => Response.json({ handler: 'fallback' }),
        }),
      );
    },
  };
  const specific: Plugin = {
    id: 'specific',
    requires: ['httpRoutes'],
    setup(context) {
      context.onDispose(
        context.get('httpRoutes').register({
          id: 'specific',
          match: (pathname) => pathname === '/api/items/special',
          fetch: () => Response.json({ handler: 'specific' }),
        }),
      );
    },
  };
  const runtime = await createRuntime([httpHost, fallback, specific]);
  onTestFinished(() => runtime.dispose());

  const http = runtime.get('http');
  expect(await (await http.fetch(new Request('http://host/api/items/special'))).json()).toEqual({
    handler: 'specific',
  });
  expect(await (await http.fetch(new Request('http://host/api/items/other'))).json()).toEqual({
    handler: 'fallback',
  });

  expect(() =>
    runtime.get('httpRoutes').register({
      id: 'specific',
      match: () => true,
      fetch: () => new Response('dup'),
    }),
  ).toThrow(/Duplicate HTTP route: specific/);
});

test('enforces authentication and no-store on apiRoutes without overwriting explicit headers', async ({
  onTestFinished,
}) => {
  let authorized = false;
  const feature: Plugin = {
    id: 'feature',
    requires: ['apiRoutes'],
    setup(context) {
      const apiRoutes = context.get('apiRoutes');
      context.onDispose(
        apiRoutes.register({
          id: 'default-cache',
          match: (pathname) => pathname === '/api/default',
          fetch: () => Response.json({ ok: true }),
        }),
      );
      context.onDispose(
        apiRoutes.register({
          id: 'explicit-cache',
          match: (pathname) => pathname === '/api/stream',
          fetch: () =>
            new Response('data: ok\n\n', {
              headers: { 'Cache-Control': 'no-store, no-transform' },
            }),
        }),
      );
    },
  };

  const runtime = await createRuntime([
    httpHost,
    createStubAuth(() => authorized),
    authenticatedHttpHost,
    feature,
  ]);
  onTestFinished(() => runtime.dispose());

  const http = runtime.get('http');
  const authResponse = await http.fetch(new Request('http://host/api/auth/session'));
  expect(authResponse.status).toBe(200);

  const denied = await http.fetch(new Request('http://host/api/default'));
  expect(denied.status).toBe(401);
  expect(denied.headers.get('cache-control')).toBe('no-store');

  authorized = true;
  const allowed = await http.fetch(new Request('http://host/api/default'));
  expect(allowed.status).toBe(200);
  expect(allowed.headers.get('cache-control')).toBe('no-store');

  const streamed = await http.fetch(new Request('http://host/api/stream'));
  expect(streamed.status).toBe(200);
  expect(streamed.headers.get('cache-control')).toBe('no-store, no-transform');
});

test('binds each route disposer to one registration even when reusing the same route object', async ({
  onTestFinished,
}) => {
  const runtime = await createRuntime([httpHost]);
  onTestFinished(() => runtime.dispose());

  const routes = runtime.get('httpRoutes');
  const route = {
    id: 'reusable',
    match: (pathname: string) => pathname === '/api/test',
    fetch: () => Response.json({ ok: true }),
  };

  const removeFirst = routes.register(route);
  expect((await runtime.get('http').fetch(new Request('http://host/api/test'))).status).toBe(200);
  removeFirst();

  routes.register(route);
  expect((await runtime.get('http').fetch(new Request('http://host/api/test'))).status).toBe(200);

  removeFirst();
  expect((await runtime.get('http').fetch(new Request('http://host/api/test'))).status).toBe(200);
});

test('matches percent-encoded unreserved paths like Hono while preserving encoded separators', async ({
  onTestFinished,
}) => {
  const usageRoute: Plugin = {
    id: 'usage-probe',
    requires: ['httpRoutes'],
    setup(context) {
      context.onDispose(
        context.get('httpRoutes').register({
          id: 'usage-probe',
          match: (pathname) => /^\/api\/conversations\/[^/]+\/usage$/.test(pathname),
          fetch: () => Response.json({ ok: true }),
        }),
      );
    },
  };
  const runtime = await createRuntime([httpHost, connectionHost, usageRoute]);
  onTestFinished(() => runtime.dispose());

  const http = runtime.get('http');
  expect((await http.fetch(new Request('http://host/api/%73tatus'))).status).toBe(200);
  expect((await http.fetch(new Request('http://host/api/conversations/abc/%75sage'))).status).toBe(
    200,
  );
  // Encoded slash must stay within a single path segment rather than splitting.
  expect((await http.fetch(new Request('http://host/api/conversations/a%2Fb/usage'))).status).toBe(
    200,
  );
  // Malformed percent sequences should not throw.
  expect((await http.fetch(new Request('http://host/api/%ZZ'))).status).toBe(404);
});

test('returns bodyless responses for HEAD requests on error and matched routes', async ({
  onTestFinished,
}) => {
  const feature: Plugin = {
    id: 'head-probe',
    requires: ['apiRoutes'],
    setup(context) {
      context.onDispose(
        context.get('apiRoutes').register({
          id: 'head-probe',
          match: (pathname) => pathname === '/api/providers',
          fetch: () => Response.json({ providers: [] }),
        }),
      );
    },
  };
  const runtime = await createRuntime([
    httpHost,
    connectionHost,
    createStubAuth(() => false),
    authenticatedHttpHost,
    feature,
  ]);
  onTestFinished(() => runtime.dispose());

  const http = runtime.get('http');
  const unauthorized = await http.fetch(
    new Request('http://host/api/providers', { method: 'HEAD' }),
  );
  expect(unauthorized.status).toBe(401);
  expect(unauthorized.headers.get('cache-control')).toBe('no-store');
  expect((await unauthorized.arrayBuffer()).byteLength).toBe(0);

  const missingGet = await http.fetch(new Request('http://host/api/not-found'));
  const missingHead = await http.fetch(
    new Request('http://host/api/not-found', { method: 'HEAD' }),
  );
  expect(missingHead.status).toBe(404);
  expect(missingHead.headers.get('content-type')).toBe(missingGet.headers.get('content-type'));
  expect((await missingHead.arrayBuffer()).byteLength).toBe(0);

  const status = await http.fetch(new Request('http://host/api/status', { method: 'HEAD' }));
  expect(status.status).toBe(200);
  expect((await status.arrayBuffer()).byteLength).toBe(0);
});

test('returns HEAD headers immediately for tee’d or rejecting streams without blocking', async ({
  onTestFinished,
}) => {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('streamed'));
    },
  });
  const [routeBranch, openBranch] = source.tee();
  onTestFinished(() => openBranch.cancel().catch(() => {}));

  const rejectingStream = new ReadableStream<Uint8Array>({
    cancel() {
      return Promise.reject(new Error('cancel failed'));
    },
  });

  const streamed: Plugin = {
    id: 'streamed-head',
    requires: ['httpRoutes'],
    setup(context) {
      const routes = context.get('httpRoutes');
      context.onDispose(
        routes.register({
          id: 'teed',
          match: (pathname) => pathname === '/api/teed',
          fetch: () =>
            new Response(routeBranch, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream' },
            }),
        }),
      );
      context.onDispose(
        routes.register({
          id: 'rejecting',
          match: (pathname) => pathname === '/api/rejecting',
          fetch: () => new Response(rejectingStream, { status: 200 }),
        }),
      );
    },
  };

  const runtime = await createRuntime([httpHost, streamed]);
  onTestFinished(() => runtime.dispose());

  const http = runtime.get('http');
  const teedResponse = await http.fetch(new Request('http://host/api/teed', { method: 'HEAD' }));
  expect(teedResponse.status).toBe(200);
  expect(teedResponse.headers.get('content-type')).toBe('text/event-stream');
  expect((await teedResponse.arrayBuffer()).byteLength).toBe(0);

  const rejectingResponse = await http.fetch(
    new Request('http://host/api/rejecting', { method: 'HEAD' }),
  );
  expect(rejectingResponse.status).toBe(200);
  expect((await rejectingResponse.arrayBuffer()).byteLength).toBe(0);
});
