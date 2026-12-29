import { environmentManager } from '@tanstack/query-core';
import {
  type ConversationUsage,
  type SessionSummary,
  accessModeInputSchema,
  createSessionSchema,
  updateSessionSchema,
} from '@workspace/protocol/host';
import { type Plugin, createRuntime } from '@workspace/runtime';
import { expect, test, vi } from 'vitest';
import { createConnectedAgentPresets } from '../src/features/agent-presets/data/connected.js';
import { createConversationActivity } from '../src/features/conversation/data/activity.js';
import { createConnectedConversation } from '../src/features/conversation/data/connected.js';
import { createConversationViews } from '../src/features/conversation/view-registry.js';
import { createConnectedModelProviders } from '../src/features/model-providers/data/connected.js';
import { createConnectedTrajectory } from '../src/features/trajectory/data/connected.js';
import { createTrajectoryPlugin } from '../src/features/trajectory/plugin.js';
import { createConnectedWorkspaces } from '../src/features/workspaces/data/connected.js';
import { type HostRequest, HostRequestError } from '../src/transport/host-http.js';
import { createHostQueryClient, createHostTransport } from '../src/transport/plugin.js';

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

test('enforces single-flight during draft first send and reuses idempotency key on retry after failure', async ({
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

  // Overlapping concurrent send on the same draft is ignored by single-flight.
  await client.send(draftId, { mode: 'Standard mode', attachments: [] });
  expect(idempotencyKeys).toHaveLength(1);

  // After the first send fails with 504, savingDraft unlocks and retrying reuses the same key.
  firstSend.resolve(new Response(JSON.stringify({ error: 'Timeout' }), { status: 504 }));
  await expect(first).rejects.toThrow();
  expect(client.getSnapshot().sessions.find(({ id }) => id === draftId)?.savingDraft).toBe(false);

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

  controller.abort();
  await retry.catch(() => undefined);
});

test('attachment send reserves idempotency key and locks draft config before async file reads', async ({
  onTestFinished,
}) => {
  const controller = new AbortController();
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
  onTestFinished(() => {
    controller.abort();
    vi.unstubAllGlobals();
  });
  const idempotencyKeys: unknown[] = [];
  const createdWorkspaces: string[] = [];
  const secondRead = deferred<ArrayBuffer>();
  const firstRead = deferred<ArrayBuffer>();
  let readCount = 0;

  const request: HostRequest = (_path, body) => {
    const input = createSessionSchema.parse(body);
    createdWorkspaces.push(input.workspaceId);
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
      return Promise.resolve(
        Response.json(
          {
            submissionId: 'sub-att-1',
            streamUrl: `http://localhost/api/conversations/${url.pathname.split('/').at(-1)}`,
            offset: '-1',
          },
          { status: 202 },
        ),
      );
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
      { id: 'ws-a', name: 'Workspace A', path: '/a' },
      { id: 'ws-b', name: 'Workspace B', path: '/b' },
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

  const draftId = await client.createSession('ws-a');
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const slowFile = new File([pngBytes], 'shot.png', { type: 'image/png' });
  vi.spyOn(slowFile, 'arrayBuffer').mockImplementation(() => {
    readCount += 1;
    return readCount === 1 ? firstRead.promise : secondRead.promise;
  });

  expect(client.addDraftAttachments?.(draftId, [slowFile])).toBeUndefined();

  const first = client.send(draftId, { mode: 'Standard mode', attachments: [] });

  // Draft configuration must be locked synchronously before file reading completes.
  expect(client.getSnapshot().sessions.find(({ id }) => id === draftId)?.savingDraft).toBe(true);
  client.setDraftConfiguration?.(draftId, 'ws-b', 'preset');
  expect(client.getSnapshot().sessions.find(({ id }) => id === draftId)?.workspaceId).toBe('ws-a');

  // Overlapping send while the first file read is still pending is ignored by single-flight.
  const overlapping = client.send(draftId, { mode: 'Standard mode', attachments: [] });
  await overlapping;
  expect(readCount).toBe(1);

  firstRead.resolve(pngBytes.buffer);
  await vi.waitFor(() => expect(idempotencyKeys).toHaveLength(1));
  expect(createdWorkspaces).toEqual(['ws-a']);

  controller.abort();
  await Promise.allSettled([first]);
});

test('surfaces Host attachment validation errors from FlueApiError and rejects oversized payloads before saving', async ({
  onTestFinished,
}) => {
  const controller = new AbortController();
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
  onTestFinished(() => {
    controller.abort();
    vi.unstubAllGlobals();
  });
  const createSessionCalls: unknown[] = [];

  const request: HostRequest = (_path, body) => {
    const input = createSessionSchema.parse(body);
    createSessionCalls.push(input);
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

  const fetchHost = vi.fn<typeof fetch>((_input, init) => {
    if (init?.method === 'POST') {
      return Promise.resolve(
        Response.json(
          { error: 'Attachment contents do not match the declared "image/png" file format.' },
          { status: 400 },
        ),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost,
    sessions: [],
    workspaces: createConnectedWorkspaces(request, [{ id: 'ws', name: 'WS', path: '/ws' }]),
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

  const draftId = await client.createSession('ws');
  const spoofedPng = new File([new TextEncoder().encode('<svg/>')], 'scan.png', {
    type: 'image/png',
  });
  expect(client.addDraftAttachments?.(draftId, [spoofedPng])).toBeUndefined();

  await expect(client.send(draftId, { mode: 'Standard mode', attachments: [] })).rejects.toThrow(
    'Attachment contents do not match the declared "image/png" file format.',
  );
  expect(createSessionCalls).toHaveLength(1);

  // Oversized text + attachments is rejected before creating a new saved session.
  const hugeDraftId = await client.createSession('ws');
  const tenMiB = new Uint8Array(10 * 1024 * 1024);
  expect(
    client.addDraftAttachments?.(hugeDraftId, [
      new File([tenMiB], 'a.png', { type: 'image/png' }),
      new File([tenMiB], 'b.png', { type: 'image/png' }),
    ]),
  ).toBeUndefined();
  client.setDraft(hugeDraftId, 'x'.repeat(6 * 1024 * 1024));
  await expect(
    client.send(hugeDraftId, { mode: 'Standard mode', attachments: [] }),
  ).rejects.toThrow(/32 MiB/i);
  expect(createSessionCalls).toHaveLength(1);

  // Local file-read failure releases the first-send configuration lock cleanly.
  const unreadableDraftId = await client.createSession('ws');
  const unreadableFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'broken.png', {
    type: 'image/png',
  });
  vi.spyOn(unreadableFile, 'arrayBuffer').mockRejectedValue(new Error('Disk read error'));
  expect(client.addDraftAttachments?.(unreadableDraftId, [unreadableFile])).toBeUndefined();
  await expect(
    client.send(unreadableDraftId, { mode: 'Standard mode', attachments: [] }),
  ).rejects.toThrow('Disk read error');
  expect(
    client.getSnapshot().sessions.find(({ id }) => id === unreadableDraftId)?.savingDraft,
  ).toBe(false);
});

test('preserves uncertain delivery key when a different draft fails locally and keeps newer first-send lock on stale read failure', async ({
  onTestFinished,
}) => {
  const controller = new AbortController();
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
  onTestFinished(() => {
    controller.abort();
    vi.unstubAllGlobals();
  });

  const idempotencyKeys: unknown[] = [];
  const secondSubmission = deferred<Response>();
  let postCount = 0;

  const request: HostRequest = (path, body) => {
    if (path.endsWith('/run-settings')) {
      return Promise.resolve(body);
    }
    const input = createSessionSchema.parse(body);
    return Promise.resolve({
      id: input.id ?? 'missing-id',
      title: null,
      workspaceId: input.workspaceId,
      agentPresetId: input.agentPresetId ?? 'preset',
      agentPresetName: 'Standard',
      agentPresetVersion: input.agentPresetVersion ?? 1,
      agentPresetCapabilities: [],
      runSettings: input.runSettings ?? { model: 'provider/model', effort: 'low' },
      accessMode: 'read-only',
    } satisfies SessionSummary);
  };

  const fetchHost = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
    if (init?.method === 'POST') {
      postCount += 1;
      const parsed: unknown = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
      if (typeof parsed === 'object' && parsed !== null && 'idempotencyKey' in parsed) {
        idempotencyKeys.push(parsed.idempotencyKey);
      }
      if (postCount === 1) {
        return Promise.reject(new TypeError('Network dropped after admission'));
      }
      if (postCount === 2) {
        return Promise.resolve(
          Response.json(
            {
              submissionId: 'sub-recovered',
              streamUrl: `http://localhost/api/conversations/${url.pathname.split('/').at(-1)}`,
              offset: '-1',
            },
            { status: 202 },
          ),
        );
      }
      return secondSubmission.promise;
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
    sessions: [
      {
        id: 'existing-session',
        title: 'Existing',
        workspaceId: 'ws',
        agentPresetId: 'preset',
        agentPresetName: 'Standard',
        agentPresetVersion: 1,
        agentPresetCapabilities: [],
        runSettings: { model: 'provider/model', effort: 'low' },
        accessMode: 'read-only',
      },
    ],
    workspaces: createConnectedWorkspaces(request, [{ id: 'ws', name: 'WS', path: '/ws' }]),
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
      models: [
        {
          id: 'provider/model',
          name: 'Model',
          providerName: 'Provider',
          efforts: ['low', 'high'],
        },
      ],
      defaultModel: 'provider/model',
    }),
  });

  // 1. Uncertain transport failure leaves recovery key intact even after a different draft fails locally.
  client.setDraft('existing-session', 'Run check');
  await expect(
    client.send('existing-session', { mode: 'Standard mode', attachments: [] }),
  ).rejects.toThrow(/Network dropped/i);
  expect(idempotencyKeys).toHaveLength(1);

  const badPdf = new File([new TextEncoder().encode('%PDF-1.4\n%%EOF')], 'broken.pdf', {
    type: 'application/pdf',
  });
  vi.spyOn(badPdf, 'arrayBuffer').mockRejectedValue(new Error('Unreadable PDF'));
  expect(client.addDraftAttachments?.('existing-session', [badPdf])).toBeUndefined();
  await expect(
    client.send('existing-session', { mode: 'Standard mode', attachments: [] }),
  ).rejects.toThrow('Unreadable PDF');

  const attachedId = client
    .getSnapshot()
    .sessions.find(({ id }) => id === 'existing-session')
    ?.draftAttachments?.at(0)?.id;
  if (attachedId) {
    client.removeDraftAttachment?.('existing-session', attachedId);
  }
  const recovered = client.send('existing-session', { mode: 'Standard mode', attachments: [] });
  await vi.waitFor(() => expect(idempotencyKeys).toHaveLength(2));
  expect(idempotencyKeys[1]).toBe(idempotencyKeys[0]);

  // 2. Single-flight blocks overlapping sends during a delayed read and unlocks cleanly when the read fails.
  const draftId = await client.createSession('ws');
  await client.setRunSettings?.(draftId, { model: 'provider/model', effort: 'low' });
  let rejectStaleRead!: (reason: Error) => void;
  const staleRead = new Promise<ArrayBuffer>((_resolve, reject) => {
    rejectStaleRead = reject;
  });
  const slowFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'slow.png', {
    type: 'image/png',
  });
  vi.spyOn(slowFile, 'arrayBuffer').mockImplementation(() => staleRead);
  expect(client.addDraftAttachments?.(draftId, [slowFile])).toBeUndefined();
  client.setDraft(draftId, 'First try');

  const firstAttempt = client.send(draftId, { mode: 'Standard mode', attachments: [] });
  expect(client.getSnapshot().sessions.find(({ id }) => id === draftId)?.savingDraft).toBe(true);

  // Overlapping send while firstAttempt is encoding must be ignored (no third POST).
  await client.send(draftId, { mode: 'Standard mode', attachments: [] });
  expect(postCount).toBe(2);

  rejectStaleRead(new Error('Stale read failed'));
  await expect(firstAttempt).rejects.toThrow('Stale read failed');

  // Once the failed read settles, the draft unlocks so settings can be edited again.
  expect(client.getSnapshot().sessions.find(({ id }) => id === draftId)?.savingDraft).toBe(false);
  await client.setRunSettings?.(draftId, { model: 'provider/model', effort: 'high' });
  expect(client.getSnapshot().sessions.find(({ id }) => id === draftId)?.runSettings?.effort).toBe(
    'high',
  );

  controller.abort();
  secondSubmission.resolve(new Response(null, { status: 404 }));
  await Promise.allSettled([recovered]);
});

test('retires superseded uncertain keys after an accepted turn, clears 4xx rejected entries, and ref-counts overlapping draft locks', async ({
  onTestFinished,
}) => {
  const controller = new AbortController();
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
  onTestFinished(() => {
    controller.abort();
    vi.unstubAllGlobals();
  });

  const keysByBody: { body: string; key: unknown }[] = [];
  const createdWorkspaces: string[] = [];
  let postIndex = 0;

  const request: HostRequest = (path, body) => {
    if (path.endsWith('/run-settings')) {
      return Promise.resolve(body);
    }
    const input = createSessionSchema.parse(body);
    createdWorkspaces.push(input.workspaceId);
    return Promise.resolve({
      id: input.id ?? 'missing-id',
      title: null,
      workspaceId: input.workspaceId,
      agentPresetId: input.agentPresetId ?? 'preset',
      agentPresetName: 'Standard',
      agentPresetVersion: input.agentPresetVersion ?? 1,
      agentPresetCapabilities: [],
      runSettings: input.runSettings ?? { model: 'provider/model', effort: 'low' },
      accessMode: 'read-only',
    } satisfies SessionSummary);
  };

  const fetchHost = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
    if (init?.method === 'POST') {
      postIndex += 1;
      const parsed: unknown = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        'body' in parsed &&
        'idempotencyKey' in parsed &&
        typeof parsed.body === 'string'
      ) {
        keysByBody.push({ body: parsed.body, key: parsed.idempotencyKey });
      }
      if (postIndex === 1) {
        return Promise.reject(new TypeError('Response dropped'));
      }
      if (postIndex === 4 || postIndex === 5 || postIndex === 7) {
        return Promise.resolve(
          Response.json({ error: 'Rejected by validation.' }, { status: 400 }),
        );
      }
      return Promise.resolve(
        Response.json(
          {
            submissionId: `sub-${postIndex}`,
            streamUrl: `http://localhost/api/conversations/${url.pathname.split('/').at(-1)}`,
            offset: '-1',
          },
          { status: 202 },
        ),
      );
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
    sessions: [
      {
        id: 'conv-1',
        title: 'Conv',
        workspaceId: 'ws-a',
        agentPresetId: 'preset',
        agentPresetName: 'Standard',
        agentPresetVersion: 1,
        agentPresetCapabilities: [],
        runSettings: { model: 'provider/model', effort: 'low' },
        accessMode: 'read-only',
      },
    ],
    workspaces: createConnectedWorkspaces(request, [
      { id: 'ws-a', name: 'A', path: '/a' },
      { id: 'ws-b', name: 'B', path: '/b' },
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
      models: [
        {
          id: 'provider/model',
          name: 'Model',
          providerName: 'Provider',
          efforts: ['low', 'high'],
        },
      ],
      defaultModel: 'provider/model',
    }),
  });

  // 1. Fresh repeat after an intervening accepted turn must get a new idempotency key.
  client.setDraft('conv-1', 'continue');
  await expect(client.send('conv-1', { mode: 'Standard mode', attachments: [] })).rejects.toThrow(
    /Response dropped/i,
  );
  client.setDraft('conv-1', 'Change direction');
  const intervening = client.send('conv-1', { mode: 'Standard mode', attachments: [] });
  await vi.waitFor(() => expect(keysByBody).toHaveLength(2));

  client.setDraft('conv-1', 'continue');
  const freshRepeat = client.send('conv-1', { mode: 'Standard mode', attachments: [] });
  await vi.waitFor(() => expect(keysByBody).toHaveLength(3));
  expect(new Set(keysByBody.map((item) => item.key)).size).toBe(3);

  // 2. Definitive 4xx rejection releases the delivery entry instead of retaining it.
  client.setDraft('conv-1', 'bad payload');
  await expect(client.send('conv-1', { mode: 'Standard mode', attachments: [] })).rejects.toThrow(
    'Rejected by validation.',
  );
  await expect(client.send('conv-1', { mode: 'Standard mode', attachments: [] })).rejects.toThrow(
    'Rejected by validation.',
  );
  expect(keysByBody[4]?.key).not.toBe(keysByBody[3]?.key);

  // 3. Single-flight keeps draft locked during pending attachment read and unlocks cleanly on 400 failure.
  const draftA = await client.createSession('ws-a');
  const olderRead = deferred<ArrayBuffer>();
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const fileOlder = new File([pngBytes], 'old.png', { type: 'image/png' });
  vi.spyOn(fileOlder, 'arrayBuffer').mockImplementation(() => olderRead.promise);

  expect(client.addDraftAttachments?.(draftA, [fileOlder])).toBeUndefined();
  const olderSend = client.send(draftA, { mode: 'Standard mode', attachments: [] });

  expect(client.getSnapshot().sessions.find(({ id }) => id === draftA)?.savingDraft).toBe(true);
  client.setDraftConfiguration?.(draftA, 'ws-b', 'preset');
  expect(client.getSnapshot().sessions.find(({ id }) => id === draftA)?.workspaceId).toBe('ws-a');

  // Overlapping send on draftA is ignored while olderRead is pending.
  await client.send(draftA, { mode: 'Standard mode', attachments: [] });
  olderRead.resolve(pngBytes.buffer);
  await vi.waitFor(() => expect(createdWorkspaces).toEqual(['ws-a']));

  const draftB = await client.createSession('ws-a');
  const fileB1 = new File([pngBytes], 'b1.png', { type: 'image/png' });
  expect(client.addDraftAttachments?.(draftB, [fileB1])).toBeUndefined();
  await expect(client.send(draftB, { mode: 'Standard mode', attachments: [] })).rejects.toThrow(
    'Rejected by validation.',
  );
  expect(client.getSnapshot().sessions.find(({ id }) => id === draftB)?.savingDraft).toBe(false);
  await client.setRunSettings?.(draftB, { model: 'provider/model', effort: 'high' });
  expect(client.getSnapshot().sessions.find(({ id }) => id === draftB)?.runSettings?.effort).toBe(
    'high',
  );

  controller.abort();
  await Promise.allSettled([intervening, freshRepeat, olderSend]);
});

