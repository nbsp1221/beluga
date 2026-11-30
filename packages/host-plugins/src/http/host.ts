import type { Plugin } from '@workspace/runtime';
import { AUTH_PATH } from '@workspace/protocol/host';
import '../auth/services.js';
import type { HostRouteRegistration } from './contract.js';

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

export const httpHost: Plugin = {
  id: 'http',
  provides: ['http', 'httpRoutes'],
  setup(context) {
    let routes: readonly HostRouteRegistration[] = [];

    context.provide('httpRoutes', {
      register(route) {
        if (routes.some(({ id }) => id === route.id)) {
          throw new Error(`Duplicate HTTP route: ${route.id}`);
        }
        routes = [...routes, route].toSorted((a, b) => (a.order ?? 0) - (b.order ?? 0));
        return () => {
          routes = routes.filter((item) => item !== route);
        };
      },
    });

    context.provide('http', {
      fetch(request) {
        const { pathname } = new URL(request.url);
        for (const route of routes) {
          if (route.match(pathname)) {
            return route.fetch(request);
          }
        }
        return new Response('404 Not Found', { status: 404 });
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
