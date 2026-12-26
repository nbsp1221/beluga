import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import {
  MCP_SERVERS_PATH,
  mcpServersResponseSchema,
  mcpToolsCapabilityId,
} from '@workspace/protocol/host';
import { createRuntime } from '@workspace/runtime';
import { expect, test } from 'vitest';
import { z } from 'zod';
import { httpHost } from '../src/http/host.js';
import { mcpToolsCapability } from '../src/mcp/capability.js';
import { createMcpHost } from '../src/mcp/host.js';
import { createMcpManager } from '../src/mcp/manager.js';
import { buildMcpToolEntries, toPublicMcpToolName } from '../src/mcp/naming.js';
import { allowsTools } from '../src/workspace/tool-access.js';

const mcpServerModulePath = resolve(
  import.meta.dirname,
  '../node_modules/@modelcontextprotocol/server/dist/index.mjs',
);
const mcpServerStdioModulePath = resolve(
  import.meta.dirname,
  '../node_modules/@modelcontextprotocol/server/dist/stdio.mjs',
);
const zodModulePath = resolve(import.meta.dirname, '../node_modules/zod/index.js');

function stdioFixtureSource(pidFile: string) {
  return `
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const { McpServer } = await import(pathToFileURL(${JSON.stringify(mcpServerModulePath)}).href);
const { StdioServerTransport } = await import(pathToFileURL(${JSON.stringify(mcpServerStdioModulePath)}).href);
const { z } = await import(pathToFileURL(${JSON.stringify(zodModulePath)}).href);

writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');

const server = new McpServer({ name: 'fixture-stdio', version: '1.2.3' });

server.registerTool(
  'echo',
  {
    description: 'Echo input and report env visibility.',
    inputSchema: { text: z.string() },
  },
  async ({ text }) => ({
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          text,
          hasCustomToken: process.env.API_TOKEN === 'secret-token-9999',
          hasParentSecret: Boolean(process.env.BELUGA_TEST_SECRET_KEY),
        }),
      },
    ],
  }),
);

server.registerTool(
  'fail_with_secret',
  {
    description: 'Return an MCP tool error containing the secret value.',
    inputSchema: {},
  },
  async () => ({
    isError: true,
    content: [
      {
        type: 'text',
        text: 'Upstream failed for token ' + (process.env.API_TOKEN ?? ''),
      },
    ],
  }),
);

server.registerTool(
  'huge',
  {
    description: 'Return a large response to test truncation.',
    inputSchema: {},
  },
  async () => ({
    content: [{ type: 'text', text: 'A'.repeat(2048) }],
  }),
);

const transport = new StdioServerTransport();
await server.connect(transport);
`;
}

function isProcessAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(check: () => boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) {
      return true;
    }
    await new Promise<void>((resolveTimer) => {
      setTimeout(resolveTimer, 50);
    });
  }
  return check();
}

test('generates deterministic provider-safe MCP tool names and rejects duplicates', () => {
  expect(toPublicMcpToolName('github', 'create_issue')).toBe('mcp__github__create_issue');

  const dotted = toPublicMcpToolName('github', 'issues.create');
  expect(dotted).toMatch(/^mcp__github__[A-Za-z0-9_-]+_[a-f0-9]{12}$/);
  expect(dotted.length).toBeLessThanOrEqual(64);
  expect(toPublicMcpToolName('github', 'issues.create')).toBe(dotted);

  const underscored = toPublicMcpToolName('github', 'issues_create');
  expect(dotted).not.toBe(underscored);

  const longA = toPublicMcpToolName('very_long_server_name_12345', `${'x'.repeat(50)}_a`);
  const longB = toPublicMcpToolName('very_long_server_name_12345', `${'x'.repeat(50)}_b`);
  expect(longA.length).toBeLessThanOrEqual(64);
  expect(longB.length).toBeLessThanOrEqual(64);
  expect(longA).not.toBe(longB);

  expect(() =>
    buildMcpToolEntries('github', [
      { name: 'dup', inputSchema: { type: 'object' } },
      { name: 'dup', inputSchema: { type: 'object' } },
    ]),
  ).toThrow(/duplicate/i);
});

