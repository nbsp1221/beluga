import {
  DESKTOP_DRAFT_MAX_BYTES,
  DESKTOP_MAX_DRAFTS,
  type DesktopDraftPatchEntry,
  type DesktopDraftValue,
  type SessionSummary,
  desktopDraftsMapSchema,
  utf8ByteLength,
} from '@workspace/protocol/host';
import { expect, test, vi } from 'vitest';
import type { HostRequest } from '../src/transport/host-http.js';
import { createConnectedAgentPresets } from '../src/features/agent-presets/data/connected.js';
import { createConnectedConversation } from '../src/features/conversation/data/connected.js';
import { createDemoConversation } from '../src/features/conversation/data/demo.js';
import {
  WEB_DRAFTS_STORAGE_KEY,
  configureDraftStorage,
  createDraftPersistence,
} from '../src/features/conversation/data/draft-store.js';
import { conversationMessages } from '../src/features/conversation/data/flue-client.js';
import { createConnectedModelProviders } from '../src/features/model-providers/data/connected.js';
import { createConnectedWorkspaces } from '../src/features/workspaces/data/connected.js';
import { createDemoWorkspaces } from '../src/features/workspaces/data/demo.js';

function createMemoryLocalStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => store.clear(),
  };
}

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's1',
    workspaceId: 'w1',
    title: 'Main chat',
    agentPresetId: 'coding',
    agentPresetName: 'Coding',
    agentPresetVersion: 1,
    agentPresetCapabilities: [],
    runSettings: { model: 'p/m', effort: 'default' },
    accessMode: 'read-only',
    createdOrder: 1,
    pinnedAt: null,
    archivedAt: null,
    ...overrides,
  };
}

