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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@workspace/ui/components/dialog';
import { FieldError } from '@workspace/ui/components/field';
import { ShellButton } from '@workspace/ui/components/shell-button';
import { Spinner } from '@workspace/ui/components/spinner';
import { ArrowUp, FileText, Square, X } from 'lucide-react';
import type { DraftAttachment, QueuedMessage } from '../contract.js';
import type { BusySendBehavior } from '../data/busy-send-preference.js';
import { formatAttachmentSize } from '../data/attachments.js';

export function ComposerAttachmentPreviewDialog({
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

export function QueuedMessagesStrip({ items }: { items: readonly QueuedMessage[] }) {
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

export function ComposerActionButton({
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

export function ComposerFeedback({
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

export function ComposerAttachments({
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
