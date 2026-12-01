import type { Plugin } from '@workspace/runtime';
import { AUTH_PATH } from '@workspace/protocol/host';
import { getPath } from 'hono/utils/url';
import '../auth/services.js';
import type { HostRouteRegistration } from './contract.js';

interface RegisteredRoute {
  readonly route: HostRouteRegistration;
}

function withNoStore(response: Response) {
  if (response.headers.has('cache-control')) {
    return response;
  }
  try {
    response.headers.set('Cache-Control', 'no-store');
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.set('Cache-Control', 'no-store');
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

function stripHeadBody(request: Request, response: Response) {
  if (request.method !== 'HEAD' || response.body === null) {
    return response;
  }
  void response.body.cancel().catch(() => {});
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export const httpHost: Plugin = {
  id: 'http',
  provides: ['http', 'httpRoutes'],
  setup(context) {
    let entries: readonly RegisteredRoute[] = [];

    context.provide('httpRoutes', {
      register(route) {
        if (entries.some(({ route: existing }) => existing.id === route.id)) {
          throw new Error(`Duplicate HTTP route: ${route.id}`);
        }
        const entry: RegisteredRoute = { route };
        entries = [...entries, entry].toSorted(
          (a, b) => (a.route.order ?? 0) - (b.route.order ?? 0),
        );
        let active = true;
        return () => {
          if (!active) {
            return;
          }
          active = false;
          entries = entries.filter((item) => item !== entry);
        };
      },
    });

    context.provide('http', {
      async fetch(request) {
        const pathname = getPath(request);
        for (const { route } of entries) {
          if (route.match(pathname)) {
            return stripHeadBody(request, await route.fetch(request));
          }
        }
        return new Response(request.method === 'HEAD' ? null : '404 Not Found', {
          status: 404,
          headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        });
      },
    });
  },
};

export const authenticatedHttpHost: Plugin = {
  id: 'authenticated-http',
  requires: ['httpRoutes', 'auth'],
  provides: ['apiRoutes'],
  setup(context) {
    const httpRoutes = context.get('httpRoutes');
    const auth = context.get('auth');

    if (auth.http) {
      const authHttp = auth.http;
      context.onDispose(
        httpRoutes.register({
          id: 'auth',
          match: (pathname) => pathname.startsWith(`${AUTH_PATH}/`),
          fetch: authHttp.fetch,
        }),
      );
    }

    context.provide('apiRoutes', {
      register(route) {
        return httpRoutes.register({
          ...route,
          async fetch(request) {
            if (!(await auth.authenticate(request))) {
              return Response.json(
                { error: 'Unauthorized' },
                { status: 401, headers: { 'Cache-Control': 'no-store' } },
              );
            }
            return withNoStore(await route.fetch(request));
          },
        });
      },
    });
  },
};
