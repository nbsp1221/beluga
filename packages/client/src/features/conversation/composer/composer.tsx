import {
  ATTACHMENT_ACCEPT,
  type AccessMode as AccessModeId,
  type ModelOption,
} from '@workspace/protocol/host';
import { Button } from '@workspace/ui/components/button';
import { ShellButton } from '@workspace/ui/components/shell-button';
import { Textarea } from '@workspace/ui/components/textarea';
import { Plus } from 'lucide-react';
import { useRef, useState } from 'react';
import type { ConversationClient, DraftAttachment, Session } from '../contract.js';
import { useLayout } from '../../../workbench/contract.js';
import { useBusySendBehavior } from '../data/busy-send-preference.js';
import { AccessMode, previewAccessModes, resolveComposerAccessMode } from './access-mode.js';
import {
  ComposerActionButton,
  ComposerAttachmentPreviewDialog,
  ComposerAttachments,
  ComposerFeedback,
  QueuedMessagesStrip,
} from './composer-controls.js';
import {
  useComposerFiles,
  useComposerRunSettings,
  useComposerSubmission,
} from './composer-hooks.js';
import { MentionSuggestions, useMentionSuggestions } from './mention-suggestions.js';
import { MobileComposerSettings } from './mobile-composer-settings.js';
import { ModelMenu } from './model-menu.js';
import { SkillSuggestions, useSkillSuggestions } from './skill-suggestions.js';

const editorInset = 'px-1.5 py-1.5';
const caretNavigationKeys = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End']);

function canUseCompactCommand(
  client: ConversationClient,
  session: Session,
  unavailable: boolean,
): boolean {
  return (
    Boolean(client.compactSession) &&
    !session.isDraft &&
    !session.archivedAt &&
    !session.activeSubmissionId &&
    !session.compacting &&
    !unavailable
  );
}

function renderAccessModeControl({
  preview,
  mobile,
  previewAccess,
  setPreviewAccess,
  displayedAccessMode,
  displayedAccessOptions,
  hostLabel,
  disabled,
  onChange,
}: {
  preview: boolean;
  mobile: boolean;
  previewAccess: AccessModeId;
  setPreviewAccess: (mode: AccessModeId) => void;
  displayedAccessMode: AccessModeId;
  displayedAccessOptions: readonly AccessModeId[];
  hostLabel?: string;
  disabled: boolean;
  onChange: (mode: AccessModeId) => void | Promise<void>;
}) {
  if (preview) {
    return (
      <AccessMode
        mobile={mobile}
        value={previewAccess}
        options={previewAccessModes}
        onChange={setPreviewAccess}
        preview
      />
    );
  }
  if (displayedAccessOptions.length === 0) {
    return null;
  }
  return (
    <AccessMode
      mobile={mobile}
      value={displayedAccessMode}
      options={displayedAccessOptions}
      hostLabel={hostLabel}
      disabled={disabled}
      onChange={onChange}
    />
  );
}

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
  const canCompactCommand = canUseCompactCommand(
    client,
    session,
    Boolean(workspacePicker) || submitting,
  );
  const skills = useSkillSuggestions(client, session, showSkillSuggestions, canCompactCommand);
  const showMentionSuggestions =
    !workspacePicker && !submitting && Boolean(session.workspaceId && client.listWorkspaceFiles);
  const mentions = useMentionSuggestions(client, session, showMentionSuggestions, editorRef);

  const autocompleteMode =
    showSkillSuggestions || canCompactCommand || showMentionSuggestions ? 'list' : undefined;
  const preview = client.mode === 'demo';
  const { value: displayedAccessMode, options: displayedAccessOptions } = resolveComposerAccessMode(
    session.accessMode,
    session.boundAccessMode,
    accessModes,
    defaultAccessMode,
  );
  const accessMode = renderAccessModeControl({
    preview,
    mobile,
    previewAccess,
    setPreviewAccess,
    displayedAccessMode,
    displayedAccessOptions,
    hostLabel,
    disabled: accessSaving || Boolean(session.savingDraft),
    onChange: changeAccessMode,
  });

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
            aria-autocomplete={autocompleteMode}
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