test('orders recovery keys across delayed receipts/late failures, retires removed in-flight attachments, and unlocks on 409 before preset refresh', async ({
  onTestFinished,
}) => {
  const controller = new AbortController();
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
  onTestFinished(() => {
    controller.abort();
    vi.unstubAllGlobals();
  });

  const keysByBody: { body: string; key: unknown }[] = [];
  const delayedFirstReceipt = deferred<Response>();
  let rejectLateFirst!: (reason: Error) => void;
  const lateFirstFailure = new Promise<Response>((_r, reject) => {
    rejectLateFirst = reject;
  });
  let rejectRemovedAttachmentSend!: (reason: Error) => void;
  const removedAttachmentSend = new Promise<Response>((_r, reject) => {
    rejectRemovedAttachmentSend = reject;
  });
  const pendingPresetRefresh = deferred<unknown>();
  let postCount = 0;

  const request: HostRequest = (path) => {
    if (path === '/api/agent-presets') {
      return pendingPresetRefresh.promise;
    }
    return Promise.reject(new HostRequestError(409, 'Workspace disappeared'));
  };

  const fetchHost = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
    if (init?.method === 'POST') {
      postCount += 1;
      const parsed: unknown = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        'body' in parsed &&
        'idempotencyKey' in parsed &&
        typeof parsed.body === 'string'
      ) {
        keysByBody.push({ body: parsed.body, key: parsed.idempotencyKey });
      }
      if (postCount === 1) {
        return delayedFirstReceipt.promise;
      }
      if (postCount === 2) {
        return Promise.reject(new TypeError('Newer response dropped'));
      }
      if (postCount === 4) {
        return lateFirstFailure;
      }
      if (postCount === 7) {
        return removedAttachmentSend;
      }
      return Promise.resolve(
        Response.json(
          {
            submissionId: `sub-${postCount}`,
            streamUrl: `http://localhost/api/conversations/${url.pathname.split('/').at(-1)}`,
            offset: '-1',
          },
          { status: 202 },
        ),
      );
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
    sessions: [
      {
        id: 'conv-order',
        title: 'Order',
        workspaceId: 'ws-a',
        agentPresetId: 'preset',
        agentPresetName: 'Standard',
        agentPresetVersion: 1,
        agentPresetCapabilities: [],
        runSettings: { model: 'provider/model', effort: 'low' },
        accessMode: 'read-only',
      },
      {
        id: 'conv-late',
        title: 'Late',
        workspaceId: 'ws-a',
        agentPresetId: 'preset',
        agentPresetName: 'Standard',
        agentPresetVersion: 1,
        agentPresetCapabilities: [],
        runSettings: { model: 'provider/model', effort: 'low' },
        accessMode: 'read-only',
      },
    ],
    workspaces: createConnectedWorkspaces(request, [
      { id: 'ws-a', name: 'A', path: '/a' },
      { id: 'ws-b', name: 'B', path: '/b' },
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

  // 1. Older receipt arriving AFTER a newer submission lost its response preserves the newer key.
  client.setDraft('conv-order', 'first');
  const firstSend = client.send('conv-order', { mode: 'Standard mode', attachments: [] });
  await vi.waitFor(() => expect(keysByBody).toHaveLength(1));

  client.setDraft('conv-order', 'second');
  await expect(
    client.send('conv-order', { mode: 'Standard mode', attachments: [] }),
  ).rejects.toThrow(/Newer response dropped/i);
  expect(keysByBody).toHaveLength(2);

  delayedFirstReceipt.resolve(
    Response.json(
      {
        submissionId: 'sub-1',
        streamUrl: 'http://localhost/api/conversations/conv-order',
        offset: '-1',
      },
      { status: 202 },
    ),
  );
  await vi.waitFor(() => expect(client.getSnapshot().sessions.length).toBeGreaterThan(0));
  const retrySecond = client.send('conv-order', { mode: 'Standard mode', attachments: [] });
  await vi.waitFor(() => expect(keysByBody).toHaveLength(3));
  expect(keysByBody[2]?.key).toBe(keysByBody[1]?.key);

  // 2. Late transport failure arriving AFTER a newer turn is accepted does not poison a fresh repeat.
  client.setDraft('conv-late', 'continue');
  const lateInitial = client.send('conv-late', { mode: 'Standard mode', attachments: [] });
  await vi.waitFor(() => expect(keysByBody).toHaveLength(4));

  client.setDraft('conv-late', 'Change direction');
  const newerAccepted = client.send('conv-late', { mode: 'Standard mode', attachments: [] });
  await vi.waitFor(() => expect(keysByBody).toHaveLength(5));

  rejectLateFirst(new TypeError('Late drop'));
  await expect(lateInitial).rejects.toThrow(/Late drop/i);

  client.setDraft('conv-late', 'continue');
  const freshRepeat = client.send('conv-late', { mode: 'Standard mode', attachments: [] });
  await vi.waitFor(() => expect(keysByBody).toHaveLength(6));
  expect(keysByBody[5]?.key).not.toBe(keysByBody[3]?.key);

  // 3. Removing an attachment while in-flight retires its entry even if the response later drops.
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  expect(
    client.addDraftAttachments?.('conv-late', [
      new File([pngBytes], 'discard.png', { type: 'image/png' }),
    ]),
  ).toBeUndefined();
  const attId = client
    .getSnapshot()
    .sessions.find(({ id }) => id === 'conv-late')
    ?.draftAttachments?.at(0)?.id;
  client.setDraft('conv-late', 'discardable');
  const discardSend = client.send('conv-late', { mode: 'Standard mode', attachments: [] });
  await vi.waitFor(() => expect(keysByBody).toHaveLength(7));
  if (attId) {
    client.removeDraftAttachment?.('conv-late', attId);
  }
  rejectRemovedAttachmentSend(new TypeError('Lost after remove'));
  await expect(discardSend).rejects.toThrow(/Lost after remove/i);

  // 4. HTTP 409 unlocks the draft immediately BEFORE awaiting agentPresets.refresh().
  const conflictDraft = await client.createSession('ws-a');
  client.setDraft(conflictDraft, 'Create session');
  const conflictSend = client.send(conflictDraft, { mode: 'Standard mode', attachments: [] });
  await vi.waitFor(() =>
    expect(client.getSnapshot().sessions.find(({ id }) => id === conflictDraft)?.savingDraft).toBe(
      false,
    ),
  );
  client.setDraftConfiguration?.(conflictDraft, 'ws-b', 'preset');
  expect(client.getSnapshot().sessions.find(({ id }) => id === conflictDraft)?.workspaceId).toBe(
    'ws-b',
  );

  pendingPresetRefresh.resolve({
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
  });
  await expect(conflictSend).rejects.toThrow(/Workspace disappeared/i);

  controller.abort();
  await Promise.allSettled([firstSend, retrySecond, newerAccepted, freshRepeat]);
});

test('keeps session unlocked after late 201 creation and preserves newer retry key across delayed removed-attachment receipt', async ({
  onTestFinished,
}) => {
  const controller = new AbortController();
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
  onTestFinished(() => {
    controller.abort();
    vi.unstubAllGlobals();
  });

  const delayedCreate = deferred<SessionSummary>();
  const delayedPdfReceipt = deferred<Response>();
  const keysByBody: { body: string; key: unknown }[] = [];
  let createCalls = 0;
  let postCalls = 0;

  const request: HostRequest = (path, body) => {
    if (path.endsWith('/run-settings')) {
      return Promise.resolve(body);
    }
    const input = createSessionSchema.parse(body);
    createCalls += 1;
    const summary: SessionSummary = {
      id: input.id ?? 'missing-id',
      title: null,
      workspaceId: input.workspaceId,
      agentPresetId: input.agentPresetId ?? 'preset',
      agentPresetName: 'Standard',
      agentPresetVersion: input.agentPresetVersion ?? 1,
      agentPresetCapabilities: [],
      runSettings: input.runSettings ?? { model: 'provider/model', effort: 'low' },
      accessMode: 'read-only',
    };
    if (createCalls === 1) {
      return delayedCreate.promise;
    }
    return Promise.resolve(summary);
  };

  const fetchHost = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
    if (init?.method === 'POST') {
      postCalls += 1;
      const parsed: unknown = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        'body' in parsed &&
        'idempotencyKey' in parsed &&
        typeof parsed.body === 'string'
      ) {
        keysByBody.push({ body: parsed.body, key: parsed.idempotencyKey });
      }
      // Draft 1: PDF rejected (400) after creation resolves.
      if (postCalls === 1) {
        return Promise.resolve(Response.json({ error: 'Invalid PDF' }, { status: 400 }));
      }
      // Conv 2: PDF receipt delayed, newer message dropped, then retry accepted.
      if (postCalls === 2) {
        return delayedPdfReceipt.promise;
      }
      if (postCalls === 3) {
        return Promise.reject(new TypeError('Newer dropped'));
      }
      return Promise.resolve(
        Response.json(
          {
            submissionId: `sub-${postCalls}`,
            streamUrl: `http://localhost/api/conversations/${url.pathname.split('/').at(-1)}`,
            offset: '-1',
          },
          { status: 202 },
        ),
      );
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
    sessions: [
      {
        id: 'conv-removed',
        title: 'Removed',
        workspaceId: 'ws',
        agentPresetId: 'preset',
        agentPresetName: 'Standard',
        agentPresetVersion: 1,
        agentPresetCapabilities: [],
        runSettings: { model: 'provider/model', effort: 'low' },
        accessMode: 'read-only',
      },
    ],
    workspaces: createConnectedWorkspaces(request, [{ id: 'ws', name: 'WS', path: '/ws' }]),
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
      models: [
        {
          id: 'provider/model',
          name: 'Model',
          providerName: 'Provider',
          efforts: ['low', 'high'],
        },
      ],
      defaultModel: 'provider/model',
    }),
  });

  // 1. Single-flight prevents a second concurrent creation while the first creation is in flight, and unlocks after 400.
  const draftId = await client.createSession('ws');
  const pdf = new File([new TextEncoder().encode('%PDF-1.4\n%%EOF')], 'late.pdf', {
    type: 'application/pdf',
  });
  expect(client.addDraftAttachments?.(draftId, [pdf])).toBeUndefined();
  const olderCreateSend = client.send(draftId, { mode: 'Standard mode', attachments: [] });
  await vi.waitFor(() => expect(createCalls).toBe(1));

  // Overlapping send while creation is pending is ignored (still only 1 create call).
  client.setDraft(draftId, 'Newer text');
  await client.send(draftId, { mode: 'Standard mode', attachments: [] });
  expect(createCalls).toBe(1);

  delayedCreate.resolve({
    id: draftId,
    title: null,
    workspaceId: 'ws',
    agentPresetId: 'preset',
    agentPresetName: 'Standard',
    agentPresetVersion: 1,
    agentPresetCapabilities: [],
    runSettings: { model: 'provider/model', effort: 'low' },
    accessMode: 'read-only',
  });
  await expect(olderCreateSend).rejects.toThrow('Invalid PDF');
  expect(client.getSnapshot().sessions.find(({ id }) => id === draftId)?.savingDraft).toBe(false);
  await client.setRunSettings?.(draftId, { model: 'provider/model', effort: 'high' });
  expect(client.getSnapshot().sessions.find(({ id }) => id === draftId)?.runSettings?.effort).toBe(
    'high',
  );

  // 2. Delayed receipt after attachment removal must not clear a newer submission's retry key.
  const pdf2 = new File([new TextEncoder().encode('%PDF-1.4\n%%EOF')], 'rm.pdf', {
    type: 'application/pdf',
  });
  expect(client.addDraftAttachments?.('conv-removed', [pdf2])).toBeUndefined();
  const oldPdfSend = client.send('conv-removed', { mode: 'Standard mode', attachments: [] });
  await vi.waitFor(() => expect(postCalls).toBe(2));

  const pdf2Id = client
    .getSnapshot()
    .sessions.find(({ id }) => id === 'conv-removed')
    ?.draftAttachments?.at(0)?.id;
  if (pdf2Id) {
    client.removeDraftAttachment?.('conv-removed', pdf2Id);
  }
  client.setDraft('conv-removed', 'Second message');
  await expect(
    client.send('conv-removed', { mode: 'Standard mode', attachments: [] }),
  ).rejects.toThrow(/Newer dropped/i);

  let receiptUpdates = 0;
  const unsubReceipt = client.subscribe(() => {
    receiptUpdates += 1;
  });
  delayedPdfReceipt.resolve(
    Response.json(
      {
        submissionId: 'sub-2',
        streamUrl: 'http://localhost/api/conversations/conv-removed',
        offset: '-1',
      },
      { status: 202 },
    ),
  );
  await vi.waitFor(() => expect(receiptUpdates).toBeGreaterThan(0));
  unsubReceipt();

  const retrySecond = client.send('conv-removed', { mode: 'Standard mode', attachments: [] });
  await vi.waitFor(() => expect(keysByBody).toHaveLength(4));
  expect(keysByBody[3]?.key).toBe(keysByBody[2]?.key);

  controller.abort();
  await Promise.allSettled([oldPdfSend, retrySecond]);
});

