import { type QueryClient, QueryObserver, isCancelledError } from '@tanstack/query-core';
import {
  CONVERSATION_PATH,
  type ConversationUsage,
  type SessionSummary,
  conversationCatalogSchema,
  conversationUsageSchema,
} from '@workspace/protocol/host';
import type { HostRequest } from '../../../transport/host-http.js';
import type { ModelProvidersClient } from '../../model-providers/contract.js';
import type { ConnectedWorkspaceClient } from '../../workspaces/contract.js';
import type { ConversationSnapshot, Session } from '../contract.js';
import type { createConversationActivity } from './activity.js';
import { revokeSessionAttachments } from './attachments.js';

export type DraftBindings = Map<
  string,
  {
    id: string;
    workspaceId: string;
    agentPresetId: string;
    agentPresetVersion: number;
    runSettings?: Session['runSettings'];
    accessMode?: Session['accessMode'];
  }
>;

export type UpdateSession = (id: string, change: (session: Session) => Session) => void;

export async function loadConversationCatalog(request: HostRequest, signal?: AbortSignal) {
  return conversationCatalogSchema.parse(
    await request(CONVERSATION_PATH, undefined, 'GET', signal),
  );
}

export function emptySavedSession(
  session: Omit<Session, 'messages' | 'draft'>,
  draft = '',
): Session {
  return {
    ...session,
    messages: [],
    draft,
    draftAttachments: [],
  };
}

export function firstMessageTitle(
  messages: readonly Session['messages'][number][],
): string | undefined {
  const firstUser = messages.find((message) => message.role === 'user');
  if (!firstUser) {
    return undefined;
  }
  const text = firstUser.text.trim();
  if (text) {
    return text.slice(0, 60);
  }
  const firstAttachment = firstUser.attachments?.at(0);
  if (firstAttachment?.filename) {
    return firstAttachment.filename.slice(0, 60);
  }
  if (firstAttachment) {
    return firstAttachment.mediaType === 'application/pdf' ? 'Attached PDF' : 'Attached image';
  }
  return undefined;
}

export function observeConversationUsage({
  id,
  signal,
  fetchHost,
  queryClient,
  usageEtags,
  update,
}: {
  id: string;
  signal: AbortSignal;
  fetchHost: typeof fetch;
  queryClient: QueryClient;
  usageEtags: Map<string, string | null>;
  update: UpdateSession;
}) {
  const controller = new AbortController();
  const stopSignal = AbortSignal.any([signal, controller.signal]);
  const path = `${CONVERSATION_PATH}/${encodeURIComponent(id)}/usage`;
  const queryKey = ['conversation-usage', id] as const;
  let lastUsage: ConversationUsage | undefined;

  const observer = new QueryObserver<ConversationUsage | null>(queryClient, {
    queryKey,
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: 1500,
    refetchIntervalInBackground: false,
    notifyOnChangeProps: ['data', 'status'],
    queryFn: async ({ signal: querySignal }) => {
      const etag = usageEtags.get(id);
      const response = await fetchHost(path, {
        signal: AbortSignal.any([stopSignal, querySignal]),
        ...(etag ? { headers: { 'If-None-Match': etag } } : {}),
      });
      if (response.status === 304 || !response.ok) {
        return lastUsage ?? null;
      }
      const usage = conversationUsageSchema.parse(await response.json());
      usageEtags.set(id, response.headers.get('ETag'));
      lastUsage = usage;
      return usage;
    },
  });

  const unsubscribe = observer.subscribe((result) => {
    if (!stopSignal.aborted && result.status === 'success' && result.data) {
      const usage = result.data;
      update(id, (session) => (session.usage === usage ? session : { ...session, usage }));
    }
  });

  return () => {
    unsubscribe();
    observer.destroy();
    controller.abort();
  };
}

