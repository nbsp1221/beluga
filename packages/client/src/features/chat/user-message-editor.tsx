import { Button } from '@workspace/ui/components/button';
import { Textarea } from '@workspace/ui/components/textarea';
import { useEffect, useRef, useState } from 'react';

export function UserMessageEditor({
  initialText,
  disabled = false,
  onCancel,
  onSave,
}: {
  initialText: string;
  disabled?: boolean;
  onCancel: () => void;
  onSave: (editedText: string) => Promise<void>;
}) {
  const [text, setText] = useState(initialText);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const node = textareaRef.current;
    if (!node) {
      return;
    }
    node.focus();
    node.setSelectionRange(node.value.length, node.value.length);
  }, []);

  const submit = async () => {
    const trimmed = text.trim();
    if (!trimmed || saving || disabled) {
      return;
    }
    setSaving(true);
    setError('');
    try {
      await onSave(trimmed);
    } catch (caught) {
      setError(
        caught instanceof Error && caught.message
          ? caught.message
          : 'Could not branch from this message.',
      );
      setSaving(false);
    }
  };

  return (
    <div className="flex w-full max-w-2xl flex-col gap-2 rounded-2xl border border-border bg-card p-3 text-card-foreground">
      <Textarea
        ref={textareaRef}
        aria-label="Edit message"
        aria-invalid={Boolean(error)}
        value={text}
        disabled={saving || disabled}
        rows={3}
        className="max-h-60 min-h-20 resize-y"
        onChange={(event) => {
          setText(event.target.value);
          setError('');
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) {
            return;
          }
          if (event.key === 'Escape') {
            event.preventDefault();
            onCancel();
            return;
          }
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void submit();
          }
        }}
      />
      <p className="text-xs text-muted-foreground">
        Creates a new branch from this point. Workspace files on disk are unchanged.
      </p>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={saving || disabled || !text.trim()}
          onClick={() => void submit()}
        >
          {saving ? 'Branching…' : 'Save & branch'}
        </Button>
      </div>
    </div>
  );
}