test('createConversationActivity shares one EventSource across observers until the last unsubscribes', async (context) => {
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
  context.onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const controller = new AbortController();
  const encoder = new TextEncoder();
  let streamRequests = 0;

  const fetchHost: typeof fetch = (_input, init) => {
    streamRequests++;
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(
          encoder.encode(
            'data: {"s1":{"running":true,"lastActivityAt":"2026-01-01T00:00:00.000Z"}}\n\n',
          ),
        );
        init?.signal?.addEventListener(
          'abort',
          () => {
            try {
              streamController.close();
            } catch {
              // Ignore.
            }
          },
          { once: true },
        );
      },
    });
    return Promise.resolve(
      new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );
  };

  const activity = createConversationActivity(controller.signal, fetchHost, () =>
    Promise.resolve(undefined),
  );

  const releaseFirst = activity.observe();
  const releaseSecond = activity.observe();
  await vi.waitFor(() => expect(activity.getSnapshot().s1?.running).toBe(true));
  expect(streamRequests).toBe(1);

  // Releasing one observer keeps the shared stream and snapshot intact.
  releaseFirst();
  expect(activity.getSnapshot().s1?.running).toBe(true);

  // Releasing the last observer closes the stream and clears the snapshot.
  releaseSecond();
  expect(activity.getSnapshot()).toEqual({});
  controller.abort();
});

test('createConversationActivity replaces a terminally closed 401 stream when a remaining observer reconnects', async (context) => {
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
  context.onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const controller = new AbortController();
  const encoder = new TextEncoder();
  let streamRequests = 0;

  const fetchHost: typeof fetch = (_input, init) => {
    streamRequests++;
    if (streamRequests === 1) {
      return Promise.resolve(new Response('Unauthorized', { status: 401 }));
    }
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(
          encoder.encode(
            'data: {"s1":{"running":true,"lastActivityAt":"2026-01-01T00:00:00.000Z"}}\n\n',
          ),
        );
        init?.signal?.addEventListener(
          'abort',
          () => {
            try {
              streamController.close();
            } catch {
              // Ignore.
            }
          },
          { once: true },
        );
      },
    });
    return Promise.resolve(
      new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );
  };

  const activity = createConversationActivity(controller.signal, fetchHost, () =>
    Promise.resolve(undefined),
  );

  let notifications = 0;
  const unsubscribe = activity.subscribe(() => {
    notifications++;
  });
  const releaseConversation = activity.observe();
  const releaseHost = activity.observe();
  await vi.waitFor(() => expect(notifications).toBeGreaterThanOrEqual(1));
  expect(streamRequests).toBe(1);
  unsubscribe();

  // Reconnect detaches and re-attaches only the desktop host observer while the conversation observer stays active.
  releaseHost();
  const releaseReconnectedHost = activity.observe();
  await vi.waitFor(() => expect(activity.getSnapshot().s1?.running).toBe(true));
  expect(streamRequests).toBe(2);

  releaseReconnectedHost();
  expect(activity.getSnapshot().s1?.running).toBe(true);
  releaseConversation();
  expect(activity.getSnapshot()).toEqual({});
  controller.abort();
});

test('catalog reconciliation merges authoritative accessMode and runSettings and invalidates model usage', async () => {
  const controller = new AbortController();
  const baseSession: SessionSummary = {
    id: 'restored-1',
    title: 'Archived chat',
    workspaceId: 'ws-1',
    agentPresetId: 'preset',
    agentPresetName: 'Standard',
    agentPresetVersion: 1,
    agentPresetCapabilities: [],
    runSettings: { model: 'provider/old', effort: 'default' },
    accessMode: 'read-only',
    createdOrder: 1,
    pinnedAt: null,
    archivedAt: '2026-12-17T00:00:00.000Z',
  };

  let restoredSession: SessionSummary = {
    ...baseSession,
    archivedAt: null,
    accessMode: 'full-access',
    runSettings: { model: 'provider/new', effort: 'high' },
  };

  const staleRead = deferred<{
    workspaces: { id: string; name: string; path: string }[];
    sessions: SessionSummary[];
    models: [];
    defaultModel: null;
  }>();
  let catalogReads = 0;

  const request: HostRequest = (path, body, method) => {
    if (path === '/api/conversations' && method === 'GET') {
      catalogReads += 1;
      if (catalogReads === 2) {
        return staleRead.promise;
      }
      return Promise.resolve({
        workspaces: [{ id: 'ws-1', name: 'project', path: '/srv/project' }],
        sessions: [restoredSession],
        models: [],
        defaultModel: null,
      });
    }
    if (path === '/api/conversations/restored-1/access-mode' && method === 'PUT') {
      const { mode } = accessModeInputSchema.parse(body);
      restoredSession = { ...restoredSession, accessMode: mode };
      return Promise.resolve({ mode });
    }
    return Promise.reject(new Error(`Unexpected request: ${method} ${path}`));
  };

  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost: () => Promise.resolve(new Response(null, { status: 404 })),
    sessions: [baseSession],
    workspaces: createConnectedWorkspaces(request, []),
    agentPresets: createConnectedAgentPresets(request, {
      presets: [],
      capabilities: [],
      defaultPresetId: null,
    }),
    modelProviders: createConnectedModelProviders(request, { models: [], defaultModel: null }),
  });

  client.setDraft('restored-1', 'Unsent local reply');

  // 1. Remote restoration brings back authoritative full-access, new model, and workspace while keeping local draft.
  await client.refreshCatalog?.();
  const reconciled = client.getSnapshot().sessions.find(({ id }) => id === 'restored-1');
  expect(reconciled?.archivedAt).toBeNull();
  expect(reconciled?.accessMode).toBe('full-access');
  expect(reconciled?.runSettings).toEqual({ model: 'provider/new', effort: 'high' });
  expect(reconciled?.draft).toBe('Unsent local reply');

  // 2. A newer local access-mode change cannot be overwritten by an older in-flight catalog read.
  const inflightRefresh = client.refreshCatalog?.();
  await client.setAccessMode?.('restored-1', 'read-only');
  staleRead.resolve({
    workspaces: [{ id: 'ws-1', name: 'project', path: '/srv/project' }],
    sessions: [{ ...restoredSession, accessMode: 'full-access' }],
    models: [],
    defaultModel: null,
  });
  await inflightRefresh;

  expect(client.getSnapshot().sessions.find(({ id }) => id === 'restored-1')?.accessMode).toBe(
    'read-only',
  );
  expect(catalogReads).toBe(3);
  controller.abort();
});

test('single-flight catalog sync retries after an unrelated pin and serializes concurrent refreshes', async () => {
  const controller = new AbortController();
  const ws = { id: 'ws-1', name: 'project', path: '/srv/project' };
  const existingSession: SessionSummary = {
    id: 'existing-1',
    title: 'Existing',
    workspaceId: 'ws-1',
    agentPresetId: 'preset',
    agentPresetName: 'Standard',
    agentPresetVersion: 1,
    agentPresetCapabilities: [],
    runSettings: { model: 'provider/m', effort: 'default' },
    accessMode: 'read-only',
    createdOrder: 1,
    pinnedAt: null,
    archivedAt: null,
  };
  const peerSession: SessionSummary = {
    ...existingSession,
    id: 'peer-unread',
    title: 'Peer unread',
    createdOrder: 2,
  };

  const firstRead = deferred<{
    workspaces: (typeof ws)[];
    sessions: SessionSummary[];
    models: [];
    defaultModel: null;
  }>();
  let pinnedAt: string | null = null;
  let readCount = 0;

  const request: HostRequest = (path, body, method) => {
    if (path === '/api/conversations' && method === 'GET') {
      readCount += 1;
      if (readCount === 1) {
        return firstRead.promise;
      }
      return Promise.resolve({
        workspaces: [ws],
        sessions: [{ ...existingSession, pinnedAt }, peerSession],
        models: [],
        defaultModel: null,
      });
    }
    if (path === '/api/conversations/existing-1' && method === 'PATCH') {
      const patch = updateSessionSchema.parse(body);
      pinnedAt = patch.pinned ? '2026-12-17T01:00:00.000Z' : null;
      return Promise.resolve({ ...existingSession, pinnedAt });
    }
    return Promise.reject(new Error(`Unexpected request: ${method} ${path}`));
  };

  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost: () => Promise.resolve(new Response(null, { status: 404 })),
    sessions: [existingSession],
    workspaces: createConnectedWorkspaces(request, [ws]),
    agentPresets: createConnectedAgentPresets(request, {
      presets: [],
      capabilities: [],
      defaultPresetId: null,
    }),
    modelProviders: createConnectedModelProviders(request, { models: [], defaultModel: null }),
  });

  // Start catalog discovery; while it is in flight, pin an unrelated session AND enqueue a second refresh.
  const firstRefresh = client.refreshCatalog?.();
  const secondRefresh = client.refreshCatalog?.();
  await client.updateSession?.('existing-1', { pinned: true });

  // Resolving the stale first response (before pin) must discard it and re-fetch once, preserving BOTH pin and peer discovery.
  firstRead.resolve({
    workspaces: [ws],
    sessions: [existingSession, peerSession],
    models: [],
    defaultModel: null,
  });
  await Promise.all([firstRefresh, secondRefresh]);

  const sessions = client.getSnapshot().sessions;
  expect(sessions.find(({ id }) => id === 'existing-1')?.pinnedAt).toBe('2026-12-17T01:00:00.000Z');
  expect(sessions.find(({ id }) => id === 'peer-unread')?.title).toBe('Peer unread');
  expect(readCount).toBe(2);
  controller.abort();
});

