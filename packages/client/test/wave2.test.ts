import {
  DESKTOP_DRAFT_MAX_CHARS,
  DESKTOP_MAX_DRAFTS,
  type DesktopDraftPatchEntry,
  type DesktopDraftValue,
  type SessionSummary,
  desktopDraftsMapSchema,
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

    // Clamp to 32 KiB.
    const huge = 'x'.repeat(DESKTOP_DRAFT_MAX_CHARS + 500);
    localDrafts.setSessionDraft('huge', huge);
    vi.advanceTimersByTime(300);
    expect(localDrafts.readSessionDraft('huge')).toHaveLength(DESKTOP_DRAFT_MAX_CHARS);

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
