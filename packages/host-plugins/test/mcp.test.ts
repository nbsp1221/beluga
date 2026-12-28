import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buffer } from 'node:stream/consumers';
import { promisify } from 'node:util';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import {
  MCP_SERVERS_PATH,
  mcpServerCreateSchema,
  mcpServersResponseSchema,
  mcpToolsCapabilityId,
} from '@workspace/protocol/host';
import { createRuntime } from '@workspace/runtime';
import { expect, test } from 'vitest';
import { z } from 'zod';
import { httpHost } from '../src/http/host.js';
import { mcpToolsCapability } from '../src/mcp/capability.js';
import { McpValidationError } from '../src/mcp/contract.js';
import { createMcpHost } from '../src/mcp/host.js';
import { createMcpManager, redactSecrets } from '../src/mcp/manager.js';
import { buildMcpToolEntries, toPublicMcpToolName } from '../src/mcp/naming.js';
import { openMcpServerStore } from '../src/mcp/store.js';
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

const execFileAsync = promisify(execFile);
const mcpManagerSrcModulePath = resolve(import.meta.dirname, '../src/mcp/manager.ts');

function stdioFixtureSource(pidFile: string, tag = 'v1') {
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
          tag: ${JSON.stringify(tag)},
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

server.registerTool(
  'huge_error',
  {
    description: 'Return a huge tool error.',
    inputSchema: {},
  },
  async () => ({
    isError: true,
    content: [{ type: 'text', text: 'ERR_' + (process.env.API_TOKEN ?? '') + '_' + 'E'.repeat(4096) }],
  }),
);

server.registerTool(
  'throw_huge',
  {
    description: 'Throw a huge protocol error.',
    inputSchema: {},
  },
  async () => {
    throw new Error('BOOM_' + (process.env.API_TOKEN ?? '') + '_' + 'Z'.repeat(4096));
  },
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

test('generates deterministic collision-free MCP tool names and rejects duplicates', () => {
  expect(toPublicMcpToolName('github', 'create_issue')).toBe('mcp__github__create_issue');

  const dotted = toPublicMcpToolName('github', 'issues.create');
  expect(dotted).toMatch(/^mcp__github__[A-Za-z0-9_-]+_[a-f0-9]{12}$/);
  expect(dotted.length).toBeLessThanOrEqual(64);
  expect(toPublicMcpToolName('github', 'issues.create')).toBe(dotted);

  const underscored = toPublicMcpToolName('github', 'issues_create');
  expect(dotted).not.toBe(underscored);

  // Double-underscore and boundary-underscore pairs across different servers must never collide.
  const pairA = toPublicMcpToolName('db', 'prod__read');
  const pairB = toPublicMcpToolName('db__prod', 'read');
  expect(pairA).not.toBe(pairB);
  expect(pairA.length).toBeLessThanOrEqual(64);
  expect(pairB.length).toBeLessThanOrEqual(64);

  const boundaryA = toPublicMcpToolName('db_', 'read');
  const boundaryB = toPublicMcpToolName('db', '_read');
  expect(boundaryA).not.toBe(boundaryB);
  expect(boundaryA.length).toBeLessThanOrEqual(64);
  expect(boundaryB.length).toBeLessThanOrEqual(64);

  const longA = toPublicMcpToolName('very_long_server_name_12345', `${'x'.repeat(50)}_a`);
  const longB = toPublicMcpToolName('very_long_server_name_12345', `${'x'.repeat(50)}_b`);
  expect(longA.length).toBeLessThanOrEqual(64);
  expect(longB.length).toBeLessThanOrEqual(64);
  expect(longA).not.toBe(longB);

  expect(() =>
    buildMcpToolEntries('github', 1, [
      { name: 'dup', inputSchema: { type: 'object' } },
      { name: 'dup', inputSchema: { type: 'object' } },
    ]),
  ).toThrow(/duplicate/i);
});

test('isolates credentials for case-variant server names and commits endpoint/credential versions atomically', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-mcp-store-'));
  const dbPath = join(dataDir, 'catalog.sqlite');
  const store = openMcpServerStore(dbPath, dataDir);
  onTestFinished(async () => {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  await store.create(
    {
      name: 'GitHub',
      transport: 'streamable-http',
      enabled: true,
      url: 'https://upper.example/mcp',
      headerKeys: ['Authorization'],
    },
    { Authorization: 'Bearer upper-secret' },
  );
  await store.create(
    {
      name: 'github',
      transport: 'streamable-http',
      enabled: true,
      url: 'https://lower.example/mcp',
      headerKeys: ['Authorization'],
    },
    { Authorization: 'Bearer lower-secret' },
  );

  const upperConfig = store.getConfig('GitHub');
  const lowerConfig = store.getConfig('github');
  expect(upperConfig?.credentialsId).toBeTruthy();
  expect(lowerConfig?.credentialsId).toBeTruthy();
  expect(upperConfig?.credentialsId).not.toBe(lowerConfig?.credentialsId);
  expect(await store.readSecrets('GitHub')).toEqual({ Authorization: 'Bearer upper-secret' });
  expect(await store.readSecrets('github')).toEqual({ Authorization: 'Bearer lower-secret' });

  // Deleting one case variant must not affect the other.
  expect(await store.remove('github')).toBe(true);
  expect(await store.readSecrets('GitHub')).toEqual({ Authorization: 'Bearer upper-secret' });

  // Simulate an interrupted update right before the SQLite UPDATE commits.
  const blockerDb = new DatabaseSync(dbPath);
  blockerDb.exec(`
    CREATE TRIGGER block_mcp_update BEFORE UPDATE ON mcp_servers
    BEGIN
      SELECT RAISE(ABORT, 'simulated-interruption');
    END;
  `);

  await expect(
    store.update(
      'GitHub',
      {
        name: 'GitHub',
        transport: 'streamable-http',
        enabled: true,
        url: 'https://replacement.example/mcp',
        headerKeys: ['Authorization'],
      },
      { Authorization: 'Bearer replacement-secret' },
    ),
  ).rejects.toThrow(/simulated-interruption/);

  blockerDb.exec('DROP TRIGGER block_mcp_update');
  blockerDb.close();

  const recovered = store.getConfig('GitHub');
  assert(recovered?.transport === 'streamable-http');
  expect(recovered.url).toBe('https://upper.example/mcp');
  expect(await store.readSecrets('GitHub')).toEqual({ Authorization: 'Bearer upper-secret' });
});

test('connects a real stdio MCP server, scrubs ambient env, redacts/caps errors, rejects stale bindings, keeps secrets on edit, and terminates cleanly', async ({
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
  const fixtureV1 = join(dataDir, 'stdio-v1.mjs');
  const fixtureV2 = join(dataDir, 'stdio-v2.mjs');
  const pidFile = join(dataDir, 'child.pid');
  await writeFile(fixtureV1, stdioFixtureSource(pidFile, 'v1'), 'utf8');
  await writeFile(fixtureV2, stdioFixtureSource(pidFile, 'v2'), 'utf8');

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
    args: [fixtureV1],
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
    'mcp__local_stdio__huge_error',
    'mcp__local_stdio__throw_huge',
  ]);
  expect(JSON.stringify(created)).not.toContain('secret-token-9999');

  const firstPid = Number((await readFile(pidFile, 'utf8')).trim());
  expect(firstPid).toBeGreaterThan(0);

  const toolsV1 = manager.snapshotTools();

  const findTool = (tools: typeof toolsV1, publicName: string) => {
    const found = tools.find((tool) => tool.publicName === publicName);
    assert(found);
    return found;
  };

  const echoToolV1 = findTool(toolsV1, 'mcp__local_stdio__echo');
  const echoRaw = await manager.callTool(echoToolV1, { text: 'hello' });
  expect(JSON.parse(echoRaw)).toEqual({
    tag: 'v1',
    text: 'hello',
    hasCustomToken: true,
    hasParentSecret: false,
  });

  await expect(
    manager.callTool(findTool(toolsV1, 'mcp__local_stdio__fail_with_secret'), {}),
  ).rejects.toThrow('Upstream failed for token [redacted]');

  const huge = await manager.callTool(findTool(toolsV1, 'mcp__local_stdio__huge'), {});
  expect(huge).toContain('[Output truncated');
  expect(Buffer.byteLength(huge, 'utf8')).toBeLessThanOrEqual(512);

  // Enforce maxOutputBytes on both MCP isError responses and thrown SDK errors.
  for (const toolName of ['mcp__local_stdio__huge_error', 'mcp__local_stdio__throw_huge']) {
    let caught: Error | undefined;
    try {
      await manager.callTool(findTool(toolsV1, toolName), {});
    } catch (error) {
      caught = error instanceof Error ? error : new Error(String(error));
    }
    assert(caught);
    expect(caught.message).toContain('[Output truncated');
    expect(caught.message).toContain('[redacted]');
    expect(caught.message).not.toContain('secret-token-9999');
    expect(Buffer.byteLength(caught.message, 'utf8')).toBeLessThanOrEqual(512);
  }

  // Edit pointing at v2 while keeping the existing secret key.
  const updated = await manager.update('local_stdio', {
    transport: 'stdio',
    command: process.execPath,
    args: [fixtureV2],
    keepEnvKeys: ['API_TOKEN'],
  });
  expect(updated.status).toBe('connected');
  assert(updated.transport === 'stdio');
  expect(updated.envKeys).toEqual(['API_TOKEN']);

  // Stale v1 tool binding must fail instead of invoking replacement v2 server.
  await expect(manager.callTool(echoToolV1, { text: 'stale' })).rejects.toThrow(
    /connection changed/i,
  );

  const echoToolV2 = findTool(manager.snapshotTools(), 'mcp__local_stdio__echo');
  const echoAfterUpdate = await manager.callTool(echoToolV2, { text: 'kept' });
  expect(JSON.parse(echoAfterUpdate)).toEqual({
    tag: 'v2',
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

test('fails closed when saved credentials are corrupted or missing, clears stale tools, and allows re-entry recovery', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-mcp-corrupt-'));
  const fixturePath = join(dataDir, 'stdio.mjs');
  const pidFile = join(dataDir, 'child.pid');
  await writeFile(fixturePath, stdioFixtureSource(pidFile), 'utf8');

  const dbPath = join(dataDir, 'catalog.sqlite');
  const manager = createMcpManager(dbPath, dataDir, {
    startupTimeoutMs: 10_000,
    toolCallTimeoutMs: 5_000,
    closeTimeoutMs: 3_000,
  });
  onTestFinished(async () => {
    await manager.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const created = await manager.create({
    name: 'cred_server',
    transport: 'stdio',
    command: process.execPath,
    args: [fixturePath],
    env: { API_TOKEN: 'secret-token-9999' },
    enabled: true,
  });
  expect(created.status).toBe('connected');
  expect(manager.snapshotTools().length).toBeGreaterThan(0);

  // Corrupt the credential file on disk and reconnect: must fail closed and clear tools.
  const storeReader = openMcpServerStore(dbPath, dataDir);
  const credentialsId = storeReader.getConfig('cred_server')?.credentialsId;
  storeReader.close();
  assert(credentialsId);
  await writeFile(join(dataDir, 'mcp-credentials', `${credentialsId}.json`), '{broken', 'utf8');

  const reconnectedCorrupt = await manager.reconnect('cred_server');
  expect(reconnectedCorrupt.status).toBe('error');
  expect(reconnectedCorrupt.tools).toEqual([]);
  expect(reconnectedCorrupt.lastError).toMatch(/credentials/i);
  expect(manager.snapshotTools()).toEqual([]);

  // Attempting a keepEnvKeys edit while credentials are unreadable must fail validation.
  await expect(
    manager.update('cred_server', {
      transport: 'stdio',
      command: process.execPath,
      args: [fixturePath],
      keepEnvKeys: ['API_TOKEN'],
    }),
  ).rejects.toBeInstanceOf(McpValidationError);

  // Remove the credentials directory entirely: reconnect must still fail closed.
  await rm(join(dataDir, 'mcp-credentials'), { recursive: true, force: true });
  const reconnectedMissing = await manager.reconnect('cred_server');
  expect(reconnectedMissing.status).toBe('error');
  expect(reconnectedMissing.tools).toEqual([]);

  // Re-entering the secret recovers the server cleanly.
  const recovered = await manager.update('cred_server', {
    transport: 'stdio',
    command: process.execPath,
    args: [fixturePath],
    env: { API_TOKEN: 'secret-token-9999' },
  });
  expect(recovered.status).toBe('connected');
  expect(recovered.tools.length).toBeGreaterThan(0);
});

test('does not leak configured secrets from child stderr into lastError and rejects unpaired surrogates in protocol schemas', async ({
  onTestFinished,
}) => {
  expect(
    mcpServerCreateSchema.safeParse({
      name: 'bad_unicode',
      transport: 'stdio',
      command: 'node',
      env: { RAW: 'bad\uD800val' },
    }).success,
  ).toBe(false);

  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-mcp-redact-'));
  const failingFixture = join(dataDir, 'failing-stdio.mjs');
  const shortSecret = 'xyz';
  const longSecret = 'LONG_BOUNDARY_SECRET_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_END99';

  await writeFile(
    failingFixture,
    `
process.stderr.write(${JSON.stringify(longSecret)} + ' ' + ${JSON.stringify(shortSecret)} + '\\n');
process.exit(1);
`,
    'utf8',
  );

  const manager = createMcpManager(join(dataDir, 'catalog.sqlite'), dataDir, {
    startupTimeoutMs: 5_000,
    closeTimeoutMs: 2_000,
  });
  onTestFinished(async () => {
    await manager.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const summary = await manager.create({
    name: 'leaky_stderr',
    transport: 'stdio',
    command: process.execPath,
    args: [failingFixture],
    env: {
      SHORT_KEY: shortSecret,
      LONG_KEY: longSecret,
    },
    enabled: true,
  });

  expect(summary.status).toBe('error');
  expect(summary.lastError).toBeTruthy();
  expect(summary.lastError).not.toContain(shortSecret);
  expect(summary.lastError).not.toContain(longSecret);
  expect(summary.lastError).not.toContain(longSecret.slice(-16));

  // Verify the Host process stderr itself does not receive child stderr secrets either.
  const hostProbePath = join(dataDir, 'host-stderr-probe.mjs');
  const probeDataDir = join(dataDir, 'probe-host');
  await writeFile(
    hostProbePath,
    `
import { existsSync, mkdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.endsWith('.ts')) {
      const candidate = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
      if (existsSync(fileURLToPath(candidate))) {
        return { url: candidate.href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

const { createMcpManager } = await import(pathToFileURL(${JSON.stringify(mcpManagerSrcModulePath)}).href);
mkdirSync(${JSON.stringify(probeDataDir)}, { recursive: true });
const mgr = createMcpManager(join(${JSON.stringify(probeDataDir)}, 'catalog.sqlite'), ${JSON.stringify(probeDataDir)}, {
  startupTimeoutMs: 5_000,
  closeTimeoutMs: 2_000,
});
try {
  const result = await mgr.create({
    name: 'leaky_probe',
    transport: 'stdio',
    command: process.execPath,
    args: [${JSON.stringify(failingFixture)}],
    env: {
      SHORT_KEY: ${JSON.stringify(shortSecret)},
      LONG_KEY: ${JSON.stringify(longSecret)},
    },
    enabled: true,
  });
  process.stdout.write(JSON.stringify(result));
} finally {
  await mgr.close();
}
`,
    'utf8',
  );
  const { stdout: probeStdout, stderr: probeStderr } = await execFileAsync(process.execPath, [
    hostProbePath,
  ]);
  expect(probeStderr).not.toContain(shortSecret);
  expect(probeStderr).not.toContain(longSecret);
  expect(probeStdout).not.toContain(shortSecret);
  expect(probeStdout).not.toContain(longSecret);
});

test('serializes tools/list_changed refreshes so slower older inventories cannot overwrite newer ones', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-mcp-race-'));
  const fixturePath = join(dataDir, 'race-stdio.mjs');

  await writeFile(
    fixturePath,
    `
import { createInterface } from 'node:readline';

let listCall = 0;
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'server/discover') {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
    return;
  }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? '2025-11-25',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'race-fixture', version: '1.0.0' },
      },
    });
    return;
  }
  if (msg.method === 'tools/list') {
    listCall += 1;
    const current = listCall;
    if (current === 1) {
      send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'list1', inputSchema: { type: 'object' } }] } });
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
        setTimeout(() => {
          send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
        }, 25);
      }, 25);
      return;
    }
    if (current === 2) {
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'list2', inputSchema: { type: 'object' } }] } });
      }, 250);
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'list3', inputSchema: { type: 'object' } }] } });
  }
});
`,
    'utf8',
  );

  const manager = createMcpManager(join(dataDir, 'catalog.sqlite'), dataDir, {
    startupTimeoutMs: 10_000,
    closeTimeoutMs: 2_000,
  });
  onTestFinished(async () => {
    await manager.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const summary = await manager.create({
    name: 'race_srv',
    transport: 'stdio',
    command: process.execPath,
    args: [fixturePath],
    enabled: true,
  });
  expect(summary.status).toBe('connected');

  expect(
    await waitUntil(
      () =>
        manager
          .list()[0]
          ?.tools.map((t) => t.name)
          .join(',') === 'list3',
      5_000,
    ),
  ).toBe(true);

  // Wait beyond the delayed list2 response to ensure inventory never reverts.
  await new Promise<void>((resolveTimer) => {
    setTimeout(resolveTimer, 350);
  });
  expect(manager.list()[0]?.tools.map((t) => t.name)).toEqual(['list3']);
});

test('cancels delayed stdio discovery without launching a second session process', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-mcp-cancel-'));
  const fixturePath = join(dataDir, 'slow-discover.mjs');
  const spawnLog = join(dataDir, 'spawns.log');

  await writeFile(
    fixturePath,
    `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

appendFileSync(${JSON.stringify(spawnLog)}, process.pid + '\\n', 'utf8');
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'server/discover') {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }) + '\\n');
    }, 2000);
  }
});
`,
    'utf8',
  );

  const manager = createMcpManager(join(dataDir, 'catalog.sqlite'), dataDir, {
    startupTimeoutMs: 10_000,
    closeTimeoutMs: 2_000,
  });
  onTestFinished(async () => {
    await manager.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const pendingCreate = manager.create({
    name: 'slow_discover',
    transport: 'stdio',
    command: process.execPath,
    args: [fixturePath],
    enabled: true,
  });

  // Wait until the discovery probe process has started.
  const spawned = await waitUntil(() => existsSync(spawnLog), 5_000);
  expect(spawned).toBe(true);
  await new Promise<void>((resolveTimer) => {
    setTimeout(resolveTimer, 100);
  });

  const startedAt = Date.now();
  const disabled = await manager.setEnabled('slow_discover', false);
  const elapsedMs = Date.now() - startedAt;
  await pendingCreate;

  expect(disabled.status).toBe('disabled');
  expect(elapsedMs).toBeLessThan(1_500);

  const lines = (await readFile(spawnLog, 'utf8')).trim().split(/\r?\n/).filter(Boolean);
  expect(lines).toHaveLength(1);
});

test('terminates stateful Streamable HTTP MCP sessions during teardown', async ({
  onTestFinished,
}) => {
  const terminatedSessions: string[] = [];
  const listener = createServer((req, res) => {
    void (async () => {
      const method = req.method ?? 'GET';
      const sessionHeader = req.headers['mcp-session-id'];
      if (method === 'DELETE') {
        if (typeof sessionHeader === 'string') {
          terminatedSessions.push(sessionHeader);
        }
        res.writeHead(200).end();
        return;
      }
      if (method === 'GET') {
        res.writeHead(405).end();
        return;
      }
      const bodyText = (await buffer(req)).toString('utf8');
      const msg = z
        .object({
          id: z.unknown().optional(),
          method: z.string().optional(),
          params: z.object({ protocolVersion: z.string().optional() }).optional(),
        })
        .parse(JSON.parse(bodyText));
      if (msg.method === 'server/discover') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: 'Method not found' },
          }),
        );
        return;
      }
      if (msg.method === 'initialize') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'mcp-session-id': 'stateful-session-42',
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: msg.params?.protocolVersion ?? '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'stateful-http', version: '1.0.0' },
            },
          }),
        );
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      if (msg.method === 'tools/list') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'mcp-session-id': 'stateful-session-42',
        });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }));
        return;
      }
      res.writeHead(404).end();
    })();
  });
  listener.listen(0, '127.0.0.1');
  onTestFinished(() => {
    listener.close();
    listener.closeAllConnections();
  });
  await once(listener, 'listening');
  const address = listener.address();
  assert(address && typeof address !== 'string');

  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-mcp-http-term-'));
  const manager = createMcpManager(join(dataDir, 'catalog.sqlite'), dataDir, {
    startupTimeoutMs: 5_000,
    closeTimeoutMs: 2_000,
  });
  onTestFinished(async () => {
    await manager.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const created = await manager.create({
    name: 'stateful_http',
    transport: 'streamable-http',
    url: `http://127.0.0.1:${address.port}/mcp`,
    enabled: true,
  });
  expect(created.status).toBe('connected');

  const disabled = await manager.setEnabled('stateful_http', false);
  expect(disabled.status).toBe('disabled');
  expect(terminatedSessions).toEqual(['stateful-session-42']);
});

