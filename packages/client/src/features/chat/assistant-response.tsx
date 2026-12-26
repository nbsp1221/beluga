import { Button } from '@workspace/ui/components/button';
import { CollapsibleContent } from '@workspace/ui/components/collapsible';
import { Separator } from '@workspace/ui/components/separator';
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@workspace/ui/components/trace';
import { Brain, RotateCcw } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import type { AssistantMessagePart, TurnActivity } from '../conversation/contract.js';
import type { WorkCollapseMode, WorkDetailsMode } from './chat-preferences.js';
import { ChatMarkdown } from './chat-markdown.js';
import { ContextLine } from './context-line.js';
import { MessageActions } from './message-actions.js';
import { ToolLine } from './tool-line.js';

export function AssistantResponse({
  parts,
  activity,
  active,
  completedAt,
  today,
  latest,
  fontClassName,
  workDetails = 'standard',
  workCollapse = 'after-turn',
  onRetry,
  retrying = false,
  retryDisabled = false,
  onBranch,
  branchDisabled = false,
}: {
  parts: readonly AssistantMessagePart[];
  activity?: TurnActivity;
  active: boolean;
  completedAt?: number;
  today: Date;
  latest: boolean;
  fontClassName?: string;
  workDetails?: WorkDetailsMode;
  workCollapse?: WorkCollapseMode;
  onRetry?: () => void;
  retrying?: boolean;
  retryDisabled?: boolean;
  onBranch?: () => void;
  branchDisabled?: boolean;
}) {
  const [openOverride, setOpenOverride] = useState<{ mode: WorkCollapseMode; open: boolean }>();
  const workEnd = activity ? parts.findLastIndex((part) => part.type !== 'text') + 1 : 0;
  const rawWorkParts = parts.slice(0, workEnd);
  const visibleWorkParts =
    workDetails === 'compact'
      ? rawWorkParts.filter((part) => part.type !== 'reasoning')
      : rawWorkParts;
  const response = parts.slice(workEnd);
  const copyText = response
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n\n');

  const defaultOpen =
    activity !== undefined &&
    (workCollapse === 'never' || (workCollapse === 'after-turn' && activity.state !== 'completed'));
  const showDetails =
    openOverride && openOverride.mode === workCollapse ? openOverride.open : defaultOpen;

  const setOpen = (open: boolean) => setOpenOverride({ mode: workCollapse, open });

  return (
    <div className="flex min-w-0 flex-col gap-2.5 py-2">
      <span className="sr-only">Beluga: </span>
      {activity && (
        <Trace>
          {visibleWorkParts.length > 0 ? (
            <TraceCollapsible open={showDetails} onOpenChange={setOpen}>
              <TraceCollapsibleTrigger className="touch-target">
                <TurnLine activity={activity} active={active} />
              </TraceCollapsibleTrigger>
              <Separator className="mt-2" />
              <CollapsibleContent
                className="h-(--collapsible-panel-height) min-w-0 overflow-hidden transition-[height] duration-200 data-ending-style:h-0 data-starting-style:h-0"
                onFocusCapture={() => setOpen(true)}
              >
                <div className="flex flex-col gap-2.5 pt-2 pb-1 text-muted-foreground">
                  <AssistantParts
                    parts={visibleWorkParts}
                    fontClassName={fontClassName}
                    workDetails={workDetails}
                  />
                </div>
              </CollapsibleContent>
            </TraceCollapsible>
          ) : (
            <>
              <TurnLine activity={activity} active={active} />
              {response.length > 0 && <Separator />}
            </>
          )}
        </Trace>
      )}
      {activity?.state === 'failed' && (
        <div className="flex flex-wrap items-center gap-2">
          {activity.error && <p className="text-sm text-destructive">{activity.error}</p>}
          {latest && onRetry && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="touch-target"
              disabled={retrying || retryDisabled}
              onClick={onRetry}
            >
              <RotateCcw aria-hidden="true" />
              {retrying ? 'Retrying…' : 'Retry'}
            </Button>
          )}
        </div>
      )}
      {response.length > 0 && (
        <div className="flex min-w-0 flex-col md:gap-1.5">
          <div className="flex min-w-0 flex-col gap-2.5">
            <AssistantParts
              parts={response}
              fontClassName={fontClassName}
              workDetails={workDetails}
            />
          </div>
          {(copyText || onBranch) && (activity === undefined || activity.state === 'completed') && (
            <MessageActions
              role="assistant"
              text={copyText}
              timestamp={completedAt}
              today={today}
              alwaysVisible={latest}
              onBranch={onBranch}
              branchDisabled={branchDisabled}
            />
          )}
        </div>
      )}
    </div>
  );
}

