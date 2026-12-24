import { QueryClient } from '@tanstack/query-core';
import {
  AGENT_SKILLS_PATH,
  type AccessMode,
  CONVERSATION_PATH,
  type SessionSummary,
  WORKSPACES_PATH,
  accessModeInputSchema,
  runSettingsSchema,
  skillListingSchema,
  workspaceFileListingSchema,
} from '@workspace/protocol/host';
import { readPreference, writePreference } from '@workspace/ui/lib/browser-storage';
import { v4 as uuid } from 'uuid';
import type { HostRequest } from '../../../transport/host-http.js';
import type { AgentPresetsClient } from '../../agent-presets/contract.js';
import type { ModelProvidersClient } from '../../model-providers/contract.js';
import type { ConnectedWorkspaceClient } from '../../workspaces/contract.js';
import type { ConversationClient, ConversationSnapshot, Session } from '../contract.js';
import { createStore } from '../../../state/store.js';
import { createConversationActivity } from './activity.js';
import {
  type DraftBindings,
  type UpdateSession,
  createCatalogSync,
  emptySavedSession,
  firstMessageTitle,
  loadConversationCatalog,
  observeConversationUsage,
} from './catalog-sync.js';
import {
  createDraftAttachmentActions,
  createSessionLifecycleActions,
} from './connected-actions.js';
import { createDraftLockState, createSubmissionClient } from './connected-submission.js';
import { activeSubmissionId, connectConversation, conversationMessages } from './flue-client.js';

export { loadConversationCatalog };

export interface ConnectedConversationOptions {
  signal: AbortSignal;
  request: HostRequest;
  fetchHost: typeof fetch;
  queryClient?: QueryClient;
  prefix?: string;
  workspaceStorageKey?: string;
  sessionUrl?: (id: string) => string;
  sessions: readonly SessionSummary[];
  defaultAccessMode?: AccessMode;
  workspaces: ConnectedWorkspaceClient;
  agentPresets: AgentPresetsClient;
  modelProviders: ModelProvidersClient;
}