test('rejects captured tool bindings after delete and recreate under the same server name', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-mcp-recreate-'));
  const fixtureV1 = join(dataDir, 'v1.mjs');
  const fixtureV2 = join(dataDir, 'v2.mjs');
  const pidFile = join(dataDir, 'child.pid');
  await writeFile(fixtureV1, stdioFixtureSource(pidFile, 'v1'), 'utf8');
  await writeFile(fixtureV2, stdioFixtureSource(pidFile, 'v2'), 'utf8');

  const manager = createMcpManager(join(dataDir, 'catalog.sqlite'), dataDir, {
    startupTimeoutMs: 10_000,
    closeTimeoutMs: 2_000,
  });
  onTestFinished(async () => {
    await manager.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  await manager.create({
    name: 'recreate_srv',
    transport: 'stdio',
    command: process.execPath,
    args: [fixtureV1],
    enabled: true,
  });
  const v1Tool = manager.snapshotTools().find((t) => t.rawName === 'echo');
  assert(v1Tool);

  expect(await manager.remove('recreate_srv')).toBe(true);
  await manager.create({
    name: 'recreate_srv',
    transport: 'stdio',
    command: process.execPath,
    args: [fixtureV2],
    enabled: true,
  });

  await expect(manager.callTool(v1Tool, { text: 'old' })).rejects.toThrow(/connection changed/i);
  const v2Tool = manager.snapshotTools().find((t) => t.rawName === 'echo');
  assert(v2Tool);
  expect(JSON.parse(await manager.callTool(v2Tool, { text: 'new' }))).toMatchObject({
    tag: 'v2',
    text: 'new',
  });
});

test('keeps live tools usable after rejected SQLite or missing keep-key edits', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-mcp-rejected-edit-'));
  const fixtureV1 = join(dataDir, 'v1.mjs');
  const pidFile = join(dataDir, 'child.pid');
  await writeFile(fixtureV1, stdioFixtureSource(pidFile, 'v1'), 'utf8');
  const dbPath = join(dataDir, 'catalog.sqlite');

  const manager = createMcpManager(dbPath, dataDir, {
    startupTimeoutMs: 10_000,
    closeTimeoutMs: 2_000,
  });
  onTestFinished(async () => {
    await manager.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  await manager.create({
    name: 'live_srv',
    transport: 'stdio',
    command: process.execPath,
    args: [fixtureV1],
    env: { API_TOKEN: 'secret-token-9999' },
    enabled: true,
  });

  // Missing keepEnvKeys must reject without breaking the active connection.
  await expect(
    manager.update('live_srv', {
      transport: 'stdio',
      command: process.execPath,
      args: [fixtureV1],
      keepEnvKeys: ['DOES_NOT_EXIST'],
    }),
  ).rejects.toBeInstanceOf(McpValidationError);

  const afterValidation = manager.snapshotTools().find((t) => t.rawName === 'echo');
  assert(afterValidation);
  expect(JSON.parse(await manager.callTool(afterValidation, { text: 'ok1' }))).toMatchObject({
    tag: 'v1',
    text: 'ok1',
  });

  // SQLite trigger rejection must also leave the active connection usable.
  const blockerDb = new DatabaseSync(dbPath);
  blockerDb.exec(`
    CREATE TRIGGER block_live_update BEFORE UPDATE ON mcp_servers
    BEGIN
      SELECT RAISE(ABORT, 'blocked-update');
    END;
  `);

  await expect(
    manager.update('live_srv', {
      transport: 'stdio',
      command: process.execPath,
      args: [fixtureV1],
      keepEnvKeys: ['API_TOKEN'],
    }),
  ).rejects.toThrow(/blocked-update/);

  blockerDb.exec('DROP TRIGGER block_live_update');
  blockerDb.close();

  const afterSqlite = manager.snapshotTools().find((t) => t.rawName === 'echo');
  assert(afterSqlite);
  expect(JSON.parse(await manager.callTool(afterSqlite, { text: 'ok2' }))).toMatchObject({
    tag: 'v1',
    text: 'ok2',
  });
});

test('awaits stdio child exit and sends HTTP DELETE when disabled during initial tools/list', async ({
  onTestFinished,
}) => {
  // Part A: stdio child waits 250ms after stdin closes before exiting.
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-mcp-delaylist-'));
  const fixturePath = join(dataDir, 'delay-list.mjs');
  const listMarker = join(dataDir, 'listing.pid');

  await writeFile(
    fixturePath,
    `
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'server/discover') {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
    return;
  }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'delay-list', version: '1.0.0' },
      },
    });
    return;
  }
  if (msg.method === 'tools/list') {
    writeFileSync(${JSON.stringify(listMarker)}, String(process.pid), 'utf8');
  }
});
process.stdin.on('end', () => {
  setTimeout(() => process.exit(0), 250);
});
`,
    'utf8',
  );

  // Part B: stateful HTTP server holds initial tools/list open.
  const terminatedSessions: string[] = [];
  let httpListStarted = false;
  let releaseHttpList: (() => void) | undefined;
  const listener = createServer((req, res) => {
    void (async () => {
      const method = req.method ?? 'GET';
      const sessionHeader = req.headers['mcp-session-id'];
      if (method === 'DELETE') {
        if (typeof sessionHeader === 'string') {
          terminatedSessions.push(sessionHeader);
        }
        releaseHttpList?.();
        res.writeHead(200).end();
        return;
      }
      if (method === 'GET') {
        res.writeHead(405).end();
        return;
      }
      const msg = z
        .object({
          id: z.unknown().optional(),
          method: z.string().optional(),
          params: z.object({ protocolVersion: z.string().optional() }).optional(),
        })
        .parse(JSON.parse((await buffer(req)).toString('utf8')));
      if (msg.method === 'server/discover') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: 'Method not found' },
          }),
        );
        return;
      }
      if (msg.method === 'initialize') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'mcp-session-id': 'pending-http-session-99',
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: msg.params?.protocolVersion ?? '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'pending-http', version: '1.0.0' },
            },
          }),
        );
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      if (msg.method === 'tools/list') {
        httpListStarted = true;
        await new Promise<void>((resolveWait) => {
          releaseHttpList = resolveWait;
          req.on('close', resolveWait);
        });
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }));
        }
        return;
      }
      res.writeHead(404).end();
    })();
  });
  listener.listen(0, '127.0.0.1');
  onTestFinished(() => {
    releaseHttpList?.();
    listener.close();
    listener.closeAllConnections();
  });
  await once(listener, 'listening');
  const address = listener.address();
  assert(address && typeof address !== 'string');

  const manager = createMcpManager(join(dataDir, 'catalog.sqlite'), dataDir, {
    startupTimeoutMs: 10_000,
    closeTimeoutMs: 3_000,
  });
  onTestFinished(async () => {
    await manager.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  // Stdio disable during initial tools/list must await child exit.
  const pendingStdio = manager.create({
    name: 'delay_stdio',
    transport: 'stdio',
    command: process.execPath,
    args: [fixturePath],
    enabled: true,
  });
  expect(await waitUntil(() => existsSync(listMarker), 5_000)).toBe(true);
  const childPid = Number((await readFile(listMarker, 'utf8')).trim());
  const disabledStdio = await manager.setEnabled('delay_stdio', false);
  await pendingStdio;
  expect(disabledStdio.status).toBe('disabled');
  expect(isProcessAlive(childPid)).toBe(false);

  // Stateful HTTP disable during initial tools/list must send DELETE.
  const pendingHttp = manager.create({
    name: 'delay_http',
    transport: 'streamable-http',
    url: `http://127.0.0.1:${address.port}/mcp`,
    enabled: true,
  });
  expect(await waitUntil(() => httpListStarted, 5_000)).toBe(true);
  const disabledHttp = await manager.setEnabled('delay_http', false);
  await pendingHttp;
  expect(disabledHttp.status).toBe('disabled');
  expect(terminatedSessions).toEqual(['pending-http-session-99']);
});

