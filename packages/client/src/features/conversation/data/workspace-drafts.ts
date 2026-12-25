import type { DraftAttachment, Session } from '../contract.js';
import type { DraftPersistence, DraftReader } from './draft-store.js';
import { revokeDraftAttachment } from './attachments.js';

interface WorkspaceDraftEntry {
  text: string;
  stashedAttachments: readonly DraftAttachment[];
  revision: number;
}

export function createWorkspaceDraftStore(drafts: DraftPersistence, signal: AbortSignal) {
  const entries = new Map<string, WorkspaceDraftEntry>();
  const sessionRevisions = new Map<string, { workspaceId: string | null; revision: number }>();

  const keyFor = (workspaceId: string | null) => workspaceId ?? '__none__';

  const clearEntry = (workspaceId: string | null, entry: WorkspaceDraftEntry) => {
    for (const attachment of entry.stashedAttachments) {
      revokeDraftAttachment(attachment);
    }
    entry.text = '';
    entry.stashedAttachments = [];
    entry.revision += 1;
    drafts.clearWorkspaceDraft(workspaceId);
  };

  const ensureEntry = (
    workspaceId: string | null,
    reader: Pick<DraftReader, 'readWorkspaceDraft'>,
  ): WorkspaceDraftEntry => {
    const key = keyFor(workspaceId);
    const existing = entries.get(key);
    if (existing) {
      return existing;
    }
    const text = reader.readWorkspaceDraft(workspaceId);
    const created: WorkspaceDraftEntry = {
      text,
      stashedAttachments: [],
      revision: text ? 1 : 0,
    };
    entries.set(key, created);
    return created;
  };

  signal.addEventListener(
    'abort',
    () => {
      for (const entry of entries.values()) {
        for (const attachment of entry.stashedAttachments) {
          revokeDraftAttachment(attachment);
        }
      }
      entries.clear();
      sessionRevisions.clear();
    },
    { once: true },
  );

  return {
    hydrateNewDraft(
      sessionId: string,
      workspaceId: string | null,
      reader: Pick<DraftReader, 'readWorkspaceDraft'>,
      skipHydrate: boolean,
    ): { draft: string; draftAttachments: readonly DraftAttachment[] } {
      if (skipHydrate) {
        sessionRevisions.delete(sessionId);
        return { draft: '', draftAttachments: [] };
      }
      const entry = ensureEntry(workspaceId, reader);
      // Opening/reading another draft records the observed revision without incrementing it.
      if (entry.text || entry.stashedAttachments.length > 0) {
        sessionRevisions.set(sessionId, { workspaceId, revision: entry.revision });
      } else {
        sessionRevisions.delete(sessionId);
      }
      // Move stashed attachments so each DraftAttachment preview URL has at most one live owner.
      const attachments = entry.stashedAttachments;
      if (attachments.length > 0) {
        entry.stashedAttachments = [];
      }
      return { draft: entry.text, draftAttachments: attachments };
    },
    releaseSession(sessionId: string) {
      sessionRevisions.delete(sessionId);
    },
    commit: (id: string, workspaceId: string | null, draftText: string) => {
      if (draftText) {
        drafts.setSessionDraft(id, draftText);
      }
      const observed = sessionRevisions.get(id);
      sessionRevisions.delete(id);
      if (!observed || observed.workspaceId !== workspaceId) {
        return;
      }
      const entry = entries.get(keyFor(workspaceId));
      if (entry && entry.revision === observed.revision) {
        clearEntry(workspaceId, entry);
      }
    },
    switchWorkspace(
      id: string,
      fromWorkspaceId: string | null,
      toWorkspaceId: string | null,
      currentDraft: string,
      currentAttachments: readonly DraftAttachment[],
    ): { draft: string; draftAttachments: readonly DraftAttachment[] } {
      const hasCurrent = Boolean(currentDraft) || currentAttachments.length > 0;
      if (fromWorkspaceId === null && toWorkspaceId !== null && hasCurrent) {
        const detachedEntry = entries.get(keyFor(null));
        const observed = sessionRevisions.get(id);
        if (
          detachedEntry &&
          observed?.workspaceId === null &&
          observed.revision === detachedEntry.revision
        ) {
          clearEntry(null, detachedEntry);
        }
        const targetEntry = ensureEntry(toWorkspaceId, drafts);
        const targetHasDraft =
          Boolean(targetEntry.text) || targetEntry.stashedAttachments.length > 0;
        if (!targetHasDraft) {
          targetEntry.text = currentDraft;
          targetEntry.revision += 1;
          sessionRevisions.set(id, { workspaceId: toWorkspaceId, revision: targetEntry.revision });
          if (currentDraft) {
            drafts.setWorkspaceDraft(toWorkspaceId, currentDraft);
          }
        } else {
          // Preserve the untouched destination workspace draft and do not clear it when this detached draft commits.
          sessionRevisions.delete(id);
        }
        return { draft: currentDraft, draftAttachments: currentAttachments };
      }

      const fromEntry = ensureEntry(fromWorkspaceId, drafts);
      fromEntry.text = currentDraft;
      if (fromEntry.stashedAttachments.length > 0) {
        for (const attachment of fromEntry.stashedAttachments) {
          if (!currentAttachments.includes(attachment)) {
            revokeDraftAttachment(attachment);
          }
        }
      }
      fromEntry.stashedAttachments = currentAttachments;

      const toEntry = ensureEntry(toWorkspaceId, drafts);
      const nextAttachments = toEntry.stashedAttachments;
      if (nextAttachments.length > 0) {
        toEntry.stashedAttachments = [];
      }
      if (toEntry.text || nextAttachments.length > 0) {
        sessionRevisions.set(id, { workspaceId: toWorkspaceId, revision: toEntry.revision });
      } else {
        sessionRevisions.delete(id);
      }
      return { draft: toEntry.text, draftAttachments: nextAttachments };
    },
    writeDraft(target: Session, draft: string) {
      if (!target.isDraft) {
        drafts.setSessionDraft(target.id, draft);
        return;
      }
      const entry = ensureEntry(target.workspaceId, drafts);
      entry.text = draft;
      entry.revision += 1;
      sessionRevisions.set(target.id, {
        workspaceId: target.workspaceId,
        revision: entry.revision,
      });
      drafts.setWorkspaceDraft(target.workspaceId, draft);
    },
    touchAttachments(target: Session) {
      if (!target.isDraft) {
        return;
      }
      const entry = ensureEntry(target.workspaceId, drafts);
      entry.revision += 1;
      sessionRevisions.set(target.id, {
        workspaceId: target.workspaceId,
        revision: entry.revision,
      });
    },
  };
}