export function createConnectedConversation({
  signal,
  request,
  fetchHost,
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  }),
  prefix,
  workspaceStorageKey = 'beluga:last-workspace',
  sessionUrl,
  sessions,
  defaultAccessMode = 'read-only',
  workspaces,
  agentPresets,
  modelProviders,
}: ConnectedConversationOptions): ConversationClient {
  let lastWorkspaceId = readPreference(workspaceStorageKey);

  const rememberWorkspace = (id: string | null) => {
    if (!id) {
      return;
    }
    lastWorkspaceId = id;
    writePreference(workspaceStorageKey, id);
  };

  const preferredWorkspace = (sessions: readonly Session[]) => {
    const catalog = workspaces.getSnapshot();
    return (
      catalog.find(({ id }) => id === lastWorkspaceId)?.id ??
      sessions.find((session) => !session.isDraft && !session.archivedAt)?.workspaceId ??
      catalog.at(-1)?.id ??
      null
    );
  };

  function draftSession(workspaceId: string | null): Session {
    return {
      id: uuid(),
      workspaceId,
      title: null,
      agentPresetId: agentPresets.getSnapshot().defaultPresetId ?? undefined,
      isDraft: true,
      draft: '',
      draftAttachments: [],
      messages: [],
    };
  }

  const savedSessions = sessions.map(emptySavedSession);
  const initial = draftSession(preferredWorkspace(savedSessions));
  const { getSnapshot, publish, subscribe } = createStore<ConversationSnapshot>({
    sessions: [initial, ...savedSessions],
    defaultAccessMode,
  });
  const activity = createConversationActivity(signal, fetchHost, request);
  const draftBindings: DraftBindings = new Map();
  const usageEtags = new Map<string, string | null>();
  const pendingRunSettings = new Map<string, number>();
  const pendingAccessMode = new Map<string, number>();

  const invalidateModelUsage = (id: string) => {
    usageEtags.delete(id);
    const key = ['conversation-usage', id] as const;
    void queryClient.cancelQueries({ queryKey: key });
    void queryClient.invalidateQueries({ queryKey: key });
  };

  const update = (id: string, change: (session: Session) => Session) => {
    const snapshot = getSnapshot();
    const index = snapshot.sessions.findIndex((session) => session.id === id);
    if (index < 0) {
      return;
    }
    const current = snapshot.sessions[index];
    const next = change(current);
    if (next === current) {
      return;
    }
    const sessions = snapshot.sessions.slice();
    sessions[index] = next;
    publish({ ...snapshot, sessions });
  };

  const draftLock = createDraftLockState(draftBindings, update);

  let activeObservation: { id: string; refresh(): void } | undefined;
  let clearSubmissionSession: ((id: string) => void) | undefined;

  const clearRemovedSession = (id: string) => {
    usageEtags.delete(id);
    pendingRunSettings.delete(id);
    pendingAccessMode.delete(id);
    clearSubmissionSession?.(id);
    if (activeObservation?.id === id) {
      activeObservation = undefined;
    }
  };

  const catalogSync = createCatalogSync({
    signal,
    request,
    queryClient,
    activity,
    workspaces,
    modelProviders,
    draftBindings,
    isFirstSendActive: draftLock.isActive,
    isFirstSendLocked: draftLock.isLocked,
    getBoundAccessMode: draftLock.getBoundAccessMode,
    invalidateModelUsage,
    onSessionRemoved: clearRemovedSession,
    getSnapshot,
    publish,
  });

  activity.subscribe(() => void catalogSync.refreshOnActivity());

  const connect = (id: string) => connectConversation(id, fetchHost, prefix);

  const submission = createSubmissionClient({
    signal,
    request,
    connect,
    draftBindings,
    draftLock,
    workspaces,
    getSnapshot,
    update,
    agentPresets,
    modelProviders,
    onSessionCreated: () => catalogSync.markMutated(),
    refreshCatalog: () => catalogSync.refreshCatalog(),
    refreshActive: (id) => {
      if (activeObservation?.id === id) {
        activeObservation.refresh();
      }
    },
  });

  clearSubmissionSession = submission.clearSession;

  const draftAttachmentActions = createDraftAttachmentActions(
    signal,
    getSnapshot,
    update,
    (sessionId, attachmentId) => submission.retireAttachment(sessionId, attachmentId),
  );

  const lifecycleActions = createSessionLifecycleActions({
    request,
    workspaces,
    draftBindings,
    getSnapshot,
    publish,
    update,
    catalogSync,
    onDeleted: clearRemovedSession,
  });

  return {
    mode: 'connected',
    initialSessionId: initial.id,
    activity,
    getSnapshot,
    subscribe,
    listSkills: (session, requestSignal) =>
      listConnectedSkills(session, agentPresets, request, requestSignal),
    listWorkspaceFiles: (workspaceId, query, requestSignal) =>
      listConnectedWorkspaceFiles(workspaceId, query, signal, request, requestSignal),
    createSession(workspaceId) {
      const session = draftSession(workspaceId ?? preferredWorkspace(getSnapshot().sessions));
      rememberWorkspace(session.workspaceId);
      const snapshot = getSnapshot();
      publish({ ...snapshot, sessions: [session, ...snapshot.sessions] });
      return session.id;
    },
    setDraftConfiguration(id, workspaceId, agentPresetId) {
      if (draftBindings.has(id)) {
        return;
      }
      const current = getSnapshot().sessions.find((session) => session.id === id);
      if (!current?.isDraft || current.savingDraft) {
        return;
      }
      rememberWorkspace(workspaceId);
      update(id, (session) => ({
        ...session,
        workspaceId,
        agentPresetId,
        accessMode:
          session.workspaceId === workspaceId && session.agentPresetId === agentPresetId
            ? session.accessMode
            : undefined,
      }));
    },
    async setRunSettings(id, settings) {
      const session = getSnapshot().sessions.find((item) => item.id === id);
      if (!session || session.savingDraft) {
        return;
      }
      const runSettings = session.isDraft
        ? settings
        : await runSessionSettingMutation(pendingRunSettings, 'savingRunSettings', id, update, () =>
            request(
              `${CONVERSATION_PATH}/${encodeURIComponent(id)}/run-settings`,
              settings,
              'PUT',
            ).then((result) => runSettingsSchema.parse(result)),
          );
      if (!session.isDraft) {
        catalogSync.markMutated();
      }
      update(id, (item) => {
        if (item.runSettings?.model === runSettings.model) {
          return { ...item, runSettings };
        }
        invalidateModelUsage(id);
        return {
          ...item,
          runSettings,
          usage: item.usage && { ...item.usage, context: undefined },
        };
      });
    },
    async setAccessMode(id, mode) {
      const session = getSnapshot().sessions.find((item) => item.id === id);
      if (!session || session.savingDraft || draftBindings.has(id)) {
        return;
      }
      const accessMode = session.isDraft
        ? mode
        : await runSessionSettingMutation(pendingAccessMode, 'savingAccessMode', id, update, () =>
            request(
              `${CONVERSATION_PATH}/${encodeURIComponent(id)}/access-mode`,
              { mode },
              'PUT',
            ).then((result) => accessModeInputSchema.parse(result).mode),
          );
      if (!session.isDraft) {
        catalogSync.markMutated();
      }
      update(id, (item) => ({ ...item, accessMode }));
    },
    async setDefaultAccessMode(mode) {
      const saved = accessModeInputSchema.parse(
        await request(`${CONVERSATION_PATH}/default-access-mode`, { mode }, 'PUT'),
      ).mode;
      catalogSync.markMutated();
      const snapshot = getSnapshot();
      publish({ ...snapshot, defaultAccessMode: saved });
    },
    ...lifecycleActions,
    ...(sessionUrl ? { sessionUrl } : {}),
    loadSessionMessages: (id) => loadConnectedSessionMessages(id, getSnapshot, connect, signal),
    setDraft(id, draft) {
      update(id, (session) => ({ ...session, draft }));
    },
    ...draftAttachmentActions,
    observeSession(id) {
      rememberWorkspace(
        getSnapshot().sessions.find((session) => session.id === id)?.workspaceId ?? null,
      );
      return observeConnectedSession({
        id,
        signal,
        connect,
        update,
        setActive: (next) => {
          activeObservation = next;
        },
        clearActive: (current) => {
          if (activeObservation === current) {
            activeObservation = undefined;
          }
        },
      });
    },
    observeUsage(id) {
      return observeConversationUsage({
        id,
        signal,
        fetchHost,
        queryClient,
        usageEtags,
        update,
      });
    },
    send: submission.send,
    stop: submission.stop,
  };
}

