import type { Plugin } from '@workspace/runtime';
import { MCP_SERVERS_PATH } from '@workspace/protocol/host';
import { Hono } from 'hono';
import '../http/contract.js';
import './contract.js';
import { mountMcpRoutes } from './http.js';
import { type McpManagerOptions, createMcpManager } from './manager.js';

export function createMcpHost(
  databasePath: string,
  dataDir: string,
  options?: McpManagerOptions,
): Plugin {
  return {
    id: 'mcp',
    requires: ['apiRoutes'],
    provides: ['mcp'],
    setup(context) {
      const apiRoutes = context.get('apiRoutes');
      const manager = createMcpManager(databasePath, dataDir, options);
      manager.start();

      context.onDispose(() => manager.close());

      const app = new Hono();
      mountMcpRoutes(app, manager);
      context.onDispose(
        apiRoutes.register({
          id: 'mcp',
          match: (pathname) =>
            pathname === MCP_SERVERS_PATH || pathname.startsWith(`${MCP_SERVERS_PATH}/`),
          fetch: app.fetch,
        }),
      );

      context.provide('mcp', manager);
    },
  };
}