test('workspace removal reconciles lost first-send registrations into either an archived session or an unlocked detached draft', async () => {
  const controller = new AbortController();
  const ws1 = { id: 'ws-1', name: 'Removed', path: '/srv/removed' };
  const ws2 = { id: 'ws-2', name: 'Surviving', path: '/srv/surviving' };

  let committedSummary: SessionSummary | null = null;
  let activeWorkspaces = [ws1, ws2];

  const request: HostRequest = (path, body, method) => {
    if (path === '/api/conversations' && method === 'GET') {
      return Promise.resolve({
        workspaces: activeWorkspaces,
        sessions: committedSummary ? [committedSummary] : [],
        models: [],
        defaultModel: null,
      });
    }
    if (path === '/api/conversations' && (!method || method === 'POST')) {
      const input = createSessionSchema.parse(body);
      if (input.workspaceId === 'ws-1') {
        // Simulate lost response after Host committed when `commitOnFirstPost` is set.
        if (commitOnFirstPost) {
          committedSummary = {
            id: input.id ?? 'missing',
            title: null,
            workspaceId: 'ws-1',
            agentPresetId: 'preset',
            agentPresetName: 'Standard',
            agentPresetVersion: 1,
            agentPresetCapabilities: [],
            runSettings: { model: 'provider/m', effort: 'default' },
            accessMode: 'read-only',
            createdOrder: 1,
            pinnedAt: null,
            archivedAt: '2026-12-17T02:00:00.000Z',
          };
        }
        return Promise.reject(new TypeError('network connection lost'));
      }
      return Promise.resolve({
        id: input.id ?? 'missing',
        title: null,
        workspaceId: input.workspaceId,
        agentPresetId: 'preset',
        agentPresetName: 'Standard',
        agentPresetVersion: 1,
        agentPresetCapabilities: [],
        runSettings: { model: 'provider/m', effort: 'default' },
        accessMode: 'read-only',
        createdOrder: 2,
        pinnedAt: null,
        archivedAt: null,
      } satisfies SessionSummary);
    }
    if (path === '/api/workspaces/ws-1' && method === 'DELETE') {
      activeWorkspaces = [ws2];
      return Promise.resolve(undefined);
    }
    return Promise.reject(new Error(`Unexpected request: ${method} ${path}`));
  };

  let commitOnFirstPost = true;
  const workspaces = createConnectedWorkspaces(request, [ws1, ws2]);
  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost: () => Promise.resolve(new Response(null, { status: 404 })),
    sessions: [],
    workspaces,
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
      models: [{ id: 'provider/m', name: 'M', providerName: 'P', efforts: ['default'] }],
      defaultModel: 'provider/m',
    }),
  });

  // Case A: Host committed the draft before response dropped -> workspace removal promotes it to recoverable archived session.
  const committedDraftId = await client.createSession('ws-1');
  client.setDraft(committedDraftId, 'Committed before drop');
  await expect(
    client.send(committedDraftId, { mode: 'Standard mode', attachments: [] }),
  ).rejects.toThrow('network connection lost');
  await workspaces.removeWorkspace?.('ws-1');
  client.pruneWorkspaceSessions?.('ws-1');

  await vi.waitFor(() => {
    const promoted = client.getSnapshot().sessions.find(({ id }) => id === committedDraftId);
    expect(promoted?.isDraft).toBe(false);
    expect(promoted?.savingDraft).toBe(false);
    expect(promoted?.archivedAt).toBe('2026-12-17T02:00:00.000Z');
    expect(promoted?.draft).toBe('Committed before drop');
  });

  // Case B: Host never received the registration -> workspace removal unlocks it as an editable detached draft.
  commitOnFirstPost = false;
  committedSummary = null;
  activeWorkspaces = [ws1, ws2];
  workspaces.replace([ws1, ws2]);

  const droppedDraftId = await client.createSession('ws-1');
  client.setDraft(droppedDraftId, 'Never reached host');
  await expect(
    client.send(droppedDraftId, { mode: 'Standard mode', attachments: [] }),
  ).rejects.toThrow('network connection lost');
  await workspaces.removeWorkspace?.('ws-1');
  client.pruneWorkspaceSessions?.('ws-1');

  await vi.waitFor(() => {
    const unlocked = client.getSnapshot().sessions.find(({ id }) => id === droppedDraftId);
    expect(unlocked?.isDraft).toBe(true);
    expect(unlocked?.savingDraft).toBe(false);
    expect(unlocked?.workspaceId).toBeNull();
  });

  // Reassigning the unlocked draft to the surviving workspace succeeds cleanly.
  client.setDraftConfiguration?.(droppedDraftId, 'ws-2', 'preset');
  expect(client.getSnapshot().sessions.find(({ id }) => id === droppedDraftId)?.workspaceId).toBe(
    'ws-2',
  );
  controller.abort();
});

test('restoring a session whose workspace is missing preserves archived state if the follow-up catalog read fails', async () => {
  const controller = new AbortController();
  const archived: SessionSummary = {
    id: 'archived-1',
    title: 'Archived chat',
    workspaceId: 'ws-missing',
    agentPresetId: 'preset',
    agentPresetName: 'Standard',
    agentPresetVersion: 1,
    agentPresetCapabilities: [],
    runSettings: { model: 'provider/m', effort: 'default' },
    accessMode: 'read-only',
    createdOrder: 1,
    pinnedAt: null,
    archivedAt: '2026-12-17T00:00:00.000Z',
  };

  const request: HostRequest = (path, _body, method) => {
    if (path === '/api/conversations/archived-1' && method === 'PATCH') {
      return Promise.resolve({ ...archived, archivedAt: null });
    }
    if (path === '/api/conversations' && method === 'GET') {
      return Promise.reject(new TypeError('temporary catalog failure'));
    }
    return Promise.reject(new Error(`Unexpected request: ${method} ${path}`));
  };

  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost: () => Promise.resolve(new Response(null, { status: 404 })),
    sessions: [archived],
    workspaces: createConnectedWorkspaces(request, []),
    agentPresets: createConnectedAgentPresets(request, {
      presets: [],
      capabilities: [],
      defaultPresetId: null,
    }),
    modelProviders: createConnectedModelProviders(request, { models: [], defaultModel: null }),
  });

  await expect(client.updateSession?.('archived-1', { archived: false })).rejects.toThrow(
    'temporary catalog failure',
  );
  expect(client.getSnapshot().sessions.find(({ id }) => id === 'archived-1')?.archivedAt).toBe(
    '2026-12-17T00:00:00.000Z',
  );
  controller.abort();
});

test('provider and agent-preset catalogs do not expire back to startup values after five minutes', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers();
  environmentManager.setIsServer(() => false);
  const queryClient = createHostQueryClient();
  onTestFinished(() => {
    queryClient.clear();
    environmentManager.setIsServer(() => true);
    vi.useRealTimers();
  });

  const model = { id: 'a/model', name: 'Model', providerName: 'A', efforts: [] };

  const request: HostRequest = (path, _body, method) => {
    if (path === '/api/providers/a' && method === 'DELETE') {
      return Promise.resolve({ providers: [], defaultModel: null });
    }
    if (path === '/api/agent-presets/default' && method === 'PUT') {
      return Promise.resolve({ presetId: 'preset-b' });
    }
    return Promise.reject(new Error(`Unexpected request: ${method} ${path}`));
  };

  const providers = createConnectedModelProviders(
    request,
    { models: [model], defaultModel: model.id },
    queryClient,
  );
  const presets = createConnectedAgentPresets(
    request,
    {
      presets: [
        {
          id: 'preset-a',
          name: 'A',
          description: '',
          instructions: 'A',
          capabilities: [],
          version: 1,
        },
        {
          id: 'preset-b',
          name: 'B',
          description: '',
          instructions: 'B',
          capabilities: [],
          version: 1,
        },
      ],
      capabilities: [],
      defaultPresetId: 'preset-a',
    },
    queryClient,
  );

  const providerListener = vi.fn();
  const presetListener = vi.fn();
  const stopProviders = providers.subscribe(providerListener);
  const stopPresets = presets.subscribe(presetListener);
  onTestFinished(() => {
    stopProviders();
    stopPresets();
  });

  await providers.disconnectProvider('a');
  await presets.setDefault('preset-b');
  expect(providers.getSnapshot().models).toEqual([]);
  expect(presets.getSnapshot().defaultPresetId).toBe('preset-b');

  providerListener.mockClear();
  presetListener.mockClear();
  await vi.advanceTimersByTimeAsync(6 * 60_000);

  expect(providers.getSnapshot().models).toEqual([]);
  expect(presets.getSnapshot().defaultPresetId).toBe('preset-b');
  expect(providerListener).not.toHaveBeenCalled();
  expect(presetListener).not.toHaveBeenCalled();
});

test('trajectory observer publishes once across an unchanged 304 poll and still recovers from errors', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers();
  environmentManager.setIsServer(() => false);
  const controller = new AbortController();
  const queryClient = createHostQueryClient();
  onTestFinished(() => {
    controller.abort();
    queryClient.clear();
    environmentManager.setIsServer(() => true);
    vi.useRealTimers();
  });

  let calls = 0;
  const fetchHost = vi.fn<typeof fetch>(() => {
    calls += 1;
    if (calls === 1) {
      return Promise.resolve(
        Response.json(
          {
            before: null,
            requests: [
              {
                turn: 1,
                precedingModelRequests: 0,
                request: {
                  id: 'sub-1',
                  status: 'completed',
                  records: [{ id: 'u-1', kind: 'user', text: 'Hello' }],
                },
              },
            ],
          },
          { headers: { ETag: '"v1"' } },
        ),
      );
    }
    if (calls === 2) {
      return Promise.resolve(new Response(null, { status: 304 }));
    }
    if (calls === 3) {
      return Promise.resolve(new Response(null, { status: 503 }));
    }
    return Promise.resolve(new Response(null, { status: 304 }));
  });

  const trajectory = createConnectedTrajectory(controller.signal, fetchHost, queryClient);
  const liveRequests: unknown[] = [];
  const phases: string[] = [];
  const unsubscribe = trajectory.subscribe(() => {
    const snap = trajectory.getSnapshot('s-1');
    if (!snap) {
      return;
    }
    phases.push(snap.phase);
    if (snap.phase === 'live') {
      liveRequests.push(snap.requests);
    }
  });
  const stop = trajectory.observe('s-1', '');
  onTestFinished(() => {
    stop();
    unsubscribe();
  });

  await vi.waitFor(() => expect(calls).toBe(1));
  await vi.waitFor(() => expect(liveRequests).toHaveLength(1));

  // Unchanged 304 poll must not publish redundant live request arrays.
  await vi.advanceTimersByTimeAsync(1_500);
  await vi.waitFor(() => expect(calls).toBe(2));
  await Promise.resolve();
  expect(liveRequests).toHaveLength(1);

  // Error transitions to reconnecting, and a subsequent 304 recovers back to live.
  await vi.advanceTimersByTimeAsync(1_500);
  await vi.waitFor(() => expect(phases.at(-1)).toBe('reconnecting'));

  await vi.advanceTimersByTimeAsync(1_500);
  await vi.waitFor(() => expect(phases.at(-1)).toBe('live'));
  expect(liveRequests).toHaveLength(2);
});

test('conversation usage observer publishes a single session snapshot across an unchanged 304 poll', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers();
  environmentManager.setIsServer(() => false);
  const controller = new AbortController();
  const queryClient = createHostQueryClient();
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
  onTestFinished(() => {
    controller.abort();
    queryClient.clear();
    environmentManager.setIsServer(() => true);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  let usageCalls = 0;
  const usage: ConversationUsage = {
    turns: 1,
    steps: 1,
    modelMs: null,
    toolMs: null,
    averageFirstOutputMs: null,
    outputTokensPerSecond: null,
    tokens: 120,
    input: 100,
    output: 20,
    cacheRead: 50,
    cacheWrite: 0,
  };
  const fetchHost = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
    if (url.pathname === '/api/conversations/s-1/usage') {
      usageCalls += 1;
      if (usageCalls === 1) {
        return Promise.resolve(Response.json(usage, { headers: { ETag: '"u1"' } }));
      }
      return Promise.resolve(new Response(null, { status: 304 }));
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

  const request: HostRequest = () => Promise.resolve({ workspaces: [], sessions: [] });

  const saved: SessionSummary = {
    id: 's-1',
    title: 'Saved',
    workspaceId: 'ws-1',
    agentPresetId: 'preset',
    agentPresetName: 'Standard',
    agentPresetVersion: 1,
    agentPresetCapabilities: [],
    runSettings: { model: 'provider/m', effort: 'default' },
    accessMode: 'read-only',
  };

  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost,
    queryClient,
    sessions: [saved],
    workspaces: createConnectedWorkspaces(request, [{ id: 'ws-1', name: 'WS', path: '/ws' }]),
    agentPresets: createConnectedAgentPresets(
      request,
      { presets: [], capabilities: [], defaultPresetId: null },
      queryClient,
    ),
    modelProviders: createConnectedModelProviders(
      request,
      { models: [], defaultModel: null },
      queryClient,
    ),
  });

  const sessionSnapshots: unknown[] = [];
  const unsubscribe = client.subscribe(() => {
    sessionSnapshots.push(client.getSnapshot().sessions);
  });
  const stop = client.observeUsage?.('s-1');
  onTestFinished(() => {
    stop?.();
    unsubscribe();
  });

  await vi.waitFor(() => expect(usageCalls).toBe(1));
  await vi.waitFor(() =>
    expect(client.getSnapshot().sessions.find(({ id }) => id === 's-1')?.usage).toEqual(usage),
  );
  const countAfterFirst = sessionSnapshots.length;

  await vi.advanceTimersByTimeAsync(1_500);
  await vi.waitFor(() => expect(usageCalls).toBe(2));
  await Promise.resolve();
  expect(sessionSnapshots).toHaveLength(countAfterFirst);
});