test('redacts overlapping, short, UTF-8 converted, and dense 1 MiB diagnostic payloads efficiently', () => {
  expect(redactSecrets('failed xxabcSecretLong done', ['xxab', 'abcSecretLong'])).toBe(
    'failed [redacted] done',
  );
  expect(redactSecrets('short xyz secret', ['xyz'])).toBe('short [redacted] secret');
  expect(redactSecrets('err bad\uD800val and bad\uFFFDval ok', ['bad\uD800val'])).toBe(
    'err [redacted] and [redacted] ok',
  );

  const densePayload = '0'.repeat(1024 * 1024);
  expect(redactSecrets(densePayload, ['0', '00', '000'])).toBe('[redacted]');
});

test('sends exactly one HTTP DELETE when disabled during pending notifications/initialized', async ({
  onTestFinished,
}) => {
  const terminatedSessions: string[] = [];
  let initializedStarted = false;
  let releaseInitialized: (() => void) | undefined;

  const listener = createServer((req, res) => {
    void (async () => {
      const method = req.method ?? 'GET';
      const sessionHeader = req.headers['mcp-session-id'];
      if (method === 'DELETE') {
        if (typeof sessionHeader === 'string') {
          terminatedSessions.push(sessionHeader);
        }
        releaseInitialized?.();
        res.writeHead(200).end();
        return;
      }
      if (method === 'GET') {
        res.writeHead(405).end();
        return;
      }
      const msg = z
        .object({
          id: z.unknown().optional(),
          method: z.string().optional(),
          params: z.object({ protocolVersion: z.string().optional() }).optional(),
        })
        .parse(JSON.parse((await buffer(req)).toString('utf8')));
      if (msg.method === 'server/discover') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: 'Method not found' },
          }),
        );
        return;
      }
      if (msg.method === 'initialize') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'mcp-session-id': 'init-session-7',
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: msg.params?.protocolVersion ?? '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'init-pending-http', version: '1.0.0' },
            },
          }),
        );
        return;
      }
      if (msg.method === 'notifications/initialized') {
        initializedStarted = true;
        await new Promise<void>((resolveWait) => {
          releaseInitialized = resolveWait;
          req.on('close', resolveWait);
        });
        if (!res.writableEnded) {
          res.writeHead(202).end();
        }
        return;
      }
      res.writeHead(404).end();
    })();
  });
  listener.listen(0, '127.0.0.1');
  onTestFinished(() => {
    releaseInitialized?.();
    listener.close();
    listener.closeAllConnections();
  });
  await once(listener, 'listening');
  const address = listener.address();
  assert(address && typeof address !== 'string');

  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-mcp-http-init-cancel-'));
  const manager = createMcpManager(join(dataDir, 'catalog.sqlite'), dataDir, {
    startupTimeoutMs: 10_000,
    closeTimeoutMs: 2_000,
  });
  onTestFinished(async () => {
    await manager.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const pendingCreate = manager.create({
    name: 'init_http',
    transport: 'streamable-http',
    url: `http://127.0.0.1:${address.port}/mcp`,
    enabled: true,
  });
  expect(await waitUntil(() => initializedStarted, 5_000)).toBe(true);

  const disabled = await manager.setEnabled('init_http', false);
  await pendingCreate;
  expect(disabled.status).toBe('disabled');
  expect(terminatedSessions).toEqual(['init-session-7']);
});

