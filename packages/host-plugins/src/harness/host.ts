import type { Plugin } from '@workspace/runtime';
import {
  SessionBusyError,
  SubmissionAbortedError,
  init,
  useInitialData,
  useModel,
  useTool,
} from '@flue/runtime';
import { type Flue, sqlite, start } from '@flue/runtime/node';
import { createAgentRouter } from '@flue/runtime/routing';
import {
  CONVERSATION_PATH,
  MESSAGE_REQUEST_MAX_BYTES,
  WORKSPACES_PATH,
  WORKSPACE_FOLDERS_PATH,
  accessModeInputSchema,
  availableAccessModes,
  branchConversationInputSchema,
  compactConversationInputSchema,
  createSessionSchema,
  productRoutes,
  runSettingsSchema,
  updateSessionSchema,
} from '@workspace/protocol/host';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import * as v from 'valibot';
import type { AgentCapability } from '../agent-capabilities/host.js';
import '../agent-presets/contract.js';
import '../http/contract.js';
import type { ModelProvidersService } from '../model-providers/contract.js';
import { TrajectoryBackfillError, primaryAgentName } from '../trajectory/contract.js';
import {
  DeletedSessionError,
  type WorkspaceCatalog,
  type WorkspaceToolSessions,
} from '../workspace/services.js';
import { allowsTools, workspaceToolAccess } from '../workspace/tool-access.js';
import { observeConversationActivity } from './activity.js';
import {
  type ParsedUserSubmission,
  firstSubmissionTitle,
  parseUserSubmission,
} from './attachments.js';
import {
  BranchError,
  branchConversationStream,
  formatBranchTitle,
  strictBranchAccessMode,
} from './branch.js';
import './contract.js';

const initialData = v.object({ sessionId: v.string() });

export interface HarnessOptions {
  origin: string;
  databasePath: string;
}

