import {
  ATTACHMENT_ACCEPT,
  type AccessMode as AccessModeId,
  type ModelOption,
  type RunSettings,
} from '@workspace/protocol/host';
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
} from '@workspace/ui/components/attachment';
import { Badge } from '@workspace/ui/components/badge';
import { Button } from '@workspace/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@workspace/ui/components/dialog';
import { Field, FieldError, FieldLabel } from '@workspace/ui/components/field';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@workspace/ui/components/select';
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@workspace/ui/components/sheet';
import { ShellButton } from '@workspace/ui/components/shell-button';
import { Spinner } from '@workspace/ui/components/spinner';
import { Textarea } from '@workspace/ui/components/textarea';
import { ArrowUp, FileText, Plus, SlidersHorizontal, Square, X } from 'lucide-react';
import {
  type ClipboardEvent,
  type DragEvent,
  type ReactNode,
  useId,
  useRef,
  useState,
} from 'react';
import type { ConversationClient, DraftAttachment, QueuedMessage, Session } from '../contract.js';
import { useLayout } from '../../../workbench/contract.js';
import { formatAttachmentSize } from '../data/attachments.js';
import { type BusySendBehavior, useBusySendBehavior } from '../data/busy-send-preference.js';
import { AccessMode, previewAccessModes, resolveComposerAccessMode } from './access-mode.js';
import { MentionSuggestions, useMentionSuggestions } from './mention-suggestions.js';
import { ModelMenu, effortLabels } from './model-menu.js';
import { SkillSuggestions, useSkillSuggestions } from './skill-suggestions.js';

const editorInset = 'px-1.5 py-1.5';
const caretNavigationKeys = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End']);