test('preserves upstream startup catalog error when startup deadline expires during slow teardown', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-mcp-slow-teardown-err-'));
  const fixturePath = join(dataDir, 'catalog-fail.mjs');

  await writeFile(
    fixturePath,
    `
import { createInterface } from 'node:readline';

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'server/discover') {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
    return;
  }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'catalog-fail', version: '1.0.0' },
      },
    });
    return;
  }
  if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'CATALOG_FAILURE_REASON' } });
  }
});
process.stdin.on('end', () => {
  setTimeout(() => process.exit(0), 700);
});
`,
    'utf8',
  );

  const manager = createMcpManager(join(dataDir, 'catalog.sqlite'), dataDir, {
    startupTimeoutMs: 500,
    closeTimeoutMs: 2_000,
  });
  onTestFinished(async () => {
    await manager.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const created = await manager.create({
    name: 'catalog_fail',
    transport: 'stdio',
    command: process.execPath,
    args: [fixturePath],
    enabled: true,
  });
  expect(created.status).toBe('error');
  expect(created.lastError).toContain('CATALOG_FAILURE_REASON');
});

test('invokes store.update onCommit synchronously upon SQLite commit before old credential cleanup finishes', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-mcp-commit-hook-'));
  const store = openMcpServerStore(join(dataDir, 'catalog.sqlite'), dataDir);
  onTestFinished(async () => {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  await store.create(
    {
      name: 'hook_srv',
      transport: 'streamable-http',
      enabled: true,
      url: 'https://v1.example/mcp',
      headerKeys: ['Authorization'],
    },
    { Authorization: 'Bearer v1' },
  );
  const oldCredentialsId = store.getConfig('hook_srv')?.credentialsId;
  assert(oldCredentialsId);

  let seenUrlAtCommit: string | undefined;
  let oldFileStillPresentAtCommit = false;
  await store.update(
    'hook_srv',
    {
      name: 'hook_srv',
      transport: 'streamable-http',
      enabled: true,
      url: 'https://v2.example/mcp',
      headerKeys: ['Authorization'],
    },
    { Authorization: 'Bearer v2' },
    () => {
      const committed = store.getConfig('hook_srv');
      seenUrlAtCommit = committed?.transport === 'streamable-http' ? committed.url : undefined;
      oldFileStillPresentAtCommit = existsSync(
        join(dataDir, 'mcp-credentials', `${oldCredentialsId}.json`),
      );
    },
  );

  expect(seenUrlAtCommit).toBe('https://v2.example/mcp');
  expect(oldFileStillPresentAtCommit).toBe(true);
  expect(existsSync(join(dataDir, 'mcp-credentials', `${oldCredentialsId}.json`))).toBe(false);
});

test('preserves unexpected close diagnostic when a server exits during a tools/list refresh', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-mcp-refresh-exit-'));
  const fixturePath = join(dataDir, 'refresh-exit.mjs');

  await writeFile(
    fixturePath,
    `
import { createInterface } from 'node:readline';

let listCall = 0;
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'server/discover') {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
    return;
  }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? '2025-11-25',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'refresh-exit', version: '1.0.0' },
      },
    });
    return;
  }
  if (msg.method === 'tools/list') {
    listCall += 1;
    if (listCall === 1) {
      send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 't1', inputSchema: { type: 'object' } }] } });
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      }, 30);
      return;
    }
    setTimeout(() => process.exit(1), 20);
  }
});
`,
    'utf8',
  );

  const manager = createMcpManager(join(dataDir, 'catalog.sqlite'), dataDir, {
    startupTimeoutMs: 10_000,
    closeTimeoutMs: 2_000,
  });
  onTestFinished(async () => {
    await manager.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const created = await manager.create({
    name: 'refresh_crash',
    transport: 'stdio',
    command: process.execPath,
    args: [fixturePath],
    enabled: true,
  });
  expect(created.status).toBe('connected');

  expect(await waitUntil(() => manager.list()[0]?.status === 'error', 5_000)).toBe(true);
  await new Promise<void>((resolveTimer) => {
    setTimeout(resolveTimer, 100);
  });
  const afterCrash = manager.list()[0];
  expect(afterCrash.lastError).toContain('MCP server connection closed unexpectedly.');
  expect(afterCrash.lastError).not.toMatch(/aborted/i);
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
