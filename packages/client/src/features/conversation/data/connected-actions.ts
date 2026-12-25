import {
  CONVERSATION_PATH,
  accessModeInputSchema,
  compactConversationResponseSchema,
  runSettingsSchema,
  sessionSummarySchema,
} from '@workspace/protocol/host';
import type { HostRequest } from '../../../transport/host-http.js';
import type { ConnectedWorkspaceClient } from '../../workspaces/contract.js';
import type { ConversationClient, ConversationSnapshot, Session } from '../contract.js';
import {
  prepareDraftAttachments,
  revokeDraftAttachment,
  revokeSessionAttachments,
} from './attachments.js';
import {
  type DraftBindings,
  type UpdateSession,
  type createCatalogSync,
  emptySavedSession,
} from './catalog-sync.js';

export function createSessionLifecycleActions({
  request,
  workspaces,
  draftBindings,
  getSnapshot,
  publish,
  update,
  catalogSync,
  onDeleted,
}: {
  request: HostRequest;
  workspaces: ConnectedWorkspaceClient;
  draftBindings: DraftBindings;
  getSnapshot: () => ConversationSnapshot;
  publish: (snapshot: ConversationSnapshot) => void;
  update: UpdateSession;
  catalogSync: ReturnType<typeof createCatalogSync>;
  onDeleted?: (id: string) => void;
}): Pick<
  ConversationClient,
  'updateSession' | 'deleteSession' | 'refreshCatalog' | 'pruneWorkspaceSessions'
> {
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
    async deleteSession(id) {
      try {
        await request(`${CONVERSATION_PATH}/${encodeURIComponent(id)}`, undefined, 'DELETE');
      } catch (error) {
        catalogSync.markMutated();
        await catalogSync.refreshCatalog().catch(() => undefined);
        throw error;
      }
      catalogSync.markMutated();
      onDeleted?.(id);
      const current = getSnapshot();
      const removed = current.sessions.find((item) => item.id === id);
      if (removed) {
        revokeSessionAttachments(removed);
      }
      publish({
        ...current,
        sessions: current.sessions.filter((item) => item.id !== id),
      });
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

export function createSessionSettingsActions({
  request,
  draftBindings,
  getSnapshot,
  publish,
  update,
  catalogSync,
  invalidateModelUsage,
}: {
  request: HostRequest;
  draftBindings: DraftBindings;
  getSnapshot: () => ConversationSnapshot;
  publish: (snapshot: ConversationSnapshot) => void;
  update: UpdateSession;
  catalogSync: ReturnType<typeof createCatalogSync>;
  invalidateModelUsage: (id: string) => void;
}): Pick<ConversationClient, 'setRunSettings' | 'setAccessMode' | 'setDefaultAccessMode'> & {
  clearSession: (id: string) => void;
} {
  const pendingRunSettings = new Map<string, number>();
  const pendingAccessMode = new Map<string, number>();

  async function runSettingMutation<T>(
    pending: Map<string, number>,
    field: 'savingRunSettings' | 'savingAccessMode',
    id: string,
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

  return {
    clearSession(id) {
      pendingRunSettings.delete(id);
      pendingAccessMode.delete(id);
    },
    async setRunSettings(id, settings) {
      const session = getSnapshot().sessions.find((item) => item.id === id);
      if (!session || session.savingDraft) {
        return;
      }
      const runSettings = session.isDraft
        ? settings
        : await runSettingMutation(pendingRunSettings, 'savingRunSettings', id, () =>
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
        : await runSettingMutation(pendingAccessMode, 'savingAccessMode', id, () =>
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
  };
}

export function createSessionControlActions({
  request,
  getSnapshot,
  publish,
  update,
  catalogSync,
  invalidateModelUsage,
  refreshActive,
}: {
  request: HostRequest;
  getSnapshot: () => ConversationSnapshot;
  publish: (snapshot: ConversationSnapshot) => void;
  update: UpdateSession;
  catalogSync: ReturnType<typeof createCatalogSync>;
  invalidateModelUsage: (id: string) => void;
  refreshActive: (id: string) => void;
}): Pick<ConversationClient, 'compactSession' | 'branchSession'> & {
  clearSession: (id: string) => void;
} {
  const pendingCompactions = new Set<string>();
  const pendingBranches = new Set<string>();

  return {
    clearSession(id) {
      pendingCompactions.delete(id);
      pendingBranches.delete(id);
    },
    async compactSession(id, instructions) {
      if (pendingCompactions.has(id)) {
        throw new Error('Context compaction is already in progress.');
      }
      const session = getSnapshot().sessions.find((item) => item.id === id);
      if (!session || session.isDraft) {
        throw new Error('Send a message before compacting context.');
      }
      if (session.archivedAt) {
        throw new Error('Restore this conversation before compacting context.');
      }
      if (session.activeSubmissionId) {
        throw new Error('Wait for the current response to finish before compacting.');
      }

      pendingCompactions.add(id);
      update(id, (item) => (item.compacting ? item : { ...item, compacting: true }));
      try {
        const trimmed = instructions?.trim();
        const result = compactConversationResponseSchema.parse(
          await request(
            `${CONVERSATION_PATH}/${encodeURIComponent(id)}/compact`,
            trimmed ? { instructions: trimmed } : {},
            'POST',
          ),
        );
        if (result.compacted) {
          invalidateModelUsage(id);
          refreshActive(id);
        }
        return result;
      } finally {
        pendingCompactions.delete(id);
        update(id, (item) => (item.compacting ? { ...item, compacting: false } : item));
      }
    },
    async branchSession(id, options = {}) {
      if (pendingBranches.has(id)) {
        throw new Error('Branching is already in progress.');
      }
      const session = getSnapshot().sessions.find((item) => item.id === id);
      if (!session || session.isDraft) {
        throw new Error('Only saved conversations can be branched.');
      }

      pendingBranches.add(id);
      update(id, (item) => (item.branching ? item : { ...item, branching: true }));
      try {
        const branched = sessionSummarySchema.parse(
          await request(`${CONVERSATION_PATH}/${encodeURIComponent(id)}/branch`, options, 'POST'),
        );
        catalogSync.markMutated();
        const current = getSnapshot();
        if (!current.sessions.some((item) => item.id === branched.id)) {
          publish({
            ...current,
            sessions: [...current.sessions, emptySavedSession(branched)],
          });
        }
        return branched;
      } finally {
        pendingBranches.delete(id);
        update(id, (item) => (item.branching ? { ...item, branching: false } : item));
      }
    },
  };
}

export function createDraftAttachmentActions(
  signal: AbortSignal,
  getSnapshot: () => ConversationSnapshot,
  update: UpdateSession,
  onRemoveAttachment: (sessionId: string, attachmentId: string) => void,
  onMutateDraftAttachments?: (session: Session) => void,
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
        onMutateDraftAttachments?.(session);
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
      if (session && removed) {
        onMutateDraftAttachments?.(session);
      }
    },
  };
}
