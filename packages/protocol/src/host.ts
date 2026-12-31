import { z } from 'zod';
import { MCP_SERVERS_PATH } from './mcp.js';

export const HOST_STATUS_PATH = '/api/status';
export const workspaceInstructionsRootError = {
  type: 'workspace_instructions_root_unavailable',
  message: 'Beluga could not determine the project root for workspace instructions.',
};
export const skillLoadFailureType = 'skill_load_failed';

export function isSkillLoadFailure(error: unknown) {
  return Boolean(
    error && typeof error === 'object' && 'type' in error && error.type === skillLoadFailureType,
  );
}

export function conversationFailureMessage(error: unknown) {
  if (!error || typeof error !== 'object' || !('type' in error)) {
    return;
  }
  if (error.type === workspaceInstructionsRootError.type) {
    return workspaceInstructionsRootError.message;
  }
  if (isSkillLoadFailure(error) && 'message' in error && typeof error.message === 'string') {
    return error.message;
  }
}

export const CONVERSATION_PATH = '/api/conversations';
export const CONVERSATION_ACTIVITY_PATH = `${CONVERSATION_PATH}/activity`;
export const ATTACHMENT_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const;
export const ATTACHMENT_DOCUMENT_MIME_TYPES = ['application/pdf'] as const;
export const ATTACHMENT_MIME_TYPES = [
  ...ATTACHMENT_IMAGE_MIME_TYPES,
  ...ATTACHMENT_DOCUMENT_MIME_TYPES,
] as const;
export const ATTACHMENT_ACCEPT = ATTACHMENT_MIME_TYPES.join(',');
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
export const ATTACHMENT_MAX_COUNT = 5;
export const MESSAGE_REQUEST_MAX_BYTES = 32 * 1024 * 1024;

export type AttachmentImageMimeType = (typeof ATTACHMENT_IMAGE_MIME_TYPES)[number];
export type AttachmentDocumentMimeType = (typeof ATTACHMENT_DOCUMENT_MIME_TYPES)[number];
export type AttachmentMimeType = (typeof ATTACHMENT_MIME_TYPES)[number];

export const attachmentSummarySchema = z.object({
  filename: z.string().max(255).optional(),
  mimeType: z.string().min(1).max(128),
  size: z.number().int().nonnegative().optional(),
});

export type AttachmentSummary = z.infer<typeof attachmentSummarySchema>;

export const AGENT_PRESETS_PATH = '/api/agent-presets';
export const PROVIDERS_PATH = '/api/providers';
export const AUTH_PATH = '/api/auth';
export const DESKTOP_CONNECTIONS_PATH = '/api/desktop/connections';
export const DESKTOP_NOTIFICATION_MODE_PATH = '/api/desktop/notification-mode';
export const DESKTOP_PREFERENCES_PATH = '/api/desktop/preferences';
export const DESKTOP_DRAFTS_PATH = '/api/desktop/drafts';
export const desktopNotificationModeSchema = z.enum(['unfocused', 'always', 'off']);

export type DesktopNotificationMode = z.infer<typeof desktopNotificationModeSchema>;

export const DESKTOP_NOTIFY_PATH = '/api/desktop/notify';
export const DESKTOP_EVENTS_PATH = '/api/desktop/events';
export const DESKTOP_SSH_HOSTS_PATH = `${DESKTOP_CONNECTIONS_PATH}/ssh-hosts`;
export const DESKTOP_SSH_BOOTSTRAP_PATH = `${DESKTOP_CONNECTIONS_PATH}/ssh/bootstrap`;
export const DEFAULT_REMOTE_PORT = 8917;
export const WORKSPACES_PATH = '/api/workspaces';
export const WORKSPACE_FOLDERS_PATH = `${WORKSPACES_PATH}/folders`;
export const AGENT_SKILLS_PATH = '/api/agent-skills';
export const agentSkillsCapabilityId = 'agent-skills';
export const skillInvocationSignal = 'skill-invocation';
export const skillNameSchema = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const skillSummarySchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  name: skillNameSchema,
  description: z.string(),
  userOnly: z.boolean(),
});

export type SkillSummary = z.infer<typeof skillSummarySchema>;

export const skillListingSchema = z.object({
  items: z.array(skillSummarySchema),
  incomplete: z.boolean(),
});

export type SkillListing = z.infer<typeof skillListingSchema>;