function durationLabel(milliseconds: number) {
  const seconds = Math.floor(milliseconds / 1000);
  if (seconds === 0) {
    return '<1s';
  }

  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return [hours && `${hours}h`, minutes && `${minutes}m`, remainder && `${remainder}s`]
    .filter(Boolean)
    .join(' ');
}

function TurnLine({ activity, active }: { activity: TurnActivity; active: boolean }) {
  const running = activity.state === 'running';
  const startedAt = running ? activity.startedAt : undefined;
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (!active || startedAt === undefined) {
      return;
    }
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active, startedAt]);

  const duration = running
    ? startedAt === undefined
      ? undefined
      : Math.max(0, now - startedAt)
    : activity.durationMs;

  const label = {
    running: duration === undefined ? 'Working…' : 'Working for',
    completed: duration === undefined ? 'Completed' : 'Worked for',
    aborted: duration === undefined ? 'Stopped' : 'Stopped after',
    failed: duration === undefined ? 'Failed' : 'Failed after',
  }[activity.state];

  return (
    <TraceLine status={running ? 'running' : activity.state === 'failed' ? 'error' : undefined}>
      <TraceTitle>
        {label}
        {duration !== undefined && (
          <span aria-live={running ? 'off' : undefined}> {durationLabel(duration)}</span>
        )}
      </TraceTitle>
    </TraceLine>
  );
}

function AssistantParts({
  parts,
  fontClassName,
  workDetails,
}: {
  parts: readonly AssistantMessagePart[];
  fontClassName?: string;
  workDetails: WorkDetailsMode;
}) {
  const content: ReactNode[] = [];
  let activity: ReactNode[] = [];
  let activityKey = 'activity:start';
  const expandDetails = workDetails === 'detailed';

  const flushActivity = () => {
    if (activity.length) {
      content.push(<Trace key={activityKey}>{activity}</Trace>);
      activity = [];
    }
  };

  for (const part of parts) {
    if (part.type === 'text') {
      flushActivity();
      content.push(
        <ChatMarkdown
          key={`text:${part.id}`}
          text={part.text}
          streaming={part.streaming}
          className={fontClassName}
        />,
      );
      activityKey = `activity:after:${part.id}`;
    } else if (part.type === 'reasoning') {
      activity.push(
        <ReasoningLine
          key={`reasoning:${part.id}:${workDetails}`}
          part={part}
          fontClassName={fontClassName}
          defaultOpen={expandDetails}
        />,
      );
    } else if (part.type === 'context') {
      activity.push(
        <ContextLine
          key={`context:${part.id}`}
          changes={part.changes}
          text={part.text}
          skill={part.skill}
        />,
      );
    } else {
      activity.push(
        <ToolLine key={`tool:${part.id}:${workDetails}`} part={part} defaultOpen={expandDetails} />,
      );
    }
  }

  flushActivity();
  return content;
}

function ReasoningLine({
  part,
  fontClassName,
  defaultOpen,
}: {
  part: Extract<AssistantMessagePart, { type: 'reasoning' }>;
  fontClassName?: string;
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState<boolean>();
  return (
    <TraceCollapsible open={open ?? (defaultOpen || part.streaming)} onOpenChange={setOpen}>
      <TraceCollapsibleTrigger className="touch-target">
        <TraceLine status={part.streaming ? 'running' : undefined}>
          <TraceIcon>
            <Brain />
          </TraceIcon>
          <TraceTitle>{part.streaming ? 'Thinking…' : 'Thought'}</TraceTitle>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <ChatMarkdown text={part.text} streaming={part.streaming} className={fontClassName} />
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}
