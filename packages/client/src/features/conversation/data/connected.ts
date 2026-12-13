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

function emptySavedSession(session: Omit<Session, 'messages' | 'draft'>): Session {
  return {
    ...session,
    messages: [],
    draft: '',
    draftAttachments: [],
  };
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

  const draftBindings: DraftBindings = new Map();

  const connect = (id: string) => connectConversation(id, fetchHost, prefix);

  let activeObservation: { id: string; refresh(): void } | undefined;
  const usageEpochs = new Map<string, number>();

  const usageEpoch = (id: string) => usageEpochs.get(id) ?? 0;

  const submission = createSubmissionClient({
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
  });

  const draftAttachmentActions = createDraftAttachmentActions(
    signal,
    getSnapshot,
    update,
    (sessionId, attachmentId) => submission.retireAttachment(sessionId, attachmentId),
  );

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
    send: submission.send,
    stop: submission.stop,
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

interface PendingDelivery {
  key: string;
  seq: number;
  attachmentIds: readonly string[];
  inFlight: number;
  uncertain: boolean;
  retired: boolean;
}

interface SessionDeliveries {
  nextSeq: number;
  acceptedSeq: number;
  entries: Map<string, PendingDelivery>;
}

function createDeliveryRegistry() {
  const sessions = new Map<string, SessionDeliveries>();

  function cleanupSession(sessionId: string, state: SessionDeliveries) {
    if (state.entries.size === 0) {
      sessions.delete(sessionId);
    }
  }

  return {
    reserve(sessionId: string, fingerprint: string, attachmentIds: readonly string[]) {
      let state = sessions.get(sessionId);
      if (!state) {
        state = { nextSeq: 0, acceptedSeq: 0, entries: new Map() };
        sessions.set(sessionId, state);
      }
      const existing = state.entries.get(fingerprint);
      const entry =
        existing && !existing.retired && existing.seq > state.acceptedSeq
          ? existing
          : {
              key: uuid(),
              seq: (state.nextSeq += 1),
              attachmentIds,
              inFlight: 0,
              uncertain: false,
              retired: false,
            };
      entry.inFlight += 1;
      state.entries.set(fingerprint, entry);
      return entry;
    },
    releaseFailure(
      sessionId: string,
      fingerprint: string,
      entry: PendingDelivery,
      uncertain: boolean,
    ) {
      entry.inFlight = Math.max(0, entry.inFlight - 1);
      const state = sessions.get(sessionId);
      if (!state) {
        return;
      }
      const superseded = entry.retired || entry.seq <= state.acceptedSeq;
      if (uncertain && !superseded) {
        entry.uncertain = true;
      }
      if (
        (superseded || (!entry.uncertain && entry.inFlight === 0)) &&
        state.entries.get(fingerprint) === entry
      ) {
        state.entries.delete(fingerprint);
        cleanupSession(sessionId, state);
      }
    },
    complete(sessionId: string, fingerprint: string, entry: PendingDelivery) {
      entry.inFlight = Math.max(0, entry.inFlight - 1);
      const state = sessions.get(sessionId);
      if (!state) {
        return;
      }
      state.acceptedSeq = Math.max(state.acceptedSeq, entry.seq);
      if (state.entries.get(fingerprint) === entry) {
        state.entries.delete(fingerprint);
      }
      // Retire only deliveries superseded by this accepted turn; preserve newer reservations.
      for (const [key, other] of state.entries) {
        if (other.seq <= state.acceptedSeq) {
          other.retired = true;
          state.entries.delete(key);
        }
      }
      cleanupSession(sessionId, state);
    },
    retireAttachment(sessionId: string, attachmentId: string) {
      const state = sessions.get(sessionId);
      if (!state) {
        return;
      }
      for (const [key, entry] of state.entries) {
        if (entry.attachmentIds.includes(attachmentId)) {
          entry.retired = true;
          state.entries.delete(key);
        }
      }
      cleanupSession(sessionId, state);
    },
  };
}

function createFirstSendLocks(draftBindings: DraftBindings, update: UpdateSession) {
  const active = new Map<string, Set<symbol>>();

  return {
    acquire(sessionId: string, wasDraft: boolean): symbol | undefined {
      if (!wasDraft && !active.has(sessionId)) {
        return undefined;
      }
      let tokens = active.get(sessionId);
      if (!tokens) {
        tokens = new Set();
        active.set(sessionId, tokens);
      }
      const token = Symbol('first-send');
      tokens.add(token);
      update(sessionId, (draft) => (draft.savingDraft ? draft : { ...draft, savingDraft: true }));
      return token;
    },
    release(sessionId: string, token: symbol | undefined) {
      if (!token) {
        return;
      }
      const tokens = active.get(sessionId);
      if (!tokens?.delete(token)) {
        return;
      }
      if (tokens.size === 0) {
        active.delete(sessionId);
        if (!draftBindings.has(sessionId)) {
          update(sessionId, (draft) =>
            draft.savingDraft ? { ...draft, savingDraft: false } : draft,
          );
        }
      }
    },
    complete(sessionId: string, token: symbol | undefined) {
      if (!token) {
        return;
      }
      active.delete(sessionId);
    },
  };
}

function isDefinitiveSubmissionRejection(error: unknown): boolean {
  return (
    error instanceof FlueApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408
  );
}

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
}): Pick<ConversationClient, 'send' | 'stop'> & {
  retireAttachment(sessionId: string, attachmentId: string): void;
} {
  const deliveries = createDeliveryRegistry();
  const firstSendLocks = createFirstSendLocks(draftBindings, update);

  async function saveDraftSession(id: string, session: Session, onRejected?: () => void) {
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
        onRejected?.();
        if (error.status === 409) {
          await agentPresets.refresh().catch(() => undefined);
        }
      }
      throw error;
    }
  }

  return {
    retireAttachment: (sessionId, attachmentId) =>
      deliveries.retireAttachment(sessionId, attachmentId),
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

      const attachmentIds = draftAttachments.map((item) => item.id);
      const fingerprint = `${text}\0${attachmentIds.join(',')}`;
      const delivery = deliveries.reserve(id, fingerprint, attachmentIds);
      const lockToken = firstSendLocks.acquire(id, Boolean(session.isDraft));

      let deliveredAttachments: Awaited<ReturnType<typeof encodeDeliveredAttachments>>;
      try {
        deliveredAttachments = draftAttachments.length
          ? await encodeDeliveredAttachments(draftAttachments)
          : [];
        if (getSnapshot().sessions.find((item) => item.id === id)?.isDraft) {
          await saveDraftSession(id, session, () => firstSendLocks.release(id, lockToken));
        }
      } catch (error) {
        deliveries.releaseFailure(id, fingerprint, delivery, false);
        firstSendLocks.release(id, lockToken);
        throw error;
      }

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
        deliveries.releaseFailure(
          id,
          fingerprint,
          delivery,
          !isDefinitiveSubmissionRejection(error),
        );
        firstSendLocks.release(id, lockToken);
        throw formatSubmissionError(error);
      }

      firstSendLocks.complete(id, lockToken);
      deliveries.complete(id, fingerprint, delivery);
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