export function createHarnessHost(options: HarnessOptions): Plugin {
  return {
    id: 'harness',
    requires: [
      'apiRoutes',
      'workspaceCatalog',
      'workspaceToolSessions',
      'trajectory',
      'hostModelProviders',
      'hostAgentPresets',
    ],
    provides: ['harness'],
    async setup(context) {
      const apiRoutes = context.get('apiRoutes');
      const catalog = context.get('workspaceCatalog');
      const trajectory = context.get('trajectory');
      const providers = context.get('hostModelProviders');
      const { capabilitiesById, capabilityMetadata } = context.get('hostAgentPresets');

      const activity = observeConversationActivity(catalog);
      context.onDispose(activity.dispose);
      sweepPendingDeletions(catalog, trajectory);

      const BelugaPresetAgent = createPresetAgent(
        catalog,
        capabilitiesById,
        context.get('workspaceToolSessions'),
        providers.contextWindow,
      );
      const runtime = await start({
        agents: [BelugaPresetAgent],
        db: sqlite(options.databasePath),
        providers: [],
      });
      context.onDispose(() => runtime.stop());

      const presetRouter = new Hono().route(
        CONVERSATION_PATH,
        createAgentRouter(BelugaPresetAgent),
      );

      const app = new Hono();
      activity.mountRoutes(app);
      const admitting = new Map<string, number>();
      const compacting = new Set<string>();

      const isSessionBusy = (id: string) =>
        activity.isRunning(id) || (admitting.get(id) ?? 0) > 0 || compacting.has(id);

      app.on(
        productRoutes.listConversations.method,
        productRoutes.listConversations.path,
        async (c) =>
          c.json({
            ...catalog.list(),
            models: await providers.availableModels(),
            defaultModel: catalog.defaultModel(),
            defaultAccessMode: catalog.defaultAccessMode(),
          }),
      );

      mountLifecycleRoutes(app, catalog, trajectory, activity, isSessionBusy);
      mountControlRoutes({
        app,
        catalog,
        providers,
        capabilitiesById,
        capabilityMetadata,
        runtime,
        activity,
        compacting,
        isSessionBusy,
      });

      app.on(
        productRoutes.createConversation.method,
        productRoutes.createConversation.path,
        bodyLimit({ maxSize: 2048 }),
        async (c) => {
          const input = createSessionSchema.safeParse(await c.req.json().catch(() => null));
          if (!input.success) {
            return c.json({ error: 'Invalid session configuration.' }, 400);
          }
          const { id, workspaceId, agentPresetId, agentPresetVersion, runSettings, accessMode } =
            input.data;

          if (id && catalog.isSessionDeleted(id)) {
            return c.json({ error: 'This conversation was permanently deleted.' }, 409);
          }

          const existing = id && catalog.findSession(id);
          const presetId =
            agentPresetId ?? (existing ? existing.agentPresetId : catalog.presets.defaultId());

          function sameSession(session: NonNullable<ReturnType<typeof catalog.findSession>>) {
            return (
              session.workspaceId === workspaceId &&
              session.agentPresetId === presetId &&
              (agentPresetVersion === undefined ||
                session.agentPresetVersion === agentPresetVersion) &&
              (accessMode === undefined || session.accessMode === accessMode) &&
              (runSettings === undefined ||
                (session.runSettings.model === runSettings.model &&
                  session.runSettings.effort === runSettings.effort))
            );
          }

          if (existing) {
            return sameSession(existing)
              ? c.json(existing, 201)
              : c.json(
                  {
                    error: 'This session already uses a different configuration.',
                  },
                  409,
                );
          }

          if (!presetId) {
            return c.json({ error: 'Choose an available agent preset.' }, 409);
          }

          const defaultModel = catalog.defaultModel();
          const selected =
            runSettings ??
            (defaultModel ? { model: defaultModel, effort: 'default' as const } : undefined);
          if (!selected) {
            return c.json({ error: 'Choose a model or set a default in Settings.' }, 409);
          }
          if (!(await providers.supportsRunSettings(selected))) {
            return c.json({ error: 'That model or effort is unavailable.' }, 400);
          }

          const workspace = catalog.find(workspaceId);
          if (!workspace) {
            return c.json({ error: 'Workspace not found.' }, 404);
          }
          if (!(await catalog.canStartSession(workspace))) {
            return c.json(
              {
                error: 'This workspace folder is no longer available on the Host.',
              },
              409,
            );
          }

          const preset = catalog.presets.get(presetId);
          if (!preset) {
            return c.json({ error: 'Invalid agent preset.' }, 400);
          }
          if (agentPresetVersion !== undefined && preset.version !== agentPresetVersion) {
            return c.json(
              {
                error: 'This preset has changed. Select it again before sending.',
              },
              409,
            );
          }
          if (preset.capabilities.some((id) => !capabilitiesById.has(id))) {
            return c.json({ error: 'A capability used by this preset is unavailable.' }, 503);
          }
          const allowedModes = availableAccessModes(capabilityMetadata, preset.capabilities);
          const preferredAccessMode = catalog.defaultAccessMode();
          const resolvedAccessMode =
            accessMode ??
            (allowedModes.includes(preferredAccessMode) ? preferredAccessMode : 'read-only');
          if (resolvedAccessMode !== 'read-only' && !allowedModes.includes(resolvedAccessMode)) {
            return c.json({ error: 'That access mode is unavailable for this preset.' }, 400);
          }

          if (id && catalog.isSessionDeleted(id)) {
            return c.json({ error: 'This conversation was permanently deleted.' }, 409);
          }
          if (!catalog.find(workspaceId)) {
            return c.json({ error: 'Workspace not found.' }, 404);
          }

          let created: ReturnType<WorkspaceCatalog['createSession']>;
          try {
            created = catalog.createSession(
              workspaceId,
              preset,
              id ?? crypto.randomUUID(),
              selected,
              resolvedAccessMode,
            );
          } catch (error) {
            if (error instanceof DeletedSessionError) {
              return c.json({ error: error.message }, 409);
            }
            throw error;
          }
          return sameSession(created)
            ? c.json(created, 201)
            : c.json({ error: 'This session already uses a different configuration.' }, 409);
        },
      );

      mountSessionSettingsRoutes(app, catalog, providers, capabilityMetadata);

      app.on(
        productRoutes.sendMessage.method,
        productRoutes.sendMessage.path,
        bodyLimit({ maxSize: MESSAGE_REQUEST_MAX_BYTES }),
        async (c) => {
          const id = c.req.param('id');
          const session = catalog.findSession(id);
          if (!session) {
            return c.json({ error: 'Unknown session' }, 404);
          }
          if (session.archivedAt) {
            return c.json(
              { error: 'Restore this archived conversation before sending a message.' },
              409,
            );
          }
          if (!(await providers.supportsRunSettings(session.runSettings))) {
            return c.json(
              {
                error: 'Choose an available model and effort for this conversation.',
              },
              409,
            );
          }
          if (session.agentPresetCapabilities.some((id) => !capabilitiesById.has(id))) {
            return c.json({ error: 'A capability used by this preset is unavailable.' }, 503);
          }

          const parsed = await parseUserSubmission(c.req.raw);
          if (!parsed.ok) {
            return c.json({ error: parsed.error }, 400);
          }
          const latest = catalog.findSession(id);
          if (!latest) {
            return c.json({ error: 'Unknown session' }, 404);
          }
          if (latest.archivedAt) {
            return c.json(
              { error: 'Restore this archived conversation before sending a message.' },
              409,
            );
          }
          if (compacting.has(id)) {
            return c.json(
              { error: 'Wait for context compaction to finish before sending a message.' },
              409,
            );
          }
          const { message } = parsed;
          admitting.set(id, (admitting.get(id) ?? 0) + 1);
          let response: Response;
          try {
            response = await presetRouter.fetch(
              bindSession(c.req.raw, options.origin, id, message),
            );
          } finally {
            const remaining = (admitting.get(id) ?? 1) - 1;
            if (remaining <= 0) {
              admitting.delete(id);
            } else {
              admitting.set(id, remaining);
            }
          }
          if (response.status === 202) {
            catalog.setFirstTitle(
              id,
              firstSubmissionTitle(message.body, message.attachmentSummaries),
            );
            const submissionId = await acceptedSubmissionId(response);
            if (submissionId !== undefined) {
              trajectory.recordAcceptedInput(
                id,
                submissionId,
                message.body,
                message.attachmentSummaries.length ? message.attachmentSummaries : undefined,
              );
            }
          }
          return response;
        },
      );

      mountDelegatedPresetRoutes(app, catalog, presetRouter);

      context.onDispose(
        apiRoutes.register({
          id: 'harness',
          order: 100,
          match: (pathname) =>
            pathname === CONVERSATION_PATH ||
            pathname.startsWith(`${CONVERSATION_PATH}/`) ||
            (pathname.startsWith(`${WORKSPACES_PATH}/`) &&
              pathname !== WORKSPACE_FOLDERS_PATH &&
              !pathname.endsWith('/files')),
          fetch: app.fetch,
        }),
      );

      context.provide('harness', {
        async abortConversations() {
          await Promise.all(
            catalog
              .list()
              .sessions.filter(({ archivedAt }) => !archivedAt)
              .map(({ id }) => init(BelugaPresetAgent, { id }).abort()),
          );
        },
      });
    },
  };
}