export function Composer({
  client,
  session,
  mode,
  skillsEnabled,
  blocked,
  workspacePicker,
  accessModes,
  defaultAccessMode,
  hostLabel,
  models,
  defaultModel,
  onModeChange,
}: {
  client: ConversationClient;
  session: Session;
  mode: string;
  skillsEnabled: boolean;
  blocked: boolean;
  workspacePicker?: {
    open: boolean;
    onOpen(this: void): void;
  };
  accessModes: readonly AccessModeId[];
  defaultAccessMode?: AccessModeId;
  hostLabel?: string;
  models?: readonly ModelOption[];
  defaultModel?: string | null;
  onModeChange(this: void, mode: string): void;
}) {
  const { mobile, viewportHeight } = useLayout();
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const busySendBehavior = useBusySendBehavior();
  const attachments = session.draftAttachments ?? [];
  const queuedMessages = session.queuedMessages ?? [];
  const [previewAttachment, setPreviewAttachment] = useState<DraftAttachment | null>(null);

  const {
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
  } = useComposerRunSettings({ client, session, models, defaultModel });

  const submission = useComposerSubmission({
    client,
    session,
    mode,
    attachmentsCount: attachments.length,
    blocked,
    settingsSaving,
    accessSaving,
    needsModel,
    busySendBehavior,
    editorRef,
  });
  const { submitting, error, setError } = submission;

  const showSkillSuggestions = skillsEnabled && !workspacePicker && !submitting;
  const skills = useSkillSuggestions(client, session, showSkillSuggestions);
  const showMentionSuggestions =
    !workspacePicker && !submitting && Boolean(session.workspaceId && client.listWorkspaceFiles);
  const mentions = useMentionSuggestions(client, session, showMentionSuggestions, editorRef);

  const preview = client.mode === 'demo';
  const { value: displayedAccessMode, options: displayedAccessOptions } = resolveComposerAccessMode(
    session.accessMode,
    session.boundAccessMode,
    accessModes,
    defaultAccessMode,
  );
  const accessMode = preview ? (
    <AccessMode
      mobile={mobile}
      value={previewAccess}
      options={previewAccessModes}
      onChange={setPreviewAccess}
      preview
    />
  ) : displayedAccessOptions.length > 0 ? (
    <AccessMode
      mobile={mobile}
      value={displayedAccessMode}
      options={displayedAccessOptions}
      hostLabel={hostLabel}
      disabled={accessSaving || Boolean(session.savingDraft)}
      onChange={changeAccessMode}
    />
  ) : null;

  const { draggingFiles, addFiles, onPaste, dragHandlers } = useComposerFiles({
    enabled: Boolean(client.addDraftAttachments) && !submitting,
    onAdd: (files) => {
      const validationError = client.addDraftAttachments?.(session.id, files);
      setError(validationError ?? '');
    },
    onDropFocus: () => editorRef.current?.focus(),
  });

  const activePopup =
    skills.items.length > 0
      ? { listId: skills.listId, current: skills.current }
      : mentions.open && mentions.items.length > 0
        ? { listId: mentions.listId, current: mentions.current }
        : undefined;

  return (
    <form
      className="@container w-full"
      onSubmit={(event) => {
        event.preventDefault();
        void submission.send();
      }}
    >
      {queuedMessages.length > 0 && <QueuedMessagesStrip items={queuedMessages} />}
      <div
        role="group"
        aria-label="Message composer"
        data-dragging={draggingFiles ? 'true' : undefined}
        className={`flex min-w-0 flex-col gap-2 rounded-3xl border bg-card p-2 text-card-foreground transition-colors has-[>textarea:focus-visible]:border-ring has-[>textarea:focus-visible]:ring-3 has-[>textarea:focus-visible]:ring-ring/50 has-[>textarea[aria-invalid=true]]:border-destructive has-[>textarea[aria-invalid=true]]:ring-3 has-[>textarea[aria-invalid=true]]:ring-destructive/20 dark:has-[>textarea[aria-invalid=true]]:ring-destructive/40 forced-colors:has-[>textarea:focus-visible]:not-has-[[aria-invalid=true]]:outline-2 forced-colors:has-[>textarea:focus-visible]:not-has-[[aria-invalid=true]]:outline-[Highlight] forced-colors:has-[>textarea:focus-visible]:not-has-[[aria-invalid=true]]:outline-solid ${draggingFiles ? 'border-ring ring-3 ring-ring/50' : 'border-border'}`}
        data-testid="composer-card"
        {...dragHandlers}
      >
        {attachments.length > 0 && (
          <ComposerAttachments
            attachments={attachments}
            mobile={mobile}
            disabled={submitting}
            onPreview={setPreviewAttachment}
            onRemove={(attachmentId) => {
              if (submitting) {
                return;
              }
              client.removeDraftAttachment?.(session.id, attachmentId);
              setError('');
              editorRef.current?.focus();
            }}
          />
        )}
        <SkillSuggestions suggestions={skills} />
        <MentionSuggestions suggestions={mentions} />
        {workspacePicker ? (
          <Button
            type="button"
            variant="ghost"
            aria-haspopup="menu"
            aria-expanded={workspacePicker.open}
            className={`min-h-14 w-full items-start justify-start text-base font-normal text-muted-foreground md:text-sm ${editorInset}`}
            onClick={workspacePicker.onOpen}
          >
            Choose a workspace to start
          </Button>
        ) : (
          <Textarea
            ref={editorRef}
            aria-label="Message"
            aria-autocomplete={showSkillSuggestions || showMentionSuggestions ? 'list' : undefined}
            aria-controls={activePopup?.listId}
            aria-activedescendant={
              activePopup && activePopup.current >= 0
                ? `${activePopup.listId}-${activePopup.current}`
                : undefined
            }
            aria-describedby={error ? 'message-error' : undefined}
            aria-invalid={Boolean(error)}
            className={`max-h-[min(20rem,25dvh)] min-h-14 flex-1 resize-none border-0 bg-transparent focus-visible:ring-0 aria-invalid:ring-0 md:max-h-80 dark:bg-transparent dark:aria-invalid:ring-0 ${editorInset}`}
            style={
              viewportHeight === undefined
                ? undefined
                : { maxHeight: `min(20rem, ${viewportHeight / 4}px)` }
            }
            placeholder="Describe what you want to build…"
            enterKeyHint={mobile ? 'enter' : 'send'}
            readOnly={submitting}
            value={session.draft}
            onChange={(event) => {
              if (submitting) {
                return;
              }
              client.setDraft(session.id, event.target.value);
              skills.changed(event.target.value);
              mentions.changed(event.target.value, event.target.selectionStart);
              setError('');
            }}
            onClick={(event) => mentions.syncCaret(event.currentTarget.selectionStart)}
            onKeyUp={(event) =>
              caretNavigationKeys.has(event.key) &&
              mentions.syncCaret(event.currentTarget.selectionStart)
            }
            onFocus={(event) => {
              skills.setFocused(true);
              mentions.setFocused(true);
              mentions.syncCaret(event.currentTarget.selectionStart);
            }}
            onBlur={() => {
              skills.setFocused(false);
              mentions.setFocused(false);
            }}
            onPaste={onPaste}
            onKeyDown={(event) => {
              if (skills.keyDown(event) || mentions.keyDown(event)) {
                return;
              }
              if (
                event.key === 'Enter' &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing &&
                !mobile
              ) {
                event.preventDefault();
                void submission.send();
              }
            }}
          />
        )}
        <div className="flex w-full flex-wrap items-center justify-between gap-2 text-foreground">
          <div className="flex min-w-0 items-center gap-1">
            <ShellButton
              label="Attach files"
              hint="Attach images or PDFs"
              hintSide="top"
              disabled={!client.addDraftAttachments || submitting || Boolean(workspacePicker)}
              onClick={() => fileInputRef.current?.click()}
            >
              <Plus />
            </ShellButton>
            {client.addDraftAttachments && (
              <input
                ref={fileInputRef}
                type="file"
                accept={ATTACHMENT_ACCEPT}
                multiple
                hidden
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  if (files.length) {
                    addFiles(files);
                  }
                  event.target.value = '';
                }}
              />
            )}
            {!mobile && accessMode}
            {mobile && (
              <MobileComposerSettings
                preview={preview}
                mode={mode}
                onModeChange={onModeChange}
                accessMode={accessMode}
                model={model}
                models={models}
                selectedModel={selectedModel}
                effort={effort}
                disabled={settingsSaving || session.savingDraft}
                onRunSettings={changeRunSettings}
              />
            )}
          </div>
          <div className="ml-auto flex min-w-0 items-center gap-2">
            {!mobile && model && models && (
              <ModelMenu
                models={models}
                model={model}
                effort={effort}
                unavailable={needsModel}
                disabled={settingsSaving || Boolean(session.savingDraft)}
                onChange={(settings) => void changeRunSettings(settings)}
              />
            )}
            <ComposerActionButton
              stopping={submission.stopping}
              submitting={submitting}
              canStop={submission.canStop}
              hasDraft={submission.hasDraft}
              busySendBehavior={busySendBehavior}
              showStopAction={submission.showStopAction}
              showProgress={submission.showProgress}
              sendingBlocked={submission.sendingBlocked}
              onStop={() => void submission.stop()}
            />
          </div>
        </div>
      </div>
      <ComposerFeedback
        error={error}
        needsProvider={needsModel && !model}
        settingsError={settingsError}
      />
      <ComposerAttachmentPreviewDialog
        attachment={previewAttachment}
        onClose={() => setPreviewAttachment(null)}
      />
    </form>
  );
}

