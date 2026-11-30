import { type Plugin, createRuntime } from '@workspace/runtime';
import { expect, test } from 'vitest';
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

test('keeps a re-registered route when an older remover is called', async ({ onTestFinished }) => {
  const runtime = await createRuntime([httpHost]);
  onTestFinished(() => runtime.dispose());

  const routes = runtime.get('httpRoutes');
  const removeFirst = routes.register({
    id: 'replaceable',
    match: (pathname) => pathname === '/api/test',
    fetch: () => Response.json({ version: 1 }),
  });
  removeFirst();

  routes.register({
    id: 'replaceable',
    match: (pathname) => pathname === '/api/test',
    fetch: () => Response.json({ version: 2 }),
  });
  removeFirst();

  const response = await runtime.get('http').fetch(new Request('http://host/api/test'));
  expect(await response.json()).toEqual({ version: 2 });
});
