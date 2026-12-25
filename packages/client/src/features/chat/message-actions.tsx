import { Button } from '@workspace/ui/components/button';
import { MessageFooter } from '@workspace/ui/components/message';
import { Tooltip, TooltipContent, TooltipTrigger } from '@workspace/ui/components/tooltip';
import { copyText } from '@workspace/ui/lib/clipboard';
import { cn } from '@workspace/ui/lib/utils';
import { Check, Copy, GitFork, Pencil, X } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';

function MessageTime({ timestamp, today }: { timestamp: number; today: Date }) {
  const date = new Date(timestamp);
  const clock: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };
  const calendar: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
  const display = new Intl.DateTimeFormat(undefined, {
    ...clock,
    ...(date.toDateString() !== today.toDateString() && calendar),
    ...(date.getFullYear() !== today.getFullYear() && { year: 'numeric' }),
  });

  return (
    <time className="whitespace-nowrap" dateTime={date.toISOString()}>
      {display.format(date)}
    </time>
  );
}

function MessageActionButton({
  label,
  hint = label,
  disabled = false,
  onClick,
  children,
}: {
  label: string;
  hint?: string;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="touch-target"
            aria-label={label}
            disabled={disabled}
            onClick={onClick}
          >
            {children}
          </Button>
        }
      />
      <TooltipContent side="bottom">{hint}</TooltipContent>
    </Tooltip>
  );
}

export function MessageActions({
  role,
  text,
  timestamp,
  today,
  alwaysVisible = false,
  onBranch,
  branchDisabled = false,
  onEdit,
  editDisabled = false,
}: {
  role: 'user' | 'assistant';
  text: string;
  timestamp?: number;
  today: Date;
  alwaysVisible?: boolean;
  onBranch?: () => void;
  branchDisabled?: boolean;
  onEdit?: () => void;
  editDisabled?: boolean;
}) {
  const [feedback, setFeedback] = useState<{ result: 'copied' | 'failed' }>();

  useEffect(() => {
    if (!feedback) {
      return;
    }
    const timeout = window.setTimeout(() => setFeedback(undefined), 2000);
    return () => window.clearTimeout(timeout);
  }, [feedback]);

  async function copy() {
    try {
      await copyText(text);
      setFeedback({ result: 'copied' });
    } catch {
      setFeedback({ result: 'failed' });
    }
  }

  const label = role === 'user' ? 'Copy message' : 'Copy response';
  const result = feedback?.result;
  const status = result === 'copied' ? 'Copied' : result === 'failed' ? 'Could not copy' : '';
  const Icon = result === 'copied' ? Check : result === 'failed' ? X : Copy;
  const time = timestamp === undefined ? null : <MessageTime timestamp={timestamp} today={today} />;

  const hasButtons = Boolean(text || onEdit || onBranch);

  return (
    <MessageFooter
      className={cn(
        'gap-4.5 px-0 md:gap-2.5',
        !alwaysVisible &&
          'md:group-focus-within/message:opacity-100 md:group-hover/message:opacity-100 md:[@media(hover:hover)]:opacity-0',
      )}
    >
      {role === 'user' && time}
      {hasButtons && (
        <div className="flex shrink-0 items-center gap-1">
          {text && (
            <MessageActionButton label={label} hint={status || label} onClick={() => void copy()}>
              <Icon aria-hidden="true" />
            </MessageActionButton>
          )}
          {onEdit && (
            <MessageActionButton
              label="Edit message"
              hint="Edit & branch"
              disabled={editDisabled}
              onClick={onEdit}
            >
              <Pencil aria-hidden="true" />
            </MessageActionButton>
          )}
          {onBranch && (
            <MessageActionButton
              label="Branch from here"
              hint="Branch from here"
              disabled={branchDisabled}
              onClick={onBranch}
            >
              <GitFork aria-hidden="true" />
            </MessageActionButton>
          )}
        </div>
      )}
      {role === 'assistant' && time}
      <span role="status" className="sr-only">
        {status}
      </span>
    </MessageFooter>
  );
}