function useComposerSubmission({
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
  const submissionId = session.activeSubmissionId;
  const stopRun = client.stop;
  const canStop = Boolean(stopRun && submissionId);
  const hasDraft = Boolean(session.draft.trim()) || attachmentsCount > 0;
  const sendingBlocked = blocked || settingsSaving || accessSaving || needsModel;
  const showStopAction = canStop || stopping;
  const showProgress = stopping || (submitting && !canStop);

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

function useComposerRunSettings({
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
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsError, setSettingsError] = useState('');
  const [previewAccess, setPreviewAccess] = useState<AccessModeId>('workspace-write');
  const [accessSaving, setAccessSaving] = useState(false);

  const changeRunSettings = async (settings: RunSettings) => {
    if (settingsSaving || (selectedModel?.id === settings.model && effort === settings.effort)) {
      return;
    }

    setSettingsSaving(true);
    setSettingsError('');
    try {
      await client.setRunSettings?.(session.id, settings);
    } catch (reason) {
      setSettingsError(
        reason instanceof Error ? reason.message : 'Could not update model settings.',
      );
    } finally {
      setSettingsSaving(false);
    }
  };

  const changeAccessMode = async (nextMode: AccessModeId) => {
    setAccessSaving(true);
    setSettingsError('');
    try {
      await client.setAccessMode?.(session.id, nextMode);
    } catch (reason) {
      setSettingsError(reason instanceof Error ? reason.message : 'Could not update access mode.');
    } finally {
      setAccessSaving(false);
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

function useComposerFiles({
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

function ComposerAttachmentPreviewDialog({
  attachment,
  onClose,
}: {
  attachment: DraftAttachment | null;
  onClose: () => void;
}) {
  return (
    <Dialog
      open={attachment !== null}
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      <DialogContent className="sm:max-w-3xl">
        {attachment && (
          <>
            <DialogHeader className="pr-8">
              <DialogTitle className="truncate">{attachment.name}</DialogTitle>
              <DialogDescription>
                {[attachment.mimeType, formatAttachmentSize(attachment.size)]
                  .filter(Boolean)
                  .join(' · ')}
              </DialogDescription>
            </DialogHeader>
            {attachment.previewUrl && (
              <div className="flex items-center justify-center overflow-hidden rounded-lg bg-muted/40">
                <img
                  src={attachment.previewUrl}
                  alt={attachment.name}
                  className="max-h-[75dvh] w-auto max-w-full object-contain"
                />
              </div>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function QueuedMessagesStrip({ items }: { items: readonly QueuedMessage[] }) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="mb-2 flex flex-col gap-1 px-2"
      data-testid="queued-messages-strip"
    >
      {items.map((item) => {
        const preview =
          item.text.trim() ||
          `${item.attachmentCount} ${item.attachmentCount === 1 ? 'attachment' : 'attachments'}`;
        return (
          <div
            key={item.submissionId}
            className="flex min-w-0 items-center gap-2 rounded-xl border bg-muted/50 px-3 py-1.5 text-xs text-muted-foreground"
          >
            <Badge variant="secondary">Queued</Badge>
            <span className="min-w-0 flex-1 truncate text-foreground">{preview}</span>
          </div>
        );
      })}
    </div>
  );
}

function ComposerActionButton({
  stopping,
  submitting,
  canStop,
  hasDraft,
  busySendBehavior,
  showStopAction,
  showProgress,
  sendingBlocked,
  onStop,
}: {
  stopping: boolean;
  submitting: boolean;
  canStop: boolean;
  hasDraft: boolean;
  busySendBehavior: BusySendBehavior;
  showStopAction: boolean;
  showProgress: boolean;
  sendingBlocked: boolean;
  onStop: () => void;
}) {
  if (canStop && hasDraft && !stopping) {
    const busyActionLabel =
      busySendBehavior === 'stop-and-send' ? 'Stop and send' : 'Queue message';
    return (
      <div className="flex items-center gap-1.5">
        <ShellButton
          label="Stop response"
          size="icon-lg"
          variant="secondary"
          className="rounded-full"
          type="button"
          onClick={onStop}
        >
          <Square aria-hidden="true" className="fill-current" />
        </ShellButton>
        <ShellButton
          label={submitting ? 'Sending message' : busyActionLabel}
          size="icon-lg"
          variant="default"
          className="rounded-full"
          focusableWhenDisabled={submitting}
          disabled={submitting || sendingBlocked}
          type="submit"
        >
          {submitting ? (
            <Spinner aria-hidden="true" className="motion-reduce:animate-none" />
          ) : (
            <ArrowUp />
          )}
        </ShellButton>
      </div>
    );
  }

  return (
    <ShellButton
      label={
        stopping
          ? 'Stopping response'
          : canStop
            ? 'Stop response'
            : submitting
              ? 'Sending message'
              : 'Send message'
      }
      size="icon-lg"
      variant={showStopAction ? 'secondary' : 'default'}
      className="rounded-full"
      focusableWhenDisabled={submitting || stopping}
      disabled={stopping || (!canStop && (submitting || sendingBlocked))}
      type={showStopAction ? 'button' : 'submit'}
      onClick={canStop ? onStop : undefined}
    >
      {showProgress ? (
        <Spinner aria-hidden="true" className="motion-reduce:animate-none" />
      ) : canStop ? (
        <Square aria-hidden="true" className="fill-current" />
      ) : (
        <ArrowUp />
      )}
    </ShellButton>
  );
}

function ComposerFeedback({
  error,
  needsProvider,
  settingsError,
}: {
  error: string;
  needsProvider: boolean;
  settingsError: string;
}) {
  return (
    <>
      <FieldError id="message-error" className="px-3">
        {error}
      </FieldError>
      {needsProvider && (
        <p className="px-3 text-sm text-muted-foreground">
          Connect a provider in Settings → Providers to start chatting.
        </p>
      )}
      {settingsError && (
        <p role="alert" className="px-3 text-sm text-destructive">
          {settingsError}
        </p>
      )}
    </>
  );
}

function ComposerAttachments({
  attachments,
  mobile,
  disabled,
  onPreview,
  onRemove,
}: {
  attachments: readonly DraftAttachment[];
  mobile: boolean;
  disabled?: boolean;
  onPreview: (attachment: DraftAttachment) => void;
  onRemove: (id: string) => void;
}) {
  const attachmentItems = attachments.map((item) => {
    const sizeText = formatAttachmentSize(item.size);
    const hasImagePreview = item.kind === 'image' && Boolean(item.previewUrl);
    return (
      <Attachment
        key={item.id}
        size="xs"
        className="max-w-56"
        aria-label={`Attached file: ${item.name}`}
      >
        <AttachmentMedia variant={hasImagePreview ? 'image' : 'icon'}>
          {hasImagePreview ? (
            <img src={item.previewUrl} alt={item.name} />
          ) : (
            <FileText aria-hidden="true" />
          )}
        </AttachmentMedia>
        <AttachmentContent>
          <AttachmentTitle>{item.name}</AttachmentTitle>
          {sizeText && <AttachmentDescription>{sizeText}</AttachmentDescription>}
        </AttachmentContent>
        {hasImagePreview && (
          <AttachmentTrigger aria-label={`Preview ${item.name}`} onClick={() => onPreview(item)} />
        )}
        <AttachmentActions>
          <AttachmentAction
            className="touch-target"
            aria-label={`Remove ${item.name}`}
            disabled={disabled}
            onClick={() => onRemove(item.id)}
          >
            <X />
          </AttachmentAction>
        </AttachmentActions>
      </Attachment>
    );
  });
  return (
    <div className="flex w-full flex-wrap gap-2 px-1.5">
      {mobile ? (
        <AttachmentGroup className="w-full">{attachmentItems}</AttachmentGroup>
      ) : (
        attachmentItems
      )}
    </div>
  );
}

function MobileComposerSettings({
  preview,
  mode,
  onModeChange,
  accessMode,
  model,
  models,
  selectedModel,
  effort,
  disabled,
  onRunSettings,
}: {
  preview: boolean;
  mode: string;
  onModeChange: (mode: string) => void;
  accessMode: ReactNode;
  model?: ModelOption;
  models?: readonly ModelOption[];
  selectedModel?: ModelOption;
  effort: RunSettings['effort'];
  disabled?: boolean;
  onRunSettings: (settings: RunSettings) => Promise<void>;
}) {
  return (
    <Sheet>
      <SheetTrigger
        render={
          <Button variant="ghost" className="touch-target" aria-label="Conversation settings" />
        }
      >
        <SlidersHorizontal /> Settings
      </SheetTrigger>
      <SheetContent
        side="bottom"
        showCloseButton={false}
        aria-describedby={undefined}
        className="max-h-dvh overflow-y-auto pb-[env(safe-area-inset-bottom)]"
      >
        <SheetHeader className="flex-row items-center justify-between gap-2">
          <SheetTitle>Conversation settings</SheetTitle>
          <SheetClose render={<ShellButton label="Close settings" size="icon" />}>
            <X />
          </SheetClose>
        </SheetHeader>
        <div className="flex flex-col gap-4 px-4 pb-4">
          {preview && (
            <MobileSelect
              label="Agent mode"
              value={mode}
              options={['Standard mode', 'Plan mode']}
              onChange={onModeChange}
            />
          )}
          {accessMode}
          {model && models && (
            <>
              <MobileSelect
                label="Model"
                value={selectedModel?.id ?? ''}
                options={models.map(({ id }) => id)}
                getLabel={(id) => {
                  const option = models.find((item) => item.id === id);
                  return option ? `${option.name} · ${option.providerName}` : 'Choose model';
                }}
                disabled={disabled}
                onChange={(id) =>
                  void onRunSettings({
                    model: id,
                    effort: 'default',
                  })
                }
              />
              {selectedModel && model.efforts.length > 0 && (
                <MobileSelect
                  label="Effort"
                  value={effort}
                  options={['default', ...model.efforts]}
                  getLabel={(value) => effortLabels[value]}
                  disabled={disabled}
                  onChange={(value) =>
                    void onRunSettings({
                      model: model.id,
                      effort: value,
                    })
                  }
                />
              )}
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function MobileSelect<Value extends string>({
  label,
  value,
  options,
  getLabel = (value) => value,
  disabled,
  onChange,
}: {
  label: string;
  value: Value;
  options: readonly Value[];
  getLabel?(this: void, value: Value): string;
  disabled?: boolean;
  onChange(this: void, value: Value): void;
}) {
  const id = useId();
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Select
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          if (next !== null) {
            onChange(next);
          }
        }}
      >
        <SelectTrigger id={id} aria-label={label} className="touch-target w-full">
          <SelectValue>{getLabel(value)}</SelectValue>
        </SelectTrigger>
        <SelectContent alignItemWithTrigger={false}>
          <SelectGroup>
            {options.map((option) => (
              <SelectItem key={option} value={option} className="touch-target">
                {getLabel(option)}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </Field>
  );
}