test('trajectory observer recovers after clearing a cached search, cancelling loadEarlier, and retrying failed pagination', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers();
  environmentManager.setIsServer(() => false);
  const controller = new AbortController();
  const queryClient = createHostQueryClient();
  onTestFinished(() => {
    controller.abort();
    queryClient.clear();
    environmentManager.setIsServer(() => true);
    vi.useRealTimers();
  });

  const basePage = {
    before: 2,
    requests: [
      {
        turn: 2,
        precedingModelRequests: 1,
        request: {
          id: 'sub-2',
          status: 'completed',
          records: [{ id: 'u-2', kind: 'user', text: 'Latest turn' }],
        },
      },
    ],
  };
  const filteredPage = { before: null, requests: [] };
  const earlierPage = {
    before: null,
    requests: [
      {
        turn: 1,
        precedingModelRequests: 0,
        request: {
          id: 'sub-1',
          status: 'completed',
          records: [{ id: 'u-1', kind: 'user', text: 'Earlier turn' }],
        },
      },
    ],
  };

  let earlierMode: 'hang' | 'fail' | 'succeed' = 'hang';
  let latestCalls = 0;

  const fetchHost = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
    const q = url.searchParams.get('q') ?? '';
    const before = url.searchParams.get('before');
    if (before === '2') {
      if (earlierMode === 'hang') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      if (earlierMode === 'fail') {
        return Promise.resolve(new Response(null, { status: 503 }));
      }
      return Promise.resolve(Response.json(earlierPage));
    }
    if (q === 'needle') {
      return Promise.resolve(Response.json(filteredPage));
    }
    latestCalls += 1;
    if (init?.headers && new Headers(init.headers).get('If-None-Match') === '"v1"') {
      return Promise.resolve(new Response(null, { status: 304 }));
    }
    return Promise.resolve(Response.json(basePage, { headers: { ETag: '"v1"' } }));
  });

  const trajectory = createConnectedTrajectory(controller.signal, fetchHost, queryClient);

  // 1. Load unfiltered history, search, then clear search back to the cached query.
  let stop = trajectory.observe('s-1', '');
  await vi.waitFor(() => expect(trajectory.getSnapshot('s-1')?.phase).toBe('live'));
  expect(trajectory.getSnapshot('s-1')?.requests).toHaveLength(1);

  stop();
  stop = trajectory.observe('s-1', 'needle');
  await vi.waitFor(() => expect(trajectory.getSnapshot('s-1')?.phase).toBe('live'));
  expect(trajectory.getSnapshot('s-1')?.requests).toHaveLength(0);

  stop();
  stop = trajectory.observe('s-1', '');
  await vi.waitFor(() => expect(trajectory.getSnapshot('s-1')?.phase).toBe('live'));
  expect(trajectory.getSnapshot('s-1')?.requests.map((r) => r.request.id)).toEqual(['sub-2']);

  // 2. Cancel an in-flight loadEarlier and reopen the unchanged history -> loadingEarlier clears.
  trajectory.loadEarlier('s-1');
  expect(trajectory.getSnapshot('s-1')?.loadingEarlier).toBe(true);
  stop();
  expect(trajectory.getSnapshot('s-1')?.loadingEarlier).toBe(false);

  const callsBeforeReopen = latestCalls;
  stop = trajectory.observe('s-1', '');
  await vi.waitFor(() => expect(latestCalls).toBeGreaterThan(callsBeforeReopen));
  await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(trajectory.getSnapshot('s-1')?.phase).toBe('live');
  expect(trajectory.getSnapshot('s-1')?.loadingEarlier).toBe(false);

  // 3. Failed loadEarlier sets reconnecting; unchanged 304 latest poll and retry both restore live.
  earlierMode = 'fail';
  trajectory.loadEarlier('s-1');
  await vi.waitFor(() => expect(trajectory.getSnapshot('s-1')?.phase).toBe('reconnecting'));

  const callsBeforePoll = latestCalls;
  await vi.advanceTimersByTimeAsync(1_500);
  await vi.waitFor(() => expect(latestCalls).toBeGreaterThan(callsBeforePoll));
  await vi.waitFor(() => expect(trajectory.getSnapshot('s-1')?.phase).toBe('live'));

  // Fail once more, then retry successfully -> immediately live with both pages.
  trajectory.loadEarlier('s-1');
  await vi.waitFor(() => expect(trajectory.getSnapshot('s-1')?.phase).toBe('reconnecting'));

  earlierMode = 'succeed';
  trajectory.loadEarlier('s-1');
  await vi.waitFor(() => {
    const snap = trajectory.getSnapshot('s-1');
    expect(snap?.phase).toBe('live');
    expect(snap?.requests.map((r) => r.request.id)).toEqual(['sub-1', 'sub-2']);
  });

  stop();
});

test('successful earlier-page pagination preserves reconnecting when the latest-page poll is failing', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers();
  environmentManager.setIsServer(() => false);
  const controller = new AbortController();
  const queryClient = createHostQueryClient();
  onTestFinished(() => {
    controller.abort();
    queryClient.clear();
    environmentManager.setIsServer(() => true);
    vi.useRealTimers();
  });

  const pendingEarlier = deferred<Response>();
  let latestCalls = 0;
  const fetchHost = vi.fn<typeof fetch>((input) => {
    const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
    if (url.searchParams.get('before') === '2') {
      return pendingEarlier.promise;
    }
    latestCalls += 1;
    if (latestCalls === 1) {
      return Promise.resolve(
        Response.json(
          {
            before: 2,
            requests: [
              {
                turn: 2,
                precedingModelRequests: 1,
                request: {
                  id: 'sub-2',
                  status: 'completed',
                  records: [{ id: 'u-2', kind: 'user', text: 'Latest' }],
                },
              },
            ],
          },
          { headers: { ETag: '"v1"' } },
        ),
      );
    }
    return Promise.resolve(new Response(null, { status: 503 }));
  });

  const trajectory = createConnectedTrajectory(controller.signal, fetchHost, queryClient);
  const stop = trajectory.observe('s-1', '');
  onTestFinished(() => stop());

  await vi.waitFor(() => expect(trajectory.getSnapshot('s-1')?.phase).toBe('live'));

  // Start earlier-page load, then fail a concurrent latest-page poll with 503.
  trajectory.loadEarlier('s-1');
  await vi.advanceTimersByTimeAsync(1_500);
  await vi.waitFor(() => expect(trajectory.getSnapshot('s-1')?.phase).toBe('reconnecting'));

  // Completing the earlier-page request appends records while keeping phase=reconnecting.
  pendingEarlier.resolve(
    Response.json({
      before: null,
      requests: [
        {
          turn: 1,
          precedingModelRequests: 0,
          request: {
            id: 'sub-1',
            status: 'completed',
            records: [{ id: 'u-1', kind: 'user', text: 'Earlier' }],
          },
        },
      ],
    }),
  );

  await vi.waitFor(() =>
    expect(trajectory.getSnapshot('s-1')?.requests.map((r) => r.request.id)).toEqual([
      'sub-1',
      'sub-2',
    ]),
  );
  expect(trajectory.getSnapshot('s-1')?.phase).toBe('reconnecting');
});

test('updates defaultAccessMode and lists workspace files through connected conversation client', async () => {
  const controller = new AbortController();
  const requests: Array<{ path: string; method?: string; body?: unknown }> = [];

  const request: HostRequest = (path, body, method) => {
    requests.push({ path, method, body });
    if (path === '/api/conversations/default-access-mode' && method === 'PUT') {
      return Promise.resolve({ mode: 'workspace-write' });
    }
    if (path.startsWith('/api/workspaces/ws-1/files') && method === 'GET') {
      return Promise.resolve({
        items: [{ path: 'src/app.ts', kind: 'file' }],
        truncated: false,
      });
    }
    return Promise.reject(new Error(`Unexpected request: ${method} ${path}`));
  };

  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost: () => Promise.resolve(new Response(null, { status: 404 })),
    sessions: [],
    defaultAccessMode: 'read-only',
    workspaces: createConnectedWorkspaces(request, [{ id: 'ws-1', name: 'Repo', path: '/repo' }]),
    agentPresets: createConnectedAgentPresets(request, {
      presets: [],
      capabilities: [],
      defaultPresetId: null,
    }),
    modelProviders: createConnectedModelProviders(request, { models: [], defaultModel: null }),
  });

  expect(client.getSnapshot().defaultAccessMode).toBe('read-only');
  await client.setDefaultAccessMode?.('workspace-write');
  expect(client.getSnapshot().defaultAccessMode).toBe('workspace-write');

  const listing = await client.listWorkspaceFiles?.('ws-1', 'app', controller.signal);
  expect(listing).toEqual({
    items: [{ path: 'src/app.ts', kind: 'file' }],
    truncated: false,
  });
  expect(requests).toContainEqual({
    path: '/api/conversations/default-access-mode',
    method: 'PUT',
    body: { mode: 'workspace-write' },
  });
  controller.abort();
});

test('keeps bound draft access mode visible when default permission changes after uncertain creation failure', async () => {
  const controller = new AbortController();
  const createdModes: unknown[] = [];

  const request: HostRequest = (path, body, method) => {
    if (path === '/api/conversations' && (!method || method === 'POST')) {
      createdModes.push(
        body && typeof body === 'object' && 'accessMode' in body ? body.accessMode : undefined,
      );
      return Promise.reject(new TypeError('network interrupted'));
    }
    if (path === '/api/conversations/default-access-mode' && method === 'PUT') {
      return Promise.resolve({ mode: 'read-only' });
    }
    return Promise.reject(new Error(`Unexpected request: ${method} ${path}`));
  };

  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost: () => Promise.resolve(new Response(null, { status: 404 })),
    sessions: [],
    defaultAccessMode: 'full-access',
    workspaces: createConnectedWorkspaces(request, [{ id: 'ws-1', name: 'Repo', path: '/repo' }]),
    agentPresets: createConnectedAgentPresets(request, {
      presets: [
        {
          id: 'standard',
          version: 1,
          name: 'Standard',
          description: '',
          instructions: 'Help.',
          capabilities: ['file.read', 'file.write', 'shell'],
        },
      ],
      capabilities: [
        { id: 'file.read', name: 'Read', description: '', access: 'files' },
        { id: 'file.write', name: 'Write', description: '', access: 'file-write' },
        { id: 'shell', name: 'Shell', description: '', access: 'shell' },
      ],
      defaultPresetId: 'standard',
    }),
    modelProviders: createConnectedModelProviders(request, {
      models: [{ id: 'provider/m', name: 'Model', efforts: [], providerName: 'Provider' }],
      defaultModel: 'provider/m',
    }),
  });

  const draftId = client.initialSessionId;
  expect(draftId).toBeDefined();
  if (!draftId) {
    throw new Error('Expected initial draft id');
  }
  client.setDraft(draftId, 'First try');
  await expect(client.send(draftId, { mode: 'Standard mode', attachments: [] })).rejects.toThrow(
    'network interrupted',
  );

  await client.setDefaultAccessMode?.('read-only');
  const lockedDraft = client.getSnapshot().sessions.find(({ id }) => id === draftId);
  expect(lockedDraft?.savingDraft).toBe(true);
  expect(lockedDraft?.boundAccessMode).toBe('full-access');
  expect(lockedDraft?.accessMode).toBeUndefined();

  await expect(client.send(draftId, { mode: 'Standard mode', attachments: [] })).rejects.toThrow(
    'network interrupted',
  );
  expect(createdModes).toEqual(['full-access', 'full-access']);
  controller.abort();
});

