import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ToolResultMessage } from '@earendil-works/pi-ai';
import { createFlueClient } from '@flue/sdk';
import {
  AUTH_PATH,
  type AccessMode,
  type ModelOption,
  agentPresetSchema,
  sessionSummarySchema,
  trajectoryPageSchema,
  workspaceSchema,
} from '@workspace/protocol/host';
import { type Plugin, type Runtime, createRuntime } from '@workspace/runtime';
import { Hono } from 'hono';
import { setCookie } from 'hono/cookie';
import { parse } from 'hono/utils/cookie';
import { type TestContext, expect } from 'vitest';
import type { AgentCapabilityPlugin } from '../../src/agent-capabilities/host.js';
import { fileReadCapability } from '../../src/agent-capabilities/file/read/host.js';
import { fileSearchCapability } from '../../src/agent-capabilities/file/search/host.js';
import { fileWriteCapability } from '../../src/agent-capabilities/file/write/host.js';
import { shellExecCapability } from '../../src/agent-capabilities/shell/host.js';
import { agentInstructionsCapability } from '../../src/agent-instructions/host.js';
import { createAgentPresetsHost } from '../../src/agent-presets/host.js';
import { agentSkillsCapability } from '../../src/agent-skills/host.js';
import { acceptsSiteRequest } from '../../src/auth/services.js';
import { createHarnessHost } from '../../src/harness/host.js';
import { authenticatedHttpHost, httpHost } from '../../src/http/host.js';
import { createModelProvidersHost } from '../../src/model-providers/host.js';
import { createTrajectoryHost } from '../../src/trajectory/host.js';
import { workspaceFileAccessPolicy } from '../../src/workspace/file-mutations/host.js';
import { createWorkspaceHost } from '../../src/workspace/host.js';
import { type ModelRequest, fixtureProvider } from './model-provider.js';

export const origin = 'https://beluga.example';
const accessCode = 'fixture-only-access-code';
const fixtureCookie = 'beluga_session';

// Avoid scrypt and auth.sqlite per harness test; real access-code auth is covered in auth.test.ts.
function createFixtureAuth(sessions: Set<string>): Plugin {
  return {
    id: 'auth-fixture',
    provides: ['auth'],
    setup(context) {
      const authenticate = (request: Request) => {
        if (!acceptsSiteRequest(request, origin)) {
          return false;
        }
        const id = parse(request.headers.get('cookie') ?? '', fixtureCookie)[fixtureCookie];
        return Boolean(id && sessions.has(id));
      };

      const app = new Hono().basePath(AUTH_PATH);
      app.post('/login', async (c) => {
        if (c.req.header('origin') !== origin) {
          return c.json({ error: 'Forbidden' }, 403);
        }
        const body: unknown = await c.req.json().catch(() => undefined);
        const code =
          typeof body === 'object' && body !== null && 'code' in body ? body.code : undefined;
        if (code !== accessCode) {
          return c.json({ error: 'Unauthorized' }, 401);
        }
        const id = crypto.randomUUID();
        sessions.add(id);
        setCookie(c, fixtureCookie, id, {
          httpOnly: true,
          secure: true,
          sameSite: 'Strict',
          path: '/',
        });
        return c.body(null, 204);
      });

      context.provide('auth', { authenticate, http: { fetch: app.fetch } });
    },
  };
}

