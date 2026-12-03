import {
  type ConversationUsage,
  type SessionSummary,
  createSessionSchema,
} from '@workspace/protocol/host';
import { type Plugin, createRuntime } from '@workspace/runtime';
import { expect, test, vi } from 'vitest';
import type { HostRequest } from '../src/transport/host-http.js';
import { createConnectedAgentPresets } from '../src/features/agent-presets/data/connected.js';
import { createConnectedConversation } from '../src/features/conversation/data/connected.js';
import { createConversationViews } from '../src/features/conversation/view-registry.js';
import { createConnectedModelProviders } from '../src/features/model-providers/data/connected.js';
import { createConnectedTrajectory } from '../src/features/trajectory/data/connected.js';
import { createTrajectoryPlugin } from '../src/features/trajectory/plugin.js';
import { createConnectedWorkspaces } from '../src/features/workspaces/data/connected.js';
import { createHostTransport } from '../src/transport/plugin.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

test('a provider refresh cannot restore a disconnected model', async () => {
  const stale = deferred<unknown>();
  const model = { id: 'a/model', name: 'Model', providerName: 'A', efforts: [] };

  const request: HostRequest = (_path, _body, method) =>
    method === 'DELETE' ? Promise.resolve({ providers: [], defaultModel: null }) : stale.promise;

  const providers = createConnectedModelProviders(request, {
    models: [model],
    defaultModel: model.id,
  });
  const refresh = providers.refresh();

  await providers.disconnectProvider('a');
  stale.resolve({
    providers: [
      { id: 'a', name: 'A', kind: 'openai-compatible', status: 'connected', models: [model] },
    ],
    defaultModel: model.id,
  });
  await refresh;

  expect(providers.getSnapshot()).toEqual({
    models: [],
    defaultModel: null,
    settings: { providers: [], defaultModel: null },
  });
});

test('an earlier response stays with the Trajectory page chain that requested it', async () => {
  const older = deferred<Response>();
  const refreshed = deferred<Response>();

  const page = (turn: number, before: number | null) =>
    Response.json({
      before,
      requests: [
        {
          turn,
          precedingModelRequests: 0,
          request: { id: `request-${turn}`, status: 'completed', records: [] },
        },
      ],
    });

  let latest = Promise.resolve(page(51, 51));
  const fetchOlderPage = vi.fn(() => older.promise);

  const fetchHost: typeof fetch = (input) => {
    const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
    if (url.pathname !== '/api/conversations/session/trajectory') {
      return Promise.resolve(new Response(null, { status: 404 }));
    }
    const cursor = url.searchParams.get('before');
    if (cursor === '51') {
      return fetchOlderPage();
    }
    return cursor === null ? latest : Promise.resolve(new Response(null, { status: 400 }));
  };

  const trajectory = createConnectedTrajectory(new AbortController().signal, fetchHost);
  const initial = trajectory.observe('session', '');
  try {
    await vi.waitFor(() => expect(trajectory.getSnapshot('session')?.before).toBe(51));
  } finally {
    initial();
  }
  latest = refreshed.promise;
  const stop = trajectory.observe('session', '');
  try {
    trajectory.loadEarlier('session');
    await vi.waitFor(() => expect(fetchOlderPage).toHaveBeenCalled());
    expect(trajectory.getSnapshot('session')?.loadingEarlier).toBe(true);
    refreshed.resolve(page(101, 101));
    await vi.waitFor(() => expect(trajectory.getSnapshot('session')?.before).toBe(101));
    older.resolve(page(1, null));
    await vi.waitFor(() => expect(trajectory.getSnapshot('session')?.loadingEarlier).toBe(false));
    expect(trajectory.getSnapshot('session')?.before).toBe(101);
    expect(trajectory.getSnapshot('session')?.requests.map(({ turn }) => turn)).toEqual([101]);
  } finally {
    stop();
  }
});