export const skillInvocationAttributesSchema = z.object({
  id: z.string(),
  name: skillNameSchema,
  scope: z.enum(['project', 'global']),
  toolCallId: z.string().optional(),
  restored: z.literal('true').optional(),
});
export const skillContextSchema = skillInvocationAttributesSchema.pick({ name: true, scope: true });

export type SkillContext = z.infer<typeof skillContextSchema>;

export function explicitSkillNames(text: string) {
  const names = new Set<string>();
  for (const match of text.matchAll(/(?:^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g)) {
    if (skillNameSchema.safeParse(match[1]).success) {
      names.add(match[1]);
    }
  }
  return names;
}

// The explicitly supported product routes are shared by Host registration and Desktop forwarding.
export const productRoutes = {
  listSkills: { method: 'GET', path: AGENT_SKILLS_PATH },
  listConversations: { method: 'GET', path: CONVERSATION_PATH },
  conversationActivity: { method: 'GET', path: CONVERSATION_ACTIVITY_PATH },
  acknowledgeConversation: { method: 'PUT', path: `${CONVERSATION_PATH}/:id/read` },
  markConversationUnread: { method: 'PUT', path: `${CONVERSATION_PATH}/:id/unread` },
  createConversation: { method: 'POST', path: CONVERSATION_PATH },
  readConversation: { method: 'GET', path: `${CONVERSATION_PATH}/:id` },
  updateConversation: { method: 'PATCH', path: `${CONVERSATION_PATH}/:id` },
  deleteConversation: { method: 'DELETE', path: `${CONVERSATION_PATH}/:id` },
  readAttachment: {
    method: 'GET',
    path: `${CONVERSATION_PATH}/:id/attachments/:attachmentId`,
  },
  sendMessage: { method: 'POST', path: `${CONVERSATION_PATH}/:id` },
  abortConversation: { method: 'POST', path: `${CONVERSATION_PATH}/:id/abort` },
  compactConversation: { method: 'POST', path: `${CONVERSATION_PATH}/:id/compact` },
  branchConversation: { method: 'POST', path: `${CONVERSATION_PATH}/:id/branch` },
  setRunSettings: { method: 'PUT', path: `${CONVERSATION_PATH}/:id/run-settings` },
  setAccessMode: { method: 'PUT', path: `${CONVERSATION_PATH}/:id/access-mode` },
  setDefaultAccessMode: { method: 'PUT', path: `${CONVERSATION_PATH}/default-access-mode` },
  usage: { method: 'GET', path: `${CONVERSATION_PATH}/:id/usage` },
  trajectory: { method: 'GET', path: `${CONVERSATION_PATH}/:id/trajectory` },
  modelInput: { method: 'GET', path: `${CONVERSATION_PATH}/:id/trajectory/:submissionId/:modelId` },
  listPresets: { method: 'GET', path: AGENT_PRESETS_PATH },
  createPreset: { method: 'POST', path: AGENT_PRESETS_PATH },
  setDefaultPreset: { method: 'PUT', path: `${AGENT_PRESETS_PATH}/default` },
  revisePreset: { method: 'PUT', path: `${AGENT_PRESETS_PATH}/:id` },
  listProviders: { method: 'GET', path: PROVIDERS_PATH },
  connectProvider: { method: 'POST', path: PROVIDERS_PATH },
  connectCodex: { method: 'PUT', path: `${PROVIDERS_PATH}/openai-codex` },
  disconnectProvider: { method: 'DELETE', path: `${PROVIDERS_PATH}/:id` },
  setDefaultModel: { method: 'PUT', path: `${PROVIDERS_PATH}/default-model` },
  listMcpServers: { method: 'GET', path: MCP_SERVERS_PATH },
  createMcpServer: { method: 'POST', path: MCP_SERVERS_PATH },
  updateMcpServer: { method: 'PUT', path: `${MCP_SERVERS_PATH}/:name` },
  toggleMcpServer: { method: 'PATCH', path: `${MCP_SERVERS_PATH}/:name` },
  reconnectMcpServer: { method: 'POST', path: `${MCP_SERVERS_PATH}/:name/reconnect` },
  deleteMcpServer: { method: 'DELETE', path: `${MCP_SERVERS_PATH}/:name` },
  browseFolders: { method: 'GET', path: WORKSPACE_FOLDERS_PATH },
  listWorkspaceFiles: { method: 'GET', path: `${WORKSPACES_PATH}/:id/files` },
  listWorkspaceChanges: { method: 'GET', path: `${WORKSPACES_PATH}/:id/changes` },
  readWorkspaceDiff: { method: 'GET', path: `${WORKSPACES_PATH}/:id/diff` },
  readWorkspaceFile: { method: 'GET', path: `${WORKSPACES_PATH}/:id/file` },
  addWorkspace: { method: 'POST', path: WORKSPACES_PATH },
  removeWorkspace: { method: 'DELETE', path: `${WORKSPACES_PATH}/:id` },
} as const;

export const conversationActivitySchema = z.record(
  z.string(),
  z.object({
    running: z.boolean(),
    lastActivityAt: z.iso.datetime(),
    unreadCompletion: z.string().optional(),
    lastFailure: z.string().optional(),
  }),
);

export type ConversationActivity = Partial<z.infer<typeof conversationActivitySchema>>;

export const MANUAL_UNREAD_MARKER = 'manual';

export const COMPACT_INSTRUCTIONS_MAX_CHARS = 2000;

export const compactConversationInputSchema = z.strictObject({
  instructions: z.string().trim().max(COMPACT_INSTRUCTIONS_MAX_CHARS).optional(),
});

export type CompactConversationInput = z.infer<typeof compactConversationInputSchema>;

export const compactConversationResponseSchema = z.discriminatedUnion('compacted', [
  z.object({ compacted: z.literal(true) }),
  z.object({ compacted: z.literal(false), reason: z.literal('nothing-to-compact') }),
]);

export type CompactConversationResponse = z.infer<typeof compactConversationResponseSchema>;

export const branchConversationInputSchema = z
  .strictObject({
    upToSubmissionId: z.string().min(1).max(128).optional(),
    beforeSubmissionId: z.string().min(1).max(128).optional(),
  })
  .refine((value) => !(value.upToSubmissionId && value.beforeSubmissionId), {
    message: 'Specify at most one branch boundary.',
  });

export type BranchConversationInput = z.infer<typeof branchConversationInputSchema>;

export const acknowledgeConversationSchema = z.strictObject({
  submissionId: z.string().min(1).max(128),
});
export const trajectorySearchLimit = 512;
export const trajectorySearchSchema = z.string().trim().toLowerCase().max(trajectorySearchLimit);

export const trajectoryStatusSchema = z.enum([
  'in-progress',
  'completed',
  'failed',
  'interrupted',
  'unavailable',
]);
export const workspaceInstructionChangesSchema = z.array(
  z.object({ action: z.enum(['add', 'replace', 'remove']), path: z.string() }),
);

export type WorkspaceInstructionChanges = z.infer<typeof workspaceInstructionChangesSchema>;

export function workspaceInstructionChanges(
  value?: string,
): WorkspaceInstructionChanges | undefined {
  if (!value) {
    return;
  }
  try {
    return workspaceInstructionChangesSchema.safeParse(JSON.parse(value)).data;
  } catch {
    return undefined;
  }
}

export const trajectoryRecordSchema = z.discriminatedUnion('kind', [
  z.object({
    id: z.string(),
    kind: z.literal('system'),
    text: z.string(),
    initial: z.boolean(),
    modelRequestId: z.string(),
    timestamp: z.string().optional(),
  }),
  z.object({
    id: z.string(),
    kind: z.literal('context'),
    text: z.string(),
    body: z.string(),
    changes: workspaceInstructionChangesSchema,
    skill: skillContextSchema.optional(),
    modelRequestId: z.string(),
    timestamp: z.string().optional(),
  }),
  z.object({
    id: z.string(),
    kind: z.literal('user'),
    text: z.string(),
    attachments: z.array(attachmentSummarySchema).optional(),
    timestamp: z.string().optional(),
  }),
  z.object({
    id: z.string(),
    kind: z.literal('assistant'),
    text: z.string(),
    timestamp: z.string().optional(),
    endedAt: z.string().optional(),
    firstOutputAt: z.string().optional(),
    model: z.string().optional(),
    provider: z.string().optional(),
    inputAvailable: z.boolean().optional(),
    purpose: z.enum(['agent', 'compaction', 'compaction_prefix']).optional(),
    compactionId: z.string().optional(),
    contextCompacted: z.literal(true).optional(),
    contextSample: z
      .object({
        model: z.string(),
        revision: z.number().int().nonnegative(),
        contextWindow: z.number().int().positive(),
        inputTokens: z.number().int().positive().optional(),
      })
      .optional(),
    durationMs: z.number().optional(),
    usage: z.record(z.string(), z.number()).optional(),
    status: trajectoryStatusSchema,
  }),
  z.object({
    id: z.string(),
    kind: z.literal('compaction'),
    text: z.string(),
    reason: z.enum(['threshold', 'overflow', 'manual']),
    status: trajectoryStatusSchema,
    timestamp: z.string(),
    endedAt: z.string().optional(),
    durationMs: z.number().optional(),
    estimatedTokens: z.number().nonnegative(),
    messagesBefore: z.number().int().nonnegative().optional(),
    messagesAfter: z.number().int().nonnegative().optional(),
    summaryTokens: z.number().int().nonnegative().optional(),
    error: z.string().optional(),
  }),
  z.object({
    id: z.string(),
    kind: z.literal('tool'),
    name: z.string(),
    modelRequestId: z.string().optional(),
    timestamp: z.string().optional(),
    endedAt: z.string().optional(),
    schema: z.unknown().optional(),
    input: z.unknown().optional(),
    output: z.unknown().optional(),
    error: z.string().optional(),
    durationMs: z.number().optional(),
    status: trajectoryStatusSchema,
  }),
]);
export const trajectoryHistorySchema = z.array(
  z.object({
    id: z.string(),
    status: trajectoryStatusSchema,
    records: z.array(trajectoryRecordSchema),
    settledAt: z.string().optional(),
    error: z.string().optional(),
  }),
);

export type TrajectoryRequest = z.infer<typeof trajectoryHistorySchema>[number];
export type TrajectoryRecord = TrajectoryRequest['records'][number];
export type TrajectoryStatus = TrajectoryRequest['status'];

export const trajectoryPageSchema = z.object({
  requests: z.array(
    z.object({
      turn: z.number().int().positive(),
      precedingModelRequests: z.number().int().nonnegative(),
      request: trajectoryHistorySchema.element,
    }),
  ),
  before: z.number().int().positive().nullable(),
});

export type TrajectoryPage = z.infer<typeof trajectoryPageSchema>;

export const conversationContextSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('unavailable') }),
  z.object({ status: z.literal('compacting') }),
  z.object({
    status: z.literal('available'),
    model: z.string(),
    inputTokens: z.number().int().positive(),
    contextWindow: z.number().int().positive(),
    estimatedTokens: z
      .object({
        systemPrompt: z.number().int().nonnegative(),
        tools: z.number().int().nonnegative(),
        messages: z.number().int().nonnegative(),
      })
      .optional(),
  }),
]);