test('releases inherited permission binding after definitive HTTP 400 and 409 rejections', async () => {
  const controller = new AbortController();
  const createdRequests: Array<{ accessMode?: unknown; agentPresetVersion?: unknown }> = [];
  let presetCapabilities: string[] = ['file.read', 'file.write', 'shell'];
  let defaultMode: 'full-access' | 'workspace-write' | 'read-only' = 'full-access';
  let attempt = 0;

  const request: HostRequest = (path, body, method) => {
    if (path === '/api/conversations' && (!method || method === 'POST')) {
      attempt += 1;
      createdRequests.push({
        accessMode:
          body && typeof body === 'object' && 'accessMode' in body ? body.accessMode : undefined,
        agentPresetVersion:
          body && typeof body === 'object' && 'agentPresetVersion' in body
            ? body.agentPresetVersion
            : undefined,
      });
      if (attempt === 1) {
        return Promise.reject(new HostRequestError(400, 'Bad request'));
      }
      if (attempt === 2) {
        presetCapabilities = ['file.read', 'file.write'];
        return Promise.reject(new HostRequestError(409, 'Preset updated'));
      }
      return Promise.reject(new HostRequestError(400, 'Stop test'));
    }
    if (path === '/api/agent-presets' && (!method || method === 'GET')) {
      return Promise.resolve({
        presets: [
          {
            id: 'standard',
            version: 2,
            name: 'Standard',
            description: '',
            instructions: 'Help.',
            capabilities: presetCapabilities,
          },
        ],
        capabilities: [
          { id: 'file.read', name: 'Read', description: '', access: 'files' },
          { id: 'file.write', name: 'Write', description: '', access: 'file-write' },
          { id: 'shell', name: 'Shell', description: '', access: 'shell' },
        ],
        defaultPresetId: 'standard',
      });
    }
    if (path === '/api/conversations/default-access-mode' && method === 'PUT') {
      const nextMode = body && typeof body === 'object' && 'mode' in body ? body.mode : undefined;
      if (
        nextMode === 'read-only' ||
        nextMode === 'workspace-write' ||
        nextMode === 'full-access'
      ) {
        defaultMode = nextMode;
      }
      return Promise.resolve({ mode: defaultMode });
    }
    return Promise.reject(new Error(`Unexpected request: ${method} ${path}`));
  };

  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost: () => Promise.resolve(new Response(null, { status: 404 })),
    sessions: [],
    defaultAccessMode: 'full-access',
    workspaces: createConnectedWorkspaces(request, [{ id: 'ws-1', name: 'Repo', path: '/repo' }]),
    agentPresets: createConnectedAgentPresets(request, {
      presets: [
        {
          id: 'standard',
          version: 1,
          name: 'Standard',
          description: '',
          instructions: 'Help.',
          capabilities: presetCapabilities,
        },
      ],
      capabilities: [
        { id: 'file.read', name: 'Read', description: '', access: 'files' },
        { id: 'file.write', name: 'Write', description: '', access: 'file-write' },
        { id: 'shell', name: 'Shell', description: '', access: 'shell' },
      ],
      defaultPresetId: 'standard',
    }),
    modelProviders: createConnectedModelProviders(request, {
      models: [{ id: 'provider/m', name: 'Model', efforts: [], providerName: 'Provider' }],
      defaultModel: 'provider/m',
    }),
  });

  const draftId = client.initialSessionId;
  expect(draftId).toBeDefined();
  if (!draftId) {
    throw new Error('Expected initial draft id');
  }
  client.setDraft(draftId, 'Retry after definitive rejection');

  // 1. Definitive HTTP 400 releases temporary full-access binding; lowering default to read-only applies.
  await expect(client.send(draftId, { mode: 'Standard mode', attachments: [] })).rejects.toThrow(
    'Bad request',
  );
  const after400 = client.getSnapshot().sessions.find(({ id }) => id === draftId);
  expect(after400?.savingDraft).toBe(false);
  expect(after400?.boundAccessMode).toBeUndefined();
  expect(after400?.accessMode).toBeUndefined();

  await client.setDefaultAccessMode?.('read-only');
  await expect(client.send(draftId, { mode: 'Standard mode', attachments: [] })).rejects.toThrow(
    'Preset updated',
  );

  // 2. After HTTP 409 refreshes preset to version 2 without shell and default becomes workspace-write, retry submits workspace-write.
  await client.setDefaultAccessMode?.('workspace-write');
  await expect(client.send(draftId, { mode: 'Standard mode', attachments: [] })).rejects.toThrow(
    'Stop test',
  );
  expect(createdRequests).toEqual([
    { accessMode: 'full-access', agentPresetVersion: 1 },
    { accessMode: 'read-only', agentPresetVersion: 1 },
    { accessMode: 'workspace-write', agentPresetVersion: 2 },
  ]);
  controller.abort();
});

test('falls back to read-only on unsupported explicit permission, releases binding on 502/503, and reconciles on 409', async () => {
  const controller = new AbortController();
  const createdModes: unknown[] = [];
  let presetCapabilities: string[] = ['file.read', 'file.write', 'shell'];
  let defaultMode: 'full-access' | 'read-only' = 'full-access';
  let committedSession: SessionSummary | undefined;
  let attempt = 0;

  const request: HostRequest = (path, body, method) => {
    if (path === '/api/conversations' && method === 'GET') {
      return Promise.resolve({
        workspaces: [{ id: 'ws-1', name: 'Repo', path: '/repo' }],
        sessions: committedSession ? [committedSession] : [],
        models: [{ id: 'provider/m', name: 'Model', efforts: [], providerName: 'Provider' }],
        defaultModel: 'provider/m',
        defaultAccessMode: defaultMode,
      });
    }
    if (path === '/api/conversations' && (!method || method === 'POST')) {
      attempt += 1;
      createdModes.push(
        body && typeof body === 'object' && 'accessMode' in body ? body.accessMode : undefined,
      );
      if (attempt === 1) {
        // Remove file.write while keeping shell; explicit workspace-write must fall back to read-only, never full-access.
        presetCapabilities = ['file.read', 'shell'];
        return Promise.reject(new HostRequestError(409, 'Preset updated'));
      }
      if (attempt === 2) {
        return Promise.reject(
          new HostRequestError(503, 'A capability used by this preset is unavailable.'),
        );
      }
      if (attempt === 3) {
        // Simulate Host having committed full-access before proxy returned 502.
        const id = body && typeof body === 'object' && 'id' in body ? String(body.id) : 'draft';
        committedSession = {
          id,
          title: null,
          workspaceId: 'ws-1',
          agentPresetId: 'standard',
          agentPresetName: 'Standard',
          agentPresetVersion: 2,
          agentPresetCapabilities: presetCapabilities,
          runSettings: { model: 'provider/m', effort: 'default' },
          accessMode: 'full-access',
          createdOrder: 1,
          pinnedAt: null,
          archivedAt: null,
        };
        return Promise.reject(new HostRequestError(502, 'Bad Gateway'));
      }
      // Host sameSession guard rejects mismatched accessMode retry with 409.
      return Promise.reject(
        new HostRequestError(409, 'This session already uses a different configuration.'),
      );
    }
    if (path === '/api/agent-presets' && (!method || method === 'GET')) {
      return Promise.resolve({
        presets: [
          {
            id: 'standard',
            version: 2,
            name: 'Standard',
            description: '',
            instructions: 'Help.',
            capabilities: presetCapabilities,
          },
        ],
        capabilities: [
          { id: 'file.read', name: 'Read', description: '', access: 'files' },
          { id: 'file.write', name: 'Write', description: '', access: 'file-write' },
          { id: 'shell', name: 'Shell', description: '', access: 'shell' },
        ],
        defaultPresetId: 'standard',
      });
    }
    if (path === '/api/conversations/default-access-mode' && method === 'PUT') {
      defaultMode = 'read-only';
      return Promise.resolve({ mode: defaultMode });
    }
    return Promise.reject(new Error(`Unexpected request: ${method} ${path}`));
  };

  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost: () => Promise.resolve(new Response(null, { status: 404 })),
    sessions: [],
    defaultAccessMode: 'full-access',
    workspaces: createConnectedWorkspaces(request, [{ id: 'ws-1', name: 'Repo', path: '/repo' }]),
    agentPresets: createConnectedAgentPresets(request, {
      presets: [
        {
          id: 'standard',
          version: 1,
          name: 'Standard',
          description: '',
          instructions: 'Help.',
          capabilities: presetCapabilities,
        },
      ],
      capabilities: [
        { id: 'file.read', name: 'Read', description: '', access: 'files' },
        { id: 'file.write', name: 'Write', description: '', access: 'file-write' },
        { id: 'shell', name: 'Shell', description: '', access: 'shell' },
      ],
      defaultPresetId: 'standard',
    }),
    modelProviders: createConnectedModelProviders(request, {
      models: [{ id: 'provider/m', name: 'Model', efforts: [], providerName: 'Provider' }],
      defaultModel: 'provider/m',
    }),
  });

  const draftId = client.initialSessionId;
  expect(draftId).toBeDefined();
  if (!draftId) {
    throw new Error('Expected initial draft id');
  }
  await client.setAccessMode?.(draftId, 'workspace-write');
  client.setDraft(draftId, 'Keep restricted');

  // 1. 409 drops file.write while shell remains; retry must fall back to read-only (never escalate to full-access).
  await expect(client.send(draftId, { mode: 'Standard mode', attachments: [] })).rejects.toThrow(
    'Preset updated',
  );
  // 2. Host 503 capability-unavailable releases draft binding immediately so user can recover.
  await expect(client.send(draftId, { mode: 'Standard mode', attachments: [] })).rejects.toThrow(
    'capability',
  );
  expect(client.getSnapshot().sessions.find(({ id }) => id === draftId)?.savingDraft).toBe(false);

  // 3. Post-commit 502 releases binding; after default drops to read-only, Host 409 stops delivery and reconciles committed Full access session.
  const secondDraft = await client.createSession('ws-1');
  client.setDraft(secondDraft, 'Gateway ambiguous');
  await expect(
    client.send(secondDraft, { mode: 'Standard mode', attachments: [] }),
  ).rejects.toThrow('Bad Gateway');
  expect(client.getSnapshot().sessions.find(({ id }) => id === secondDraft)?.savingDraft).toBe(
    false,
  );

  await client.setDefaultAccessMode?.('read-only');
  await expect(
    client.send(secondDraft, { mode: 'Standard mode', attachments: [] }),
  ).rejects.toThrow('different configuration');

  const reconciled = client.getSnapshot().sessions.find(({ id }) => id === secondDraft);
  expect(reconciled?.isDraft).toBe(false);
  expect(reconciled?.accessMode).toBe('full-access');
  expect(createdModes).toEqual(['workspace-write', 'read-only', 'full-access', 'read-only']);
  controller.abort();
});

test('preserves submitted default permission across concurrent 409 refresh during attachment encoding', async ({
  onTestFinished,
}) => {
  const controller = new AbortController();
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
  onTestFinished(() => {
    controller.abort();
    vi.unstubAllGlobals();
  });

  const createdModes: Array<{ id?: unknown; accessMode?: unknown }> = [];
  const encodeGate = deferred<ArrayBuffer>();

  const request: HostRequest = (path, body, method) => {
    if (path === '/api/conversations' && method === 'GET') {
      return Promise.resolve({
        workspaces: [{ id: 'ws-1', name: 'Repo', path: '/repo' }],
        sessions: [],
        models: [{ id: 'provider/m', name: 'Model', efforts: [], providerName: 'Provider' }],
        defaultModel: 'provider/m',
        defaultAccessMode: 'full-access',
      });
    }
    if (path === '/api/conversations' && (!method || method === 'POST')) {
      const id = body && typeof body === 'object' && 'id' in body ? body.id : undefined;
      const accessMode =
        body && typeof body === 'object' && 'accessMode' in body ? body.accessMode : undefined;
      createdModes.push({ id, accessMode });
      if (createdModes.length === 1) {
        return Promise.reject(new HostRequestError(409, 'Preset conflict'));
      }
      return Promise.reject(new HostRequestError(400, 'Stop test'));
    }
    if (path === '/api/agent-presets' && (!method || method === 'GET')) {
      return Promise.resolve({
        presets: [
          {
            id: 'standard',
            version: 1,
            name: 'Standard',
            description: '',
            instructions: 'Help.',
            capabilities: ['file.read', 'file.write', 'shell'],
          },
        ],
        capabilities: [
          { id: 'file.read', name: 'Read', description: '', access: 'files' },
          { id: 'file.write', name: 'Write', description: '', access: 'file-write' },
          { id: 'shell', name: 'Shell', description: '', access: 'shell' },
        ],
        defaultPresetId: 'standard',
      });
    }
    return Promise.reject(new Error(`Unexpected request: ${method} ${path}`));
  };

  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost: () => Promise.resolve(new Response(null, { status: 404 })),
    sessions: [],
    defaultAccessMode: 'read-only',
    workspaces: createConnectedWorkspaces(request, [{ id: 'ws-1', name: 'Repo', path: '/repo' }]),
    agentPresets: createConnectedAgentPresets(request, {
      presets: [
        {
          id: 'standard',
          version: 1,
          name: 'Standard',
          description: '',
          instructions: 'Help.',
          capabilities: ['file.read', 'file.write', 'shell'],
        },
      ],
      capabilities: [
        { id: 'file.read', name: 'Read', description: '', access: 'files' },
        { id: 'file.write', name: 'Write', description: '', access: 'file-write' },
        { id: 'shell', name: 'Shell', description: '', access: 'shell' },
      ],
      defaultPresetId: 'standard',
    }),
    modelProviders: createConnectedModelProviders(request, {
      models: [{ id: 'provider/m', name: 'Model', efforts: [], providerName: 'Provider' }],
      defaultModel: 'provider/m',
    }),
  });

  const conflictDraft = client.initialSessionId;
  expect(conflictDraft).toBeDefined();
  if (!conflictDraft) {
    throw new Error('Expected initial draft id');
  }
  const pdfDraft = await client.createSession('ws-1');
  const slowPdf = new File(['%PDF-1.4'], 'report.pdf', { type: 'application/pdf' });
  vi.spyOn(slowPdf, 'arrayBuffer').mockReturnValue(encodeGate.promise);
  expect(client.addDraftAttachments?.(pdfDraft, [slowPdf])).toBeUndefined();
  client.setDraft(pdfDraft, 'Inspect PDF under read-only');

  // Start sending pdfDraft while defaultAccessMode is read-only.
  const pdfSend = client.send(pdfDraft, { mode: 'Standard mode', attachments: [] });

  // Meanwhile another draft hits 409 and refreshes catalog, bringing remote defaultAccessMode=full-access.
  client.setDraft(conflictDraft, 'Trigger conflict');
  await expect(
    client.send(conflictDraft, { mode: 'Standard mode', attachments: [] }),
  ).rejects.toThrow('Preset conflict');
  expect(client.getSnapshot().defaultAccessMode).toBe('full-access');

  // Finish encoding pdfDraft; it must still request read-only, never escalate to full-access.
  encodeGate.resolve(new TextEncoder().encode('%PDF-1.4').buffer);
  await expect(pdfSend).rejects.toThrow('Stop test');
  expect(createdModes).toEqual([
    { id: conflictDraft, accessMode: 'read-only' },
    { id: pdfDraft, accessMode: 'read-only' },
  ]);
});