function reconcileSavedSession(
  existing: Session,
  summary: SessionSummary,
  savingDraft: boolean,
  submittingDraft: boolean,
  invalidateModelUsage: (id: string) => void,
): Session {
  const modelChanged = existing.runSettings?.model !== summary.runSettings.model;
  if (modelChanged) {
    invalidateModelUsage(summary.id);
  }
  return {
    ...existing,
    ...summary,
    title: summary.title ?? firstMessageTitle(existing.messages) ?? null,
    isDraft: false,
    boundAccessMode: undefined,
    savingDraft,
    submittingDraft,
    createdOrder: summary.createdOrder ?? existing.createdOrder,
    pinnedAt: summary.pinnedAt ?? null,
    archivedAt: summary.archivedAt ?? null,
    usage:
      modelChanged && existing.usage ? { ...existing.usage, context: undefined } : existing.usage,
  };
}

export function createCatalogSync({
  signal,
  request,
  queryClient,
  activity,
  workspaces,
  modelProviders,
  draftBindings,
  isFirstSendActive,
  isFirstSendLocked,
  getBoundAccessMode,
  invalidateModelUsage,
  createDraftReader,
  onDraftCommitted,
  onSessionRemoved,
  getSnapshot,
  publish,
}: {
  signal: AbortSignal;
  request: HostRequest;
  queryClient: QueryClient;
  activity: ReturnType<typeof createConversationActivity>;
  workspaces: ConnectedWorkspaceClient;
  modelProviders: ModelProvidersClient;
  draftBindings: DraftBindings;
  isFirstSendActive: (id: string) => boolean;
  isFirstSendLocked: (id: string) => boolean;
  getBoundAccessMode: (id: string) => Session['boundAccessMode'];
  invalidateModelUsage: (id: string) => void;
  createDraftReader?: () => { readSessionDraft(id: string): string };
  onDraftCommitted?: (id: string, workspaceId: string | null, draftText: string) => void;
  onSessionRemoved?: (id: string) => void;
  getSnapshot: () => ConversationSnapshot;
  publish: (snapshot: ConversationSnapshot) => void;
}) {
  const catalogQueryKey = ['conversation-catalog'] as const;
  let mutationEpoch = 0;
  let applyingCatalog = false;
  let inFlight: Promise<void> | null = null;
  let pending = false;

  const markMutated = () => {
    mutationEpoch += 1;
    void queryClient.cancelQueries({ queryKey: catalogQueryKey });
  };

  const unsubscribeWorkspaces = workspaces.subscribe(() => {
    if (!applyingCatalog) {
      markMutated();
    }
  });
  signal.addEventListener('abort', unsubscribeWorkspaces, { once: true });

  function applyCatalog(catalog: Awaited<ReturnType<typeof loadConversationCatalog>>) {
    applyingCatalog = true;
    try {
      workspaces.replace(catalog.workspaces);
    } finally {
      applyingCatalog = false;
    }

    const current = getSnapshot();
    const local = new Map(current.sessions.map((session) => [session.id, session]));
    const activeWorkspaceIds = new Set(catalog.workspaces.map(({ id }) => id));
    const saved = new Set(catalog.sessions.map(({ id }) => id));

    for (const [id, binding] of draftBindings) {
      if (isFirstSendActive(id)) {
        continue;
      }
      if (
        saved.has(id) ||
        !activeWorkspaceIds.has(binding.workspaceId) ||
        local.get(id)?.workspaceId === null
      ) {
        draftBindings.delete(id);
      }
    }

    const retainedLocal: Session[] = [];
    for (const session of current.sessions) {
      if (saved.has(session.id)) {
        continue;
      }
      if (!session.isDraft && !isFirstSendActive(session.id) && !draftBindings.has(session.id)) {
        revokeSessionAttachments(session);
        onSessionRemoved?.(session.id);
        continue;
      }
      if (!session.isDraft) {
        retainedLocal.push(session);
        continue;
      }
      const workspaceId =
        session.workspaceId !== null && !activeWorkspaceIds.has(session.workspaceId)
          ? null
          : session.workspaceId;
      const savingDraft = isFirstSendLocked(session.id);
      const submittingDraft = isFirstSendActive(session.id);
      const boundAccessMode = getBoundAccessMode(session.id);
      retainedLocal.push(
        workspaceId === session.workspaceId &&
          Boolean(session.savingDraft) === savingDraft &&
          Boolean(session.submittingDraft) === submittingDraft &&
          session.boundAccessMode === boundAccessMode
          ? session
          : { ...session, workspaceId, savingDraft, submittingDraft, boundAccessMode },
      );
    }

    let draftReader: { readSessionDraft(id: string): string } | undefined;
    const committedDrafts: { id: string; workspaceId: string | null; draftText: string }[] = [];

    publish({
      ...current,
      defaultAccessMode: catalog.defaultAccessMode,
      sessions: [
        ...retainedLocal,
        ...catalog.sessions.map((summary) => {
          const existing = local.get(summary.id);
          if (!existing) {
            draftReader ??= createDraftReader?.();
            return emptySavedSession(summary, draftReader?.readSessionDraft(summary.id) ?? '');
          }
          if (existing.isDraft && isFirstSendActive(summary.id)) {
            return existing;
          }
          if (existing.isDraft) {
            committedDrafts.push({
              id: summary.id,
              workspaceId: existing.workspaceId,
              draftText: existing.draft,
            });
          }
          return reconcileSavedSession(
            existing,
            summary,
            isFirstSendLocked(summary.id),
            isFirstSendActive(summary.id),
            invalidateModelUsage,
          );
        }),
      ],
    });

    for (const committed of committedDrafts) {
      onDraftCommitted?.(committed.id, committed.workspaceId, committed.draftText);
    }

    const knownModels = new Set(modelProviders.getSnapshot().models.map(({ id }) => id));
    if (catalog.sessions.some((summary) => !knownModels.has(summary.runSettings.model))) {
      void modelProviders.refresh().catch(() => undefined);
    }
  }

  const hasPendingRefresh = () => pending && !signal.aborted;

  async function runRefreshLoop() {
    while (hasPendingRefresh()) {
      pending = false;
      const startedEpoch = mutationEpoch;
      let catalog: Awaited<ReturnType<typeof loadConversationCatalog>>;
      try {
        catalog = await queryClient.fetchQuery({
          queryKey: catalogQueryKey,
          staleTime: 0,
          queryFn: ({ signal: querySignal }) =>
            loadConversationCatalog(request, AbortSignal.any([signal, querySignal])),
        });
      } catch (error) {
        if (isCancelledError(error)) {
          signal.throwIfAborted();
          pending = true;
          continue;
        }
        if (hasPendingRefresh()) {
          continue;
        }
        throw error;
      }
      signal.throwIfAborted();
      if (startedEpoch !== mutationEpoch) {
        pending = true;
        continue;
      }
      applyCatalog(catalog);
    }
  }

  function refreshCatalog(): Promise<void> {
    if (signal.aborted) {
      return Promise.resolve();
    }
    pending = true;
    if (inFlight) {
      return inFlight;
    }
    inFlight = runRefreshLoop().finally(() => {
      inFlight = null;
      if (pending && !signal.aborted) {
        void refreshCatalog().catch(() => undefined);
      }
    });
    return inFlight;
  }

  async function refreshOnActivity() {
    if (signal.aborted) {
      return;
    }

    const observed = activity.getSnapshot();
    const local = new Map(getSnapshot().sessions.map((session) => [session.id, session]));
    const activeWorkspaces = new Set(workspaces.getSnapshot().map(({ id }) => id));
    const needsRefresh = Object.keys(observed).some((id) => {
      const session = local.get(id);
      return (
        !session ||
        Boolean(session.archivedAt) ||
        (session.workspaceId !== null && !activeWorkspaces.has(session.workspaceId))
      );
    });
    if (!needsRefresh) {
      return;
    }

    try {
      await refreshCatalog();
    } catch {
      // The next activity update or reconnect can retry a failed catalog read.
    }
  }

  return {
    markMutated,
    refreshCatalog,
    refreshOnActivity,
  };
}
