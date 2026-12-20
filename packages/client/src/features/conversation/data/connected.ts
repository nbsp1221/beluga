import { FlueApiError, FlueExecutionError } from '@flue/sdk';
import { QueryClient } from '@tanstack/query-core';
import {
  AGENT_SKILLS_PATH,
  type AccessMode,
  CONVERSATION_PATH,
  type SessionSummary,
  WORKSPACES_PATH,
  accessModeInputSchema,
  availableAccessModes,
  conversationFailureMessage,
  isSkillLoadFailure,
  runSettingsSchema,
  sessionSummarySchema,
  skillListingSchema,
  workspaceFileListingSchema,
} from '@workspace/protocol/host';
import { readPreference, writePreference } from '@workspace/ui/lib/browser-storage';
import { v4 as uuid } from 'uuid';
import type { AgentPresetsClient } from '../../agent-presets/contract.js';
import type { ModelProvidersClient } from '../../model-providers/contract.js';
import type { ConnectedWorkspaceClient } from '../../workspaces/contract.js';
import type { ConversationClient, ConversationSnapshot, Session } from '../contract.js';
import { createStore } from '../../../state/store.js';
import { type HostRequest, HostRequestError } from '../../../transport/host-http.js';
import { createConversationActivity } from './activity.js';
import {
  encodeDeliveredAttachments,
  maxSubmissionSizeMessage,
  prepareDraftAttachments,
  revokeDraftAttachment,
  validateSubmissionPayloadSize,
} from './attachments.js';
import {
  type DraftBindings,
  type UpdateSession,
  createCatalogSync,
  emptySavedSession,
  firstMessageTitle,
  loadConversationCatalog,
  observeConversationUsage,
} from './catalog-sync.js';
import { activeSubmissionId, connectConversation, conversationMessages } from './flue-client.js';

export { loadConversationCatalog };

