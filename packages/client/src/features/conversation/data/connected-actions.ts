import { CONVERSATION_PATH, sessionSummarySchema } from '@workspace/protocol/host';
import type { HostRequest } from '../../../transport/host-http.js';
import type { ConnectedWorkspaceClient } from '../../workspaces/contract.js';
import type { ConversationClient, ConversationSnapshot } from '../contract.js';
import type { DraftBindings, UpdateSession, createCatalogSync } from './catalog-sync.js';
import {
  prepareDraftAttachments,
  revokeDraftAttachment,
  revokeSessionAttachments,
} from './attachments.js';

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

export function createDraftAttachmentActions(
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
