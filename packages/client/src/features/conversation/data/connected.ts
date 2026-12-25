import { QueryClient } from '@tanstack/query-core';
import {
  AGENT_SKILLS_PATH,
  type AccessMode,
  type SessionSummary,
  WORKSPACES_PATH,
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
  createSessionControlActions,
  createSessionLifecycleActions,
  createSessionSettingsActions,
} from './connected-actions.js';
import { createDraftLockState, createSubmissionClient } from './connected-submission.js';
import { createDraftPersistence } from './draft-store.js';
import { activeSubmissionId, connectConversation, conversationMessages } from './flue-client.js';

export { loadConversationCatalog };

export interface ConnectedConversationOptions {
  signal: AbortSignal;
  request: HostRequest;
  fetchHost: typeof fetch;
  queryClient?: QueryClient;
  prefix?: string;
  workspaceStorageKey?: string;
  draftHostScope?: string;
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
  draftHostScope = 'local',
  sessionUrl,
  sessions,
  defaultAccessMode = 'read-only',
  workspaces,
  agentPresets,
  modelProviders,
}: ConnectedConversationOptions): ConversationClient {
  let lastWorkspaceId = readPreference(workspaceStorageKey);
  const drafts = createDraftPersistence(draftHostScope, signal);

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

  const draftOwnership = createWorkspaceDraftOwnership(drafts);

  function createDraftSession(
    workspaceId: string | null,
    reader: { readWorkspaceDraft(id: string | null): string },
    skipHydrate: boolean,
  ): Session {
    const id = uuid();
    const draft = skipHydrate ? '' : reader.readWorkspaceDraft(workspaceId);
    if (draft) {
      draftOwnership.claim(workspaceId, id);
    }
    return {
      id,
      workspaceId,
      title: null,
      agentPresetId: agentPresets.getSnapshot().defaultPresetId ?? undefined,
      isDraft: true,
      draft,
      draftAttachments: [],
      messages: [],
    };
  }

  const initialReader = drafts.createReader();
  const savedSessions = sessions.map((summary) =>
    emptySavedSession(summary, initialReader.readSessionDraft(summary.id)),
  );
  const initial = createDraftSession(preferredWorkspace(savedSessions), initialReader, false);
  const { getSnapshot, publish, subscribe } = createStore<ConversationSnapshot>({
    sessions: [initial, ...savedSessions],
    defaultAccessMode,
  });
  const activity = createConversationActivity(signal, fetchHost, request);
  const draftBindings: DraftBindings = new Map();
  const usageEtags = new Map<string, string | null>();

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
  let clearControlSession: ((id: string) => void) | undefined;
  let clearSettingsSession: ((id: string) => void) | undefined;

  const clearRemovedSession = (id: string) => {
    usageEtags.delete(id);
    drafts.clearSessionDraft(id);
    draftOwnership.releaseOwner(id);
    clearSettingsSession?.(id);
    clearSubmissionSession?.(id);
    clearControlSession?.(id);
    if (activeObservation?.id === id) {
      activeObservation = undefined;
    }
  };

  const hasInFlightDraftForWorkspace = (workspaceId: string | null) =>
    getSnapshot().sessions.some(
      (session) =>
        session.isDraft &&
        session.workspaceId === workspaceId &&
        (draftLock.isLocked(session.id) || draftBindings.has(session.id)),
    );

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
    createDraftReader: () => drafts.createReader(),
    onDraftCommitted: draftOwnership.commit,
    onSessionRemoved: clearRemovedSession,
    getSnapshot,
    publish,
  });

  activity.subscribe(() => void catalogSync.refreshOnActivity());

  const connect = (id: string) => connectConversation(id, fetchHost, prefix);

  const refreshActive = (id: string) => {
    if (activeObservation?.id === id) {
      activeObservation.refresh();
    }
  };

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
    onDraftCommitted: draftOwnership.commit,
    onDraftCleared: (id) => drafts.clearSessionDraft(id),
    onDraftRestored: (id, text) => drafts.setSessionDraft(id, text),
    refreshCatalog: () => catalogSync.refreshCatalog(),
    refreshActive,
  });

  clearSubmissionSession = submission.clearSession;

  const controlActions = createSessionControlActions({
    request,
    getSnapshot,
    publish,
    update,
    catalogSync,
    invalidateModelUsage,
    refreshActive,
  });
  clearControlSession = controlActions.clearSession;

  const settingsActions = createSessionSettingsActions({
    request,
    draftBindings,
    getSnapshot,
    publish,
    update,
    catalogSync,
    invalidateModelUsage,
  });
  clearSettingsSession = settingsActions.clearSession;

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
      const targetWorkspaceId = workspaceId ?? preferredWorkspace(getSnapshot().sessions);
      const session = createDraftSession(
        targetWorkspaceId,
        drafts,
        hasInFlightDraftForWorkspace(targetWorkspaceId),
      );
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
      const nextDraft =
        current.workspaceId === workspaceId
          ? current.draft
          : draftOwnership.switchWorkspace(id, current.workspaceId, workspaceId, current.draft);
      update(id, (session) => ({
        ...session,
        workspaceId,
        agentPresetId,
        draft: nextDraft,
        accessMode:
          session.workspaceId === workspaceId && session.agentPresetId === agentPresetId
            ? session.accessMode
            : undefined,
      }));
    },
    setRunSettings: settingsActions.setRunSettings,
    setAccessMode: settingsActions.setAccessMode,
    setDefaultAccessMode: settingsActions.setDefaultAccessMode,
    ...lifecycleActions,
    compactSession: controlActions.compactSession,
    branchSession: controlActions.branchSession,
    ...(sessionUrl ? { sessionUrl } : {}),
    loadSessionMessages: (id) => loadConnectedSessionMessages(id, getSnapshot, connect, signal),
    setDraft(id, draft) {
      const target = getSnapshot().sessions.find((session) => session.id === id);
      update(id, (session) => ({ ...session, draft }));
      if (target) {
        draftOwnership.writeDraft(target, draft);
      }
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

function createWorkspaceDraftOwnership(drafts: ReturnType<typeof createDraftPersistence>) {
  const owners = new Map<string, string>();

  const keyFor = (workspaceId: string | null) => workspaceId ?? '__none__';

  return {
    claim(workspaceId: string | null, sessionId: string) {
      owners.set(keyFor(workspaceId), sessionId);
    },
    releaseOwner(sessionId: string) {
      for (const [key, ownerId] of owners) {
        if (ownerId === sessionId) {
          owners.delete(key);
        }
      }
    },
    commit: (id: string, workspaceId: string | null, draftText: string) => {
      if (draftText) {
        drafts.setSessionDraft(id, draftText);
      }
      const key = keyFor(workspaceId);
      if (owners.get(key) === id) {
        drafts.clearWorkspaceDraft(workspaceId);
        owners.delete(key);
      }
    },
    switchWorkspace(
      id: string,
      fromWorkspaceId: string | null,
      toWorkspaceId: string | null,
      currentDraft: string,
    ): string {
      const previousKey = keyFor(fromWorkspaceId);
      if (fromWorkspaceId === null && toWorkspaceId !== null && currentDraft) {
        if (owners.get(previousKey) === id) {
          drafts.clearWorkspaceDraft(null);
          owners.delete(previousKey);
        }
        if (!drafts.readWorkspaceDraft(toWorkspaceId)) {
          owners.set(keyFor(toWorkspaceId), id);
          drafts.setWorkspaceDraft(toWorkspaceId, currentDraft);
        }
        return currentDraft;
      }
      if (owners.get(previousKey) === id) {
        owners.delete(previousKey);
      }
      const nextDraft = drafts.readWorkspaceDraft(toWorkspaceId);
      if (nextDraft) {
        owners.set(keyFor(toWorkspaceId), id);
      }
      return nextDraft;
    },
    writeDraft(target: Session, draft: string) {
      if (target.isDraft) {
        const key = keyFor(target.workspaceId);
        if (draft) {
          owners.set(key, target.id);
        } else if (owners.get(key) === target.id) {
          owners.delete(key);
        }
        drafts.setWorkspaceDraft(target.workspaceId, draft);
      } else {
        drafts.setSessionDraft(target.id, draft);
      }
    },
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
