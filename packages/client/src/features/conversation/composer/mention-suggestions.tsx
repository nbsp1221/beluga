import type { WorkspaceFileEntry } from '@workspace/protocol/host';
import { Button } from '@workspace/ui/components/button';
import { Popover, PopoverContent, PopoverTrigger } from '@workspace/ui/components/popover';
import { File, Folder } from 'lucide-react';
import { type KeyboardEvent, type RefObject, useEffect, useId, useState } from 'react';
import type { ConversationClient, Session } from '../contract.js';

export interface MentionToken {
  readonly start: number;
  readonly end: number;
  readonly query: string;
}

export function findMentionToken(text: string, caret: number): MentionToken | null {
  const clamped = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, clamped);
  const match = /(?:^|\s)@([^\s@]*)$/.exec(before);
  if (!match) {
    return null;
  }
  const query = match[1];
  const start = clamped - query.length - 1;
  return { start, end: clamped, query };
}

export function applyMentionReplacement(
  text: string,
  token: MentionToken,
  entry: WorkspaceFileEntry,
): { nextText: string; nextCaret: number } {
  const suffix = entry.kind === 'directory' ? '/' : '';
  const after = text.slice(token.end);
  const hasFollowingSpace = after.startsWith(' ');
  const needsSpace = after.length === 0 || !/^\s/.test(after);
  const insertion = `@${entry.path}${suffix}${needsSpace ? ' ' : ''}`;
  const nextText = `${text.slice(0, token.start)}${insertion}${after}`;
  const nextCaret = token.start + insertion.length + (hasFollowingSpace ? 1 : 0);
  return { nextText, nextCaret };
}

function splitPath(entryPath: string): { name: string; dir: string } {
  const slash = entryPath.lastIndexOf('/');
  if (slash < 0) {
    return { name: entryPath, dir: '' };
  }
  return {
    name: entryPath.slice(slash + 1),
    dir: entryPath.slice(0, slash),
  };
}

