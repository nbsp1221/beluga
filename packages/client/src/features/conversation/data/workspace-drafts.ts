import type { DraftAttachment, Session } from '../contract.js';
import type { DraftPersistence, DraftReader } from './draft-store.js';

export function createWorkspaceDraftStore(drafts: DraftPersistence) {
  const revisions = new Map<string, number>();
  const sessionRevisions = new Map<string, { workspaceId: string | null; revision: number }>();

  const keyFor = (workspaceId: string | null) => workspaceId ?? '__none__';
  const currentRevision = (workspaceId: string | null) => revisions.get(keyFor(workspaceId)) ?? 0;

  const bumpRevision = (workspaceId: string | null) => {
    const next = currentRevision(workspaceId) + 1;
    revisions.set(keyFor(workspaceId), next);
    return next;
  };

  const hydrateFromStorage = (
    sessionId: string,
    workspaceId: string | null,
    reader: Pick<DraftReader, 'readWorkspaceDraft'>,
    skipHydrate: boolean,
  ): string => {
    if (skipHydrate) {
      sessionRevisions.delete(sessionId);
      return '';
    }
    const text = reader.readWorkspaceDraft(workspaceId);
    // Reading/opening a draft records the observed revision without incrementing it.
    if (text) {
      sessionRevisions.set(sessionId, { workspaceId, revision: currentRevision(workspaceId) });
    } else {
      sessionRevisions.delete(sessionId);
    }
    return text;
  };

  return {
    hydrateNewDraft: hydrateFromStorage,
    releaseSession(sessionId: string) {
      sessionRevisions.delete(sessionId);
    },
    commit: (id: string, _workspaceId: string | null, draftText: string) => {
      if (draftText) {
        drafts.setSessionDraft(id, draftText);
      }
      const observed = sessionRevisions.get(id);
      sessionRevisions.delete(id);
      if (observed && observed.revision === currentRevision(observed.workspaceId)) {
        bumpRevision(observed.workspaceId);
        drafts.clearWorkspaceDraft(observed.workspaceId);
      }
    },
    switchWorkspace(
      id: string,
      toWorkspaceId: string | null,
      currentDraft: string,
      currentAttachments: readonly DraftAttachment[],
      skipHydrate: boolean,
    ): string {
      // Keep non-empty live text and attachments with the session without touching workspace storage.
      if (currentDraft || currentAttachments.length > 0) {
        return currentDraft;
      }
      return hydrateFromStorage(id, toWorkspaceId, drafts, skipHydrate);
    },
    writeDraft(target: Session, draft: string) {
      if (!target.isDraft) {
        drafts.setSessionDraft(target.id, draft);
        return;
      }
      const revision = bumpRevision(target.workspaceId);
      if (draft) {
        sessionRevisions.set(target.id, { workspaceId: target.workspaceId, revision });
      } else {
        sessionRevisions.delete(target.id);
      }
      drafts.setWorkspaceDraft(target.workspaceId, draft);
    },
  };
}