test('reconciles a post-commit 502 draft into its archived session when its workspace is removed', async () => {
  const controller = new AbortController();
  let committedSession: SessionSummary | undefined;

  const request: HostRequest = (path, body, method) => {
    if (path === '/api/conversations' && method === 'GET') {
      return Promise.resolve({
        workspaces: [],
        sessions: committedSession ? [committedSession] : [],
        models: [{ id: 'provider/m', name: 'Model', efforts: [], providerName: 'Provider' }],
        defaultModel: 'provider/m',
        defaultAccessMode: 'read-only',
      });
    }
    if (path === '/api/conversations' && (!method || method === 'POST')) {
      const id = body && typeof body === 'object' && 'id' in body ? String(body.id) : 'draft';
      committedSession = {
        id,
        title: null,
        workspaceId: 'ws-1',
        agentPresetId: 'standard',
        agentPresetName: 'Standard',
        agentPresetVersion: 1,
        agentPresetCapabilities: [],
        runSettings: { model: 'provider/m', effort: 'default' },
        accessMode: 'read-only',
        createdOrder: 1,
        pinnedAt: null,
        archivedAt: '2026-12-20T00:00:00.000Z',
      };
      return Promise.reject(new HostRequestError(502, 'Bad Gateway'));
    }
    return Promise.reject(new Error(`Unexpected request: ${method} ${path}`));
  };

  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost: () => Promise.resolve(new Response(null, { status: 404 })),
    sessions: [],
    defaultAccessMode: 'read-only',
    workspaces: createConnectedWorkspaces(request, [{ id: 'ws-1', name: 'Repo', path: '/repo' }]),
    agentPresets: createConnectedAgentPresets(request, {
      presets: [
        {
          id: 'standard',
          version: 1,
          name: 'Standard',
          description: '',
          instructions: 'Help.',
          capabilities: [],
        },
      ],
      capabilities: [],
      defaultPresetId: 'standard',
    }),
    modelProviders: createConnectedModelProviders(request, {
      models: [{ id: 'provider/m', name: 'Model', efforts: [], providerName: 'Provider' }],
      defaultModel: 'provider/m',
    }),
  });

  const draftId = client.initialSessionId;
  expect(draftId).toBeDefined();
  if (!draftId) {
    throw new Error('Expected initial draft id');
  }
  client.setDraft(draftId, 'Committed before 502');
  await expect(client.send(draftId, { mode: 'Standard mode', attachments: [] })).rejects.toThrow(
    'Bad Gateway',
  );

  client.pruneWorkspaceSessions?.('ws-1');
  await vi.waitFor(() => {
    const recovered = client.getSnapshot().sessions.find(({ id }) => id === draftId);
    expect(recovered?.isDraft).toBe(false);
    expect(recovered?.archivedAt).toBe('2026-12-20T00:00:00.000Z');
    expect(recovered?.draft).toBe('Committed before 502');
  });
  controller.abort();
});

test('captures effective read-only permission before encoding so preset capability expansion cannot escalate', async ({
  onTestFinished,
}) => {
  const controller = new AbortController();
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
  onTestFinished(() => {
    controller.abort();
    vi.unstubAllGlobals();
  });

  const createdModes: unknown[] = [];
  const encodeGate = deferred<ArrayBuffer>();

  const request: HostRequest = (path, body, method) => {
    if (path === '/api/conversations' && (!method || method === 'POST')) {
      createdModes.push(
        body && typeof body === 'object' && 'accessMode' in body ? body.accessMode : undefined,
      );
      return Promise.reject(new HostRequestError(400, 'Stop test'));
    }
    if (path === '/api/agent-presets' && (!method || method === 'GET')) {
      // Preset gains write and shell capabilities while PDF is still encoding.
      return Promise.resolve({
        presets: [
          {
            id: 'standard',
            version: 2,
            name: 'Standard',
            description: '',
            instructions: 'Help.',
            capabilities: ['file.read', 'file.write', 'shell'],
          },
        ],
        capabilities: [
          { id: 'file.read', name: 'Read', description: '', access: 'files' },
          { id: 'file.write', name: 'Write', description: '', access: 'file-write' },
          { id: 'shell', name: 'Shell', description: '', access: 'shell' },
        ],
        defaultPresetId: 'standard',
      });
    }
    if (path === '/api/conversations/default-access-mode' && method === 'PUT') {
      return Promise.resolve({ mode: 'read-only' });
    }
    return Promise.reject(new Error(`Unexpected request: ${method} ${path}`));
  };

  const agentPresets = createConnectedAgentPresets(request, {
    presets: [
      {
        id: 'standard',
        version: 1,
        name: 'Standard',
        description: '',
        instructions: 'Help.',
        capabilities: ['file.read'],
      },
    ],
    capabilities: [
      { id: 'file.read', name: 'Read', description: '', access: 'files' },
      { id: 'file.write', name: 'Write', description: '', access: 'file-write' },
      { id: 'shell', name: 'Shell', description: '', access: 'shell' },
    ],
    defaultPresetId: 'standard',
  });

  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost: () => Promise.resolve(new Response(null, { status: 404 })),
    sessions: [],
    defaultAccessMode: 'full-access',
    workspaces: createConnectedWorkspaces(request, [{ id: 'ws-1', name: 'Repo', path: '/repo' }]),
    agentPresets,
    modelProviders: createConnectedModelProviders(request, {
      models: [{ id: 'provider/m', name: 'Model', efforts: [], providerName: 'Provider' }],
      defaultModel: 'provider/m',
    }),
  });

  const draftId = client.initialSessionId;
  expect(draftId).toBeDefined();
  if (!draftId) {
    throw new Error('Expected initial draft id');
  }
  const slowPdf = new File(['%PDF-1.4'], 'report.pdf', { type: 'application/pdf' });
  vi.spyOn(slowPdf, 'arrayBuffer').mockReturnValue(encodeGate.promise);
  expect(client.addDraftAttachments?.(draftId, [slowPdf])).toBeUndefined();
  client.setDraft(draftId, 'Inspect under read-only preset');

  // Effective permission at submission time is read-only (preset only has file.read).
  const sendPromise = client.send(draftId, { mode: 'Standard mode', attachments: [] });
  const inFlight = client.getSnapshot().sessions.find(({ id }) => id === draftId);
  expect(inFlight?.savingDraft).toBe(true);
  expect(inFlight?.boundAccessMode).toBe('read-only');

  // Preset expands to include shell while default drops to read-only during encoding.
  await agentPresets.refresh();
  await client.setDefaultAccessMode?.('read-only');

  encodeGate.resolve(new TextEncoder().encode('%PDF-1.4').buffer);
  await expect(sendPromise).rejects.toThrow('Stop test');
  expect(createdModes).toEqual(['read-only']);
});

test('retries catalog reconciliation on second workspace removal for already-detached bound drafts', async () => {
  const controller = new AbortController();
  let catalogReads = 0;

  const request: HostRequest = (path, _body, method) => {
    if (path === '/api/conversations' && (!method || method === 'POST')) {
      return Promise.reject(new TypeError('network dropped'));
    }
    if (path === '/api/conversations' && method === 'GET') {
      catalogReads += 1;
      if (catalogReads === 1) {
        return Promise.reject(new TypeError('transient catalog failure'));
      }
      return Promise.resolve({
        workspaces: [],
        sessions: [],
        models: [{ id: 'provider/m', name: 'Model', efforts: [], providerName: 'Provider' }],
        defaultModel: 'provider/m',
        defaultAccessMode: 'read-only',
      });
    }
    return Promise.reject(new Error(`Unexpected request: ${method} ${path}`));
  };

  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost: () => Promise.resolve(new Response(null, { status: 404 })),
    sessions: [],
    defaultAccessMode: 'read-only',
    workspaces: createConnectedWorkspaces(request, [{ id: 'ws-1', name: 'Repo', path: '/repo' }]),
    agentPresets: createConnectedAgentPresets(request, {
      presets: [
        {
          id: 'standard',
          version: 1,
          name: 'Standard',
          description: '',
          instructions: 'Help.',
          capabilities: [],
        },
      ],
      capabilities: [],
      defaultPresetId: 'standard',
    }),
    modelProviders: createConnectedModelProviders(request, {
      models: [{ id: 'provider/m', name: 'Model', efforts: [], providerName: 'Provider' }],
      defaultModel: 'provider/m',
    }),
  });

  const draftId = client.initialSessionId;
  expect(draftId).toBeDefined();
  if (!draftId) {
    throw new Error('Expected initial draft id');
  }
  client.setDraft(draftId, 'Lost network');
  await expect(client.send(draftId, { mode: 'Standard mode', attachments: [] })).rejects.toThrow(
    'network dropped',
  );

  // First removal detaches the draft while catalog read fails transiently.
  client.pruneWorkspaceSessions?.('ws-1');
  await vi.waitFor(() => expect(catalogReads).toBe(1));
  expect(client.getSnapshot().sessions.find(({ id }) => id === draftId)?.workspaceId).toBeNull();
  expect(client.getSnapshot().sessions.find(({ id }) => id === draftId)?.savingDraft).toBe(true);

  // Second removal of the same workspace must retry reconciliation via retained binding and unlock.
  client.pruneWorkspaceSessions?.('ws-1');
  await vi.waitFor(() => {
    expect(catalogReads).toBe(2);
    expect(client.getSnapshot().sessions.find(({ id }) => id === draftId)?.savingDraft).toBe(false);
  });
  controller.abort();
});