export async function setupHarness(
  { onTestFailed, onTestFinished, signal }: TestContext,
  initial = [fileReadCapability],
  beforeToolCall?: Parameters<typeof fixtureProvider>[1],
  makeProvider = fixtureProvider,
  extraPlugins: readonly Plugin[] = [],
) {
  const timings: string[] = [];
  const setupStarted = performance.now();

  const elapsed = (start: number) => Math.round(performance.now() - start);

  onTestFailed(() => {
    console.error('Host fixture timings (ms):', timings.join(', '));
  });

  const temp = await mkdtemp(join(tmpdir(), 'beluga-read-'));
  let runtime: Runtime | undefined;
  onTestFinished(async () => {
    const teardownStarted = performance.now();
    try {
      await runtime?.dispose();
    } finally {
      await rm(temp, { recursive: true, force: true });
      timings.push(`cleanup ${elapsed(teardownStarted)}`);
    }
  });
  const root = await realpath(temp);
  const project = join(root, 'project');
  const other = join(root, 'other');
  const observed: ModelRequest[] = [];

  await mkdir(join(project, 'docs'), { recursive: true });
  await mkdir(other);
  await writeFile(join(project, 'README.md'), 'project README\nsecond line\nthird line\n');
  await writeFile(join(project, 'docs', 'notes.txt'), 'other in-project file');

  const outside = join(other, 'README.md');
  await writeFile(outside, 'outside marker');

  const databasePath = join(root, 'chat.sqlite');
  // Persist WAL mode in test SQLite headers to avoid NTFS rollback-journal churn on Windows CI.
  for (const file of [databasePath, `${databasePath}.catalog`, `${databasePath}.trajectory`]) {
    using db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode = WAL;');
  }
  const sessions = new Set<string>();
  const models: ModelOption[] = [
    { id: 'test-read/fixture', name: 'Fixture', providerName: 'Fixture', efforts: ['low', 'high'] },
    { id: 'test-read/alternate', name: 'Alternate', providerName: 'Fixture', efforts: ['low'] },
  ];

  const boot = (capabilities: AgentCapabilityPlugin[] = [fileReadCapability]) => {
    const registered = [
      ...capabilities,
      agentInstructionsCapability(root),
      agentSkillsCapability(root, join(root, 'home')),
    ];
    return createRuntime([
      httpHost,
      authenticatedHttpHost,
      createTrajectoryHost(`${databasePath}.trajectory`),
      createModelProvidersHost((register) => {
        const provider = makeProvider(observed, beforeToolCall);
        register(provider);
        return {
          contextWindow: (_, id) =>
            provider.getModels().find((model) => model.id === id)?.contextWindow,
          list: () =>
            Promise.resolve([
              {
                id: 'test-read',
                name: 'Fixture',
                kind: 'openai-compatible',
                status: 'connected',
                models,
              },
            ]),
          connect: () => Promise.reject(new Error('Unexpected fixture provider connection')),
          setCodexConnected: () => Promise.reject(new Error('Unexpected fixture Codex connection')),
          disconnect: () => Promise.reject(new Error('Unexpected fixture provider disconnection')),
          close() {},
        };
      }),
      createAgentPresetsHost(registered.map(({ service }) => service)),
      createHarnessHost({ origin, databasePath }),
      ...registered.map(({ plugin }) => plugin),
      ...extraPlugins,
      workspaceFileAccessPolicy,
      createWorkspaceHost(`${databasePath}.catalog`),
      createFixtureAuth(sessions),
    ]);
  };

  let cookie = '';

  async function fetch(input: RequestInfo | URL, init?: RequestInit) {
    const runtime = getRuntime();
    const request = new Request(input, init);
    request.headers.set('origin', origin);
    if (cookie) {
      request.headers.set('cookie', cookie);
    }
    return runtime.get('http').fetch(request);
  }

  const post = (path: string, data: unknown) =>
    fetch(origin + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });

  async function login() {
    const response = await post('/api/auth/login', { code: accessCode });
    expect(response.status).toBe(204);
    const header = response.headers.get('set-cookie');
    assert(header);
    cookie = header.split(';')[0];
  }

  async function createPreset(capabilities: string[] = []) {
    const response = await post('/api/agent-presets', {
      name: 'Test assistant',
      description: '',
      instructions: 'Help with the test request using the available tools.',
      capabilities,
    });
    expect(response.status).toBe(201);
    return agentPresetSchema.parse(await response.json());
  }

  async function create(workspaceId: string, agentPresetId?: string, accessMode?: AccessMode) {
    const response = await post('/api/conversations', {
      workspaceId,
      agentPresetId,
      accessMode,
    });
    expect(response.status).toBe(201);
    return sessionSummarySchema.parse(await response.json());
  }

  const sdk = (id: string) => createFlueClient({ url: `${origin}/api/conversations/${id}`, fetch });

  async function turn(
    id: string,
    path: string,
    initialData?: { sessionId: string },
    lineRange?: { offset?: number; limit?: number },
  ) {
    const client = sdk(id);
    const before = observed.length;
    const admissionStarted = performance.now();
    const receipt = await client
      .send({
        message: { kind: 'user', body: JSON.stringify({ path, ...lineRange }) },
        initialData,
        idempotencyKey: crypto.randomUUID(),
        signal,
      })
      .finally(() => timings.push(`admit ${elapsed(admissionStarted)}`));
    const settlementStarted = performance.now();
    await client
      .wait(receipt, { signal })
      .finally(() => timings.push(`settle ${elapsed(settlementStarted)}`));
    return observed.slice(before);
  }

  function getRuntime() {
    assert(runtime, 'Fixture Host is not running');
    return runtime;
  }

  async function restart(capabilities = initial) {
    const restartStarted = performance.now();
    await runtime?.dispose();
    runtime = await boot(capabilities);
    timings.push(`start Host ${elapsed(restartStarted)}`);
  }

  async function registerWorkspace(path: string) {
    const response = await post('/api/workspaces', { path });
    expect(response.status).toBe(201);
    return workspaceSchema.parse(await response.json());
  }

  async function prepareWorkspace() {
    await login();
    const response = await fetch(origin + '/api/providers/default-model', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test-read/fixture' }),
    });
    expect(response.status).toBe(200);
    return registerWorkspace(project);
  }

  await restart();
  timings.push(`setup total ${elapsed(setupStarted)}`);
  return {
    project,
    other,
    outside,
    observed,
    databasePath,
    models,
    boot,
    restart,
    getRuntime,
    fetch,
    post,
    login,
    createPreset,
    create,
    sdk,
    turn,
    registerWorkspace,
    prepareWorkspace,
  };
}

export const resultText = (result: ToolResultMessage) =>
  result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');

export function linkDirectory(target: string, path: string) {
  return symlink(target, path, process.platform === 'win32' ? 'junction' : 'dir');
}

export function readToolResult(calls: ModelRequest[]) {
  expect(calls[0].toolNames.toSorted()).toEqual(['read', 'task']);
  const result = calls.at(-1)?.result;
  assert(result);
  return result;
}

export const allCapabilities = [
  fileReadCapability,
  fileSearchCapability,
  fileWriteCapability,
  shellExecCapability,
];

export async function readTrajectory(response: Promise<Response>) {
  const page = trajectoryPageSchema.parse(await (await response).json());
  return page.requests.map(({ request }) => request);
}