test('changing one conversation model preserves another conversation’s pending usage', async () => {
  const updated = { model: 'provider/new', effort: 'default' } as const;
  const change = deferred<unknown>();
  const response = deferred<Response>();

  const request: HostRequest = () => change.promise;

  const makeSession = (id: string): SessionSummary => ({
    id,
    title: null,
    workspaceId: 'workspace',
    agentPresetId: 'preset',
    agentPresetName: 'Preset',
    agentPresetVersion: 1,
    agentPresetCapabilities: [],
    runSettings: { model: 'provider/old', effort: 'default' },
    accessMode: 'read-only',
  });

  const usage: ConversationUsage = {
    turns: 1,
    steps: 1,
    modelMs: null,
    toolMs: null,
    averageFirstOutputMs: null,
    outputTokensPerSecond: null,
    tokens: 12,
    input: 10,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
  };
  const client = createConnectedConversation({
    signal: new AbortController().signal,
    request,
    fetchHost: () => response.promise,
    sessions: [makeSession('first'), makeSession('second')],
    workspaces: createConnectedWorkspaces(request, []),
    agentPresets: createConnectedAgentPresets(request, {
      presets: [],
      capabilities: [],
      defaultPresetId: null,
    }),
    modelProviders: createConnectedModelProviders(request, { models: [], defaultModel: null }),
  });

  const changing = client.setRunSettings?.('first', updated);
  const stop = client.observeUsage?.('second');
  try {
    change.resolve(updated);
    await changing;
    const first = client.getSnapshot().sessions.find(({ id }) => id === 'first');
    expect(first?.runSettings).toEqual(updated);
    response.resolve(Response.json(usage));
    await vi.waitFor(() => {
      const second = client.getSnapshot().sessions.find(({ id }) => id === 'second');
      expect(second?.usage?.tokens).toBe(12);
    });
  } finally {
    stop?.();
  }
});

test('connected trajectory plugin consumes hostTransport and aborts on runtime dispose', async () => {
  const fetchHost = vi.fn<typeof fetch>(() =>
    Promise.resolve(Response.json({ before: null, requests: [] })),
  );
  const viewsPlugin: Plugin = {
    id: 'test-views',
    provides: ['conversationViews'],
    setup(context) {
      context.provide('conversationViews', createConversationViews());
    },
  };
  const runtime = await createRuntime([
    viewsPlugin,
    createHostTransport({ fetchHost, prefix: '/api/desktop/connections/remote-1' }),
    createTrajectoryPlugin(true),
  ]);
  const transport = runtime.get('hostTransport');
  expect(transport.prefix).toBe('/api/desktop/connections/remote-1');
  expect(transport.signal.aborted).toBe(false);

  const trajectory = runtime.get('trajectoryClient');
  const stop = trajectory.observe('session', '');
  try {
    await vi.waitFor(() => expect(trajectory.getSnapshot('session')?.requests).toEqual([]));
    expect(fetchHost).toHaveBeenCalledTimes(1);
  } finally {
    stop();
  }

  await runtime.dispose();
  expect(transport.signal.aborted).toBe(true);
});

test('keeps savingDraft active until the first Flue submission finishes and clears it on failure', async ({
  onTestFinished,
}) => {
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });

  const firstSend = deferred<Response>();

  const request: HostRequest = (_path, body) => {
    const input = createSessionSchema.parse(body);
    return Promise.resolve({
      id: input.id ?? 'missing-id',
      title: null,
      workspaceId: input.workspaceId,
      agentPresetId: input.agentPresetId ?? 'preset',
      agentPresetName: 'Standard',
      agentPresetVersion: input.agentPresetVersion ?? 1,
      agentPresetCapabilities: [],
      runSettings: { model: 'provider/model', effort: 'default' },
      accessMode: 'read-only',
    } satisfies SessionSummary);
  };

  const fetchHost = vi.fn<typeof fetch>(() => firstSend.promise);
  const client = createConnectedConversation({
    signal: new AbortController().signal,
    request,
    fetchHost,
    sessions: [],
    workspaces: createConnectedWorkspaces(request, [
      { id: 'workspace', name: 'Workspace', path: '/workspace' },
    ]),
    agentPresets: createConnectedAgentPresets(request, {
      presets: [
        {
          id: 'preset',
          name: 'Standard',
          description: '',
          instructions: 'Help.',
          capabilities: [],
          version: 1,
        },
      ],
      capabilities: [],
      defaultPresetId: 'preset',
    }),
    modelProviders: createConnectedModelProviders(request, {
      models: [{ id: 'provider/model', name: 'Model', providerName: 'Provider', efforts: [] }],
      defaultModel: 'provider/model',
    }),
  });

  const draftId = await client.createSession('workspace');
  client.setDraft(draftId, 'Hello Beluga');

  const sending = client.send(draftId, { mode: 'Standard mode', attachments: [] });
  await vi.waitFor(() => expect(fetchHost).toHaveBeenCalledTimes(1));

  // After POST /api/conversations succeeds, savingDraft remains true until Flue accepts or fails.
  const midFlight = client.getSnapshot().sessions.find(({ id }) => id === draftId);
  expect(midFlight?.isDraft).toBe(false);
  expect(midFlight?.savingDraft).toBe(true);

  firstSend.resolve(new Response(JSON.stringify({ error: 'Unavailable' }), { status: 503 }));
  await expect(sending).rejects.toThrow();

  const afterFailure = client.getSnapshot().sessions.find(({ id }) => id === draftId);
  expect(afterFailure?.isDraft).toBe(false);
  expect(afterFailure?.savingDraft).toBe(false);
  expect(afterFailure?.draft).toBe('Hello Beluga');
});