test('connects a real stdio MCP server, scrubs ambient env, redacts errors, keeps secrets on edit, and terminates cleanly', async ({
  onTestFinished,
}) => {
  const parentSecretKey = 'BELUGA_TEST_SECRET_KEY';
  const previousParentSecret = process.env[parentSecretKey];
  process.env[parentSecretKey] = 'ambient-parent-secret';
  onTestFinished(() => {
    if (previousParentSecret === undefined) {
      delete process.env[parentSecretKey];
    } else {
      process.env[parentSecretKey] = previousParentSecret;
    }
  });

  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-mcp-stdio-'));
  const fixturePath = join(dataDir, 'stdio-server.mjs');
  const pidFile = join(dataDir, 'child.pid');
  await writeFile(fixturePath, stdioFixtureSource(pidFile), 'utf8');

  const dbPath = join(dataDir, 'catalog.sqlite');
  let manager = createMcpManager(dbPath, dataDir, {
    startupTimeoutMs: 10_000,
    toolCallTimeoutMs: 5_000,
    closeTimeoutMs: 3_000,
    maxOutputBytes: 512,
  });

  onTestFinished(async () => {
    await manager.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const created = await manager.create({
    name: 'local_stdio',
    transport: 'stdio',
    command: process.execPath,
    args: [fixturePath],
    env: { API_TOKEN: 'secret-token-9999' },
    enabled: true,
  });

  expect(created.status).toBe('connected');
  assert(created.transport === 'stdio');
  expect(created.envKeys).toEqual(['API_TOKEN']);
  expect(created.serverVersion).toBe('fixture-stdio 1.2.3');
  expect(created.tools.map((tool) => tool.publicName)).toEqual([
    'mcp__local_stdio__echo',
    'mcp__local_stdio__fail_with_secret',
    'mcp__local_stdio__huge',
  ]);
  expect(JSON.stringify(created)).not.toContain('secret-token-9999');

  const firstPid = Number((await readFile(pidFile, 'utf8')).trim());
  expect(firstPid).toBeGreaterThan(0);

  const echoRaw = await manager.callTool('local_stdio', 'mcp__local_stdio__echo', {
    text: 'hello',
  });
  expect(JSON.parse(echoRaw)).toEqual({
    text: 'hello',
    hasCustomToken: true,
    hasParentSecret: false,
  });

  await expect(
    manager.callTool('local_stdio', 'mcp__local_stdio__fail_with_secret', {}),
  ).rejects.toThrow('Upstream failed for token [redacted]');

  const huge = await manager.callTool('local_stdio', 'mcp__local_stdio__huge', {});
  expect(huge).toContain('[Output truncated');
  expect(Buffer.byteLength(huge, 'utf8')).toBeLessThanOrEqual(512);

  // Edit keeping existing secret key without re-sending the secret value.
  const updated = await manager.update('local_stdio', {
    transport: 'stdio',
    command: process.execPath,
    args: [fixturePath],
    keepEnvKeys: ['API_TOKEN'],
  });
  expect(updated.status).toBe('connected');
  assert(updated.transport === 'stdio');
  expect(updated.envKeys).toEqual(['API_TOKEN']);
  const echoAfterUpdate = await manager.callTool('local_stdio', 'mcp__local_stdio__echo', {
    text: 'kept',
  });
  expect(JSON.parse(echoAfterUpdate)).toEqual({
    text: 'kept',
    hasCustomToken: true,
    hasParentSecret: false,
  });

  const secondPid = Number((await readFile(pidFile, 'utf8')).trim());

  // Disable terminates child process and clears exposed tools.
  const disabled = await manager.setEnabled('local_stdio', false);
  expect(disabled.status).toBe('disabled');
  expect(disabled.tools).toEqual([]);
  expect(manager.snapshotTools()).toEqual([]);
  expect(await waitUntil(() => !isProcessAlive(secondPid))).toBe(true);

  // Re-enable, close manager, reopen from SQLite, and verify persistence + clean teardown.
  const reenabled = await manager.setEnabled('local_stdio', true);
  expect(reenabled.status).toBe('connected');
  const thirdPid = Number((await readFile(pidFile, 'utf8')).trim());
  await manager.close();
  expect(await waitUntil(() => !isProcessAlive(thirdPid))).toBe(true);

  manager = createMcpManager(dbPath, dataDir, {
    startupTimeoutMs: 10_000,
    toolCallTimeoutMs: 5_000,
    closeTimeoutMs: 3_000,
  });
  manager.start();
  expect(await waitUntil(() => manager.list()[0]?.status === 'connected', 10_000)).toBe(true);
  expect(manager.snapshotTools().map((tool) => tool.publicName)).toContain(
    'mcp__local_stdio__echo',
  );
});

test('connects a real Streamable HTTP MCP server over Host HTTP routes without leaking headers and enforces Full access', async ({
  onTestFinished,
}) => {
  const expectedToken = 'remote-secret-4242';
  const mcpHandler = createMcpHandler(() => {
    const server = new McpServer({ name: 'fixture-http', version: '2.0.0' });
    server.registerTool(
      'sum',
      {
        description: 'Add two numbers.',
        inputSchema: { a: z.number(), b: z.number() },
      },
      ({ a, b }) => ({
        content: [{ type: 'text', text: String(a + b) }],
      }),
    );
    return server;
  });

  const listener = createServer((req, res) => {
    void (async () => {
      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      const method = req.method ?? 'GET';
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) {
          for (const item of value) {
            headers.append(key, item);
          }
        } else if (value !== undefined) {
          headers.set(key, value);
        }
      }
      const hasBody = method !== 'GET' && method !== 'HEAD';
      const body = hasBody ? await buffer(req) : undefined;
      const webRequest = new Request(`http://127.0.0.1${req.url ?? '/mcp'}`, {
        method,
        headers,
        ...(body ? { body: new Uint8Array(body) } : {}),
      });
      const webResponse = await mcpHandler.fetch(webRequest);
      const outHeaders: Record<string, string> = {};
      webResponse.headers.forEach((value, key) => {
        outHeaders[key] = value;
      });
      res.writeHead(webResponse.status, outHeaders);
      if (webResponse.body) {
        const reader = webResponse.body.getReader();
        req.on('close', () => {
          void reader.cancel().catch(() => {});
        });
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          res.write(value);
        }
      }
      res.end();
    })().catch((error: unknown) => {
      res.writeHead(500).end(error instanceof Error ? error.message : String(error));
    });
  });
  listener.listen(0, '127.0.0.1');
  onTestFinished(async () => {
    await mcpHandler.close();
    listener.close();
    listener.closeAllConnections();
  });
  await once(listener, 'listening');
  const address = listener.address();
  assert(address && typeof address !== 'string');
  const endpointUrl = `http://127.0.0.1:${address.port}/mcp`;

  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-mcp-http-'));
  const runtime = await createRuntime([
    httpHost,
    {
      id: 'test-api-routes',
      requires: ['httpRoutes'],
      provides: ['apiRoutes'],
      setup(context) {
        context.provide('apiRoutes', context.get('httpRoutes'));
      },
    },
    createMcpHost(join(dataDir, 'catalog.sqlite'), dataDir, {
      startupTimeoutMs: 10_000,
      toolCallTimeoutMs: 5_000,
      closeTimeoutMs: 3_000,
    }),
    mcpToolsCapability.plugin,
  ]);
  onTestFinished(async () => {
    await runtime.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });

  const http = runtime.get('http');
  const capability = runtime.get('mcpTools');

  expect(capability.metadata.id).toBe(mcpToolsCapabilityId);
  expect(allowsTools(capability.metadata.access, 'read-only')).toBe(false);
  expect(allowsTools(capability.metadata.access, 'workspace-write')).toBe(false);
  expect(allowsTools(capability.metadata.access, 'full-access')).toBe(true);

  const createResponse = await http.fetch(
    new Request(`http://host.local${MCP_SERVERS_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'remote_math',
        transport: 'streamable-http',
        url: endpointUrl,
        headers: { Authorization: `Bearer ${expectedToken}` },
      }),
    }),
  );
  expect(createResponse.status).toBe(201);
  const createdBody = await createResponse.text();
  expect(createdBody).not.toContain(expectedToken);

  const createdJson = mcpServersResponseSchema.parse(JSON.parse(createdBody));
  expect(createdJson.servers).toHaveLength(1);
  const firstServer = createdJson.servers[0];
  assert(firstServer.transport === 'streamable-http');
  expect(firstServer.status).toBe('connected');
  expect(firstServer.headerKeys).toEqual(['Authorization']);
  expect(firstServer.tools.map((tool) => tool.publicName)).toEqual(['mcp__remote_math__sum']);

  // Duplicate server name returns 409 Conflict.
  const duplicateResponse = await http.fetch(
    new Request(`http://host.local${MCP_SERVERS_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'remote_math',
        transport: 'streamable-http',
        url: endpointUrl,
      }),
    }),
  );
  expect(duplicateResponse.status).toBe(409);

  // Execute tool through AgentCapability registration and verify permission enforcement.
  let permitted = false;
  const boundTools = capability.createTools?.({
    cwd: dataDir,
    checkPermission() {
      if (!permitted) {
        throw new Error('The session does not allow this tool.');
      }
    },
  });
  expect(boundTools).toHaveLength(1);
  const sumTool = boundTools?.[0]?.bind(async () => {});
  assert(sumTool);

  const log = { info() {}, warn() {}, error() {} };
  await expect(
    sumTool.run({
      data: { a: 2, b: 3 },
      signal: new AbortController().signal,
      toolCallId: 'call-denied',
      log,
    }),
  ).rejects.toThrow('The session does not allow this tool.');

  permitted = true;
  const sumResult = await sumTool.run({
    data: { a: 19, b: 23 },
    signal: new AbortController().signal,
    toolCallId: 'call-allowed',
    log,
  });
  expect(sumResult).toBe('42');

  // Reconnect and delete via HTTP routes.
  const reconnectResponse = await http.fetch(
    new Request(`http://host.local${MCP_SERVERS_PATH}/remote_math/reconnect`, {
      method: 'POST',
    }),
  );
  expect(reconnectResponse.status).toBe(200);

  const deleteResponse = await http.fetch(
    new Request(`http://host.local${MCP_SERVERS_PATH}/remote_math`, {
      method: 'DELETE',
    }),
  );
  expect(deleteResponse.status).toBe(200);
  expect(mcpServersResponseSchema.parse(await deleteResponse.json())).toEqual({ servers: [] });

  const missingDelete = await http.fetch(
    new Request(`http://host.local${MCP_SERVERS_PATH}/remote_math`, {
      method: 'DELETE',
    }),
  );
  expect(missingDelete.status).toBe(404);
});
