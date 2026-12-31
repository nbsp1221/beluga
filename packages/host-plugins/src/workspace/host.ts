import { realpath, stat } from 'node:fs/promises';
import type { Plugin } from '@workspace/runtime';
import { WORKSPACES_PATH, WORKSPACE_FOLDERS_PATH, productRoutes } from '@workspace/protocol/host';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { read } from '../filesystem/read.js';
import '../http/contract.js';
import { openWorkspaceCatalog } from './catalog.js';
import { WorkspaceFileError, readWorkspaceFileContent } from './file-content.js';
import { createWorkspaceFileSearch } from './files.js';
import { FolderError, browseFolders, resolveFolder } from './folders.js';
import { getWorkspaceChanges, getWorkspaceFileDiff } from './git-diff.js';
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
      const fileSearch = createWorkspaceFileSearch();
      context.onDispose(() => fileSearch.clear());
      const { add, workspaceRootForSession, ...conversationCatalog } = catalog;

      const app = new Hono();
      app.onError((error, c) => {
        if (error instanceof FolderError || error instanceof WorkspaceFileError) {
          if (error.status === 500) {
            const cause = error.cause;
            console.error(
              'Host workspace operation failed',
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
        productRoutes.listWorkspaceFiles.method,
        productRoutes.listWorkspaceFiles.path,
        async (c) => {
          const workspace = catalog.find(c.req.param('id'));
          if (!workspace) {
            return c.json({ error: 'Workspace not found.' }, 404);
          }
          const query = c.req.query('q') ?? '';
          if (query.length > 256) {
            return c.json({ error: 'Search query is too long.' }, 400);
          }
          const rawLimit = c.req.query('limit');
          const limit = rawLimit !== undefined ? Number(rawLimit) : 30;
          if (!Number.isFinite(limit) || limit < 1) {
            return c.json({ error: 'Invalid limit.' }, 400);
          }
          if (!(await catalog.canStartSession(workspace))) {
            return c.json(
              { error: 'This workspace folder is no longer available on the Host.' },
              409,
            );
          }
          const dir = c.req.query('dir');
          if (dir !== undefined) {
            return c.json(await fileSearch.browse(workspace.path, dir));
          }
          return c.json(await fileSearch.search(workspace.path, query, limit));
        },
      );
      app.on(
        productRoutes.listWorkspaceChanges.method,
        productRoutes.listWorkspaceChanges.path,
        async (c) => {
          const workspace = catalog.find(c.req.param('id'));
          if (!workspace) {
            return c.json({ error: 'Workspace not found.' }, 404);
          }
          if (!(await catalog.canStartSession(workspace))) {
            return c.json(
              { error: 'This workspace folder is no longer available on the Host.' },
              409,
            );
          }
          return c.json(await getWorkspaceChanges(workspace.path, c.req.raw.signal));
        },
      );
      app.on(
        productRoutes.readWorkspaceDiff.method,
        productRoutes.readWorkspaceDiff.path,
        async (c) => {
          const workspace = catalog.find(c.req.param('id'));
          if (!workspace) {
            return c.json({ error: 'Workspace not found.' }, 404);
          }
          const targetPath = c.req.query('path') ?? '';
          if (!targetPath) {
            return c.json({ error: 'Provide a workspace file path.' }, 400);
          }
          if (!(await catalog.canStartSession(workspace))) {
            return c.json(
              { error: 'This workspace folder is no longer available on the Host.' },
              409,
            );
          }
          return c.json(await getWorkspaceFileDiff(workspace.path, targetPath, c.req.raw.signal));
        },
      );
      app.on(
        productRoutes.readWorkspaceFile.method,
        productRoutes.readWorkspaceFile.path,
        async (c) => {
          const workspace = catalog.find(c.req.param('id'));
          if (!workspace) {
            return c.json({ error: 'Workspace not found.' }, 404);
          }
          const targetPath = c.req.query('path') ?? '';
          if (!targetPath) {
            return c.json({ error: 'Provide a workspace file path.' }, 400);
          }
          if (!(await catalog.canStartSession(workspace))) {
            return c.json(
              { error: 'This workspace folder is no longer available on the Host.' },
              409,
            );
          }
          return c.json(
            await readWorkspaceFileContent(workspace.path, targetPath, c.req.raw.signal),
          );
        },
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
          match: (pathname) =>
            pathname === WORKSPACES_PATH ||
            pathname === WORKSPACE_FOLDERS_PATH ||
            (pathname.startsWith(`${WORKSPACES_PATH}/`) &&
              (pathname.endsWith('/files') ||
                pathname.endsWith('/changes') ||
                pathname.endsWith('/diff') ||
                pathname.endsWith('/file'))),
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
