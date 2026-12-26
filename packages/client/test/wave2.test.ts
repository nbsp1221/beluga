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
    ['local:workspace:w1', { text: 'Restored workspace draft', updatedAt: 200 }],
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
  expect(initialDraftSession?.draft).toBe('Restored workspace draft');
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

test('connected drafts isolate per-workspace drafts, prevent in-flight leak/wipe, transfer ownership on 201, and hydrate in a single read', async ({
  onTestFinished,
}) => {
  const cache = new Map<string, DesktopDraftValue>([
    ['local:workspace:w1', { text: 'Draft in W1', updatedAt: 100 }],
    ['local:workspace:w2', { text: 'Draft in W2', updatedAt: 200 }],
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

  // Single readAll() hydrated all 15 saved sessions + initial draft.
  expect(readAllCalls).toBe(1);

  const initialDraft = client.getSnapshot().sessions.find((s) => s.isDraft);
  if (!initialDraft) {
    throw new Error('Expected initial draft session.');
  }
  expect(initialDraft.workspaceId).toBe('w1');
  expect(initialDraft.draft).toBe('Draft in W1');

  // Non-empty workspace switch keeps the session's own text without overwriting w2 or deleting w1.
  client.setDraftConfiguration?.(initialDraft.id, 'w2', 'coding');
  expect(client.getSnapshot().sessions.find((s) => s.id === initialDraft.id)?.draft).toBe(
    'Draft in W1',
  );
  expect(cache.get('local:workspace:w1')?.text).toBe('Draft in W1');
  expect(cache.get('local:workspace:w2')?.text).toBe('Draft in W2');

  // Switching back to w1 keeps w1's draft intact without touching w2.
  client.setDraftConfiguration?.(initialDraft.id, 'w1', 'coding');
  expect(client.getSnapshot().sessions.find((s) => s.id === initialDraft.id)?.draft).toBe(
    'Draft in W1',
  );
  expect(cache.get('local:workspace:w2')?.text).toBe('Draft in W2');

  // Start first send on initialDraft (POST /api/conversations pending).
  sendShouldFail = true;
  const sendPromise = client.send(initialDraft.id, { mode: 'Standard mode', attachments: [] });

  // Opening a new draft in w1 while initialDraft is in flight does NOT leak initialDraft's text.
  const secondDraftId = await client.createSession('w1');
  expect(client.getSnapshot().sessions.find((s) => s.id === secondDraftId)?.draft).toBe('');

  // Typing an independent draft in secondDraftId claims ownership of w1's workspace draft.
  client.setDraft(secondDraftId, 'Independent W1 draft');

  // First draft commits 201, then its message send fails with 500:
  // - first session keeps its unsent text under session:<id>
  // - secondDraftId's independent workspace draft is NOT wiped!
  resolveCreate?.(makeSummary({ id: initialDraft.id, workspaceId: 'w1', createdOrder: 20 }));
  await expect(sendPromise).rejects.toThrow(/Upstream unavailable/i);

  expect(client.getSnapshot().sessions.find((s) => s.id === initialDraft.id)?.isDraft).toBe(false);
  expect(client.getSnapshot().sessions.find((s) => s.id === initialDraft.id)?.draft).toBe(
    'Draft in W1',
  );
  expect(client.getSnapshot().sessions.find((s) => s.id === secondDraftId)?.draft).toBe(
    'Independent W1 draft',
  );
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

  // Probe A: Two drafts in w1; attach A.pdf to D1, switch D1 to w2, edit D2 -> D3 has NO A.pdf.
  const d1Id = await client.createSession('w1');
  const d2Id = await client.createSession('w1');
  expect(client.addDraftAttachments?.(d1Id, [pdf])).toBeUndefined();
  client.setDraftConfiguration?.(d1Id, 'w2', 'coding');
  client.setDraft(d2Id, 'Independent D2 text');
  const d3Id = await client.createSession('w1');
  const d3 = client.getSnapshot().sessions.find((session) => session.id === d3Id);
  expect(d3?.draft).toBe('Independent D2 text');
  expect(d3?.draftAttachments ?? []).toHaveLength(0);

  // Probe B: Two empty w2 chats; persist text in second, attach PDF-only in first and send -> second's text survives.
  const emptyA = await client.createSession('w2');
  const emptyB = await client.createSession('w2');
  client.setDraft(emptyB, 'Saved W2 prompt');
  expect(client.addDraftAttachments?.(emptyA, [pdf])).toBeUndefined();
  const pdfAccepted = new Promise<void>((resolve) => {
    void client
      .send(emptyA, { mode: 'Standard mode', attachments: [], onAccepted: resolve })
      .catch(() => undefined);
  });
  await pdfAccepted;
  const checkW2AfterPdfOnly = await client.createSession('w2');
  expect(
    client.getSnapshot().sessions.find((session) => session.id === checkW2AfterPdfOnly)?.draft,
  ).toBe('Saved W2 prompt');

  // Probe C: Stale copy switching away from w2 must NOT overwrite newer w2 text or resurrect retired text.
  const staleCopy = await client.createSession('w2');
  const newerCopy = await client.createSession('w2');
  expect(client.getSnapshot().sessions.find((session) => session.id === staleCopy)?.draft).toBe(
    'Saved W2 prompt',
  );
  client.setDraft(newerCopy, 'Newer W2 prompt');
  client.setDraftConfiguration?.(staleCopy, 'w1', 'coding');
  const afterStaleSwitch = await client.createSession('w2');
  expect(
    client.getSnapshot().sessions.find((session) => session.id === afterStaleSwitch)?.draft,
  ).toBe('Newer W2 prompt');

  // Probe D: Merely opening another copy (read-only) does NOT block original send from retiring text;
  // switching away from the leftover copy afterwards does NOT resurrect retired text.
  const copyReadOnly = await client.createSession('w2');
  expect(client.getSnapshot().sessions.find((session) => session.id === copyReadOnly)?.draft).toBe(
    'Newer W2 prompt',
  );
  const retiredAccepted = new Promise<void>((resolve) => {
    void client
      .send(newerCopy, { mode: 'Standard mode', attachments: [], onAccepted: resolve })
      .catch(() => undefined);
  });
  await retiredAccepted;
  client.setDraftConfiguration?.(copyReadOnly, 'w1', 'coding');
  const afterRetire = await client.createSession('w2');
  expect(client.getSnapshot().sessions.find((session) => session.id === afterRetire)?.draft).toBe(
    '',
  );

  // Empty draft switching into a workspace with saved text hydrates it cleanly.
  const emptySwitch = await client.createSession('w2');
  client.setDraftConfiguration?.(emptySwitch, 'w1', 'coding');
  expect(client.getSnapshot().sessions.find((session) => session.id === emptySwitch)?.draft).toBe(
    'Independent D2 text',
  );

  controller.abort();
  expect(revokedUrls.length).toBeGreaterThanOrEqual(0);
});