export interface ConnectedConversationOptions {
  signal: AbortSignal;
  request: HostRequest;
  fetchHost: typeof fetch;
  queryClient?: QueryClient;
  prefix?: string;
  workspaceStorageKey?: string;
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
  sessions,
  defaultAccessMode = 'read-only',
  workspaces,
  agentPresets,
  modelProviders,
}: ConnectedConversationOptions): ConversationClient {
  let lastWorkspaceId = readPreference(workspaceStorageKey);

  const rememberWorkspace = (id: string | null) => {
    if (!id || id === lastWorkspaceId) {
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
    getSnapshot,
    publish,
  });

  activity.subscribe(() => void catalogSync.refreshOnActivity());

  const connect = (id: string) => connectConversation(id, fetchHost, prefix);

  let activeObservation: { id: string; refresh(): void } | undefined;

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
  });

  return {
    mode: 'connected',
    initialSessionId: initial.id,
    activity,
    getSnapshot,
    subscribe,
    async listSkills(session, requestSignal) {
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
    },
    async listWorkspaceFiles(workspaceId, query, requestSignal) {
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
    },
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
        : runSettingsSchema.parse(
            await request(
              `${CONVERSATION_PATH}/${encodeURIComponent(id)}/run-settings`,
              settings,
              'PUT',
            ),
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
        : accessModeInputSchema.parse(
            await request(
              `${CONVERSATION_PATH}/${encodeURIComponent(id)}/access-mode`,
              { mode },
              'PUT',
            ),
          ).mode;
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

function createSessionLifecycleActions({
  request,
  workspaces,
  draftBindings,
  getSnapshot,
  publish,
  update,
  catalogSync,
}: {
  request: HostRequest;
  workspaces: ConnectedWorkspaceClient;
  draftBindings: DraftBindings;
  getSnapshot: () => ConversationSnapshot;
  publish: (snapshot: ConversationSnapshot) => void;
  update: UpdateSession;
  catalogSync: ReturnType<typeof createCatalogSync>;
}): Pick<ConversationClient, 'updateSession' | 'refreshCatalog' | 'pruneWorkspaceSessions'> {
  return {
    async updateSession(id, patch) {
      const updated = sessionSummarySchema.parse(
        await request(`${CONVERSATION_PATH}/${encodeURIComponent(id)}`, patch, 'PATCH'),
      );
      catalogSync.markMutated();
      if (
        patch.archived === false &&
        !workspaces.getSnapshot().some((item) => item.id === updated.workspaceId)
      ) {
        await catalogSync.refreshCatalog();
      }
      update(id, (item) => ({
        ...item,
        title: updated.title,
        createdOrder: updated.createdOrder ?? item.createdOrder,
        pinnedAt: updated.pinnedAt ?? null,
        archivedAt: updated.archivedAt ?? null,
      }));
    },
    refreshCatalog: catalogSync.refreshCatalog,
    pruneWorkspaceSessions(workspaceId) {
      catalogSync.markMutated();
      const now = new Date().toISOString();
      const current = getSnapshot();
      const shouldRefresh =
        current.sessions.some(
          (session) => session.isDraft && session.workspaceId === workspaceId,
        ) || [...draftBindings.values()].some((binding) => binding.workspaceId === workspaceId);
      publish({
        ...current,
        sessions: current.sessions.map((session) => {
          if (session.workspaceId !== workspaceId) {
            return session;
          }
          if (session.isDraft) {
            return { ...session, workspaceId: null };
          }
          return { ...session, archivedAt: session.archivedAt ?? now, pinnedAt: null };
        }),
      });
      if (shouldRefresh) {
        void catalogSync.refreshCatalog().catch(() => undefined);
      }
    },
  };
}

function createDraftAttachmentActions(
  signal: AbortSignal,
  getSnapshot: () => ConversationSnapshot,
  update: UpdateSession,
  onRemoveAttachment: (sessionId: string, attachmentId: string) => void,
): Pick<ConversationClient, 'addDraftAttachments' | 'removeDraftAttachment'> {
  signal.addEventListener(
    'abort',
    () => {
      for (const session of getSnapshot().sessions) {
        for (const attachment of session.draftAttachments ?? []) {
          revokeDraftAttachment(attachment);
        }
      }
    },
    { once: true },
  );

  return {
    addDraftAttachments(id, files) {
      const session = getSnapshot().sessions.find((item) => item.id === id);
      if (!session) {
        return undefined;
      }
      const { accepted, error } = prepareDraftAttachments(
        session.draftAttachments ?? [],
        files,
        session.draft,
      );
      if (accepted.length > 0) {
        update(id, (item) => ({
          ...item,
          draftAttachments: [...(item.draftAttachments ?? []), ...accepted],
        }));
      }
      return error;
    },
    removeDraftAttachment(id, attachmentId) {
      const session = getSnapshot().sessions.find((item) => item.id === id);
      const removed = session?.draftAttachments?.find((item) => item.id === attachmentId);
      if (removed) {
        revokeDraftAttachment(removed);
      }
      onRemoveAttachment(id, attachmentId);
      update(id, (item) => ({
        ...item,
        draftAttachments: (item.draftAttachments ?? []).filter((att) => att.id !== attachmentId),
      }));
    },
  };
}

function isDefinitiveSubmissionRejection(error: unknown): boolean {
  return (
    error instanceof FlueApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408
  );
}

function resolveSubmittedAccessMode(
  session: Session,
  presetCatalog: ReturnType<AgentPresetsClient['getSnapshot']>,
  defaultAccessMode: AccessMode,
): AccessMode {
  const preset = presetCatalog.presets.find((item) => item.id === session.agentPresetId);
  if (!preset) {
    return 'read-only';
  }
  const accessModes = availableAccessModes(presetCatalog.capabilities, preset.capabilities);
  const candidate = session.accessMode ?? defaultAccessMode;
  return accessModes.includes(candidate) ? candidate : 'read-only';
}

function createDraftLockState(draftBindings: DraftBindings, update: UpdateSession) {
  const activeFirstSends = new Map<string, { token: symbol; accessMode: AccessMode }>();

  const isActive = (id: string) => activeFirstSends.has(id);
  const isLocked = (id: string) => draftBindings.has(id) || activeFirstSends.has(id);

  const getBoundAccessMode = (id: string) =>
    draftBindings.get(id)?.accessMode ?? activeFirstSends.get(id)?.accessMode;

  const sync = (id: string) => {
    const locked = isLocked(id);
    const submittingDraft = isActive(id);
    const boundAccessMode = getBoundAccessMode(id);
    update(id, (draft) =>
      Boolean(draft.savingDraft) === locked &&
      Boolean(draft.submittingDraft) === submittingDraft &&
      draft.boundAccessMode === boundAccessMode
        ? draft
        : { ...draft, savingDraft: locked, submittingDraft, boundAccessMode },
    );
  };

  return {
    isActive,
    isLocked,
    getBoundAccessMode,
    acquire(id: string, accessMode: AccessMode): symbol {
      const token = Symbol('first-send');
      activeFirstSends.set(id, { token, accessMode });
      sync(id);
      return token;
    },
    release(id: string, token: symbol, shouldSync = true) {
      if (activeFirstSends.get(id)?.token !== token) {
        return;
      }
      activeFirstSends.delete(id);
      if (shouldSync) {
        sync(id);
      }
    },
  };
}

type DraftLockState = ReturnType<typeof createDraftLockState>;

interface SubmissionClientDeps {
  signal: AbortSignal;
  request: HostRequest;
  connect: (id: string) => ReturnType<typeof connectConversation>;
  draftBindings: DraftBindings;
  draftLock: DraftLockState;
  workspaces: ConnectedWorkspaceClient;
  getSnapshot: () => ConversationSnapshot;
  update: UpdateSession;
  agentPresets: AgentPresetsClient;
  modelProviders: ModelProvidersClient;
  onSessionCreated: () => void;
  refreshCatalog: () => Promise<void>;
  refreshActive: (id: string) => void;
}

function createSubmissionClient({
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
  onSessionCreated,
  refreshCatalog,
  refreshActive,
}: SubmissionClientDeps): Pick<ConversationClient, 'send' | 'stop'> & {
  retireAttachment: (sessionId: string, attachmentId: string) => void;
} {
  const pendingDeliveries = new Map<
    string,
    { fingerprint: string; key: string; attachmentIds: readonly string[]; accepted?: boolean }
  >();

  async function saveDraftSession(
    id: string,
    session: Session,
    submittedAccessMode: AccessMode,
    firstSendToken: symbol,
  ) {
    if (!session.workspaceId) {
      throw new Error('Choose a workspace to start.');
    }
    const catalog = agentPresets.getSnapshot();
    const { defaultModel } = modelProviders.getSnapshot();
    const preset = catalog.presets.find((item) => item.id === session.agentPresetId);
    if (!preset) {
      throw new Error('Choose an available agent preset.');
    }
    const accessModes = availableAccessModes(catalog.capabilities, preset.capabilities);

    // Keep the first configuration bound until the Host accepts or rejects it.
    // Revalidate the synchronously captured effective permission downward only (never escalate).
    const binding = draftBindings.get(id) ?? {
      id,
      workspaceId: session.workspaceId,
      agentPresetId: preset.id,
      agentPresetVersion: preset.version,
      accessMode: accessModes.includes(submittedAccessMode) ? submittedAccessMode : 'read-only',
      runSettings:
        session.runSettings ??
        (defaultModel ? { model: defaultModel, effort: 'default' } : undefined),
    };

    draftBindings.set(id, binding);
    update(id, (draft) => ({
      ...draft,
      boundAccessMode: binding.accessMode,
      savingDraft: true,
      submittingDraft: draftLock.isActive(id),
    }));
    try {
      const created = sessionSummarySchema.parse(await request(CONVERSATION_PATH, binding));
      draftBindings.delete(id);
      onSessionCreated();
      const workspaceRemoved = !workspaces
        .getSnapshot()
        .some((item) => item.id === created.workspaceId);
      update(id, (draft) => ({
        ...draft,
        ...created,
        isDraft: false,
        boundAccessMode: undefined,
        savingDraft: draftLock.isLocked(id),
        submittingDraft: draftLock.isActive(id),
        ...(workspaceRemoved
          ? { archivedAt: created.archivedAt ?? new Date().toISOString(), pinnedAt: null }
          : {}),
      }));
      if (workspaceRemoved) {
        void refreshCatalog().catch(() => undefined);
      }
    } catch (error) {
      // An uncertain transport outcome keeps the original binding until the Host catalog confirms
      // whether the session committed or can be released as a detached draft.
      const workspaceRemoved = !workspaces
        .getSnapshot()
        .some((item) => item.id === binding.workspaceId);
      if (error instanceof HostRequestError) {
        draftBindings.delete(id);
        draftLock.release(id, firstSendToken);
        if (error.status === 409) {
          await Promise.allSettled([agentPresets.refresh(), refreshCatalog()]);
        }
      } else if (workspaceRemoved) {
        draftLock.release(id, firstSendToken);
        void refreshCatalog().catch(() => undefined);
      }
      throw error;
    }
  }

  return {
    retireAttachment(sessionId, attachmentId) {
      if (pendingDeliveries.get(sessionId)?.attachmentIds.includes(attachmentId)) {
        pendingDeliveries.delete(sessionId);
      }
    },
    async send(id, options) {
      // Single-flight guard: never allow overlapping concurrent sends while a draft creation is in flight.
      if (draftLock.isActive(id)) {
        return;
      }
      const snapshot = getSnapshot();
      if (options.attachments.length) {
        throw new Error('Attachments must be added through the session draft.');
      }
      const session = snapshot.sessions.find((session) => session.id === id);
      const text = session?.draft.trim() ?? '';
      const draftAttachments = session?.draftAttachments ?? [];
      if (!session || (!text && !draftAttachments.length)) {
        return;
      }
      const payloadError = validateSubmissionPayloadSize(text, draftAttachments);
      if (payloadError) {
        throw new Error(payloadError);
      }

      // Single-slot per-session delivery key: reuse for matching retry, restore on pre-send error.
      const attachmentIds = draftAttachments.map((item) => item.id);
      const fingerprint = `${text}\0${attachmentIds.join(',')}`;
      const existing = pendingDeliveries.get(id);
      const reused = existing?.fingerprint === fingerprint;
      const delivery = reused ? existing : { fingerprint, key: uuid(), attachmentIds };
      const replaced = reused ? undefined : existing;
      pendingDeliveries.set(id, delivery);

      const submittedAccessMode = session.isDraft
        ? (draftBindings.get(id)?.accessMode ??
          resolveSubmittedAccessMode(
            session,
            agentPresets.getSnapshot(),
            snapshot.defaultAccessMode ?? 'read-only',
          ))
        : undefined;
      const firstSendToken = submittedAccessMode
        ? draftLock.acquire(id, submittedAccessMode)
        : undefined;

      let deliveredAttachments: Awaited<ReturnType<typeof encodeDeliveredAttachments>>;
      try {
        deliveredAttachments = draftAttachments.length
          ? await encodeDeliveredAttachments(draftAttachments)
          : [];
        if (
          submittedAccessMode &&
          firstSendToken &&
          getSnapshot().sessions.find((item) => item.id === id)?.isDraft
        ) {
          await saveDraftSession(id, session, submittedAccessMode, firstSendToken);
        }
      } catch (error) {
        if (!reused && pendingDeliveries.get(id) === delivery) {
          if (replaced && !replaced.accepted) {
            pendingDeliveries.set(id, replaced);
          } else {
            pendingDeliveries.delete(id);
          }
        }
        if (firstSendToken) {
          draftLock.release(id, firstSendToken);
        }
        throw error;
      }

      const client = connect(id);
      let receipt: Awaited<ReturnType<typeof client.send>>;
      try {
        receipt = await client.send({
          message: {
            kind: 'user',
            body: text,
            ...(deliveredAttachments.length ? { attachments: deliveredAttachments } : {}),
          },
          idempotencyKey: delivery.key,
          signal,
        });
      } catch (error) {
        if (
          !reused &&
          isDefinitiveSubmissionRejection(error) &&
          pendingDeliveries.get(id) === delivery
        ) {
          pendingDeliveries.delete(id);
        }
        if (firstSendToken) {
          draftLock.release(id, firstSendToken);
        }
        throw formatSubmissionError(error);
      }

      delivery.accepted = true;
      if (firstSendToken) {
        draftLock.release(id, firstSendToken, false);
      }
      const sentIds = new Set(draftAttachments.map((item) => item.id));
      const currentDelivery = pendingDeliveries.get(id);
      if (
        currentDelivery === delivery ||
        currentDelivery?.attachmentIds.some((attId) => sentIds.has(attId))
      ) {
        pendingDeliveries.delete(id);
      }
      for (const item of draftAttachments) {
        revokeDraftAttachment(item);
      }
      const queuedSubmissionId = receipt.submissionId;
      update(id, (current) => {
        const shouldQueueIndicator =
          Boolean(current.activeSubmissionId) &&
          Boolean(queuedSubmissionId) &&
          current.activeSubmissionId !== queuedSubmissionId &&
          !(current.queuedMessages ?? []).some((item) => item.submissionId === queuedSubmissionId);
        return {
          ...current,
          savingDraft: draftLock.isLocked(id),
          submittingDraft: draftLock.isActive(id),
          draft: current.draft.trim() === text ? '' : current.draft,
          draftAttachments: (current.draftAttachments ?? []).filter(
            (item) => !sentIds.has(item.id),
          ),
          ...(shouldQueueIndicator
            ? {
                queuedMessages: [
                  ...(current.queuedMessages ?? []),
                  {
                    submissionId: queuedSubmissionId,
                    text,
                    attachmentCount: draftAttachments.length,
                  },
                ],
              }
            : {}),
        };
      });
      refreshActive(id);
      options.onAccepted?.();

      try {
        await client.wait(receipt, { signal });
      } catch (error) {
        if (error instanceof FlueExecutionError && isSkillLoadFailure(error.error)) {
          update(id, (session) => ({ ...session, draft: session.draft || text }));
        }
        if (
          !(
            error instanceof FlueExecutionError &&
            (error.failure === 'aborted' || conversationFailureMessage(error.error))
          )
        ) {
          throw error;
        }
      } finally {
        if (queuedSubmissionId) {
          update(id, (current) => {
            if (!current.queuedMessages?.some((item) => item.submissionId === queuedSubmissionId)) {
              return current;
            }
            const remaining = current.queuedMessages.filter(
              (item) => item.submissionId !== queuedSubmissionId,
            );
            return {
              ...current,
              queuedMessages: remaining.length ? remaining : undefined,
            };
          });
        }
      }
    },
    async stop(id, submissionId) {
      const client = connect(id);
      const { aborted } = await client.abort({ signal });
      if (aborted) {
        update(id, (current) =>
          current.queuedMessages?.length ? { ...current, queuedMessages: undefined } : current,
        );
        try {
          await client.read(submissionId, { signal });
        } catch (error) {
          if (!(error instanceof FlueExecutionError && error.failure === 'aborted')) {
            throw error;
          }
        }
      }
      refreshActive(id);
    },
  };
}

function formatSubmissionError(error: unknown): unknown {
  if (!(error instanceof FlueApiError)) {
    return error;
  }
  const { body } = error;
  if (
    typeof body === 'object' &&
    body !== null &&
    'error' in body &&
    typeof body.error === 'string' &&
    body.error.trim()
  ) {
    return new Error(body.error.trim(), { cause: error });
  }
  if (error.status === 413) {
    return new Error(maxSubmissionSizeMessage(), { cause: error });
  }
  return error;
}