export type ConversationContext = z.infer<typeof conversationContextSchema>;

export const conversationUsageSchema = z.object({
  turns: z.number().int().nonnegative(),
  steps: z.number().int().nonnegative(),
  modelMs: z.number().nonnegative().nullable(),
  toolMs: z.number().nonnegative().nullable(),
  averageFirstOutputMs: z.number().nonnegative().nullable(),
  outputTokensPerSecond: z.number().nonnegative().nullable(),
  tokens: z.number().nonnegative(),
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: z.number().nonnegative(),
  cacheWrite: z.number().nonnegative(),
  context: conversationContextSchema.optional(),
});

export type ConversationUsage = z.infer<typeof conversationUsageSchema>;

export const trajectoryModelInputSchema = z.object({
  systemPrompt: z.string().optional(),
  messages: z.array(z.unknown()),
  tools: z.array(
    z.object({
      name: z.string(),
      description: z.string().optional(),
      parameters: z.unknown().optional(),
    }),
  ),
});

export type TrajectoryModelInput = z.infer<typeof trajectoryModelInputSchema>;

export const trajectoryModelInputResponseSchema = trajectoryModelInputSchema
  .extend({ messageIds: z.array(z.string()) })
  .refine(({ messageIds, messages }) => messageIds.length === messages.length);