test('prevents stale 409 conflict cleanup from releasing a newer retry lock during attachment encoding', async () => {
  const controller = new AbortController();
  const conflictRefreshGate = deferred<void>();
  const encodeGate = deferred<ArrayBuffer>();
  const createdModes: string[] = [];
  let catalogReads = 0;
  let postMessages = 0;

  let draftId = '';

  const request: HostRequest = async (path, body, method) => {
    if (path === '/api/conversations' && (!method || method === 'POST')) {
      const parsed = createSessionSchema.parse(body);
      createdModes.push(parsed.accessMode ?? 'missing');
      throw new HostRequestError(409, 'Conversation already exists with different configuration.');
    }
    if (path === '/api/conversations' && method === 'GET') {
      catalogReads += 1;
      if (catalogReads === 1) {
        await conflictRefreshGate.promise;
      }
      return {
        workspaces: [{ id: 'ws-1', name: 'Repo', path: '/repo' }],
        sessions: [
          {
            id: draftId,
            title: 'Committed Full Access',
            workspaceId: 'ws-1',
            agentPresetId: 'standard',
            agentPresetName: 'Standard',
            agentPresetVersion: 1,
            agentPresetCapabilities: ['file.read', 'file.write', 'shell'],
            runSettings: { model: 'provider/m', effort: 'default' },
            accessMode: 'full-access',
          },
        ],
        models: [{ id: 'provider/m', name: 'Model', efforts: [], providerName: 'Provider' }],
        defaultModel: 'provider/m',
        defaultAccessMode: 'read-only',
      };
    }
    if (path === '/api/agent-presets' && method === 'GET') {
      return {
        presets: [
          {
            id: 'standard',
            version: 1,
            name: 'Standard',
            description: '',
            instructions: 'Help.',
            capabilities: ['file.read', 'file.write', 'shell'],
          },
        ],
        capabilities: [
          { id: 'file.read', name: 'Read', description: '', access: 'files' },
          { id: 'file.write', name: 'Write', description: '', access: 'file-write' },
          { id: 'shell', name: 'Shell', description: '', access: 'shell' },
        ],
        defaultPresetId: 'standard',
      };
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  };

  const fetchHost = vi.fn<typeof fetch>((_input, init) => {
    if (init?.method === 'POST') {
      postMessages += 1;
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost,
    sessions: [],
    defaultAccessMode: 'read-only',
    workspaces: createConnectedWorkspaces(request, [{ id: 'ws-1', name: 'Repo', path: '/repo' }]),
    agentPresets: createConnectedAgentPresets(request, {
      presets: [
        {
          id: 'standard',
          version: 1,
          name: 'Standard',
          description: '',
          instructions: 'Help.',
          capabilities: ['file.read', 'file.write', 'shell'],
        },
      ],
      capabilities: [
        { id: 'file.read', name: 'Read', description: '', access: 'files' },
        { id: 'file.write', name: 'Write', description: '', access: 'file-write' },
        { id: 'shell', name: 'Shell', description: '', access: 'shell' },
      ],
      defaultPresetId: 'standard',
    }),
    modelProviders: createConnectedModelProviders(request, {
      models: [{ id: 'provider/m', name: 'Model', efforts: [], providerName: 'Provider' }],
      defaultModel: 'provider/m',
    }),
  });

  draftId = client.initialSessionId ?? '';
  expect(draftId).not.toBe('');

  // Attempt 1 hits 409 and suspends inside delayed catalog reconciliation.
  client.setDraft(draftId, 'Read-only attempt');
  const firstAttempt = client.send(draftId, { mode: 'Standard mode', attachments: [] });
  await vi.waitFor(() => expect(catalogReads).toBe(1));

  // While attempt 1 is still reconciling, attempt 2 starts encoding a PDF under read-only.
  const slowPdf = new File(['%PDF-1.4'], 'retry.pdf', { type: 'application/pdf' });
  vi.spyOn(slowPdf, 'arrayBuffer').mockReturnValue(encodeGate.promise);
  expect(client.addDraftAttachments?.(draftId, [slowPdf])).toBeUndefined();
  const secondAttempt = client.send(draftId, { mode: 'Standard mode', attachments: [] });

  const lockedForRetry = client.getSnapshot().sessions.find(({ id }) => id === draftId);
  expect(lockedForRetry?.savingDraft).toBe(true);
  expect(lockedForRetry?.submittingDraft).toBe(true);
  expect(lockedForRetry?.boundAccessMode).toBe('read-only');

  // Attempt 1 finishes reconciliation and enters its outer catch: must NOT clear attempt 2's lock.
  conflictRefreshGate.resolve();
  await expect(firstAttempt).rejects.toThrow(/different configuration/i);

  const afterStaleCleanup = client.getSnapshot().sessions.find(({ id }) => id === draftId);
  expect(afterStaleCleanup?.isDraft).toBe(true);
  expect(afterStaleCleanup?.savingDraft).toBe(true);
  expect(afterStaleCleanup?.submittingDraft).toBe(true);
  expect(afterStaleCleanup?.boundAccessMode).toBe('read-only');

  // Another catalog refresh during encoding must still keep the draft protected as read-only.
  await client.refreshCatalog?.();
  expect(catalogReads).toBe(2);
  expect(client.getSnapshot().sessions.find(({ id }) => id === draftId)?.isDraft).toBe(true);
  expect(client.getSnapshot().sessions.find(({ id }) => id === draftId)?.boundAccessMode).toBe(
    'read-only',
  );
  encodeGate.resolve(new TextEncoder().encode('%PDF-1.4').buffer);
  await expect(secondAttempt).rejects.toThrow(/different configuration/i);

  // Attempt 2 hit 409 with read-only and never submitted a message to the full-access session.
  expect(createdModes).toEqual(['read-only', 'read-only']);
  expect(postMessages).toBe(0);
  controller.abort();
});

test('coalesces batched SSE message deltas into one animation frame and cancels pending frame on unmount', async ({
  onTestFinished,
}) => {
  const controller = new AbortController();
  let nextFrameId = 1;
  const scheduledFrames = new Map<number, FrameRequestCallback>();
  const cancelledFrames: number[] = [];
  const visibilityListeners = new Set<() => void>();
  let visibilityState: 'visible' | 'hidden' = 'visible';

  vi.stubGlobal('window', {
    location: { origin: 'http://localhost' },
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      const id = nextFrameId++;
      scheduledFrames.set(id, callback);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      cancelledFrames.push(id);
      scheduledFrames.delete(id);
    },
  });
  vi.stubGlobal('document', {
    get visibilityState() {
      return visibilityState;
    },
    addEventListener: (event: string, listener: () => void) => {
      if (event === 'visibilitychange') {
        visibilityListeners.add(listener);
      }
    },
    removeEventListener: (event: string, listener: () => void) => {
      if (event === 'visibilitychange') {
        visibilityListeners.delete(listener);
      }
    },
  });

  onTestFinished(() => {
    controller.abort();
    vi.unstubAllGlobals();
  });

  const encoder = new TextEncoder();
  let sseController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const sseStream = new ReadableStream<Uint8Array>({
    start(streamController) {
      sseController = streamController;
    },
  });

  const request: HostRequest = () => Promise.resolve(undefined);

  const fetchHost: typeof fetch = (input) => {
    const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
    if (url.searchParams.get('view') === 'history') {
      return Promise.resolve(
        Response.json({
          conversationId: 'conv-stream-1',
          incarnation: 'inc-1',
          offset: '0_0',
          messages: [
            {
              id: 'user-1',
              role: 'user',
              purpose: 'user',
              display: 'visible',
              submissionId: 'sub-1',
              timestamp: '2026-12-28T00:00:00.000Z',
              parts: [{ type: 'text', text: 'Hello' }],
            },
          ],
          settlements: [],
        }),
      );
    }
    if (url.searchParams.get('view') === 'updates') {
      return Promise.resolve(
        new Response(sseStream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  };

  const session: SessionSummary = {
    id: 'conv-stream-1',
    workspaceId: 'ws-1',
    title: 'Stream test',
    agentPresetId: 'standard',
    agentPresetName: 'Standard',
    agentPresetVersion: 1,
    agentPresetCapabilities: ['file.read'],
    runSettings: { model: 'provider/m', effort: 'default' },
    accessMode: 'read-only',
  };

  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost,
    sessions: [session],
    workspaces: createConnectedWorkspaces(request, [{ id: 'ws-1', name: 'Repo', path: '/repo' }]),
    agentPresets: createConnectedAgentPresets(request, {
      presets: [],
      capabilities: [],
      defaultPresetId: null,
    }),
    modelProviders: createConnectedModelProviders(request, {
      models: [{ id: 'provider/m', name: 'Model', efforts: [], providerName: 'Provider' }],
      defaultModel: 'provider/m',
    }),
  });

  let publishCount = 0;
  const unsubStore = client.subscribe(() => {
    publishCount += 1;
  });
  onTestFinished(unsubStore);

  const stopObserving = client.observeSession?.('conv-stream-1');
  expect(stopObserving).toBeDefined();

  // Initial history snapshot commits immediately without waiting for rAF.
  await vi.waitFor(() => expect(publishCount).toBe(1));
  expect(scheduledFrames.size).toBe(0);

  // Push one SSE data batch containing message-started + 30 message-delta chunks.
  const batch1 = [
    {
      type: 'message-started',
      conversationId: 'conv-stream-1',
      messageId: 'asst-1',
      submissionId: 'sub-1',
      position: { batch: 1, index: 0 },
    },
    ...Array.from({ length: 30 }, (_, index) => ({
      type: 'message-delta',
      conversationId: 'conv-stream-1',
      messageId: 'asst-1',
      kind: 'text',
      delta: `w${index} `,
      position: { batch: 1, index: index + 1 },
    })),
  ];
  sseController?.enqueue(
    encoder.encode(
      `event: data\ndata:${JSON.stringify(batch1)}\n\nevent: control\ndata:${JSON.stringify({ streamNextOffset: '1_0', upToDate: true })}\n\n`,
    ),
  );

  // All 31 chunks collapse into a single pending rAF callback.
  await vi.waitFor(() => expect(scheduledFrames.size).toBe(1));
  // Drain microtasks so all 31 chunks from batch1 finish reducing into streamState.
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 10);
  });
  expect(publishCount).toBe(1);

  // Fire the single animation frame -> exactly 1 store publish with all 30 deltas concatenated.
  const [[frameId, frameCallback]] = [...scheduledFrames.entries()];
  scheduledFrames.delete(frameId);
  frameCallback(16);

  expect(publishCount).toBe(2);
  const afterBatch1 = client.getSnapshot().sessions.find(({ id }) => id === 'conv-stream-1');
  const assistant1 = afterBatch1?.messages.find((message) => message.role === 'assistant');
  expect(assistant1?.role === 'assistant' ? assistant1.parts[0] : undefined).toMatchObject({
    type: 'text',
    text: Array.from({ length: 30 }, (_, index) => `w${index} `).join(''),
  });

  // Switching tab to hidden while an rAF is pending flushes immediately instead of stalling.
  sseController?.enqueue(
    encoder.encode(
      `event: data\ndata:${JSON.stringify([
        {
          type: 'message-delta',
          conversationId: 'conv-stream-1',
          messageId: 'asst-1',
          kind: 'text',
          delta: 'tail',
          position: { batch: 2, index: 0 },
        },
      ])}\n\nevent: control\ndata:${JSON.stringify({ streamNextOffset: '2_0', upToDate: true })}\n\n`,
    ),
  );
  await vi.waitFor(() => expect(scheduledFrames.size).toBe(1));
  visibilityState = 'hidden';
  for (const listener of visibilityListeners) {
    listener();
  }
  expect(scheduledFrames.size).toBe(0);
  expect(publishCount).toBe(3);

  // While hidden, further updates coalesce via macrotask without scheduling rAF.
  sseController?.enqueue(
    encoder.encode(
      `event: data\ndata:${JSON.stringify([
        {
          type: 'message-delta',
          conversationId: 'conv-stream-1',
          messageId: 'asst-1',
          kind: 'text',
          delta: '-a',
          position: { batch: 3, index: 0 },
        },
        {
          type: 'message-delta',
          conversationId: 'conv-stream-1',
          messageId: 'asst-1',
          kind: 'text',
          delta: '-b',
          position: { batch: 3, index: 1 },
        },
      ])}\n\nevent: control\ndata:${JSON.stringify({ streamNextOffset: '3_0', upToDate: true })}\n\n`,
    ),
  );
  await vi.waitFor(() => expect(publishCount).toBe(4));
  expect(scheduledFrames.size).toBe(0);

  // Unsubscribing while visible cancels any pending rAF cleanly.
  visibilityState = 'visible';
  sseController?.enqueue(
    encoder.encode(
      `event: data\ndata:${JSON.stringify([
        {
          type: 'message-delta',
          conversationId: 'conv-stream-1',
          messageId: 'asst-1',
          kind: 'text',
          delta: 'unmounted',
          position: { batch: 4, index: 0 },
        },
      ])}\n\nevent: control\ndata:${JSON.stringify({ streamNextOffset: '4_0', upToDate: true })}\n\n`,
    ),
  );
  await vi.waitFor(() => expect(scheduledFrames.size).toBe(1));
  stopObserving?.();
  expect(scheduledFrames.size).toBe(0);
  expect(cancelledFrames.length).toBeGreaterThanOrEqual(2);
  expect(publishCount).toBe(4);
});

test('commits submission lifecycle transitions synchronously so double-Esc never sees a stale activeSubmissionId', async ({
  onTestFinished,
}) => {
  const controller = new AbortController();
  const encoder = new TextEncoder();
  let sseController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let nextFrameId = 1;
  const scheduledFrames = new Map<number, FrameRequestCallback>();

  vi.stubGlobal('window', {
    location: { origin: 'http://localhost' },
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      const id = nextFrameId;
      nextFrameId += 1;
      scheduledFrames.set(id, callback);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      scheduledFrames.delete(id);
    },
  });
  vi.stubGlobal('document', {
    visibilityState: 'visible',
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });

  onTestFinished(() => {
    controller.abort();
    vi.unstubAllGlobals();
  });

  const sseStream = new ReadableStream<Uint8Array>({
    start(streamController) {
      sseController = streamController;
    },
  });

  const fetchHost = vi.fn<typeof fetch>((input) => {
    const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
    if (url.searchParams.get('view') === 'history') {
      return Promise.resolve(
        Response.json({
          conversationId: 'conv-transition-1',
          incarnation: 'inc-1',
          offset: '0_0',
          messages: [
            {
              id: 'user-1',
              role: 'user',
              purpose: 'user',
              display: 'visible',
              submissionId: 'sub-1',
              timestamp: '2026-12-28T00:00:00.000Z',
              parts: [{ type: 'text', text: 'First' }],
            },
          ],
          settlements: [],
        }),
      );
    }
    if (url.searchParams.get('view') === 'updates') {
      return Promise.resolve(
        new Response(sseStream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  const request: HostRequest = () => Promise.resolve({});

  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost,
    sessions: [
      {
        id: 'conv-transition-1',
        title: 'Transition test',
        workspaceId: 'workspace',
        agentPresetId: 'preset',
        agentPresetName: 'Standard',
        agentPresetVersion: 1,
        agentPresetCapabilities: [],
        runSettings: { model: 'provider/model', effort: 'default' },
        accessMode: 'read-only',
      },
    ],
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

  const stopObserving = client.observeSession?.('conv-transition-1');
  expect(stopObserving).toBeDefined();

  // Initial hydration commits sub-1 synchronously.
  const findSession = () =>
    client.getSnapshot().sessions.find(({ id }) => id === 'conv-transition-1');

  await vi.waitFor(() => {
    expect(findSession()?.activeSubmissionId).toBe('sub-1');
  });

  // Same-submission delta defers to rAF as expected.
  sseController?.enqueue(
    encoder.encode(
      `event: data\ndata:${JSON.stringify([
        {
          type: 'message-started',
          conversationId: 'conv-transition-1',
          messageId: 'asst-1',
          submissionId: 'sub-1',
          position: { batch: 1, index: 0 },
        },
        {
          type: 'message-delta',
          conversationId: 'conv-transition-1',
          messageId: 'asst-1',
          kind: 'text',
          delta: 'working',
          position: { batch: 1, index: 1 },
        },
      ])}\n\nevent: control\ndata:${JSON.stringify({ streamNextOffset: '1_0', upToDate: true })}\n\n`,
    ),
  );
  await vi.waitFor(() => expect(scheduledFrames.size).toBe(1));

  // Before that rAF fires, sub-1 settles and sub-2 starts -> must flush synchronously and cancel rAF.
  sseController?.enqueue(
    encoder.encode(
      `event: data\ndata:${JSON.stringify([
        {
          type: 'submission-settled',
          conversationId: 'conv-transition-1',
          submissionId: 'sub-1',
          outcome: 'completed',
          position: { batch: 2, index: 0 },
        },
        {
          type: 'message-appended',
          conversationId: 'conv-transition-1',
          message: {
            id: 'user-2',
            role: 'user',
            purpose: 'user',
            display: 'visible',
            submissionId: 'sub-2',
            timestamp: '2026-12-28T00:00:01.000Z',
            parts: [{ type: 'text', text: 'Second' }],
          },
          position: { batch: 2, index: 1 },
        },
      ])}\n\nevent: control\ndata:${JSON.stringify({ streamNextOffset: '2_0', upToDate: true })}\n\n`,
    ),
  );
  await vi.waitFor(() => {
    const session = findSession();
    expect(session?.activeSubmissionId).toBe('sub-2');
    expect(session?.completedSubmissionId).toBe('sub-1');
  });
  expect(scheduledFrames.size).toBe(0);

  // Settling sub-2 back to idle also commits synchronously without waiting for rAF.
  sseController?.enqueue(
    encoder.encode(
      `event: data\ndata:${JSON.stringify([
        {
          type: 'submission-settled',
          conversationId: 'conv-transition-1',
          submissionId: 'sub-2',
          outcome: 'completed',
          position: { batch: 3, index: 0 },
        },
      ])}\n\nevent: control\ndata:${JSON.stringify({ streamNextOffset: '3_0', upToDate: true })}\n\n`,
    ),
  );
  await vi.waitFor(() => {
    const session = findSession();
    expect(session?.activeSubmissionId).toBeUndefined();
    expect(session?.completedSubmissionId).toBe('sub-2');
  });
  expect(scheduledFrames.size).toBe(0);

  stopObserving?.();
});
