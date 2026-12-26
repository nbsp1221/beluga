import { FlueApiError, FlueExecutionError } from '@flue/sdk';
import {
  type AccessMode,
  CONVERSATION_PATH,
  availableAccessModes,
  conversationFailureMessage,
  isSkillLoadFailure,
  sessionSummarySchema,
} from '@workspace/protocol/host';
import { v4 as uuid } from 'uuid';
import type { AgentPresetsClient } from '../../agent-presets/contract.js';
import type { ModelProvidersClient } from '../../model-providers/contract.js';
import type { ConnectedWorkspaceClient } from '../../workspaces/contract.js';
import type { ConversationClient, ConversationSnapshot, Session } from '../contract.js';
import { type HostRequest, HostRequestError } from '../../../transport/host-http.js';
import type { DraftBindings, UpdateSession } from './catalog-sync.js';
import type { connectConversation } from './flue-client.js';
import {
  encodeDeliveredAttachments,
  maxSubmissionSizeMessage,
  revokeDraftAttachment,
  validateSubmissionPayloadSize,
} from './attachments.js';

function isDefinitiveSubmissionRejection(error: unknown): boolean {
  return (
    error instanceof FlueApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408
  );
}

function resolveSubmittedAccessMode(
  session: Session,
  presetCatalog: ReturnType<AgentPresetsClient['getSnapshot']>,
  defaultAccessMode: AccessMode,
): AccessMode {
  const preset = presetCatalog.presets.find((item) => item.id === session.agentPresetId);
  if (!preset) {
    return 'read-only';
  }
  const accessModes = availableAccessModes(presetCatalog.capabilities, preset.capabilities);
  const candidate = session.accessMode ?? defaultAccessMode;
  return accessModes.includes(candidate) ? candidate : 'read-only';
}

function createRetryInvalidators() {
  const callbacksBySession = new Map<string, Set<() => void>>();

  return {
    invalidate(sessionId: string, except?: () => void) {
      const callbacks = callbacksBySession.get(sessionId);
      if (!callbacks) {
        return;
      }
      const remaining = new Set<() => void>();
      for (const callback of callbacks) {
        if (callback === except) {
          remaining.add(callback);
        } else {
          callback();
        }
      }
      if (remaining.size > 0) {
        callbacksBySession.set(sessionId, remaining);
      } else {
        callbacksBySession.delete(sessionId);
      }
    },
    register(sessionId: string, callback?: () => void) {
      if (!callback) {
        return;
      }
      const callbacks = callbacksBySession.get(sessionId) ?? new Set();
      callbacks.add(callback);
      callbacksBySession.set(sessionId, callbacks);
    },
    remove(sessionId: string, callback?: () => void) {
      if (callback) {
        callbacksBySession.get(sessionId)?.delete(callback);
      }
    },
  };
}

export function createDraftLockState(draftBindings: DraftBindings, update: UpdateSession) {
  const activeFirstSends = new Map<string, { token: symbol; accessMode: AccessMode }>();

  const isActive = (id: string) => activeFirstSends.has(id);
  const isLocked = (id: string) => draftBindings.has(id) || activeFirstSends.has(id);

  const getBoundAccessMode = (id: string) =>
    draftBindings.get(id)?.accessMode ?? activeFirstSends.get(id)?.accessMode;

  const sync = (id: string) => {
    const locked = isLocked(id);
    const submittingDraft = isActive(id);
    const boundAccessMode = getBoundAccessMode(id);
    update(id, (draft) =>
      Boolean(draft.savingDraft) === locked &&
      Boolean(draft.submittingDraft) === submittingDraft &&
      draft.boundAccessMode === boundAccessMode
        ? draft
        : { ...draft, savingDraft: locked, submittingDraft, boundAccessMode },
    );
  };

  return {
    isActive,
    isLocked,
    getBoundAccessMode,
    acquire(id: string, accessMode: AccessMode): symbol {
      const token = Symbol('first-send');
      activeFirstSends.set(id, { token, accessMode });
      sync(id);
      return token;
    },
    release(id: string, token: symbol, shouldSync = true) {
      if (activeFirstSends.get(id)?.token !== token) {
        return;
      }
      activeFirstSends.delete(id);
      if (shouldSync) {
        sync(id);
      }
    },
  };
}