export type TrajectoryModelInputResponse = z.infer<typeof trajectoryModelInputResponseSchema>;

export const workspaceSchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string().min(1),
});

export const workspaceFoldersSchema = z.object({
  path: z.string(),
  parent: z.string().nullable(),
  folders: z.array(z.object({ name: z.string(), path: z.string() })),
});

export const workspaceFileEntrySchema = z.object({
  path: z.string().min(1),
  kind: z.enum(['file', 'directory']),
});

export const workspaceFileListingSchema = z.object({
  items: z.array(workspaceFileEntrySchema),
  truncated: z.boolean(),
});

export const workspaceChangeStatusSchema = z.enum([
  'modified',
  'added',
  'deleted',
  'renamed',
  'untracked',
]);

export const workspaceChangeEntrySchema = z.object({
  path: z.string().min(1),
  previousPath: z.string().min(1).optional(),
  status: workspaceChangeStatusSchema,
  staged: z.boolean(),
  additions: z.number().int().nonnegative().nullable(),
  deletions: z.number().int().nonnegative().nullable(),
  binary: z.boolean(),
});

export const workspaceChangesSchema = z.object({
  isGitRepo: z.boolean(),
  branch: z.string().optional(),
  files: z.array(workspaceChangeEntrySchema),
  truncated: z.boolean(),
});