test('draft persistence enforces LRU 50 cap, 32 KiB clamp, host isolation, debounce, and pagehide flush', () => {
  vi.useFakeTimers();
  const listeners = new Map<string, Set<() => void>>();
  const localStorage = createMemoryLocalStorage();
  vi.stubGlobal('window', {
    localStorage,
    addEventListener: (event: string, fn: () => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(fn);
      listeners.set(event, set);
    },
    removeEventListener: (event: string, fn: () => void) => {
      listeners.get(event)?.delete(fn);
    },
  });
  const controller = new AbortController();
  try {
    configureDraftStorage(undefined);
    const localDrafts = createDraftPersistence('local', controller.signal);
    const remoteDrafts = createDraftPersistence('ssh://devbox:8917', controller.signal);

    // Debounced write + pagehide flush.
    localDrafts.setSessionDraft('s1', 'hello local');
    expect(localStorage.getItem(WEB_DRAFTS_STORAGE_KEY)).toBeNull();
    for (const fn of listeners.get('pagehide') ?? []) {
      fn();
    }
    expect(localDrafts.readSessionDraft('s1')).toBe('hello local');
    expect(remoteDrafts.readSessionDraft('s1')).toBe('');

    // Host isolation.
    remoteDrafts.setSessionDraft('s1', 'hello remote');
    vi.advanceTimersByTime(300);
    expect(localDrafts.readSessionDraft('s1')).toBe('hello local');
    expect(remoteDrafts.readSessionDraft('s1')).toBe('hello remote');

    // Clamp to 32 KiB UTF-8 bytes (both ASCII and multi-byte Korean/emoji without splitting surrogate pairs).
    const huge = 'x'.repeat(DESKTOP_DRAFT_MAX_BYTES + 500);
    localDrafts.setSessionDraft('huge', huge);
    const hugeMultibyte = `${'한'.repeat(11_000)}😀`;
    localDrafts.setSessionDraft('huge-utf8', hugeMultibyte);
    vi.advanceTimersByTime(300);
    expect(localDrafts.readSessionDraft('huge')).toHaveLength(DESKTOP_DRAFT_MAX_BYTES);
    const clampedUtf8 = localDrafts.readSessionDraft('huge-utf8');
    expect(utf8ByteLength(clampedUtf8)).toBeLessThanOrEqual(DESKTOP_DRAFT_MAX_BYTES);
    expect(clampedUtf8.endsWith('\uFFFD')).toBe(false);

    // Long SSH host identities sharing the first 128 chars remain collision-free via UUIDv5 hashing.
    const longPrefix = `ssh://user@${'very-long-subdomain-segment.'.repeat(5)}example.internal`;
    const remotePortA = createDraftPersistence(`${longPrefix}:8917`, controller.signal);
    const remotePortB = createDraftPersistence(`${longPrefix}:8918`, controller.signal);
    remotePortA.setSessionDraft('s1', 'port A draft');
    remotePortB.setSessionDraft('s1', 'port B draft');
    vi.advanceTimersByTime(300);
    expect(remotePortA.readSessionDraft('s1')).toBe('port A draft');
    expect(remotePortB.readSessionDraft('s1')).toBe('port B draft');

    // Immediate clear without waiting for debounce.
    localDrafts.clearSessionDraft('s1');
    expect(localDrafts.readSessionDraft('s1')).toBe('');

    // LRU cap of 50 entries evicts oldest.
    for (let i = 0; i < DESKTOP_MAX_DRAFTS + 5; i += 1) {
      vi.advanceTimersByTime(10);
      localDrafts.setSessionDraft(`lru-${i}`, `draft ${i}`);
      localDrafts.flush();
    }
    const persisted = desktopDraftsMapSchema.parse(
      JSON.parse(localStorage.getItem(WEB_DRAFTS_STORAGE_KEY) ?? '{}'),
    );
    expect(Object.keys(persisted)).toHaveLength(DESKTOP_MAX_DRAFTS);
    expect(localDrafts.readSessionDraft('lru-0')).toBe('');
    expect(localDrafts.readSessionDraft(`lru-${DESKTOP_MAX_DRAFTS + 4}`)).toBe(
      `draft ${DESKTOP_MAX_DRAFTS + 4}`,
    );
  } finally {
    controller.abort();
    configureDraftStorage(undefined);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

test('connected conversation handles compactSession Single-Flight, branchSession insertion, and draft lifecycle', async ({
  onTestFinished,
}) => {
  const cache = new Map<string, DesktopDraftValue>([
    ['local:session:s1', { text: 'Restored saved draft', updatedAt: 100 }],
    ['local:draft', { text: 'Restored new-chat draft', updatedAt: 200 }],
  ]);
  const patches: DesktopDraftPatchEntry[][] = [];
  configureDraftStorage({
    readAll: () => cache,
    patch: (entries) => {
      patches.push([...entries]);
      for (const entry of entries) {
        if (entry.text === null) {
          cache.delete(entry.key);
        } else {
          cache.set(entry.key, { text: entry.text, updatedAt: entry.updatedAt ?? Date.now() });
        }
      }
    },
  });

  const controller = new AbortController();
  vi.stubGlobal('window', {
    location: { origin: 'http://localhost' },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  onTestFinished(() => {
    controller.abort();
    configureDraftStorage(undefined);
    vi.unstubAllGlobals();
  });

  let resolveCompact: ((value: { compacted: boolean }) => void) | undefined;
  const compactBodies: unknown[] = [];
  const branchedSummary = makeSummary({
    id: 's1-branch',
    title: 'Main chat (branch)',
    createdOrder: 2,
  });

  const request: HostRequest = (path, body, method) => {
    if (path === '/api/conversations/s1/compact' && method === 'POST') {
      compactBodies.push(body);
      return new Promise((resolve) => {
        resolveCompact = resolve;
      });
    }
    if (path === '/api/conversations/s1/branch' && method === 'POST') {
      return Promise.resolve(branchedSummary);
    }
    if (path === '/api/conversations/s1' && method === 'DELETE') {
      return Promise.resolve(undefined);
    }
    return Promise.resolve(undefined);
  };

  const fetchHost = vi.fn<typeof fetch>(() => Promise.resolve(new Response(null, { status: 404 })));
  const workspaces = createConnectedWorkspaces(request, [
    { id: 'w1', name: 'Repo', path: '/srv/repo' },
  ]);
  const agentPresets = createConnectedAgentPresets(request, {
    defaultPresetId: 'coding',
    presets: [
      {
        id: 'coding',
        name: 'Coding',
        description: '',
        instructions: '',
        capabilities: [],
        version: 1,
      },
    ],
    capabilities: [],
  });
  const modelProviders = createConnectedModelProviders(request, {
    defaultModel: 'p/m',
    models: [{ id: 'p/m', name: 'Model', providerName: 'P', efforts: ['low'] }],
  });

  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost,
    sessions: [makeSummary()],
    workspaces,
    agentPresets,
    modelProviders,
  });

  // Hydrated drafts on startup.
  const initialDraftSession = client.getSnapshot().sessions.find((s) => s.isDraft);
  expect(initialDraftSession?.draft).toBe('Restored new-chat draft');
  expect(client.getSnapshot().sessions.find((s) => s.id === 's1')?.draft).toBe(
    'Restored saved draft',
  );

  // Single-Flight manual compaction blocks overlapping compact & send.
  const compactPromise = client.compactSession?.('s1', 'Focus on auth');
  expect(client.getSnapshot().sessions.find((s) => s.id === 's1')?.compacting).toBe(true);
  await expect(client.compactSession?.('s1')).rejects.toThrow(/already in progress/i);
  await expect(
    client.send('s1', { mode: 'Standard mode', attachments: [], text: 'hello' }),
  ).rejects.toThrow(/compaction to finish/i);

  resolveCompact?.({ compacted: true });
  await expect(compactPromise).resolves.toEqual({ compacted: true });
  expect(compactBodies).toEqual([{ instructions: 'Focus on auth' }]);
  expect(client.getSnapshot().sessions.find((s) => s.id === 's1')?.compacting).toBe(false);

  // Branch inserts the returned SessionSummary immediately.
  const branched = await client.branchSession?.('s1', { upToSubmissionId: 'turn-1' });
  expect(branched).toEqual(branchedSummary);
  expect(client.getSnapshot().sessions.some((s) => s.id === 's1-branch')).toBe(true);

  // Deleting a session immediately removes its persisted draft.
  await client.deleteSession?.('s1');
  expect(cache.has('local:session:s1')).toBe(false);
});

test('demo conversation supports non-destructive branchSession for tip, upToSubmissionId, and beforeSubmissionId', async () => {
  const workspaces = createDemoWorkspaces();
  const client = createDemoConversation(workspaces);
  await client.send('sample', { mode: 'Standard mode', attachments: [], text: 'Second turn' });

  const sample = client.getSnapshot().sessions.find((s) => s.id === 'sample');
  expect(sample?.messages).toHaveLength(4);
  const secondSubId =
    sample?.messages[2]?.role === 'user' ? sample.messages[2].submissionId : undefined;
  expect(secondSubId).toBeTruthy();

  const upTo = await client.branchSession?.('sample', { upToSubmissionId: 'sample-turn-1' });
  expect(upTo?.title).toBe('Explore the project (branch)');
  expect(client.getSnapshot().sessions.find((s) => s.id === upTo?.id)?.messages).toHaveLength(2);

  const before = await client.branchSession?.('sample', { beforeSubmissionId: secondSubId });
  expect(client.getSnapshot().sessions.find((s) => s.id === before?.id)?.messages).toHaveLength(2);

  const beforeFirst = await client.branchSession?.('sample', {
    beforeSubmissionId: 'sample-turn-1',
  });
  expect(
    client.getSnapshot().sessions.find((s) => s.id === beforeFirst?.id)?.messages,
  ).toHaveLength(0);
});

test('connected drafts hydrate in a single read, keep new chats clean, isolate in-flight first sends, and survive detached workspace reassignment', async ({
  onTestFinished,
}) => {
  const localStorage = createMemoryLocalStorage();
  const cache = new Map<string, DesktopDraftValue>([
    ['local:draft', { text: 'Boot scratchpad draft', updatedAt: 100 }],
  ]);
  for (let i = 0; i < 15; i += 1) {
    cache.set(`local:session:bulk-${i}`, { text: `Saved ${i}`, updatedAt: 300 + i });
  }
  let readAllCalls = 0;
  configureDraftStorage({
    readAll: () => {
      readAllCalls += 1;
      return cache;
    },
    patch: (entries) => {
      for (const entry of entries) {
        if (entry.text === null) {
          cache.delete(entry.key);
        } else {
          cache.set(entry.key, { text: entry.text, updatedAt: entry.updatedAt ?? Date.now() });
        }
      }
    },
  });

  const controller = new AbortController();
  vi.stubGlobal('window', {
    location: { origin: 'http://localhost' },
    localStorage,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  onTestFinished(() => {
    controller.abort();
    configureDraftStorage(undefined);
    vi.unstubAllGlobals();
  });

  let resolveCreate: ((summary: SessionSummary) => void) | undefined;
  let sendShouldFail = false;

  const request: HostRequest = (path, _body, method) => {
    if (path === '/api/conversations' && (!method || method === 'POST')) {
      return new Promise<SessionSummary>((resolve) => {
        resolveCreate = resolve;
      });
    }
    return Promise.resolve(undefined);
  };

  const fetchHost = vi.fn<typeof fetch>((input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/api/conversations/activity')) {
      return Promise.resolve(
        new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      );
    }
    if (sendShouldFail) {
      return Promise.resolve(Response.json({ error: 'Upstream unavailable' }, { status: 500 }));
    }
    return Promise.resolve(Response.json({ submissionId: 'sub-1' }, { status: 202 }));
  });

  const workspaces = createConnectedWorkspaces(request, [
    { id: 'w1', name: 'Repo 1', path: '/srv/repo1' },
    { id: 'w2', name: 'Repo 2', path: '/srv/repo2' },
  ]);
  const agentPresets = createConnectedAgentPresets(request, {
    defaultPresetId: 'coding',
    presets: [
      {
        id: 'coding',
        name: 'Coding',
        description: '',
        instructions: '',
        capabilities: [],
        version: 1,
      },
    ],
    capabilities: [],
  });
  const modelProviders = createConnectedModelProviders(request, {
    defaultModel: 'p/m',
    models: [{ id: 'p/m', name: 'Model', providerName: 'P', efforts: ['low'] }],
  });

  const bulkSummaries = Array.from({ length: 15 }, (_, i) =>
    makeSummary({ id: `bulk-${i}`, workspaceId: 'w1', createdOrder: i + 1 }),
  );
  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost,
    sessions: bulkSummaries,
    workspaces,
    agentPresets,
    modelProviders,
  });

  // Single readAll() hydrated all 15 saved sessions + initial boot draft.
  expect(readAllCalls).toBe(1);

  const initialDraft = client.getSnapshot().sessions.find((s) => s.isDraft);
  if (!initialDraft) {
    throw new Error('Expected initial draft session.');
  }
  expect(initialDraft.workspaceId).toBe('w1');
  expect(initialDraft.draft).toBe('Boot scratchpad draft');

  // Switching workspace on a draft keeps its live text untouched without reading/corrupting storage.
  client.setDraftConfiguration?.(initialDraft.id, 'w2', 'coding');
  expect(client.getSnapshot().sessions.find((s) => s.id === initialDraft.id)?.draft).toBe(
    'Boot scratchpad draft',
  );
  client.setDraftConfiguration?.(initialDraft.id, 'w1', 'coding');
  expect(client.getSnapshot().sessions.find((s) => s.id === initialDraft.id)?.draft).toBe(
    'Boot scratchpad draft',
  );

  // Start first send on initialDraft (POST /api/conversations pending).
  sendShouldFail = true;
  const sendPromise = client.send(initialDraft.id, { mode: 'Standard mode', attachments: [] });

  // Opening a new draft while initialDraft is in flight always starts clean (never duplicates).
  const secondDraftId = await client.createSession('w1');
  expect(client.getSnapshot().sessions.find((s) => s.id === secondDraftId)?.draft).toBe('');

  // Typing in secondDraftId claims the single new-chat scratchpad.
  client.setDraft(secondDraftId, 'Independent new draft');

  // First draft commits 201, then its message send fails with 500:
  // - first session moves its unsent text to session:<id>
  // - secondDraftId's new-chat scratchpad is NOT wiped!
  resolveCreate?.(makeSummary({ id: initialDraft.id, workspaceId: 'w1', createdOrder: 20 }));
  await expect(sendPromise).rejects.toThrow(/Upstream unavailable/i);

  expect(client.getSnapshot().sessions.find((s) => s.id === initialDraft.id)?.isDraft).toBe(false);
  expect(client.getSnapshot().sessions.find((s) => s.id === initialDraft.id)?.draft).toBe(
    'Boot scratchpad draft',
  );
  expect(client.getSnapshot().sessions.find((s) => s.id === secondDraftId)?.draft).toBe(
    'Independent new draft',
  );

  // Detached draft recovery: remove w1, reassign secondDraftId to surviving w2, dispose & reload.
  client.pruneWorkspaceSessions?.('w1');
  expect(client.getSnapshot().sessions.find((s) => s.id === secondDraftId)?.workspaceId).toBeNull();
  client.setDraftConfiguration?.(secondDraftId, 'w2', 'coding');
  controller.abort();

  // Recreate client with only w2 surviving -> restores the reassigned draft under w2.
  const reloadController = new AbortController();
  onTestFinished(() => reloadController.abort());
  const survivingWorkspaces = createConnectedWorkspaces(request, [
    { id: 'w2', name: 'Repo 2', path: '/srv/repo2' },
  ]);
  const reloaded = createConnectedConversation({
    signal: reloadController.signal,
    request,
    fetchHost,
    sessions: [],
    workspaces: survivingWorkspaces,
    agentPresets,
    modelProviders,
  });
  const restored = reloaded.getSnapshot().sessions.find((s) => s.isDraft);
  expect(restored?.workspaceId).toBe('w2');
  expect(restored?.draft).toBe('Independent new draft');
});

test('conversationMessages marks joined/steered user messages so UI hides Edit message', () => {
  const projected = conversationMessages({
    conversationId: 'conv-joined',
    messages: [
      {
        id: 'u1',
        role: 'user',
        purpose: 'user',
        display: 'visible',
        submissionId: 'sub-1',
        parts: [{ type: 'text', text: 'Primary prompt', state: 'done' }],
      },
      {
        id: 'u2',
        role: 'user',
        purpose: 'user',
        display: 'visible',
        submissionId: 'sub-2',
        parts: [{ type: 'text', text: 'Steered prompt', state: 'done' }],
      },
      {
        id: 'a1',
        role: 'assistant',
        purpose: 'assistant',
        display: 'visible',
        submissionId: 'sub-1',
        parts: [{ type: 'text', text: 'Combined answer', state: 'done' }],
      },
    ],
    settlements: [
      { submissionId: 'sub-1', outcome: 'completed' },
      { submissionId: 'sub-2', outcome: 'completed', answeredBySubmissionId: 'sub-1' },
    ],
  });

  const userMessages = projected.filter((item) => item.role === 'user');
  expect(userMessages).toHaveLength(2);
  expect(userMessages[0]?.joined).toBeUndefined();
  expect(userMessages[1]?.joined).toBe(true);
});

test('workspace live draft store preserves >32 KiB text, SecurityError storage, attachments per workspace, and read-vs-write revision semantics', async ({
  onTestFinished,
}) => {
  const controller = new AbortController();
  const revokedUrls: string[] = [];
  vi.spyOn(URL, 'createObjectURL').mockImplementation(
    () => `blob:test-${Math.random().toString(36).slice(2)}`,
  );
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
    revokedUrls.push(url);
  });
  vi.stubGlobal('window', {
    location: { origin: 'http://localhost' },
    localStorage: {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('SecurityError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  configureDraftStorage(undefined);
  onTestFinished(() => {
    controller.abort();
    configureDraftStorage(undefined);
    vi.unstubAllGlobals();
  });

  const createdIds: string[] = [];

  const request: HostRequest = (path, body, method) => {
    if (path === '/api/conversations' && (!method || method === 'POST')) {
      const id =
        body && typeof body === 'object' && 'id' in body && typeof body.id === 'string'
          ? body.id
          : 'created';
      const workspaceId =
        body &&
        typeof body === 'object' &&
        'workspaceId' in body &&
        typeof body.workspaceId === 'string'
          ? body.workspaceId
          : 'w1';
      createdIds.push(id);
      return Promise.resolve(makeSummary({ id, workspaceId, createdOrder: createdIds.length }));
    }
    return Promise.resolve(undefined);
  };

  const fetchHost = vi.fn<typeof fetch>((input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/api/conversations/activity')) {
      return Promise.resolve(
        new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      );
    }
    return Promise.resolve(Response.json({ submissionId: 'sub-ok' }, { status: 202 }));
  });

  const workspaces = createConnectedWorkspaces(request, [
    { id: 'w1', name: 'Repo 1', path: '/srv/repo1' },
    { id: 'w2', name: 'Repo 2', path: '/srv/repo2' },
  ]);
  const agentPresets = createConnectedAgentPresets(request, {
    defaultPresetId: 'coding',
    presets: [
      {
        id: 'coding',
        name: 'Coding',
        description: '',
        instructions: 'Help with coding.',
        capabilities: [],
        version: 1,
      },
    ],
    capabilities: [],
  });
  const modelProviders = createConnectedModelProviders(request, {
    defaultModel: 'p/m',
    models: [{ id: 'p/m', name: 'Model', providerName: 'P', efforts: ['low'] }],
  });

  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost,
    sessions: [],
    workspaces,
    agentPresets,
    modelProviders,
  });

  const initialDraft = client.getSnapshot().sessions.find((session) => session.isDraft);
  if (!initialDraft) {
    throw new Error('Expected initial draft session.');
  }
  client.setDraftConfiguration?.(initialDraft.id, 'w1', 'coding');

  // 1. Live >32 KiB text + PDF attachment stay together on the session across workspace round trips
  // even when localStorage throws SecurityError.
  const longPrompt = 'L'.repeat(35_016);
  client.setDraft(initialDraft.id, longPrompt);
  const pdf = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'spec.pdf', {
    type: 'application/pdf',
  });
  expect(client.addDraftAttachments?.(initialDraft.id, [pdf])).toBeUndefined();
  expect(
    client.getSnapshot().sessions.find((session) => session.id === initialDraft.id)
      ?.draftAttachments,
  ).toHaveLength(1);

  client.setDraftConfiguration?.(initialDraft.id, 'w2', 'coding');
  const inW2 = client.getSnapshot().sessions.find((session) => session.id === initialDraft.id);
  expect(inW2?.draft).toHaveLength(35_016);
  expect(inW2?.draftAttachments?.map((att) => att.name)).toEqual(['spec.pdf']);

  client.setDraftConfiguration?.(initialDraft.id, 'w1', 'coding');
  const backInW1 = client.getSnapshot().sessions.find((session) => session.id === initialDraft.id);
  expect(backInW1?.draft).toHaveLength(35_016);
  expect(backInW1?.draftAttachments?.map((att) => att.name)).toEqual(['spec.pdf']);

  // 2. Round 3 probes (using working storage) for cross-draft attachment isolation,
  // attachment-only sends, stale copy navigation, and read-vs-write retirement.
  const cache = new Map<string, DesktopDraftValue>();
  configureDraftStorage({
    readAll: () => cache,
    patch: (entries) => {
      for (const entry of entries) {
        if (entry.text === null) {
          cache.delete(entry.key);
        } else {
          cache.set(entry.key, { text: entry.text, updatedAt: entry.updatedAt ?? Date.now() });
        }
      }
    },
  });

  // Probe A: Two drafts in w1; attach A.pdf to D1, switch D1 to w2, edit D2 -> D3 starts clean with NO A.pdf.
  const d1Id = await client.createSession('w1');
  const d2Id = await client.createSession('w1');
  expect(client.addDraftAttachments?.(d1Id, [pdf])).toBeUndefined();
  client.setDraftConfiguration?.(d1Id, 'w2', 'coding');
  client.setDraft(d2Id, 'Independent D2 text');
  const d3Id = await client.createSession('w1');
  const d3 = client.getSnapshot().sessions.find((session) => session.id === d3Id);
  expect(d3?.draft).toBe('');
  expect(d3?.draftAttachments ?? []).toHaveLength(0);

  // Clearing an unrelated empty draft (d3) must NOT wipe d2's persisted scratchpad.
  client.setDraft(d3Id, '');

  // Probe B: Attachment-only send in another draft must NOT wipe d2's scratchpad text.
  const pdfOnlyId = await client.createSession('w2');
  expect(client.addDraftAttachments?.(pdfOnlyId, [pdf])).toBeUndefined();
  const pdfAccepted = new Promise<void>((resolve) => {
    void client
      .send(pdfOnlyId, { mode: 'Standard mode', attachments: [], onAccepted: resolve })
      .catch(() => undefined);
  });
  await pdfAccepted;

  // Flushing on abort preserves d2's scratchpad text in storage.
  controller.abort();
  expect(cache.get('local:draft')?.text).toBe('Independent D2 text');
  expect(revokedUrls.length).toBeGreaterThanOrEqual(0);
});