export type DraftLockState = ReturnType<typeof createDraftLockState>;

export interface SubmissionClientDeps {
  signal: AbortSignal;
  request: HostRequest;
  connect: (id: string) => ReturnType<typeof connectConversation>;
  draftBindings: DraftBindings;
  draftLock: DraftLockState;
  workspaces: ConnectedWorkspaceClient;
  getSnapshot: () => ConversationSnapshot;
  update: UpdateSession;
  agentPresets: AgentPresetsClient;
  modelProviders: ModelProvidersClient;
  onSessionCreated: () => void;
  onDraftCommitted?: (id: string, workspaceId: string | null, draftText: string) => void;
  onDraftCleared?: (id: string) => void;
  onDraftRestored?: (id: string, text: string) => void;
  refreshCatalog: () => Promise<void>;
  refreshActive: (id: string) => void;
}

export function createSubmissionClient({
  signal,
  request,
  connect,
  draftBindings,
  draftLock,
  workspaces,
  getSnapshot,
  update,
  agentPresets,
  modelProviders,
  onSessionCreated,
  onDraftCommitted,
  onDraftCleared,
  onDraftRestored,
  refreshCatalog,
  refreshActive,
}: SubmissionClientDeps): Pick<ConversationClient, 'send' | 'stop'> & {
  retireAttachment: (sessionId: string, attachmentId: string) => void;
  clearSession: (sessionId: string) => void;
} {
  const pendingDeliveries = new Map<
    string,
    { fingerprint: string; key: string; attachmentIds: readonly string[]; accepted?: boolean }
  >();
  const retryingSessions = new Set<string>();
  const retries = createRetryInvalidators();

  async function saveDraftSession(
    id: string,
    session: Session,
    submittedAccessMode: AccessMode,
    firstSendToken: symbol,
  ) {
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
    // Revalidate the synchronously captured effective permission downward only (never escalate).
    const binding = draftBindings.get(id) ?? {
      id,
      workspaceId: session.workspaceId,
      agentPresetId: preset.id,
      agentPresetVersion: preset.version,
      accessMode: accessModes.includes(submittedAccessMode) ? submittedAccessMode : 'read-only',
      runSettings:
        session.runSettings ??
        (defaultModel ? { model: defaultModel, effort: 'default' } : undefined),
    };

    draftBindings.set(id, binding);
    update(id, (draft) => ({
      ...draft,
      boundAccessMode: binding.accessMode,
      savingDraft: true,
      submittingDraft: draftLock.isActive(id),
    }));
    try {
      const created = sessionSummarySchema.parse(await request(CONVERSATION_PATH, binding));
      draftBindings.delete(id);
      onSessionCreated();
      const latestDraft =
        getSnapshot().sessions.find((item) => item.id === id)?.draft ?? session.draft;
      onDraftCommitted?.(id, session.workspaceId, latestDraft);
      const workspaceRemoved = !workspaces
        .getSnapshot()
        .some((item) => item.id === created.workspaceId);
      update(id, (draft) => ({
        ...draft,
        ...created,
        isDraft: false,
        boundAccessMode: undefined,
        savingDraft: draftLock.isLocked(id),
        submittingDraft: draftLock.isActive(id),
        ...(workspaceRemoved
          ? { archivedAt: created.archivedAt ?? new Date().toISOString(), pinnedAt: null }
          : {}),
      }));
      if (workspaceRemoved) {
        void refreshCatalog().catch(() => undefined);
      }
    } catch (error) {
      // An uncertain transport outcome keeps the original binding until the Host catalog confirms
      // whether the session committed or can be released as a detached draft.
      const workspaceRemoved = !workspaces
        .getSnapshot()
        .some((item) => item.id === binding.workspaceId);
      if (error instanceof HostRequestError) {
        draftBindings.delete(id);
        draftLock.release(id, firstSendToken);
        if (error.status === 409) {
          await Promise.allSettled([agentPresets.refresh(), refreshCatalog()]);
        }
      } else if (workspaceRemoved) {
        draftLock.release(id, firstSendToken);
        void refreshCatalog().catch(() => undefined);
      }
      throw error;
    }
  }

  return {
    retireAttachment(sessionId, attachmentId) {
      if (pendingDeliveries.get(sessionId)?.attachmentIds.includes(attachmentId)) {
        pendingDeliveries.delete(sessionId);
      }
    },
    clearSession(sessionId) {
      pendingDeliveries.delete(sessionId);
      retryingSessions.delete(sessionId);
      retries.invalidate(sessionId);
    },
    async send(id, options) {
      // Single-flight guard: never allow overlapping concurrent sends while a draft creation is in flight.
      if (draftLock.isActive(id)) {
        return;
      }
      const snapshot = getSnapshot();
      if (options.attachments.length) {
        throw new Error('Attachments must be added through the session draft.');
      }
      const session = snapshot.sessions.find((session) => session.id === id);
      const directText = options.text !== undefined;
      if (directText && retryingSessions.has(id)) {
        return;
      }
      const text = (directText ? options.text : session?.draft)?.trim() ?? '';
      const draftAttachments = directText ? [] : (session?.draftAttachments ?? []);
      if (!session || (!text && !draftAttachments.length)) {
        return;
      }
      // Register before throw guards so blocked-retry toasts (e.g. savingRunSettings) are tracked for invalidation.
      retries.register(id, options.onSuperseded);
      if (session.savingRunSettings || session.savingAccessMode) {
        throw new Error('Wait for model or permission changes to finish before sending.');
      }
      if (session.compacting) {
        throw new Error('Wait for context compaction to finish before sending.');
      }
      const payloadError = validateSubmissionPayloadSize(text, draftAttachments);
      if (payloadError) {
        throw new Error(payloadError);
      }

      if (directText) {
        retryingSessions.add(id);
        update(id, (item) => (item.retrying ? item : { ...item, retrying: true }));
      }
      try {
        // Single-slot per-session delivery key: reuse for matching retry, restore on pre-send error.
        const attachmentIds = draftAttachments.map((item) => item.id);
        const fingerprint = `${text}\0${attachmentIds.join(',')}`;
        const existing = pendingDeliveries.get(id);
        const reused = existing?.fingerprint === fingerprint;
        const delivery = reused ? existing : { fingerprint, key: uuid(), attachmentIds };
        const replaced = reused ? undefined : existing;
        pendingDeliveries.set(id, delivery);

        const submittedAccessMode = session.isDraft
          ? (draftBindings.get(id)?.accessMode ??
            resolveSubmittedAccessMode(
              session,
              agentPresets.getSnapshot(),
              snapshot.defaultAccessMode ?? 'read-only',
            ))
          : undefined;
        const firstSendToken = submittedAccessMode
          ? draftLock.acquire(id, submittedAccessMode)
          : undefined;

        let deliveredAttachments: Awaited<ReturnType<typeof encodeDeliveredAttachments>>;
        try {
          deliveredAttachments = draftAttachments.length
            ? await encodeDeliveredAttachments(draftAttachments)
            : [];
          if (
            submittedAccessMode &&
            firstSendToken &&
            getSnapshot().sessions.find((item) => item.id === id)?.isDraft
          ) {
            await saveDraftSession(id, session, submittedAccessMode, firstSendToken);
          }
        } catch (error) {
          if (!reused && pendingDeliveries.get(id) === delivery) {
            if (replaced && !replaced.accepted) {
              pendingDeliveries.set(id, replaced);
            } else {
              pendingDeliveries.delete(id);
            }
          }
          if (firstSendToken) {
            draftLock.release(id, firstSendToken);
          }
          throw error;
        }

        // Only invalidate prior retry actions once local preparation succeeds and the payload reaches transport.
        retries.invalidate(id, options.onSuperseded);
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
          if (
            !reused &&
            isDefinitiveSubmissionRejection(error) &&
            pendingDeliveries.get(id) === delivery
          ) {
            pendingDeliveries.delete(id);
          }
          if (firstSendToken) {
            draftLock.release(id, firstSendToken);
          }
          throw formatSubmissionError(error);
        }

        delivery.accepted = true;
        retries.remove(id, options.onSuperseded);
        retries.invalidate(id);
        if (firstSendToken) {
          draftLock.release(id, firstSendToken, false);
        }
        const sentIds = new Set(draftAttachments.map((item) => item.id));
        const currentDelivery = pendingDeliveries.get(id);
        if (
          currentDelivery === delivery ||
          currentDelivery?.attachmentIds.some((attId) => sentIds.has(attId))
        ) {
          pendingDeliveries.delete(id);
        }
        for (const item of draftAttachments) {
          revokeDraftAttachment(item);
        }
        const queuedSubmissionId = receipt.submissionId;
        const clearedDraft = applyAcceptedSubmission({
          id,
          text,
          directText,
          draftAttachments,
          sentIds,
          queuedSubmissionId,
          draftLock,
          update,
        });
        if (clearedDraft) {
          onDraftCleared?.(id);
        }
        refreshActive(id);
        options.onAccepted?.();

        await waitForSubmissionSettlement({
          client,
          receipt,
          signal,
          id,
          text,
          directText,
          queuedSubmissionId,
          update,
          onDraftRestored,
        });
      } finally {
        if (directText) {
          retryingSessions.delete(id);
          update(id, (item) => (item.retrying ? { ...item, retrying: false } : item));
        }
      }
    },
    async stop(id, submissionId) {
      const client = connect(id);
      const { aborted } = await client.abort({ signal });
      if (aborted) {
        update(id, (current) =>
          current.queuedMessages?.length ? { ...current, queuedMessages: undefined } : current,
        );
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

async function waitForSubmissionSettlement({
  client,
  receipt,
  signal,
  id,
  text,
  directText,
  queuedSubmissionId,
  update,
  onDraftRestored,
}: {
  client: ReturnType<typeof connectConversation>;
  receipt: Awaited<ReturnType<ReturnType<typeof connectConversation>['send']>>;
  signal: AbortSignal;
  id: string;
  text: string;
  directText: boolean;
  queuedSubmissionId: string | undefined;
  update: UpdateSession;
  onDraftRestored?: (id: string, text: string) => void;
}) {
  try {
    await client.wait(receipt, { signal });
  } catch (error) {
    if (!directText && error instanceof FlueExecutionError && isSkillLoadFailure(error.error)) {
      const state = { restored: false };
      update(id, (session) => {
        if (session.draft) {
          return session;
        }
        state.restored = true;
        return { ...session, draft: text };
      });
      if (state.restored) {
        onDraftRestored?.(id, text);
      }
    }
    if (
      !(
        error instanceof FlueExecutionError &&
        (error.failure === 'aborted' || conversationFailureMessage(error.error))
      )
    ) {
      throw error;
    }
  } finally {
    if (queuedSubmissionId) {
      update(id, (current) => {
        if (!current.queuedMessages?.some((item) => item.submissionId === queuedSubmissionId)) {
          return current;
        }
        const remaining = current.queuedMessages.filter(
          (item) => item.submissionId !== queuedSubmissionId,
        );
        return {
          ...current,
          queuedMessages: remaining.length ? remaining : undefined,
        };
      });
    }
  }
}

function applyAcceptedSubmission({
  id,
  text,
  directText,
  draftAttachments,
  sentIds,
  queuedSubmissionId,
  draftLock,
  update,
}: {
  id: string;
  text: string;
  directText: boolean;
  draftAttachments: readonly NonNullable<Session['draftAttachments']>[number][];
  sentIds: ReadonlySet<string>;
  queuedSubmissionId: string | undefined;
  draftLock: DraftLockState;
  update: UpdateSession;
}): boolean {
  const state = { cleared: false };
  update(id, (current) => {
    const shouldClearDraft = !directText && current.draft.trim() === text;
    if (shouldClearDraft) {
      state.cleared = true;
    }
    const shouldQueueIndicator =
      Boolean(current.activeSubmissionId) &&
      Boolean(queuedSubmissionId) &&
      current.activeSubmissionId !== queuedSubmissionId &&
      !(current.queuedMessages ?? []).some((item) => item.submissionId === queuedSubmissionId);
    return {
      ...current,
      savingDraft: draftLock.isLocked(id),
      submittingDraft: draftLock.isActive(id),
      draft: shouldClearDraft ? '' : current.draft,
      draftAttachments: (current.draftAttachments ?? []).filter((item) => !sentIds.has(item.id)),
      ...(queuedSubmissionId && shouldQueueIndicator
        ? {
            queuedMessages: [
              ...(current.queuedMessages ?? []),
              {
                submissionId: queuedSubmissionId,
                text,
                attachmentCount: draftAttachments.length,
              },
            ],
          }
        : {}),
    };
  });
  return state.cleared;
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