export function useMentionSuggestions(
  client: ConversationClient,
  session: Session,
  enabled: boolean,
  editorRef: RefObject<HTMLTextAreaElement | null>,
) {
  const listId = useId();
  const [focused, setFocused] = useState(false);
  const [caret, setCaret] = useState(session.draft.length);
  const [dismissed, setDismissed] = useState<{ start: number; query: string } | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const isDismissed = (candidate: { start: number; query: string }) =>
    dismissed?.start === candidate.start && dismissed.query === candidate.query;

  const [result, setResult] = useState<{
    key: string;
    items: readonly WorkspaceFileEntry[];
    truncated?: boolean;
    error?: boolean;
  }>();

  const workspaceId = session.workspaceId;
  const listFiles = client.listWorkspaceFiles;
  const rawToken =
    enabled && focused && workspaceId && listFiles ? findMentionToken(session.draft, caret) : null;
  const token = rawToken && !isDismissed(rawToken) ? rawToken : null;
  const activeQuery = token ? token.query : null;
  const queryKey = activeQuery !== null && workspaceId ? `${workspaceId}\0${activeQuery}` : null;

  useEffect(() => {
    if (activeQuery === null || !workspaceId || !listFiles || !queryKey) {
      return;
    }
    const controller = new AbortController();
    const delayMs = activeQuery.length === 0 ? 0 : 120;
    const timer = window.setTimeout(() => {
      void listFiles(workspaceId, activeQuery, controller.signal).then(
        (listing) => {
          if (!controller.signal.aborted) {
            setResult({ key: queryKey, items: listing.items, truncated: listing.truncated });
            setSelectedIndex(0);
          }
        },
        () => {
          if (!controller.signal.aborted) {
            setResult({ key: queryKey, items: [], error: true });
          }
        },
      );
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [activeQuery, listFiles, queryKey, workspaceId]);

  const matched = queryKey && result?.key === queryKey ? result : undefined;
  const items = token && matched ? matched.items : [];
  const current = items.length ? Math.min(selectedIndex, items.length - 1) : -1;

  useEffect(() => {
    if (current < 0) {
      return;
    }
    document.getElementById(`${listId}-${current}`)?.scrollIntoView({ block: 'nearest' });
  }, [current, listId, queryKey]);
  const notice = !token
    ? undefined
    : matched?.error
      ? 'Could not list workspace files.'
      : matched?.truncated
        ? items.length === 0
          ? 'Some workspace files could not be listed. No matching files in the indexed subset.'
          : 'Some workspace files could not be listed.'
        : matched && items.length === 0 && token.query.length > 0
          ? 'No matching files or folders.'
          : undefined;
  const open = Boolean(token && (items.length > 0 || notice));

  const select = (entry: WorkspaceFileEntry) => {
    if (!token) {
      return;
    }
    const { nextText, nextCaret } = applyMentionReplacement(session.draft, token, entry);
    client.setDraft(session.id, nextText);
    setCaret(nextCaret);
    const remaining = findMentionToken(nextText, nextCaret);
    setDismissed(remaining ? { start: remaining.start, query: remaining.query } : null);
    setResult(undefined);
    window.requestAnimationFrame(() => {
      const editor = editorRef.current;
      if (editor) {
        editor.focus();
        editor.setSelectionRange(nextCaret, nextCaret);
      }
    });
  };

  const dismiss = () => {
    if (token) {
      setDismissed({ start: token.start, query: token.query });
    }
  };

  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!open || event.nativeEvent.isComposing) {
      return false;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
      return true;
    }
    if (!items.length) {
      return false;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      setSelectedIndex((current + 1) % items.length);
      return true;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      setSelectedIndex((current - 1 + items.length) % items.length);
      return true;
    }
    if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
      const chosen = items.at(current);
      if (!chosen) {
        return false;
      }
      event.preventDefault();
      event.stopPropagation();
      select(chosen);
      return true;
    }
    return false;
  };

  const announcement = !open
    ? ''
    : [
        notice,
        !matched?.error && items.length > 0
          ? `${items.length} file ${items.length === 1 ? 'suggestion' : 'suggestions'} available.`
          : '',
      ]
        .filter(Boolean)
        .join(' ');

  return {
    open,
    items,
    current,
    listId,
    notice,
    announcement,
    select,
    dismiss,
    setFocused,
    syncCaret(nextCaret: number | null) {
      const position = nextCaret ?? session.draft.length;
      setCaret(position);
      const active = findMentionToken(session.draft, position);
      if (!active || !isDismissed(active)) {
        setDismissed(null);
      }
    },
    changed(text: string, nextCaret: number | null) {
      const position = nextCaret ?? text.length;
      setCaret(position);
      const active = findMentionToken(text, position);
      if (!active || !isDismissed(active)) {
        setDismissed(null);
      }
      if (!active) {
        setResult(undefined);
      }
    },
    keyDown,
  };
}

export function MentionSuggestions({
  suggestions,
}: {
  suggestions: ReturnType<typeof useMentionSuggestions>;
}) {
  const { open, items, current, listId, select, notice, announcement } = suggestions;
  return (
    <>
      <span role="status" className="sr-only">
        {announcement}
      </span>
      <Popover
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            suggestions.dismiss();
          }
        }}
      >
        <PopoverTrigger type="button" tabIndex={-1} aria-hidden="true" className="sr-only" />
        <PopoverContent
          side="top"
          align="start"
          initialFocus={false}
          finalFocus={false}
          className="w-[min(26rem,var(--available-width))]"
        >
          {notice && (
            <p aria-hidden="true" className="px-2 py-1 text-sm text-muted-foreground">
              {notice}
            </p>
          )}
          {items.length > 0 && (
            <div
              id={listId}
              role="listbox"
              aria-label="Workspace files"
              className="max-h-56 overflow-y-auto"
            >
              {items.map((item, index) => {
                const { name, dir } = splitPath(item.path);
                const Icon = item.kind === 'directory' ? Folder : File;
                return (
                  <Button
                    id={`${listId}-${index}`}
                    key={`${item.kind}:${item.path}`}
                    type="button"
                    role="option"
                    aria-selected={index === current}
                    tabIndex={-1}
                    variant={index === current ? 'secondary' : 'ghost'}
                    className="h-auto w-full justify-start gap-2 px-2 py-1.5 text-left font-normal"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => select(item)}
                  >
                    <Icon data-icon="inline-start" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">
                      <span className="font-medium">
                        {name}
                        {item.kind === 'directory' ? '/' : ''}
                      </span>
                      {dir && <span className="ml-1.5 text-xs text-muted-foreground">{dir}</span>}
                    </span>
                  </Button>
                );
              })}
            </div>
          )}
        </PopoverContent>
      </Popover>
    </>
  );
}