test('clears savingDraft when an accepted retry finishes before the initial first send', async ({
  onTestFinished,
}) => {
  const controller = new AbortController();
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
  onTestFinished(() => {
    controller.abort();
    vi.unstubAllGlobals();
  });

  const firstSend = deferred<Response>();
  const retrySend = deferred<Response>();
  const idempotencyKeys: unknown[] = [];

  const request: HostRequest = (_path, body) => {
    const input = createSessionSchema.parse(body);
    return Promise.resolve({
      id: input.id ?? 'missing-id',
      title: null,
      workspaceId: input.workspaceId,
      agentPresetId: input.agentPresetId ?? 'preset',
      agentPresetName: 'Standard',
      agentPresetVersion: input.agentPresetVersion ?? 1,
      agentPresetCapabilities: [],
      runSettings: { model: 'provider/model', effort: 'default' },
      accessMode: 'read-only',
    } satisfies SessionSummary);
  };

  const fetchHost = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
    if (init?.method === 'POST') {
      const parsed: unknown = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
      if (typeof parsed === 'object' && parsed !== null && 'idempotencyKey' in parsed) {
        idempotencyKeys.push(parsed.idempotencyKey);
      }
      return idempotencyKeys.length === 1 ? firstSend.promise : retrySend.promise;
    }
    if (url.searchParams.get('view') === 'updates') {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost,
    sessions: [],
    workspaces: createConnectedWorkspaces(request, [
      { id: 'workspace', name: 'Workspace', path: '/workspace' },
    ]),
    agentPresets: createConnectedAgentPresets(request, {
      presets: [
        {
          id: 'preset',
          name: 'Standard',
          description: '',
          instructions: 'Help.',
          capabilities: [],
          version: 1,
        },
      ],
      capabilities: [],
      defaultPresetId: 'preset',
    }),
    modelProviders: createConnectedModelProviders(request, {
      models: [{ id: 'provider/model', name: 'Model', providerName: 'Provider', efforts: [] }],
      defaultModel: 'provider/model',
    }),
  });

  const draftId = await client.createSession('workspace');
  client.setDraft(draftId, 'Hello Beluga');

  const first = client.send(draftId, { mode: 'Standard mode', attachments: [] });
  await vi.waitFor(() => expect(idempotencyKeys).toHaveLength(1));
  expect(client.getSnapshot().sessions.find(({ id }) => id === draftId)?.savingDraft).toBe(true);

  const retry = client.send(draftId, { mode: 'Standard mode', attachments: [] });
  await vi.waitFor(() => expect(idempotencyKeys).toHaveLength(2));
  expect(idempotencyKeys[1]).toBe(idempotencyKeys[0]);

  retrySend.resolve(
    Response.json(
      {
        submissionId: 'sub-1',
        streamUrl: `http://localhost/api/conversations/${draftId}`,
        offset: '-1',
      },
      { status: 202 },
    ),
  );

  await vi.waitFor(() => {
    const accepted = client.getSnapshot().sessions.find(({ id }) => id === draftId);
    expect(accepted?.savingDraft).toBe(false);
    expect(accepted?.draft).toBe('');
  });

  firstSend.resolve(new Response(JSON.stringify({ error: 'Timeout' }), { status: 504 }));
  await expect(first).rejects.toThrow();
  expect(client.getSnapshot().sessions.find(({ id }) => id === draftId)?.savingDraft).toBe(false);

  controller.abort();
  await retry.catch(() => undefined);
});
