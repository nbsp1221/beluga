import { sessionTitleSchema } from '@workspace/protocol/host';
import { Button } from '@workspace/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@workspace/ui/components/dialog';
import { Field, FieldError, FieldLabel } from '@workspace/ui/components/field';
import { Input } from '@workspace/ui/components/input';
import { useId, useRef, useState } from 'react';
import { type ConversationClient, type Session, sessionTitle } from '../contract.js';

export function RenameSessionDialog({
  session,
  onOpenChange,
  onSave,
}: {
  session: Session | null;
  onOpenChange: (open: boolean) => void;
  onSave: (id: string, title: string) => Promise<void>;
}) {
  return (
    <Dialog open={Boolean(session)} onOpenChange={onOpenChange}>
      {session && (
        <RenameSessionDialogContent
          key={`${session.id}:${sessionTitle(session)}`}
          session={session}
          onClose={() => onOpenChange(false)}
          onSave={onSave}
        />
      )}
    </Dialog>
  );
}

function RenameSessionDialogContent({
  session,
  onClose,
  onSave,
}: {
  session: Session;
  onClose: () => void;
  onSave: (id: string, title: string) => Promise<void>;
}) {
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState(() => sessionTitle(session));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function submit() {
    if (saving) {
      return;
    }
    const parsed = sessionTitleSchema.safeParse(title);
    if (!parsed.success) {
      setError('Enter a conversation title between 1 and 200 characters.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      await onSave(session.id, parsed.data);
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not rename this conversation.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <DialogContent className="sm:max-w-md" initialFocus={inputRef}>
      <DialogHeader>
        <DialogTitle>Rename conversation</DialogTitle>
        <DialogDescription>Give this conversation a clearer name in your list.</DialogDescription>
      </DialogHeader>
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Field>
          <FieldLabel htmlFor={inputId}>Title</FieldLabel>
          <Input
            ref={inputRef}
            id={inputId}
            maxLength={200}
            value={title}
            disabled={saving}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => {
              setTitle(event.target.value);
              if (error) {
                setError('');
              }
            }}
          />
          {error && <FieldError>{error}</FieldError>}
        </Field>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={saving}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

export function RemoveWorkspaceDialog({
  workspace,
  onOpenChange,
  onConfirm,
}: {
  workspace: { id: string; label: string } | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: (id: string) => Promise<void>;
}) {
  return (
    <Dialog open={Boolean(workspace)} onOpenChange={onOpenChange}>
      {workspace && (
        <ConfirmDestructiveContent
          key={workspace.id}
          title="Remove workspace from Beluga?"
          description={`“${workspace.label}” will be removed from the sidebar and its conversations will be archived. Files on disk will not be deleted.`}
          confirmLabel="Remove workspace"
          pendingLabel="Removing…"
          fallbackError="Could not remove this workspace."
          onClose={() => onOpenChange(false)}
          onConfirm={() => onConfirm(workspace.id)}
        />
      )}
    </Dialog>
  );
}

export function DeleteSessionDialog({
  session,
  mode,
  onOpenChange,
  onConfirm,
}: {
  session: Session | null;
  mode: ConversationClient['mode'];
  onOpenChange: (open: boolean) => void;
  onConfirm: (id: string) => Promise<void>;
}) {
  const description = session
    ? mode === 'connected'
      ? `“${sessionTitle(session)}” and its Trajectory execution history will be permanently removed and cannot be reopened or recreated with the same ID. Underlying append-only Flue runtime logs on disk are retained until the Host database is reset.`
      : `“${sessionTitle(session)}” will be removed from this in-memory demo session. Reloading the page restores the sample conversations.`
    : '';
  return (
    <Dialog open={Boolean(session)} onOpenChange={onOpenChange}>
      {session && (
        <ConfirmDestructiveContent
          key={session.id}
          title="Delete conversation permanently?"
          description={description}
          confirmLabel="Delete permanently"
          pendingLabel="Deleting…"
          fallbackError="Could not delete this conversation."
          onClose={() => onOpenChange(false)}
          onConfirm={() => onConfirm(session.id)}
        />
      )}
    </Dialog>
  );
}

function ConfirmDestructiveContent({
  title,
  description,
  confirmLabel,
  pendingLabel,
  fallbackError,
  onClose,
  onConfirm,
}: {
  title: string;
  description: string;
  confirmLabel: string;
  pendingLabel: string;
  fallbackError: string;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function confirm() {
    if (busy) {
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onConfirm();
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : fallbackError);
    } finally {
      setBusy(false);
    }
  }

  return (
    <DialogContent className="sm:max-w-md" initialFocus={cancelRef}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <DialogFooter>
        <Button ref={cancelRef} type="button" variant="outline" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button type="button" variant="destructive" disabled={busy} onClick={() => void confirm()}>
          {busy ? pendingLabel : confirmLabel}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
