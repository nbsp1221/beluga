import { realpath, stat } from 'node:fs/promises';
import type { Plugin } from '@workspace/runtime';
import { WORKSPACES_PATH, WORKSPACE_FOLDERS_PATH, productRoutes } from '@workspace/protocol/host';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { read } from '../filesystem/read.js';
import '../http/contract.js';
import { openWorkspaceCatalog } from './catalog.js';
import { FolderError, browseFolders, resolveFolder } from './folders.js';
import './services.js';

export { workspaceCatalogPath } from './catalog.js';

export function createWorkspaceHost(catalogPath: string): Plugin {
  return {
    id: 'workspace',
    requires: ['apiRoutes'],
    provides: ['workspaceCatalog', 'workspaceToolSessions', 'workspaceFiles', 'sessionExists'],
    setup(context) {
      const apiRoutes = context.get('apiRoutes');
      const { catalog, close } = openWorkspaceCatalog(catalogPath);
      context.onDispose(close);
      const { add, workspaceRootForSession, ...conversationCatalog } = catalog;

      const app = new Hono();
      app.onError((error, c) => {
        if (error instanceof FolderError) {
          if (error.status === 500) {
            const cause = error.cause;
            console.error(
              'Host folder operation failed',
              cause instanceof Error && 'code' in cause ? cause.code : undefined,
            );
          }
          return c.json({ error: error.message }, error.status);
        }
        throw error;
      });

      app.on(productRoutes.browseFolders.method, productRoutes.browseFolders.path, async (c) =>
        c.json(await browseFolders(c.req.query('path'))),
      );
      app.on(
        productRoutes.addWorkspace.method,
        productRoutes.addWorkspace.path,
        bodyLimit({ maxSize: 32 * 1024 }),
        async (c) => {
          const body = await c.req.json<unknown>().catch(() => null);
          const path = body && typeof body === 'object' && 'path' in body ? body.path : undefined;
          if (typeof path !== 'string' || !path) {
            return c.json({ error: 'Choose a folder on the Host.' }, 400);
          }
          const { workspace, created } = add(await resolveFolder(path));
          return c.json(workspace, created ? 201 : 200);
        },
      );

      context.onDispose(
        apiRoutes.register({
          id: 'workspace',
          match: (pathname) => pathname === WORKSPACES_PATH || pathname === WORKSPACE_FOLDERS_PATH,
          fetch: app.fetch,
        }),
      );

      context.provide('workspaceCatalog', conversationCatalog);
      context.provide('workspaceFiles', { realpath, stat, read });
      context.provide('workspaceToolSessions', {
        workspaceRootForSession,
        sessionHasCapability: (id, capabilityId) =>
          catalog.sessionPreset(id)?.capabilities.includes(capabilityId) ?? false,
        sessionAccessMode: catalog.sessionAccessMode,
      });
      context.provide('sessionExists', (id) => catalog.findSession(id) !== undefined);
    },
  };
}