export const workspaceFileDiffSchema = z.object({
  path: z.string().min(1),
  previousPath: z.string().min(1).optional(),
  status: workspaceChangeStatusSchema,
  patch: z.string().nullable(),
  binary: z.boolean(),
  truncated: z.boolean(),
  byteLength: z.number().int().nonnegative(),
});

export const workspaceFileContentSchema = z.object({
  path: z.string().min(1),
  content: z.string().nullable(),
  binary: z.boolean(),
  truncated: z.boolean(),
  byteLength: z.number().int().nonnegative(),
});

export const agentPresetIdSchema = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9-]+$/);
export const agentPresetInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(240),
  instructions: z.string().trim().min(1).max(12_000),
  capabilities: z.array(z.string().min(1).max(80)).max(64),
});
export const agentPresetSchema = agentPresetInputSchema.extend({
  id: agentPresetIdSchema,
  version: z.number().int().positive(),
});
export const agentCapabilitySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  access: z.enum(['files', 'file-write', 'shell']).optional(),
});

export const accessModeSchema = z.enum(['read-only', 'workspace-write', 'full-access']);
export const accessModeInputSchema = z.strictObject({ mode: accessModeSchema });

export type AccessMode = z.infer<typeof accessModeSchema>;

export function availableAccessModes(
  capabilities: readonly z.infer<typeof agentCapabilitySchema>[],
  selected: readonly string[],
): AccessMode[] {
  const access = capabilities
    .filter(({ id }) => selected.includes(id))
    .map((capability) => capability.access);
  if (!access.some(Boolean)) {
    return [];
  }

  const modes: AccessMode[] = ['read-only'];
  if (access.includes('file-write')) {
    modes.push('workspace-write');
  }
  if (access.includes('shell')) {
    modes.push('full-access');
  }
  return modes;
}

export const agentPresetsSchema = z.object({
  presets: z.array(agentPresetSchema),
  capabilities: z.array(agentCapabilitySchema),
  defaultPresetId: agentPresetIdSchema.nullable(),
});
export const defaultAgentPresetSchema = z.strictObject({
  presetId: agentPresetIdSchema.nullable(),
});
export const reviseAgentPresetSchema = agentPresetInputSchema.extend({
  version: z.number().int().positive(),
});

export const effortSchema = z.enum([
  'default',
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);
export const runSettingsSchema = z.strictObject({
  model: z.string().min(1).max(256),
  effort: effortSchema,
});
const modelOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  efforts: z.array(effortSchema),
  providerName: z.string(),
});
export const defaultModelSchema = z.string().min(1).max(256).nullable();

export const connectProviderSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  baseUrl: z.url({ protocol: /^https?$/ }).max(2048),
  apiKey: z.string().trim().max(4096),
  models: z.array(z.string().trim().min(1).max(200)).max(256),
});
const providerSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(['codex', 'openai-compatible']),
  status: z.enum(['connected', 'disconnected', 'missing-login']),
  baseUrl: z.string().optional(),
  models: z.array(modelOptionSchema),
});
export const providerSettingsSchema = z.object({
  providers: z.array(providerSchema),
  defaultModel: defaultModelSchema,
});