async function listConnectedSkills(
  session: Parameters<NonNullable<ConversationClient['listSkills']>>[0],
  agentPresets: AgentPresetsClient,
  request: HostRequest,
  requestSignal: AbortSignal,
) {
  const params = new URLSearchParams();
  if (session.isDraft) {
    const state = agentPresets.getSnapshot();
    const id = session.agentPresetId ?? state.defaultPresetId;
    const preset = state.presets.find((item) => item.id === id);
    if (!session.workspaceId || !preset) {
      return { items: [], incomplete: false };
    }
    params.set('workspaceId', session.workspaceId);
    params.set('presetId', preset.id);
    params.set('presetVersion', String(preset.version));
  } else {
    params.set('sessionId', session.id);
  }
  return skillListingSchema.parse(
    await request(`${AGENT_SKILLS_PATH}?${params}`, undefined, 'GET', requestSignal),
  );
}

async function listConnectedWorkspaceFiles(
  workspaceId: string,
  query: string,
  signal: AbortSignal,
  request: HostRequest,
  requestSignal: AbortSignal,
) {
  const params = new URLSearchParams();
  if (query) {
    params.set('q', query);
  }
  params.set('limit', '30');
  return workspaceFileListingSchema.parse(
    await request(
      `${WORKSPACES_PATH}/${encodeURIComponent(workspaceId)}/files?${params}`,
      undefined,
      'GET',
      AbortSignal.any([signal, requestSignal]),
    ),
  );
}

async function runSessionSettingMutation<T>(
  pending: Map<string, number>,
  field: 'savingRunSettings' | 'savingAccessMode',
  id: string,
  update: UpdateSession,
  run: () => Promise<T>,
): Promise<T> {
  const nextCount = (pending.get(id) ?? 0) + 1;
  pending.set(id, nextCount);
  if (nextCount === 1) {
    update(id, (item) => (item[field] ? item : { ...item, [field]: true }));
  }
  try {
    return await run();
  } finally {
    const remaining = (pending.get(id) ?? 1) - 1;
    if (remaining <= 0) {
      pending.delete(id);
      update(id, (item) => (item[field] ? { ...item, [field]: false } : item));
    } else {
      pending.set(id, remaining);
    }
  }
}

function loadConnectedSessionMessages(
  id: string,
  getSnapshot: () => ConversationSnapshot,
  connect: (id: string) => ReturnType<typeof connectConversation>,
  signal: AbortSignal,
) {
  const existing = getSnapshot().sessions.find((session) => session.id === id);
  if (existing?.isDraft) {
    return Promise.resolve(existing.messages);
  }
  return connect(id)
    .history({ signal })
    .then((history) => conversationMessages(history, activeSubmissionId(history)));
}

function observeConnectedSession({
  id,
  signal,
  connect,
  update,
  setActive,
  clearActive,
}: {
  id: string;
  signal: AbortSignal;
  connect: (id: string) => ReturnType<typeof connectConversation>;
  update: UpdateSession;
  setActive: (current: { id: string; refresh(): void }) => void;
  clearActive: (current: { id: string; refresh(): void }) => void;
}) {
  const observation = connect(id).observe({
    signal,
    live: 'sse',
  });
  const current = { id, refresh: () => observation.refresh() };
  setActive(current);
  const unsubscribe = observation.subscribe(() => {
    const { conversation: history } = observation.getSnapshot();
    if (!history) {
      return;
    }
    const submissionId = activeSubmissionId(history);
    const completedSubmissionId = history.settlements.findLast(
      ({ outcome }) => outcome === 'completed',
    )?.submissionId;
    const messages = conversationMessages(history, submissionId);
    const firstTitle = firstMessageTitle(messages);
    const observedIds = new Set<string>();
    for (const message of history.messages) {
      if (message.submissionId) {
        observedIds.add(message.submissionId);
      }
    }
    for (const settlement of history.settlements) {
      observedIds.add(settlement.submissionId);
    }
    update(id, (session) => {
      const remainingQueued = session.queuedMessages?.filter(
        (item) => !observedIds.has(item.submissionId),
      );
      return {
        ...session,
        title: session.title ?? firstTitle ?? null,
        messages,
        activeSubmissionId: submissionId,
        completedSubmissionId,
        queuedMessages: remainingQueued?.length ? remainingQueued : undefined,
      };
    });
  });

  return () => {
    unsubscribe();
    observation.close();
    clearActive(current);
  };
}
