import type { SessionSummary } from '@workspace/protocol/host';
import { v4 as uuid } from 'uuid';
import type { WorkspaceClient } from '../../workspaces/contract.js';
import type {
  ConversationClient,
  ConversationSnapshot,
  MessageAttachment,
  Session,
} from '../contract.js';
import { createStore } from '../../../state/store.js';
import {
  prepareDraftAttachments,
  revokeDraftAttachment,
  revokeSessionAttachments,
} from './attachments.js';

export function createDemoConversation(
  workspaces: WorkspaceClient,
  initialSessions: readonly Session[] = [
    {
      id: 'welcome',
      workspaceId: 'example',
      title: null,
      isDraft: true,
      messages: [],
      draft: '',
    },
    {
      id: 'sample',
      workspaceId: 'example',
      title: 'Explore the project',
      draft: '',
      messages: [
        {
          id: 'sample-user',
          role: 'user',
          submissionId: 'sample-turn-1',
          text: 'Explain how this project is organized.',
        },
        {
          id: 'sample-assistant',
          role: 'assistant',
          submissionId: 'sample-turn-1',
          parts: [
            {
              type: 'text',
              id: 'reply',
              text: 'The web app assembles client plugins. Workbench owns the frame and navigation; Conversation owns sessions and the composer. The Host has its own plugin graph.',
              streaming: false,
            },
          ],
        },
      ],
    },
  ],
): ConversationClient {
  let nextOrder = initialSessions.length + 1;
  const seeded = initialSessions.map((session, index) => ({
    ...session,
    createdOrder: session.createdOrder ?? initialSessions.length - index,
  }));
  const { getSnapshot, publish, subscribe } = createStore<ConversationSnapshot>({
    sessions: seeded,
  });

  const update = (id: string, change: (session: Session) => Session) => {
    const snapshot = getSnapshot();
    if (!snapshot.sessions.some((session) => session.id === id)) {
      throw new Error('Session not found');
    }
    publish({
      ...snapshot,
      sessions: snapshot.sessions.map((session) => (session.id === id ? change(session) : session)),
    });
  };

  return {
    mode: 'demo',
    getSnapshot,
    subscribe,
    createSession(workspaceId) {
      if (!workspaceId || !workspaces.getSnapshot().some(({ id }) => id === workspaceId)) {
        throw new Error('Workspace not found');
      }
      const id = uuid();
      const snapshot = getSnapshot();
      publish({
        ...snapshot,
        sessions: [
          {
            id,
            workspaceId,
            title: null,
            isDraft: true,
            createdOrder: nextOrder++,
            messages: [],
            draft: '',
          },
          ...snapshot.sessions,
        ],
      });
      return id;
    },
    setDraft(id, draft) {
      update(id, (session) => ({ ...session, draft }));
    },
    setDraftConfiguration(id, workspaceId) {
      if (workspaceId && !workspaces.getSnapshot().some((item) => item.id === workspaceId)) {
        return;
      }
      update(id, (session) => (session.isDraft ? { ...session, workspaceId } : session));
    },
    updateSession(id, patch) {
      const now = new Date().toISOString();
      const target = getSnapshot().sessions.find((session) => session.id === id);
      if (patch.archived === false && target?.workspaceId) {
        workspaces.restoreWorkspace?.(target.workspaceId);
      }
      update(id, (session) => ({
        ...session,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.pinned !== undefined ? { pinnedAt: patch.pinned ? now : null } : {}),
        ...(patch.archived !== undefined
          ? {
              archivedAt: patch.archived ? now : null,
              ...(patch.archived ? { pinnedAt: null } : {}),
            }
          : {}),
      }));
      return Promise.resolve();
    },
    deleteSession(id) {
      const snapshot = getSnapshot();
      const removed = snapshot.sessions.find((session) => session.id === id);
      if (removed) {
        revokeSessionAttachments(removed);
      }
      publish({
        ...snapshot,
        sessions: snapshot.sessions.filter((session) => session.id !== id),
      });
      return Promise.resolve();
    },
    branchSession(id, options = {}) {
      const snapshot = getSnapshot();
      const source = snapshot.sessions.find((session) => session.id === id);
      if (!source || source.isDraft) {
        return Promise.reject(new Error('Only saved conversations can be branched.'));
      }
      let messages = source.messages;
      if (options.upToSubmissionId) {
        const lastIndex = messages.findLastIndex(
          (item) => item.role !== 'context' && item.submissionId === options.upToSubmissionId,
        );
        if (lastIndex < 0) {
          return Promise.reject(new Error('Target message was not found in this conversation.'));
        }
        messages = messages.slice(0, lastIndex + 1);
      } else if (options.beforeSubmissionId) {
        const firstIndex = messages.findIndex(
          (item) => item.role !== 'context' && item.submissionId === options.beforeSubmissionId,
        );
        if (firstIndex < 0) {
          return Promise.reject(new Error('Target message was not found in this conversation.'));
        }
        messages = messages.slice(0, firstIndex);
      }
      const branchedId = uuid();
      const title = source.title ? `${source.title} (branch)` : 'New session (branch)';
      const createdOrder = nextOrder++;
      const branched: Session = {
        ...source,
        id: branchedId,
        title,
        isDraft: false,
        pinnedAt: null,
        archivedAt: null,
        createdOrder,
        messages,
        draft: '',
        draftAttachments: [],
      };
      publish({
        ...snapshot,
        sessions: [...snapshot.sessions, branched],
      });
      const summary: SessionSummary = {
        id: branchedId,
        workspaceId: branched.workspaceId ?? 'example',
        title,
        agentPresetId: branched.agentPresetId ?? 'coding',
        agentPresetName: branched.agentPresetName ?? 'Coding',
        agentPresetVersion: branched.agentPresetVersion ?? 1,
        agentPresetCapabilities: [...(branched.agentPresetCapabilities ?? [])],
        runSettings: branched.runSettings ?? { model: 'demo', effort: 'default' },
        accessMode: branched.accessMode ?? 'read-only',
        createdOrder,
        pinnedAt: null,
        archivedAt: null,
      };
      return Promise.resolve(summary);
    },
    loadSessionMessages(id) {
      return Promise.resolve(
        getSnapshot().sessions.find((session) => session.id === id)?.messages ?? [],
      );
    },
    pruneWorkspaceSessions(workspaceId) {
      const now = new Date().toISOString();
      const snapshot = getSnapshot();
      publish({
        ...snapshot,
        sessions: snapshot.sessions.map((session) => {
          if (session.workspaceId !== workspaceId) {
            return session;
          }
          if (session.isDraft) {
            return { ...session, workspaceId: null };
          }
          return { ...session, archivedAt: session.archivedAt ?? now, pinnedAt: null };
        }),
      });
    },
    addDraftAttachments(id, files) {
      const session = getSnapshot().sessions.find((item) => item.id === id);
      if (!session) {
        return undefined;
      }
      const existing = session.draftAttachments ?? [];
      const { accepted, error } = prepareDraftAttachments(existing, files, session.draft);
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
      update(id, (item) => ({
        ...item,
        draftAttachments: (item.draftAttachments ?? []).filter((att) => att.id !== attachmentId),
      }));
    },
    listWorkspaceFiles(_workspaceId, query) {
      const sampleFiles = [
        { path: 'README.md', kind: 'file' as const },
        { path: 'package.json', kind: 'file' as const },
        { path: 'src', kind: 'directory' as const },
        { path: 'src/app.tsx', kind: 'file' as const },
        { path: 'src/components', kind: 'directory' as const },
        { path: 'src/components/composer.tsx', kind: 'file' as const },
      ];
      const term = query.trim().toLowerCase();
      const items = term
        ? sampleFiles.filter((item) => item.path.toLowerCase().includes(term))
        : sampleFiles;
      return Promise.resolve({ items, truncated: false });
    },
    send(id, options) {
      update(id, (session) => {
        const directText = options.text !== undefined;
        const text = (options.text ?? session.draft).trim();
        const draftAttachments = directText ? [] : (session.draftAttachments ?? []);
        if (!text && !draftAttachments.length) {
          return session;
        }
        const attachments: MessageAttachment[] = draftAttachments.map((item) => ({
          id: item.id,
          mediaType: item.mimeType,
          filename: item.name,
          size: item.size,
          url: item.previewUrl,
        }));
        const firstTitle =
          text.slice(0, 60) || attachments[0]?.filename?.slice(0, 60) || 'Attached file';
        const sentAt = Date.now();
        const submissionId = uuid();
        return {
          ...session,
          title: session.messages.length ? session.title : firstTitle,
          isDraft: false,
          draft: directText ? session.draft : '',
          draftAttachments: directText ? session.draftAttachments : [],
          messages: [
            ...session.messages,
            {
              id: uuid(),
              role: 'user',
              submissionId,
              text,
              ...(attachments.length ? { attachments } : {}),
              sentAt,
            },
            {
              id: uuid(),
              role: 'assistant',
              submissionId,
              parts: [{ type: 'text', id: 'reply', text: 'Message received.', streaming: false }],
              completedAt: sentAt,
            },
          ],
        };
      });
      options.onAccepted?.();
      return Promise.resolve();
    },
  };
}