export const createSessionSchema = z.strictObject({
  id: z.uuid().optional(),
  workspaceId: z.string().min(1),
  agentPresetId: agentPresetIdSchema.optional(),
  agentPresetVersion: z.number().int().positive().optional(),
  runSettings: runSettingsSchema.optional(),
  accessMode: accessModeSchema.optional(),
});
export const sessionTitleSchema = z.string().trim().min(1).max(200);

export const updateSessionSchema = z
  .strictObject({
    title: sessionTitleSchema.optional(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
  })
  .refine(
    (value) =>
      value.title !== undefined || value.pinned !== undefined || value.archived !== undefined,
    { message: 'Provide at least one session field to update.' },
  );

export type UpdateSessionInput = z.infer<typeof updateSessionSchema>;

export const sessionSummarySchema = z.object({
  id: z.string(),
  title: z.string().nullable(),
  workspaceId: z.string(),
  agentPresetId: agentPresetIdSchema,
  agentPresetName: z.string(),
  agentPresetVersion: z.number().int().positive(),
  agentPresetCapabilities: z.array(z.string()),
  runSettings: runSettingsSchema,
  accessMode: accessModeSchema,
  createdOrder: z.number().int().positive().optional(),
  pinnedAt: z.iso.datetime().nullable().optional(),
  archivedAt: z.iso.datetime().nullable().optional(),
});
export const conversationCatalogSchema = z.object({
  workspaces: z.array(workspaceSchema),
  sessions: z.array(sessionSummarySchema),
  models: z.array(modelOptionSchema),
  defaultModel: z.string().nullable(),
  defaultAccessMode: accessModeSchema.default('read-only'),
});

export const hostStatusSchema = z.object({
  status: z.literal('ready'),
});

export const sshHostEntrySchema = z.object({
  alias: z.string().min(1),
  hostname: z.string().optional(),
  user: z.string().optional(),
  port: z.number().int().min(1).max(65535).optional(),
});

export const sshHostsResponseSchema = z.object({
  hosts: z.array(sshHostEntrySchema),
  sshAvailable: z.boolean(),
  configPath: z.string().optional(),
});

export const desktopConnectionSummarySchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['url', 'ssh']),
  label: z.string().min(1),
  address: z.string().min(1),
  identity: z.string().min(1),
  remotePort: z.number().int().min(1).max(65535).optional(),
  status: z.enum(['connecting', 'connected', 'disconnected']),
  disconnectReason: z.string().optional(),
  remoteVersion: z.string().optional(),
  lingerEnabled: z.boolean().optional(),
});

export const desktopConnectionsListSchema = z.object({
  address: z.string(),
  connections: z.array(desktopConnectionSummarySchema),
});

export const sshBootstrapStageSchema = z.enum([
  'connecting',
  'probing',
  'installing',
  'starting',
  'authenticating',
  'tunneling',
]);

export const sshInstallScopeSchema = z.enum(['none', 'service', 'cli']);
export const sshInstallTargetSchema = z.enum(['cli', 'service']);

export const desktopConnectionStreamEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('stage'),
    stage: sshBootstrapStageSchema,
    message: z.string(),
  }),
  z.object({
    type: z.literal('consent'),
    target: sshInstallTargetSchema,
    host: z.string(),
    nodeVersion: z.string(),
    installDir: z.string(),
    packageSpec: z.string(),
    message: z.string(),
  }),
  z.object({
    type: z.literal('connected'),
    connection: desktopConnectionSummarySchema,
  }),
  z.object({
    type: z.literal('error'),
    status: z.number().int().min(400).max(599),
    message: z.string(),
    details: z.string().optional(),
  }),
]);

export const desktopNotificationRequestSchema = z.strictObject({
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().min(1).max(240),
  hostId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(128),
});

export const desktopShellEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('open'),
    hostId: z.string().min(1).max(128),
    sessionId: z.string().min(1).max(128),
  }),
]);

export const DESKTOP_MAX_WORKSPACE_PREFERENCES = 32;
export const DESKTOP_DYNAMIC_WORKSPACE_PREFERENCE_PREFIX = 'beluga:last-workspace:';
export const DESKTOP_SIDEBAR_WIDTH_MIN = 220;
export const DESKTOP_SIDEBAR_WIDTH_MAX = 420;
export const DESKTOP_PANEL_WIDTH_MIN = 300;
export const DESKTOP_PANEL_WIDTH_MAX = 960;

