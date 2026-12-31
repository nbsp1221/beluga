import '@workspace/runtime';
import type {
  AccessMode,
  AgentPresetId,
  BranchConversationInput,
  CompactConversationResponse,
  ConversationActivity,
  ConversationUsage,
  RunSettings,
  SessionSummary,
  SkillContext,
  SkillListing,
  UpdateSessionInput,
  WorkspaceFileListing,
  WorkspaceInstructionChanges,
} from '@workspace/protocol/host';
import type { ComponentType } from 'react';
import type { ReadStore } from '../../state/store.js';

type ContextMessage = {
  id: string;
  text: string;
  changes: WorkspaceInstructionChanges;
  skill?: SkillContext;
};

export type AssistantMessagePart =
  | (ContextMessage & { type: 'context' })
  | { type: 'text'; id: string; text: string; streaming: boolean }
  | { type: 'reasoning'; id: string; text: string; streaming: boolean }
  | {
      type: 'tool';
      id: string;
      name: string;
      input: unknown;
      status: 'running' | 'completed' | 'failed' | 'incomplete';
      output?: unknown;
      error?: string;
      skillInstructions?: string;
    };

export type TurnActivity =
  | { state: 'running'; startedAt?: number }
  | { state: 'completed' | 'failed' | 'aborted'; durationMs?: number; error?: string };

export interface DraftAttachment {
  readonly id: string;
  readonly kind: 'image' | 'document';
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
  readonly file?: File;
  readonly previewUrl?: string;
}

export interface MessageAttachment {
  readonly id?: string;
  readonly mediaType: string;
  readonly filename?: string;
  readonly size?: number;
  readonly url?: string;
}

export type Message =
  | {
      id: string;
      role: 'user';
      submissionId?: string;
      joined?: boolean;
      text: string;
      attachments?: readonly MessageAttachment[];
      sentAt?: number;
    }
  | (ContextMessage & { role: 'context' })
  | {
      id: string;
      role: 'assistant';
      submissionId?: string;
      parts: readonly AssistantMessagePart[];
      activity?: TurnActivity;
      completedAt?: number;
    };

export interface QueuedMessage {
  readonly submissionId: string;
  readonly text: string;
  readonly attachmentCount: number;
}

export interface Session {
  id: string;
  workspaceId: string | null;
  title: string | null;
  agentPresetId?: AgentPresetId;
  agentPresetName?: string;
  agentPresetVersion?: number;
  agentPresetCapabilities?: readonly string[];
  isDraft?: boolean;
  savingDraft?: boolean;
  submittingDraft?: boolean;
  savingRunSettings?: boolean;
  savingAccessMode?: boolean;
  compacting?: boolean;
  branching?: boolean;
  retrying?: boolean;
  runSettings?: RunSettings;
  accessMode?: AccessMode;
  boundAccessMode?: AccessMode;
  createdOrder?: number;
  pinnedAt?: string | null;
  archivedAt?: string | null;
  activeSubmissionId?: string;
  completedSubmissionId?: string;
  queuedMessages?: readonly QueuedMessage[];
  usage?: ConversationUsage;
  messages: readonly Message[];
  draft: string;
  draftAttachments?: readonly DraftAttachment[];
}

export const sessionTitle = ({ title }: Session) => title ?? 'New session';

export function formatAttachmentSize(bytes?: number): string | undefined {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return undefined;
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface ConversationSnapshot {
  sessions: readonly Session[];
  defaultAccessMode?: AccessMode;
}

export interface SendOptions {
  mode: string;
  attachments: readonly string[];
  text?: string;
  onAccepted?: () => void;
}

// Client projection contract. A future transport can publish Host snapshots here.
export interface ConversationClient {
  readonly mode: 'demo' | 'connected';
  readonly initialSessionId?: string;
  readonly activity?: ReadStore<ConversationActivity> & {
    hasSnapshot(this: void): boolean;
    observe(this: void): () => void;
    reconnect?(this: void): void;
    acknowledge(this: void, sessionId: string, submissionId: string): Promise<void>;
    markUnread?(this: void, sessionId: string): Promise<void>;
    localMarkCount?(this: void, sessionId: string): number;
  };
  getSnapshot(this: void): ConversationSnapshot;
  subscribe(this: void, listener: () => void): () => void;
  createSession(this: void, workspaceId: string | null): string | Promise<string>;
  setDraftConfiguration?(
    this: void,
    id: string,
    workspaceId: string | null,
    presetId?: string,
  ): void;
  setRunSettings?(this: void, id: string, settings: RunSettings): Promise<void>;
  setAccessMode?(this: void, id: string, mode: AccessMode): Promise<void>;
  setDefaultAccessMode?(this: void, mode: AccessMode): Promise<void>;
  updateSession?(this: void, id: string, patch: UpdateSessionInput): Promise<void>;
  deleteSession?(this: void, id: string): Promise<void>;
  compactSession?(
    this: void,
    id: string,
    instructions?: string,
  ): Promise<CompactConversationResponse>;
  branchSession?(
    this: void,
    id: string,
    options?: BranchConversationInput,
  ): Promise<SessionSummary>;
  loadSessionMessages?(this: void, id: string): Promise<readonly Message[]>;
  sessionUrl?(this: void, id: string): string;
  refreshCatalog?(this: void): Promise<void>;
  pruneWorkspaceSessions?(this: void, workspaceId: string): void;
  observeSession?(this: void, id: string): () => void;
  observeUsage?(this: void, id: string): () => void;
  setDraft(this: void, sessionId: string, text: string): void;
  addDraftAttachments?(this: void, sessionId: string, files: readonly File[]): string | undefined;
  removeDraftAttachment?(this: void, sessionId: string, attachmentId: string): void;
  listSkills?(
    this: void,
    session: Pick<
      Session,
      'id' | 'workspaceId' | 'agentPresetId' | 'agentPresetVersion' | 'isDraft'
    >,
    signal: AbortSignal,
  ): Promise<SkillListing>;
  listWorkspaceFiles?(
    this: void,
    workspaceId: string,
    query: string,
    signal: AbortSignal,
  ): Promise<WorkspaceFileListing>;
  send(this: void, sessionId: string, options: SendOptions): Promise<void>;
  stop?(this: void, sessionId: string, submissionId: string): Promise<void>;
}

export interface ConversationView {
  id: string;
  label: string;
  component: ComponentType<{ session: Session; active?: boolean }>;
  prepare?: (session: Session) => void;
  composer: boolean | 'floating';
}

export interface ConversationViews extends ReadStore<readonly ConversationView[]> {
  register(view: ConversationView): () => void;
}

export function resolveFallbackConversationSession(
  sessions: readonly Session[],
  initialSessionId?: string,
): Session | undefined {
  const initialId = initialSessionId ?? 'welcome';
  return (
    sessions.find((item) => item.id === initialId && !item.archivedAt) ??
    sessions.find((item) => !item.archivedAt && item.isDraft) ??
    sessions.find((item) => !item.archivedAt)
  );
}

export function resolveActiveConversationSession(
  sessions: readonly Session[],
  routeId: string | undefined,
  initialSessionId?: string,
): Session | undefined {
  if (routeId) {
    return sessions.find((item) => item.id === routeId);
  }
  return resolveFallbackConversationSession(sessions, initialSessionId);
}

declare module '@workspace/runtime' {
  interface Services {
    conversation: ConversationClient;
    conversationViews: ConversationViews;
  }
}