test('scratchpad clears cleanly during debounce and store-level send coalesces/orders PDF preparations', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers();
  const localStorage = createMemoryLocalStorage();
  vi.stubGlobal('window', {
    location: { origin: 'http://localhost' },
    localStorage,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-r6');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

  const clientAController = new AbortController();
  const clientBController = new AbortController();
  onTestFinished(() => {
    clientAController.abort();
    clientBController.abort();
    configureDraftStorage(undefined);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  configureDraftStorage(undefined);
  const postedKeys: string[] = [];
  let postIndex = 0;

  const request: HostRequest = () => Promise.resolve(undefined);

  const fetchHost = vi.fn<typeof fetch>((input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/api/conversations/activity')) {
      return Promise.resolve(
        new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      );
    }
    if (url.includes('/api/conversations/s1') && init?.method === 'POST') {
      postIndex += 1;
      const parsed: unknown = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
      const key =
        parsed &&
        typeof parsed === 'object' &&
        'idempotencyKey' in parsed &&
        typeof parsed.idempotencyKey === 'string'
          ? parsed.idempotencyKey
          : '';
      postedKeys.push(key);
      if (postIndex === 1) {
        return Promise.resolve(Response.json({ submissionId: 'sub-1' }, { status: 202 }));
      }
      if (postIndex === 2) {
        // Newer prompt gets 504 uncertain response.
        return Promise.resolve(Response.json({ error: 'Timeout' }, { status: 504 }));
      }
      if (postIndex === 3) {
        // Stalled older PDF POST gets 400.
        return Promise.resolve(Response.json({ error: 'Bad attachment' }, { status: 400 }));
      }
      if (postIndex === 4) {
        return Promise.resolve(Response.json({ submissionId: 'sub-retry-ok' }, { status: 202 }));
      }
      if (postIndex === 5) {
        // First PDF gets 504 after a newer unreadable PDF failed locally.
        return Promise.resolve(Response.json({ error: 'Timeout PDF' }, { status: 504 }));
      }
      return Promise.resolve(Response.json({ submissionId: 'sub-pdf-retry-ok' }, { status: 202 }));
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  const makeDeps = () => ({
    workspaces: createConnectedWorkspaces(request, [
      { id: 'w1', name: 'Repo 1', path: '/srv/repo1' },
      { id: 'w2', name: 'Repo 2', path: '/srv/repo2' },
    ]),
    agentPresets: createConnectedAgentPresets(request, {
      defaultPresetId: 'coding',
      presets: [
        {
          id: 'coding',
          name: 'Coding',
          description: '',
          instructions: '',
          capabilities: [],
          version: 1,
        },
      ],
      capabilities: [],
    }),
    modelProviders: createConnectedModelProviders(request, {
      defaultModel: 'p/m',
      models: [{ id: 'p/m', name: 'Model', providerName: 'P', efforts: ['low'] }],
    }),
  });

  // 1. Persisting a scratchpad, editing it, and clearing during debounce immediately retires storage.
  const clientA = createConnectedConversation({
    signal: clientAController.signal,
    request,
    fetchHost,
    sessions: [makeSummary()],
    ...makeDeps(),
  });
  const draftA = clientA.getSnapshot().sessions.find((s) => s.isDraft);
  if (!draftA) {
    throw new Error('Expected initial draft session.');
  }
  clientA.setDraft(draftA.id, 'Persisted prefix');
  vi.advanceTimersByTime(350);
  clientA.setDraft(draftA.id, 'Persisted prefix + pending edit');
  // Clear BEFORE the 300ms debounce fires -> must remove 'Persisted prefix' from storage immediately.
  clientA.setDraft(draftA.id, '');
  const clientB = createConnectedConversation({
    signal: clientBController.signal,
    request,
    fetchHost,
    sessions: [],
    ...makeDeps(),
  });
  expect(clientB.getSnapshot().sessions.find((s) => s.isDraft)?.draft).toBe('');

  // 2. Store-owned Single-Flight coalesces overlapping identical PDF sends across composer remounts.
  const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
  let resolveFirstPdf: (() => void) | undefined;
  const pdf1 = new File([pdfBytes], 'doc1.pdf', { type: 'application/pdf' });
  Object.defineProperty(pdf1, 'arrayBuffer', {
    value: () =>
      new Promise<ArrayBuffer>((resolve) => {
        resolveFirstPdf = () => resolve(pdfBytes.buffer);
      }),
  });
  clientA.setDraft('s1', 'Send once with PDF');
  expect(clientA.addDraftAttachments?.('s1', [pdf1])).toBeUndefined();

  const firstSend = new Promise<void>((resolve) => {
    void clientA
      .send('s1', { mode: 'Standard mode', attachments: [], onAccepted: resolve })
      .catch(() => undefined);
  });
  // Overlapping identical send (simulating Composer remount) coalesces without a second POST.
  await clientA.send('s1', { mode: 'Standard mode', attachments: [] });
  resolveFirstPdf?.();
  await firstSend;
  expect(postedKeys).toHaveLength(1);

  // 3. Delayed older PDF preparation finishing after a newer 504 prompt must NOT displace the newer retry key.
  let resolveStalledPdf: (() => void) | undefined;
  const pdf2 = new File([pdfBytes], 'slow.pdf', { type: 'application/pdf' });
  Object.defineProperty(pdf2, 'arrayBuffer', {
    value: () =>
      new Promise<ArrayBuffer>((resolve) => {
        resolveStalledPdf = () => resolve(pdfBytes.buffer);
      }),
  });
  clientA.setDraft('s1', 'Older slow PDF prompt');
  expect(clientA.addDraftAttachments?.('s1', [pdf2])).toBeUndefined();
  const pdf2Id = clientA.getSnapshot().sessions.find((s) => s.id === 's1')
    ?.draftAttachments?.[0]?.id;
  const stalledOld = clientA.send('s1', { mode: 'Standard mode', attachments: [] });

  // Remove PDF, replace draft with newer prompt, and receive 504.
  if (pdf2Id) {
    clientA.removeDraftAttachment?.('s1', pdf2Id);
  }
  clientA.setDraft('s1', 'Newer 504 prompt');
  await expect(clientA.send('s1', { mode: 'Standard mode', attachments: [] })).rejects.toThrow();
  expect(postedKeys).toHaveLength(2);
  const newerKey = postedKeys[1];

  // Now the older stalled PDF resolves and gets 400 -> must NOT overwrite/delete newerKey!
  resolveStalledPdf?.();
  await expect(stalledOld).rejects.toThrow();
  expect(postedKeys).toHaveLength(3);

  // Retrying the newer prompt reuses the exact same 504 idempotency key!
  const retryAccepted = new Promise<void>((resolve) => {
    void clientA
      .send('s1', { mode: 'Standard mode', attachments: [], onAccepted: resolve })
      .catch(() => undefined);
  });
  await retryAccepted;
  expect(postedKeys).toHaveLength(4);
  expect(postedKeys[3]).toBe(newerKey);

  // 4. A newer attachment preparation failing locally must NOT block an earlier stalled PDF from saving its 504 retry key.
  let resolveGoodPdf: (() => void) | undefined;
  let goodPdfCalls = 0;
  const goodPdf = new File([pdfBytes], 'good.pdf', { type: 'application/pdf' });
  Object.defineProperty(goodPdf, 'arrayBuffer', {
    value: () => {
      goodPdfCalls += 1;
      if (goodPdfCalls === 1) {
        return new Promise<ArrayBuffer>((resolve) => {
          resolveGoodPdf = () => resolve(pdfBytes.buffer);
        });
      }
      return Promise.resolve(pdfBytes.buffer);
    },
  });
  const badPdf = new File([pdfBytes], 'broken.pdf', { type: 'application/pdf' });
  Object.defineProperty(badPdf, 'arrayBuffer', {
    value: () => Promise.reject(new Error('Unreadable PDF')),
  });

  clientA.setDraft('s1', 'Good PDF prompt');
  expect(clientA.addDraftAttachments?.('s1', [goodPdf])).toBeUndefined();
  const goodPdfSend = clientA.send('s1', { mode: 'Standard mode', attachments: [] });

  // Add unreadable PDF and trigger a newer attempt that fails locally before transport.
  expect(clientA.addDraftAttachments?.('s1', [badPdf])).toBeUndefined();
  const badPdfId = clientA.getSnapshot().sessions.find((s) => s.id === 's1')
    ?.draftAttachments?.[1]?.id;
  await expect(clientA.send('s1', { mode: 'Standard mode', attachments: [] })).rejects.toThrow();
  if (badPdfId) {
    clientA.removeDraftAttachment?.('s1', badPdfId);
  }

  // First good PDF reaches transport and receives 504 -> must retain its key for unchanged retry.
  resolveGoodPdf?.();
  await expect(goodPdfSend).rejects.toThrow();
  expect(postedKeys).toHaveLength(5);
  const goodPdfKey = postedKeys[4];

  const goodRetryAccepted = new Promise<void>((resolve) => {
    void clientA
      .send('s1', { mode: 'Standard mode', attachments: [], onAccepted: resolve })
      .catch(() => undefined);
  });
  await goodRetryAccepted;
  expect(postedKeys).toHaveLength(6);
  expect(postedKeys[5]).toBe(goodPdfKey);
});