export const DESKTOP_FIXED_PREFERENCES = {
  'theme': ['dark', 'light', 'system'],
  'beluga:busy-send-behavior': ['queue', 'stop-and-send'],
  'beluga.trajectory.duration': ['true', 'false'],
  'beluga:chat-font-size': ['small', 'default', 'large'],
  'beluga:work-details': ['compact', 'standard', 'detailed'],
  'beluga:work-collapse': ['after-turn', 'never', 'always'],
  'beluga:sidebar-collapsed': ['true', 'false'],
  'beluga:diff-style': ['unified', 'split'],
} as const satisfies Record<string, readonly string[]>;

export const DESKTOP_MAX_PREFERENCE_BATCH =
  DESKTOP_MAX_WORKSPACE_PREFERENCES + Object.keys(DESKTOP_FIXED_PREFERENCES).length + 3;

export const desktopPreferenceKeySchema = z.union([
  z.enum([
    'theme',
    'beluga:busy-send-behavior',
    'beluga.trajectory.duration',
    'beluga:chat-font-size',
    'beluga:work-details',
    'beluga:work-collapse',
    'beluga:sidebar-collapsed',
    'beluga:sidebar-width',
    'beluga:panel-width',
    'beluga:diff-style',
    'beluga:last-workspace',
  ]),
  z.string().regex(/^beluga:last-workspace:[^\s\0]{1,512}$/),
]);
export const desktopPreferenceValueSchema = z.string().max(256);

const fixedPreferenceValues = new Map<string, readonly string[]>(
  Object.entries(DESKTOP_FIXED_PREFERENCES),
);

export function isValidDesktopPreferenceEntry(key: string, value: string): boolean {
  if (!desktopPreferenceKeySchema.safeParse(key).success || value.length > 256) {
    return false;
  }
  const allowed = fixedPreferenceValues.get(key);
  if (allowed) {
    return allowed.includes(value);
  }
  if (key === 'beluga:sidebar-width') {
    if (!/^\d{3}$/.test(value)) {
      return false;
    }
    const width = Number(value);
    return width >= DESKTOP_SIDEBAR_WIDTH_MIN && width <= DESKTOP_SIDEBAR_WIDTH_MAX;
  }
  if (key === 'beluga:panel-width') {
    if (!/^\d{3}$/.test(value)) {
      return false;
    }
    const width = Number(value);
    return width >= DESKTOP_PANEL_WIDTH_MIN && width <= DESKTOP_PANEL_WIDTH_MAX;
  }
  return value.length > 0;
}

export const desktopPreferenceEntrySchema = z
  .strictObject({
    key: desktopPreferenceKeySchema,
    value: desktopPreferenceValueSchema,
  })
  .refine((entry) => isValidDesktopPreferenceEntry(entry.key, entry.value), {
    message: 'Invalid preference value.',
  });

export const desktopPreferencePatchSchema = z.strictObject({
  entries: z.array(desktopPreferenceEntrySchema).min(1).max(DESKTOP_MAX_PREFERENCE_BATCH),
});

export type DesktopPreferenceKey = z.infer<typeof desktopPreferenceKeySchema>;
export type DesktopPreferenceEntry = z.infer<typeof desktopPreferenceEntrySchema>;
export type DesktopPreferencePatch = z.infer<typeof desktopPreferencePatchSchema>;

export const DESKTOP_MAX_DRAFTS = 50;
export const DESKTOP_DRAFT_MAX_BYTES = 32_768;

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

export function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || value.length === 0) {
    return '';
  }
  if (utf8ByteLength(value) <= maxBytes) {
    return value;
  }
  let bytes = 0;
  let index = 0;
  while (index < value.length) {
    const codePoint = value.codePointAt(index);
    if (codePoint === undefined) {
      break;
    }
    const charBytes = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (bytes + charBytes > maxBytes) {
      break;
    }
    bytes += charBytes;
    index += codePoint > 0xffff ? 2 : 1;
  }
  return value.slice(0, index);
}

export const desktopDraftKeySchema = z.string().regex(/^[^\s\0]{1,256}$/);

export const desktopDraftValueSchema = z.strictObject({
  text: z
    .string()
    .min(1)
    .refine((value) => utf8ByteLength(value) <= DESKTOP_DRAFT_MAX_BYTES, {
      message: 'Draft exceeds maximum byte length.',
    }),
  updatedAt: z.number().int().nonnegative(),
});

export const desktopDraftsMapSchema = z.record(desktopDraftKeySchema, desktopDraftValueSchema);

