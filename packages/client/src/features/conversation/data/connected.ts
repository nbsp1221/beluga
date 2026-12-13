import { FlueApiError, FlueExecutionError } from '@flue/sdk';
import {
  AGENT_SKILLS_PATH,
  CONVERSATION_PATH,
  type SessionSummary,
  accessModeInputSchema,
  availableAccessModes,
  conversationCatalogSchema,
  conversationFailureMessage,
  conversationUsageSchema,
  isSkillLoadFailure,
  runSettingsSchema,
  sessionSummarySchema,
  skillListingSchema,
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
import { activeSubmissionId, connectConversation, conversationMessages } from './flue-client.js';

export async function loadConversationCatalog(request: HostRequest) {
  return conversationCatalogSchema.parse(await request(CONVERSATION_PATH));
}

export function createConnectedConversation({
  signal,
  request,
  fetchHost,
  prefix,
  workspaceStorageKey = 'beluga:last-workspace',
  sessions,
  workspaces,
  agentPresets,
  modelProviders,
}: {
  signal: AbortSignal;
  request: HostRequest;
  fetchHost: typeof fetch;
  prefix?: string;
  workspaceStorageKey?: string;
  sessions: readonly SessionSummary[];
  workspaces: ConnectedWorkspaceClient;
  agentPresets: AgentPresetsClient;
  modelProviders: ModelProvidersClient;
}): ConversationClient {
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
      sessions.find((session) => !session.isDraft)?.workspaceId ??
      catalog.at(-1)?.id ??
      null
    );
  };

  const emptySavedSession = (session: Omit<Session, 'messages' | 'draft'>): Session => ({
    ...session,
    messages: [],
    draft: '',
    draftAttachments: [],
  });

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
  });
  const activity = createConversationActivity(signal, fetchHost, request);
  let refreshingCatalog = false;

  async function refreshMissingSessions() {
    if (refreshingCatalog || signal.aborted) {
      return;
    }

    const observed = activity.getSnapshot();
    const known = new Set(getSnapshot().sessions.map(({ id }) => id));
    if (Object.keys(observed).every((id) => known.has(id))) {
      return;
    }

    refreshingCatalog = true;
    try {
      const catalog = await loadConversationCatalog(request);
      signal.throwIfAborted();

      workspaces.merge(catalog.workspaces);
      const current = getSnapshot();
      const local = new Map(current.sessions.map((session) => [session.id, session]));
      if (catalog.sessions.some(({ id }) => !local.has(id))) {
        const saved = new Set(catalog.sessions.map(({ id }) => id));
        publish({
          ...current,
          sessions: [
            ...current.sessions.filter(({ id }) => !saved.has(id)),
            ...catalog.sessions.map(
              (session) => local.get(session.id) ?? emptySavedSession(session),
            ),
          ],
        });
      }
    } catch {
      // The next activity update or reconnect can retry a failed catalog read.
    } finally {
      refreshingCatalog = false;
      if (observed !== activity.getSnapshot()) {
        void refreshMissingSessions();
      }
    }
  }

  activity.subscribe(() => void refreshMissingSessions());

  const update = (id: string, change: (session: Session) => Session) => {
    const snapshot = getSnapshot();
    publish({
      ...snapshot,
      sessions: snapshot.sessions.map((session) => (session.id === id ? change(session) : session)),
    });
  };

  const draftAttachmentActions = createDraftAttachmentActions(signal, getSnapshot, update);

  const draftBindings: DraftBindings = new Map();

  const connect = (id: string) => connectConversation(id, fetchHost, prefix);

  let activeObservation: { id: string; refresh(): void } | undefined;
  const usageEpochs = new Map<string, number>();

  const usageEpoch = (id: string) => usageEpochs.get(id) ?? 0;

  return {
    mode: 'connected',
    initialSessionId: initial.id,
    activity,
    getSnapshot,
    subscribe,
    async listSkills(session, signal) {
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
        await request(`${AGENT_SKILLS_PATH}?${params}`, undefined, 'GET', signal),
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
            : 'read-only',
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
      update(id, (item) => {
        if (item.runSettings?.model === runSettings.model) {
          return { ...item, runSettings };
        }
        usageEpochs.set(id, usageEpoch(id) + 1);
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
      update(id, (item) => ({ ...item, accessMode }));
    },
    setDraft(id, draft) {
      update(id, (session) => ({ ...session, draft }));
    },
    ...draftAttachmentActions,
    observeSession(id) {
      rememberWorkspace(
        getSnapshot().sessions.find((session) => session.id === id)?.workspaceId ?? null,
      );

      const observation = connect(id).observe({
        signal,
        live: 'sse',
      });
      const current = { id, refresh: () => observation.refresh() };
      activeObservation = current;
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
        update(id, (session) => ({
          ...session,
          title: session.title ?? firstTitle ?? null,
          messages,
          activeSubmissionId: submissionId,
          completedSubmissionId,
        }));
      });

      return () => {
        unsubscribe();
        observation.close();
        if (activeObservation === current) {
          activeObservation = undefined;
        }
      };
    },
    observeUsage(id) {
      const controller = new AbortController();
      const stopSignal = AbortSignal.any([signal, controller.signal]);
      const path = `${CONVERSATION_PATH}/${encodeURIComponent(id)}/usage`;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let etag: string | null = null;
      let previousEpoch: number | undefined;

      async function refresh() {
        const epoch = usageEpoch(id);
        try {
          const response = await fetchHost(path, {
            signal: stopSignal,
            ...(etag && epoch === previousEpoch ? { headers: { 'If-None-Match': etag } } : {}),
          });
          if (response.ok) {
            const usage = conversationUsageSchema.parse(await response.json());
            if (!stopSignal.aborted && epoch === usageEpoch(id)) {
              etag = response.headers.get('ETag');
              previousEpoch = epoch;
              update(id, (session) => ({ ...session, usage }));
            }
          }
        } catch {
          // Keep the last known counts while the connection recovers.
        } finally {
          if (!stopSignal.aborted) {
            timer = setTimeout(() => void refresh(), 1500);
          }
        }
      }

      void refresh();
      return () => {
        controller.abort();
        clearTimeout(timer);
      };
    },
    ...createSubmissionClient({
      signal,
      request,
      connect,
      draftBindings,
      getSnapshot,
      update,
      agentPresets,
      modelProviders,
      refreshActive: (id) => {
        if (activeObservation?.id === id) {
          activeObservation.refresh();
        }
      },
    }),
  };
}