function mountDelegatedPresetRoutes(
  app: Hono,
  catalog: WorkspaceCatalog,
  presetRouter: { fetch(request: Request): Response | Promise<Response> },
) {
  function fetchPresetSession(id: string | undefined, request: Request) {
    const session = id && catalog.findSession(id);
    if (!session) {
      return Response.json({ error: 'Unknown session' }, { status: 404 });
    }
    return presetRouter.fetch(request);
  }

  app.on(productRoutes.readAttachment.method, productRoutes.readAttachment.path, async (c) => {
    const response = await fetchPresetSession(c.req.param('id'), c.req.raw);
    const headers = new Headers(response.headers);
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
    if (response.ok) {
      headers.set('Cache-Control', 'private, max-age=31536000, immutable');
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  });

  const delegatedRoutes = [productRoutes.readConversation, productRoutes.abortConversation];
  for (const { method, path } of delegatedRoutes) {
    app.on(method, path, (c) => fetchPresetSession(c.req.param('id'), c.req.raw));
  }
  app.all(`${CONVERSATION_PATH}/:id/*`, (c) => fetchPresetSession(c.req.param('id'), c.req.raw));
}

function mountControlRoutes({
  app,
  catalog,
  providers,
  capabilitiesById,
  capabilityMetadata,
  runtime,
  activity,
  compacting,
  isSessionBusy,
}: {
  app: Hono;
  catalog: WorkspaceCatalog;
  providers: ModelProvidersService;
  capabilitiesById: ReadonlyMap<string, AgentCapability>;
  capabilityMetadata: Parameters<typeof availableAccessModes>[0];
  runtime: Flue;
  activity: ReturnType<typeof observeConversationActivity>;
  compacting: Set<string>;
  isSessionBusy: (sessionId: string) => boolean;
}) {
  app.on(
    productRoutes.compactConversation.method,
    productRoutes.compactConversation.path,
    bodyLimit({ maxSize: 8192 }),
    async (c) => {
      const id = c.req.param('id');
      const session = catalog.findSession(id);
      if (!session) {
        return c.json({ error: 'Unknown session' }, 404);
      }
      if (session.archivedAt) {
        return c.json({ error: 'Restore this conversation before compacting it.' }, 409);
      }
      if (isSessionBusy(id)) {
        return c.json({ error: 'Wait for the current response to finish before compacting.' }, 409);
      }
      let raw: unknown = {};
      const bodyText = await c.req.text();
      if (bodyText.trim()) {
        try {
          raw = JSON.parse(bodyText);
        } catch {
          return c.json({ error: 'Invalid compaction request.' }, 400);
        }
      }
      const input = compactConversationInputSchema.safeParse(raw);
      if (!input.success) {
        return c.json({ error: 'Invalid compaction request.' }, 400);
      }
      if (!(await providers.supportsRunSettings(session.runSettings))) {
        return c.json(
          { error: 'Choose an available model and effort before compacting this conversation.' },
          409,
        );
      }
      if (session.agentPresetCapabilities.some((capId) => !capabilitiesById.has(capId))) {
        return c.json({ error: 'A capability used by this preset is unavailable.' }, 503);
      }
      const latest = catalog.findSession(id);
      if (!latest) {
        return c.json({ error: 'Unknown session' }, 404);
      }
      if (latest.archivedAt) {
        return c.json({ error: 'Restore this conversation before compacting it.' }, 409);
      }
      if (isSessionBusy(id)) {
        return c.json({ error: 'Wait for the current response to finish before compacting.' }, 409);
      }
      compacting.add(id);
      try {
        const result = await runtime.compact(primaryAgentName, id, {
          instructions: input.data.instructions || undefined,
          signal: c.req.raw.signal,
        });
        return result.compacted
          ? c.json({ compacted: true })
          : c.json({ compacted: false, reason: 'nothing-to-compact' });
      } catch (error) {
        if (error instanceof SessionBusyError) {
          return c.json(
            { error: 'Wait for the current response to finish before compacting.' },
            409,
          );
        }
        if (error instanceof SubmissionAbortedError || c.req.raw.signal.aborted) {
          return c.json({ error: 'Context compaction was cancelled.' }, 409);
        }
        const message =
          error instanceof Error && error.message
            ? error.message
            : 'Could not compact this conversation.';
        return c.json({ error: message }, 500);
      } finally {
        compacting.delete(id);
      }
    },
  );

  app.on(
    productRoutes.branchConversation.method,
    productRoutes.branchConversation.path,
    bodyLimit({ maxSize: 4096 }),
    async (c) => {
      const id = c.req.param('id');
      const source = catalog.findSession(id);
      if (!source) {
        return c.json({ error: 'Unknown session' }, 404);
      }
      if (isSessionBusy(id)) {
        return c.json(
          { error: 'Wait for the current response to finish before branching this conversation.' },
          409,
        );
      }
      const initialSourceAccess = source.accessMode;
      const initialDefaultAccess = catalog.defaultAccessMode();
      let raw: unknown = {};
      const bodyText = await c.req.text();
      if (bodyText.trim()) {
        try {
          raw = JSON.parse(bodyText);
        } catch {
          return c.json({ error: 'Invalid branch request.' }, 400);
        }
      }
      const input = branchConversationInputSchema.safeParse(raw);
      if (!input.success) {
        return c.json({ error: 'Invalid branch request.' }, 400);
      }
      const workspace = catalog.find(source.workspaceId);
      if (!workspace) {
        return c.json({ error: 'Restore this workspace before branching its conversations.' }, 409);
      }
      if (!(await catalog.canStartSession(workspace))) {
        return c.json({ error: 'This workspace folder is no longer available on the Host.' }, 409);
      }
      const preset = catalog.sessionPreset(id);
      if (!preset) {
        return c.json({ error: 'The selected agent preset version is unavailable.' }, 409);
      }
      if (preset.capabilities.some((capId) => !capabilitiesById.has(capId))) {
        return c.json({ error: 'A capability used by this preset is unavailable.' }, 503);
      }
      if (!(await providers.supportsRunSettings(source.runSettings))) {
        return c.json(
          { error: 'Choose an available model and effort before branching this conversation.' },
          409,
        );
      }
      const latest = catalog.findSession(id);
      if (!latest) {
        return c.json({ error: 'Unknown session' }, 404);
      }
      if (isSessionBusy(id)) {
        return c.json(
          { error: 'Wait for the current response to finish before branching this conversation.' },
          409,
        );
      }

      const branchId = crypto.randomUUID();
      try {
        await branchConversationStream({
          streamStore: runtime.conversationStreamStore,
          attachmentStore: runtime.attachmentStore,
          agentName: primaryAgentName,
          sourceId: id,
          branchId,
          upToSubmissionId: input.data.upToSubmissionId,
          beforeSubmissionId: input.data.beforeSubmissionId,
        });
      } catch (error) {
        if (error instanceof BranchError) {
          return c.json({ error: error.message }, error.status);
        }
        throw error;
      }

      const finalSource = catalog.findSession(id);
      if (!finalSource) {
        return c.json({ error: 'Unknown session' }, 404);
      }
      if (!catalog.find(finalSource.workspaceId)) {
        return c.json({ error: 'Restore this workspace before branching its conversations.' }, 409);
      }
      const allowedModes = availableAccessModes(capabilityMetadata, preset.capabilities);
      const initialAccessCeiling = strictBranchAccessMode(
        initialSourceAccess,
        initialDefaultAccess,
        allowedModes,
      );
      const latestAccessCeiling = strictBranchAccessMode(
        finalSource.accessMode,
        catalog.defaultAccessMode(),
        allowedModes,
      );
      const accessMode = strictBranchAccessMode(
        initialAccessCeiling,
        latestAccessCeiling,
        allowedModes,
      );
      const created = catalog.createSession(
        finalSource.workspaceId,
        preset,
        branchId,
        finalSource.runSettings,
        accessMode,
      );
      const branchTitle = formatBranchTitle(finalSource.title);
      const summary = branchTitle
        ? (catalog.updateSession(branchId, { title: branchTitle }) ?? created)
        : created;
      activity.refresh();
      return c.json(summary, 201);
    },
  );
}

function sweepPendingDeletions(
  catalog: Pick<WorkspaceCatalog, 'listPendingDeletions' | 'markDeletionCleaned'>,
  trajectory: { deleteSession(sessionId: string): void },
) {
  for (const pendingId of catalog.listPendingDeletions()) {
    try {
      trajectory.deleteSession(pendingId);
      catalog.markDeletionCleaned(pendingId);
    } catch (error) {
      console.error(
        'Could not finish pending Trajectory cleanup',
        error instanceof Error ? error.name : 'Unknown error',
      );
      if (error instanceof TrajectoryBackfillError) {
        break;
      }
    }
  }
}

function mountSessionSettingsRoutes(
  app: Hono,
  catalog: WorkspaceCatalog,
  providers: ModelProvidersService,
  capabilityMetadata: Parameters<typeof availableAccessModes>[0],
) {
  app.on(
    productRoutes.setRunSettings.method,
    productRoutes.setRunSettings.path,
    bodyLimit({ maxSize: 2048 }),
    async (c) => {
      const settings = runSettingsSchema.safeParse(await c.req.json().catch(() => null));
      if (!settings.success || !(await providers.supportsRunSettings(settings.data))) {
        return c.json({ error: 'That model or effort is unavailable.' }, 400);
      }
      if (!catalog.setRunSettings(c.req.param('id'), settings.data)) {
        return c.json({ error: 'Unknown session.' }, 404);
      }
      return c.json(settings.data);
    },
  );

  app.on(
    productRoutes.setDefaultAccessMode.method,
    productRoutes.setDefaultAccessMode.path,
    bodyLimit({ maxSize: 2048 }),
    async (c) => {
      const input = accessModeInputSchema.safeParse(await c.req.json().catch(() => null));
      if (!input.success) {
        return c.json({ error: 'Invalid access mode.' }, 400);
      }
      catalog.saveDefaultAccessMode(input.data.mode);
      return c.json({ mode: input.data.mode });
    },
  );

  app.on(
    productRoutes.setAccessMode.method,
    productRoutes.setAccessMode.path,
    bodyLimit({ maxSize: 2048 }),
    async (c) => {
      const input = accessModeInputSchema.safeParse(await c.req.json().catch(() => null));
      if (!input.success) {
        return c.json({ error: 'Invalid access mode.' }, 400);
      }
      const id = c.req.param('id');
      const preset = catalog.sessionPreset(id);
      if (!preset) {
        return c.json({ error: 'Unknown session.' }, 404);
      }
      const { mode } = input.data;
      if (
        mode !== 'read-only' &&
        !availableAccessModes(capabilityMetadata, preset.capabilities).includes(mode)
      ) {
        return c.json({ error: 'That access mode is unavailable for this preset.' }, 400);
      }
      catalog.setAccessMode(id, mode);
      return c.json({ mode });
    },
  );
}

function mountLifecycleRoutes(
  app: Hono,
  catalog: WorkspaceCatalog,
  trajectory: { deleteSession(sessionId: string): void },
  activity: ReturnType<typeof observeConversationActivity>,
  isSessionBusy: (sessionId: string) => boolean,
) {
  app.on(
    productRoutes.updateConversation.method,
    productRoutes.updateConversation.path,
    bodyLimit({ maxSize: 2048 }),
    async (c) => {
      const id = c.req.param('id');
      if (!catalog.findSession(id)) {
        return c.json({ error: 'Unknown session' }, 404);
      }
      const input = updateSessionSchema.safeParse(await c.req.json().catch(() => null));
      if (!input.success) {
        return c.json({ error: 'Invalid session update.' }, 400);
      }
      if (input.data.archived === true && isSessionBusy(id)) {
        return c.json(
          { error: 'Stop the running response before archiving this conversation.' },
          409,
        );
      }
      const updated = catalog.updateSession(id, input.data);
      if (!updated) {
        return c.json({ error: 'Unknown session' }, 404);
      }
      activity.refresh();
      return c.json(updated);
    },
  );

  app.on(productRoutes.deleteConversation.method, productRoutes.deleteConversation.path, (c) => {
    const id = c.req.param('id');

    const cleanupTrajectory = () => {
      try {
        trajectory.deleteSession(id);
        catalog.markDeletionCleaned(id);
      } catch {
        return c.json(
          {
            error:
              'Conversation was removed, but execution history cleanup did not finish. Retry deletion or restart the Host to finish cleanup.',
          },
          500,
        );
      }
      return c.body(null, 204);
    };

    if (catalog.hasPendingDeletion(id)) {
      activity.clearSession(id);
      return cleanupTrajectory();
    }
    const session = catalog.findSession(id);
    if (!session) {
      return c.json({ error: 'Unknown session' }, 404);
    }
    if (!session.archivedAt) {
      return c.json({ error: 'Archive this conversation before deleting it permanently.' }, 409);
    }
    if (isSessionBusy(id)) {
      return c.json({ error: 'Stop the running response before deleting this conversation.' }, 409);
    }
    if (!catalog.deleteSession(id)) {
      return c.json({ error: 'Unknown session' }, 404);
    }
    activity.clearSession(id);
    return cleanupTrajectory();
  });

  app.on(productRoutes.removeWorkspace.method, productRoutes.removeWorkspace.path, (c) => {
    const id = c.req.param('id');
    if (!catalog.find(id)) {
      return c.json({ error: 'Workspace not found.' }, 404);
    }
    if (catalog.workspaceSessionIds(id).some(isSessionBusy)) {
      return c.json(
        { error: 'Stop running conversations in this workspace before removing it.' },
        409,
      );
    }
    catalog.removeWorkspace(id);
    activity.refresh();
    return c.body(null, 204);
  });
}

async function acceptedSubmissionId(response: Response) {
  const accepted: unknown = await response
    .clone()
    .json()
    .catch(() => undefined);
  if (
    !accepted ||
    typeof accepted !== 'object' ||
    !('submissionId' in accepted) ||
    typeof accepted.submissionId !== 'string'
  ) {
    return;
  }

  return accepted.submissionId;
}

function createPresetAgent(
  catalog: Pick<WorkspaceCatalog, 'findSession' | 'sessionPreset' | 'sessionAccessMode'>,
  capabilitiesById: ReadonlyMap<string, AgentCapability>,
  sessions: WorkspaceToolSessions,
  contextWindow: ModelProvidersService['contextWindow'],
) {
  function BelugaPresetAgent() {
    const { sessionId } = useInitialData<v.InferOutput<typeof initialData>>();
    const settings = catalog.findSession(sessionId)?.runSettings;
    if (!settings) {
      throw new Error('Choose a model for this conversation.');
    }
    useModel(settings.model, {
      thinkingLevel: settings.effort === 'default' ? undefined : settings.effort,
    });
    const preset = catalog.sessionPreset(sessionId);
    if (!preset) {
      throw new Error('The selected agent preset version is unavailable.');
    }
    const capabilities = preset.capabilities.map((id) => {
      const capability = capabilitiesById.get(id);
      if (!capability) {
        throw new Error(`Agent capability is unavailable: ${id}`);
      }
      return capability;
    });
    const cwd = sessions.workspaceRootForSession(sessionId);
    const separator = settings.model.indexOf('/');
    const window = contextWindow(
      settings.model.slice(0, separator),
      settings.model.slice(separator + 1),
    );
    const fileHooks = capabilities.flatMap((capability) => {
      const { onFiles } = capability.useContext?.(cwd, sessionId, window) ?? {};
      return onFiles ? [onFiles] : [];
    });
    const onFiles =
      fileHooks.length > 0
        ? async (paths: readonly string[], toolCallId: string, signal?: AbortSignal) => {
            for (const hook of fileHooks) {
              await hook(paths, toolCallId, signal);
            }
          }
        : undefined;
    const mode = catalog.sessionAccessMode(sessionId);
    const tools = capabilities.flatMap((capability) => {
      if (!capability.createTools || !allowsTools(capability.metadata.access, mode)) {
        return [];
      }
      const { cwd, checkPermission, authorize } = workspaceToolAccess(
        sessions,
        sessionId,
        capability.metadata,
      );
      return capability
        .createTools({ cwd, checkPermission, sessionId })
        .map((tool) => tool.bind(authorize, onFiles));
    });
    tools.forEach(useTool);
    return preset.instructions;
  }

  BelugaPresetAgent.initialData = initialData;
  BelugaPresetAgent.agentName = primaryAgentName;
  return BelugaPresetAgent;
}

function bindSession(request: Request, origin: string, id: string, message: ParsedUserSubmission) {
  const headers = new Headers(request.headers);
  headers.delete('Content-Length');
  const incoming = new URL(request.url);
  const url = new URL(origin);
  // Flue uses this request URL for the client-facing stream receipt.
  url.pathname = incoming.pathname;
  url.search = incoming.search;
  return new Request(url, {
    method: 'POST',
    headers,
    signal: request.signal,
    body: JSON.stringify({
      kind: 'user',
      body: message.body,
      ...(message.attachments.length ? { attachments: message.attachments } : {}),
      uid: message.uid,
      idempotencyKey: message.idempotencyKey,
      // Flue accepts creation data only when the request can create an instance.
      ...(typeof message.uid === 'string' ? {} : { initialData: { sessionId: id } }),
    }),
  });
}