export const desktopDraftPatchEntrySchema = z.strictObject({
  key: desktopDraftKeySchema,
  text: z
    .string()
    .nullable()
    .refine((value) => value === null || utf8ByteLength(value) <= DESKTOP_DRAFT_MAX_BYTES, {
      message: 'Draft exceeds maximum byte length.',
    }),
  updatedAt: z.number().int().nonnegative().optional(),
});

export const desktopDraftPatchSchema = z.strictObject({
  entries: z.array(desktopDraftPatchEntrySchema).min(1).max(DESKTOP_MAX_DRAFTS),
});

export type DesktopDraftValue = z.infer<typeof desktopDraftValueSchema>;
export type DesktopDraftsMap = z.infer<typeof desktopDraftsMapSchema>;
export type DesktopDraftPatchEntry = z.infer<typeof desktopDraftPatchEntrySchema>;
export type DesktopDraftPatch = z.infer<typeof desktopDraftPatchSchema>;

export type HostStatus = z.infer<typeof hostStatusSchema>;
export type SshHostEntry = z.infer<typeof sshHostEntrySchema>;
export type SshHostsResponse = z.infer<typeof sshHostsResponseSchema>;
export type DesktopConnectionSummary = z.infer<typeof desktopConnectionSummarySchema>;
export type DesktopConnectionsList = z.infer<typeof desktopConnectionsListSchema>;
export type DesktopNotificationRequest = z.infer<typeof desktopNotificationRequestSchema>;
export type DesktopShellEvent = z.infer<typeof desktopShellEventSchema>;
export type SshBootstrapStage = z.infer<typeof sshBootstrapStageSchema>;
export type SshInstallScope = z.infer<typeof sshInstallScopeSchema>;
export type SshInstallTarget = z.infer<typeof sshInstallTargetSchema>;
export type DesktopConnectionStreamEvent = z.infer<typeof desktopConnectionStreamEventSchema>;
export type WorkspaceFolders = z.infer<typeof workspaceFoldersSchema>;
export type WorkspaceFileEntry = z.infer<typeof workspaceFileEntrySchema>;
export type WorkspaceFileListing = z.infer<typeof workspaceFileListingSchema>;
export type WorkspaceChangeStatus = z.infer<typeof workspaceChangeStatusSchema>;
export type WorkspaceChangeEntry = z.infer<typeof workspaceChangeEntrySchema>;
export type WorkspaceChanges = z.infer<typeof workspaceChangesSchema>;
export type WorkspaceFileDiff = z.infer<typeof workspaceFileDiffSchema>;
export type WorkspaceFileContent = z.infer<typeof workspaceFileContentSchema>;
export type SessionSummary = z.infer<typeof sessionSummarySchema>;
export type AgentPresetId = z.infer<typeof agentPresetIdSchema>;
export type AgentPresetInput = z.infer<typeof agentPresetInputSchema>;
export type AgentPreset = z.infer<typeof agentPresetSchema>;
export type AgentCapabilityMetadata = z.infer<typeof agentCapabilitySchema>;
export type AgentPresets = z.infer<typeof agentPresetsSchema>;
export type RunSettings = z.infer<typeof runSettingsSchema>;
export type ModelOption = z.infer<typeof modelOptionSchema>;
export type ConnectProvider = z.infer<typeof connectProviderSchema>;
export type ProviderConnection = z.infer<typeof providerSchema>;
export type ProviderSettings = z.infer<typeof providerSettingsSchema>;

export {
  type McpServerCreate,
  type McpServerCreateInput,
  type McpServersResponse,
  type McpServerStatus,
  type McpServerSummary,
  type McpServerToggle,
  type McpServerUpdate,
  type McpServerUpdateInput,
  type McpToolSummary,
  MCP_SERVERS_PATH,
  mcpEnvKeySchema,
  mcpHeaderKeySchema,
  mcpHttpUrlSchema,
  mcpServerCreateSchema,
  mcpServerNameSchema,
  mcpServersResponseSchema,
  mcpServerStatusSchema,
  mcpServerSummarySchema,
  mcpServerToggleSchema,
  mcpServerUpdateSchema,
  mcpToolsCapabilityId,
  mcpToolSummarySchema,
} from './mcp.js';
export { matchesRecord, payloadText, recordTitle, resultText } from './trajectory-search.js';
