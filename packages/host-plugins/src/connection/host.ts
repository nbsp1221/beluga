import type { Plugin } from '@workspace/runtime';
import { HOST_STATUS_PATH, type HostStatus } from '@workspace/protocol/host';
import { Hono } from 'hono';
import '../http/contract.js';

export const connectionHost: Plugin = {
  id: 'connection',
  requires: ['httpRoutes'],
  setup(context) {
    const app = new Hono().get(HOST_STATUS_PATH, (request) =>
      request.json({ status: 'ready' } satisfies HostStatus),
    );
    context.onDispose(
      context.get('httpRoutes').register({
        id: 'status',
        match: (pathname) => pathname === HOST_STATUS_PATH,
        fetch: app.fetch,
      }),
    );
  },
};
