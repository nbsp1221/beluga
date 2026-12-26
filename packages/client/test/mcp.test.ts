import { MCP_SERVERS_PATH, type McpServerSummary } from '@workspace/protocol/host';
import { createRuntime } from '@workspace/runtime';
import { expect, test, vi } from 'vitest';
import type { HostRequest } from '../src/transport/host-http.js';
import { createConnectedMcpServers } from '../src/features/mcp/data/connected.js';
import { mcpClient } from '../src/features/mcp/plugin.js';
import { createDestinations } from '../src/workbench/destinations.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

const sampleServer: McpServerSummary = {
  name: 'github',
  transport: 'streamable-http',
  enabled: true,
  url: 'https://mcp.example.com/mcp',
  headerKeys: ['Authorization'],
  status: 'connected',
  tools: [
    {
      name: 'list_issues',
      publicName: 'mcp__github__list_issues',
      description: 'List open issues.',
    },
  ],
};

test('a stale MCP server refresh cannot overwrite a completed delete mutation', async () => {
  const stale = deferred<unknown>();

  const request: HostRequest = (_path, _body, method) =>
    method === 'DELETE' ? Promise.resolve({ servers: [] }) : stale.promise;

  const client = createConnectedMcpServers(request);
  const refresh = client.refresh();

  await client.deleteServer('github');
  stale.resolve({ servers: [sampleServer] });
  await refresh;

  expect(client.getSnapshot()).toEqual({ servers: [] });
});

test('routes MCP server CRUD, toggle, and reconnect requests to productRoutes paths', async () => {
  const calls: Array<{ path: string; body: unknown; method: string | undefined }> = [];

  const request: HostRequest = (path, body, method) => {
    calls.push({ path, body, method });
    return Promise.resolve({ servers: [sampleServer] });
  };

  const client = createConnectedMcpServers(request);
  await client.createServer({
    name: 'github',
    transport: 'streamable-http',
    url: 'https://mcp.example.com/mcp',
    headers: { Authorization: 'Bearer token' },
  });
  await client.updateServer('github', {
    transport: 'streamable-http',
    url: 'https://mcp.example.com/mcp',
    keepHeaderKeys: ['Authorization'],
  });
  await client.toggleServer('github', false);
  await client.reconnectServer('github');
  await client.deleteServer('github');

  expect(calls).toEqual([
    {
      path: MCP_SERVERS_PATH,
      body: {
        name: 'github',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        headers: { Authorization: 'Bearer token' },
      },
      method: undefined,
    },
    {
      path: `${MCP_SERVERS_PATH}/github`,
      body: {
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        keepHeaderKeys: ['Authorization'],
      },
      method: 'PUT',
    },
    {
      path: `${MCP_SERVERS_PATH}/github`,
      body: { enabled: false },
      method: 'PATCH',
    },
    {
      path: `${MCP_SERVERS_PATH}/github/reconnect`,
      body: undefined,
      method: 'POST',
    },
    {
      path: `${MCP_SERVERS_PATH}/github`,
      body: undefined,
      method: 'DELETE',
    },
  ]);
});

test('registers the MCP settings section when the client plugin activates', async () => {
  const destinations = createDestinations();
  const mcpServers = createConnectedMcpServers(vi.fn(() => Promise.resolve({ servers: [] })));

  const runtime = await createRuntime([
    {
      id: 'test-deps',
      requires: [],
      provides: ['destinations', 'mcpServers'],
      setup(context) {
        context.provide('destinations', destinations);
        context.provide('mcpServers', mcpServers);
      },
    },
    mcpClient,
  ]);

  expect(destinations.getSettings().map((section) => section.id)).toEqual(['mcp']);
  await runtime.dispose();
  expect(destinations.getSettings()).toEqual([]);
});
