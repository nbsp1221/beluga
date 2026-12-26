import type {
  AccessMode as AccessModeId,
  ModelOption,
  RunSettings,
} from '@workspace/protocol/host';
import { toast } from '@workspace/ui/components/toast';
import { type ClipboardEvent, type DragEvent, useRef, useState } from 'react';
import type { ConversationClient, Session } from '../contract.js';
import type { BusySendBehavior } from '../data/busy-send-preference.js';

const COMPACT_COMMAND_PATTERN = /^\/compact(?:\s+([\s\S]*))?$/i;

export function useComposerSubmission({
  client,
  session,
  mode,
  attachmentsCount,
  blocked,
  settingsSaving,
  accessSaving,
  needsModel,
  busySendBehavior,
  editorRef,
}: {
  client: ConversationClient;
  session: Session;
  mode: string;
  attachmentsCount: number;
  blocked: boolean;
  settingsSaving: boolean;
  accessSaving: boolean;
  needsModel: boolean;
  busySendBehavior: BusySendBehavior;
  editorRef: { current: HTMLTextAreaElement | null };
}) {
  const [localSubmitting, setLocalSubmitting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState('');
  const submitting = localSubmitting || Boolean(session.submittingDraft);
  const compacting = Boolean(session.compacting);
  const submissionId = session.activeSubmissionId;
  const stopRun = client.stop;
  const canStop = Boolean(stopRun && submissionId);
  const hasDraft = Boolean(session.draft.trim()) || attachmentsCount > 0;
  const sendingBlocked = blocked || settingsSaving || accessSaving || needsModel || compacting;
  const showStopAction = canStop || stopping;
  const showProgress = stopping || compacting || (submitting && !canStop);

  const stop = async () => {
    if (!stopRun || !submissionId || stopping) {
      return;
    }

    setStopping(true);
    setError('');
    try {
      await stopRun(session.id, submissionId);
    } catch {
      setError('Could not stop the response. Try again.');
    } finally {
      setStopping(false);
    }
  };

  const send = async () => {
    if (submitting || stopping || sendingBlocked) {
      return;
    }
    if (!hasDraft) {
      if (canStop) {
        return;
      }
      setError('Write a message or attach a file before sending.');
      editorRef.current?.focus();
      return;
    }

    const trimmedDraft = session.draft.trim();
    const compactMatch = COMPACT_COMMAND_PATTERN.exec(trimmedDraft);
    if (compactMatch) {
      if (attachmentsCount > 0) {
        setError('Remove attachments before running /compact.');
        editorRef.current?.focus();
        return;
      }
      if (!client.compactSession) {
        setError('Context compaction is not available in this mode.');
        editorRef.current?.focus();
        return;
      }
      if (session.isDraft) {
        setError('Send a message before compacting context.');
        editorRef.current?.focus();
        return;
      }
      if (canStop) {
        setError('Wait for the current response to finish before compacting.');
        editorRef.current?.focus();
        return;
      }
      const submittedDraft = session.draft;
      const instructions = compactMatch[1]?.trim() || undefined;
      setLocalSubmitting(true);
      setError('');
      try {
        const result = await client.compactSession(session.id, instructions);
        const latest = client.getSnapshot().sessions.find((item) => item.id === session.id);
        if (latest?.draft === submittedDraft) {
          client.setDraft(session.id, '');
        }
        toast.add({
          title: result.compacted ? 'Context compacted' : 'Nothing to compact yet',
        });
      } catch (caught) {
        setError(
          caught instanceof Error && caught.message
            ? caught.message
            : 'Could not compact context. Try again.',
        );
      } finally {
        setLocalSubmitting(false);
        editorRef.current?.focus();
      }
      return;
    }

    setLocalSubmitting(true);
    setError('');
    const state = { accepted: false };
    try {
      if (canStop && busySendBehavior === 'stop-and-send' && stopRun && submissionId) {
        const draftKey = `${session.draft}\0${(session.draftAttachments ?? []).map((item) => item.id).join(',')}`;
        setStopping(true);
        try {
          await stopRun(session.id, submissionId);
        } catch {
          setError('Could not stop the response. Try again.');
          return;
        } finally {
          setStopping(false);
        }
        const current = client.getSnapshot().sessions.find((item) => item.id === session.id);
        const currentKey = current
          ? `${current.draft}\0${(current.draftAttachments ?? []).map((item) => item.id).join(',')}`
          : '';
        if (currentKey !== draftKey) {
          return;
        }
      }
      await client.send(session.id, {
        mode,
        attachments: [],
        onAccepted: () => {
          state.accepted = true;
          setLocalSubmitting(false);
          editorRef.current?.focus();
        },
      });
    } catch (caught) {
      setError(
        caught instanceof Error && caught.message
          ? caught.message
          : 'Unable to send this message. Try again.',
      );
    } finally {
      if (!state.accepted) {
        setLocalSubmitting(false);
        editorRef.current?.focus();
      }
    }
  };

  return {
    submitting,
    stopping,
    error,
    setError,
    canStop,
    hasDraft,
    sendingBlocked,
    showStopAction,
    showProgress,
    stop,
    send,
  };
}

export function useComposerRunSettings({
  client,
  session,
  models,
  defaultModel,
}: {
  client: ConversationClient;
  session: Session;
  models?: readonly ModelOption[];
  defaultModel?: string | null;
}) {
  const savedSettings = session.runSettings;
  const preferredModel = models?.find(({ id }) => id === defaultModel);
  const selectedModel = savedSettings
    ? models?.find(
        (item) =>
          item.id === savedSettings.model &&
          (savedSettings.effort === 'default' || item.efforts.includes(savedSettings.effort)),
      )
    : preferredModel;
  const model = selectedModel ?? preferredModel ?? models?.[0];
  const needsModel = client.mode === 'connected' && !selectedModel;
  const effort = selectedModel ? (savedSettings?.effort ?? 'default') : 'default';
  const [localSettingsSaving, setLocalSettingsSaving] = useState(false);
  const [settingsError, setSettingsError] = useState('');
  const [previewAccess, setPreviewAccess] = useState<AccessModeId>('workspace-write');
  const [localAccessSaving, setLocalAccessSaving] = useState(false);
  const settingsSaving = localSettingsSaving || Boolean(session.savingRunSettings);
  const accessSaving = localAccessSaving || Boolean(session.savingAccessMode);

  const changeRunSettings = async (settings: RunSettings) => {
    if (settingsSaving || (selectedModel?.id === settings.model && effort === settings.effort)) {
      return;
    }

    setLocalSettingsSaving(true);
    setSettingsError('');
    try {
      await client.setRunSettings?.(session.id, settings);
    } catch (reason) {
      setSettingsError(
        reason instanceof Error ? reason.message : 'Could not update model settings.',
      );
    } finally {
      setLocalSettingsSaving(false);
    }
  };

  const changeAccessMode = async (nextMode: AccessModeId) => {
    if (accessSaving) {
      return;
    }
    setLocalAccessSaving(true);
    setSettingsError('');
    try {
      await client.setAccessMode?.(session.id, nextMode);
    } catch (reason) {
      setSettingsError(reason instanceof Error ? reason.message : 'Could not update access mode.');
    } finally {
      setLocalAccessSaving(false);
    }
  };

  return {
    model,
    selectedModel,
    needsModel,
    effort,
    settingsSaving,
    settingsError,
    changeRunSettings,
    previewAccess,
    setPreviewAccess,
    accessSaving,
    changeAccessMode,
  };
}

export function useComposerFiles({
  enabled,
  onAdd,
  onDropFocus,
}: {
  enabled: boolean;
  onAdd: (files: readonly File[]) => void;
  onDropFocus: () => void;
}) {
  const dragDepthRef = useRef(0);
  const [draggingFiles, setDraggingFiles] = useState(false);

  const addFiles = (files: readonly File[]) => {
    if (enabled && files.length) {
      onAdd(files);
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!enabled) {
      return;
    }
    const fromItems = Array.from(event.clipboardData.items)
      .filter((item) => item.kind === 'file')
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    const files = fromItems.length ? fromItems : Array.from(event.clipboardData.files);
    if (!files.length) {
      return;
    }
    if (!event.clipboardData.getData('text/plain')) {
      event.preventDefault();
    }
    addFiles(files);
  };

  const hasFiles = (event: DragEvent<HTMLDivElement>) =>
    Array.from(event.dataTransfer.types).includes('Files');

  const dragHandlers = {
    onDragEnter(event: DragEvent<HTMLDivElement>) {
      if (!enabled || !hasFiles(event)) {
        return;
      }
      event.preventDefault();
      dragDepthRef.current += 1;
      setDraggingFiles(true);
    },
    onDragOver(event: DragEvent<HTMLDivElement>) {
      if (!enabled || !hasFiles(event)) {
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    },
    onDragLeave(event: DragEvent<HTMLDivElement>) {
      if (!enabled || dragDepthRef.current === 0) {
        return;
      }
      event.preventDefault();
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setDraggingFiles(false);
      }
    },
    onDrop(event: DragEvent<HTMLDivElement>) {
      if (!enabled || !hasFiles(event)) {
        return;
      }
      event.preventDefault();
      dragDepthRef.current = 0;
      setDraggingFiles(false);
      const files = Array.from(event.dataTransfer.files);
      if (files.length) {
        addFiles(files);
        onDropFocus();
      }
    },
  };

  return { draggingFiles, addFiles, onPaste, dragHandlers };
}