type UpdateSession = (id: string, change: (session: Session) => Session) => void;

function firstMessageTitle(messages: readonly Session['messages'][number][]): string | undefined {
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

function createDraftAttachmentActions(
  signal: AbortSignal,
  getSnapshot: () => ConversationSnapshot,
  update: UpdateSession,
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
      update(id, (item) => ({
        ...item,
        draftAttachments: (item.draftAttachments ?? []).filter((att) => att.id !== attachmentId),
      }));
    },
  };
}

type DraftBindings = Map<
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

function createSubmissionClient({
  signal,
  request,
  connect,
  draftBindings,
  getSnapshot,
  update,
  agentPresets,
  modelProviders,
  refreshActive,
}: {
  signal: AbortSignal;
  request: HostRequest;
  connect: (id: string) => ReturnType<typeof connectConversation>;
  draftBindings: DraftBindings;
  getSnapshot: () => ConversationSnapshot;
  update: UpdateSession;
  agentPresets: AgentPresetsClient;
  modelProviders: ModelProvidersClient;
  refreshActive: (id: string) => void;
}): Pick<ConversationClient, 'send' | 'stop'> {
  const pendingDeliveries = new Map<
    string,
    { key: string; preflightCount: number; sent: boolean }
  >();
  const draftLocks = new Map<string, symbol>();

  async function saveDraftSession(id: string, session: Session) {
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
    const binding = draftBindings.get(id) ?? {
      id,
      workspaceId: session.workspaceId,
      agentPresetId: preset.id,
      agentPresetVersion: preset.version,
      accessMode:
        session.accessMode && accessModes.includes(session.accessMode)
          ? session.accessMode
          : 'read-only',
      runSettings:
        session.runSettings ??
        (defaultModel ? { model: defaultModel, effort: 'default' } : undefined),
    };

    draftBindings.set(id, binding);
    update(id, (draft) => ({ ...draft, savingDraft: true }));
    try {
      const created = sessionSummarySchema.parse(await request(CONVERSATION_PATH, binding));
      draftBindings.delete(id);
      update(id, (draft) => ({
        ...draft,
        ...created,
        isDraft: false,
        // Keep savingDraft active until the first Flue submission is accepted.
        savingDraft: true,
      }));
    } catch (error) {
      // An uncertain transport outcome keeps the original binding available for retry.
      if (error instanceof HostRequestError) {
        draftBindings.delete(id);
        update(id, (draft) => ({ ...draft, savingDraft: false }));
        if (error.status === 409) {
          await agentPresets.refresh().catch(() => undefined);
        }
      }
      throw error;
    }
  }

  return {
    async send(id, options) {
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

      // Reserve the delivery key per (session, fingerprint) synchronously before async
      // encoding so overlapping retries share the key without clobbering earlier uncertain sends.
      const fingerprint = `${text}\0${draftAttachments.map((item) => item.id).join(',')}`;
      const deliveryKey = `${id}\0${fingerprint}`;
      const delivery = pendingDeliveries.get(deliveryKey) ?? {
        key: uuid(),
        preflightCount: 0,
        sent: false,
      };
      delivery.preflightCount += 1;
      pendingDeliveries.set(deliveryKey, delivery);

      // Acquire an owned first-send configuration lock synchronously before reading attachment bytes.
      const wasDraft = Boolean(session.isDraft);
      const lockToken = wasDraft ? Symbol('draft-lock') : undefined;
      if (lockToken) {
        draftLocks.set(id, lockToken);
        if (!session.savingDraft) {
          update(id, (draft) => ({ ...draft, savingDraft: true }));
        }
      }

      let deliveredAttachments: Awaited<ReturnType<typeof encodeDeliveredAttachments>>;
      try {
        deliveredAttachments = draftAttachments.length
          ? await encodeDeliveredAttachments(draftAttachments)
          : [];
        if (getSnapshot().sessions.find((item) => item.id === id)?.isDraft) {
          await saveDraftSession(id, session);
        }
      } catch (error) {
        delivery.preflightCount = Math.max(0, delivery.preflightCount - 1);
        if (
          !delivery.sent &&
          delivery.preflightCount === 0 &&
          pendingDeliveries.get(deliveryKey) === delivery
        ) {
          pendingDeliveries.delete(deliveryKey);
        }
        if (lockToken && draftLocks.get(id) === lockToken) {
          draftLocks.delete(id);
          if (!draftBindings.has(id)) {
            update(id, (draft) =>
              draft.isDraft && draft.savingDraft ? { ...draft, savingDraft: false } : draft,
            );
          }
        }
        throw error;
      }

      delivery.preflightCount = Math.max(0, delivery.preflightCount - 1);
      delivery.sent = true;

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
        if (lockToken && draftLocks.get(id) === lockToken) {
          draftLocks.delete(id);
          update(id, (current) =>
            current.savingDraft ? { ...current, savingDraft: false } : current,
          );
        } else if (wasDraft && !draftLocks.has(id)) {
          update(id, (current) =>
            current.savingDraft ? { ...current, savingDraft: false } : current,
          );
        }
        throw formatSubmissionError(error);
      }

      if (lockToken && draftLocks.get(id) === lockToken) {
        draftLocks.delete(id);
      }
      if (pendingDeliveries.get(deliveryKey) === delivery) {
        pendingDeliveries.delete(deliveryKey);
      }
      const sentIds = new Set(draftAttachments.map((item) => item.id));
      for (const item of draftAttachments) {
        revokeDraftAttachment(item);
      }
      update(id, (session) => ({
        ...session,
        ...(session.savingDraft ? { savingDraft: false } : {}),
        draft: session.draft.trim() === text ? '' : session.draft,
        draftAttachments: (session.draftAttachments ?? []).filter((item) => !sentIds.has(item.id)),
      }));
      refreshActive(id);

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
      }
    },
    async stop(id, submissionId) {
      const client = connect(id);
      const { aborted } = await client.abort({ signal });
      if (aborted) {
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
