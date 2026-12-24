import { Bubble, BubbleContent } from '@workspace/ui/components/bubble';
import { Message, MessageContent } from '@workspace/ui/components/message';
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from '@workspace/ui/components/message-scroller';
import { toast } from '@workspace/ui/components/toast';
import { Trace } from '@workspace/ui/components/trace';
import { cn } from '@workspace/ui/lib/utils';
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { ConversationClient, Session } from '../conversation/contract.js';
import { getEmptySnapshot, subscribeToEmptyStore } from '../../state/store.js';
import { AssistantResponse } from './assistant-response.js';
import {
  type ChatFontSize,
  useChatFontSize,
  useWorkCollapse,
  useWorkDetails,
} from './chat-preferences.js';
import { ContextLine } from './context-line.js';
import { MessageActions } from './message-actions.js';
import { MessageAttachments } from './message-attachments.js';

const fontScaleClasses: Record<ChatFontSize, string> = {
  small: 'text-[0.8125rem] leading-5.5',
  default: 'text-sm leading-6',
  large: 'text-base leading-7',
};

const traceScaleClasses: Record<ChatFontSize, string> = {
  small: '[&_[data-slot=trace-line]]:text-[0.8125rem]',
  default: '',
  large: '[&_[data-slot=trace-line]]:text-base',
};

export function ChatView({
  session,
  active = true,
  activity,
  onRetry,
}: {
  session: Session;
  active?: boolean;
  activity?: ConversationClient['activity'];
  onRetry?: (text: string) => Promise<void>;
}) {
  const fontSize = useChatFontSize();
  const workDetails = useWorkDetails();
  const workCollapse = useWorkCollapse();
  const fontClassName = fontScaleClasses[fontSize];
  const latestMessage = session.messages.findLast(({ role }) => role !== 'context');
  const [today, setToday] = useState(() => new Date());
  const retrying = Boolean(session.retrying);
  const retryBlocked = Boolean(
    session.savingDraft || session.savingRunSettings || session.savingAccessMode,
  );
  const { id, completedSubmissionId } = session;
  const snapshot = useSyncExternalStore(
    activity?.subscribe ?? subscribeToEmptyStore,
    activity?.getSnapshot ?? getEmptySnapshot,
  );
  const unreadCompletion = snapshot?.[id]?.unreadCompletion;
  const isRunning = Boolean(session.activeSubmissionId || snapshot?.[id]?.running);

  useEffect(() => {
    if (!active || !unreadCompletion || unreadCompletion !== completedSubmissionId || !activity) {
      return;
    }

    let frame: number | undefined;
    let requested = false;

    const visible = () => document.visibilityState === 'visible' && document.hasFocus();

    const schedule = () => {
      if (requested || frame !== undefined || !visible()) {
        return;
      }
      frame = window.requestAnimationFrame(() => {
        frame = undefined;
        if (visible()) {
          requested = true;
          void activity.acknowledge(id, unreadCompletion).catch(() => {
            requested = false;
          });
        }
      });
    };

    schedule();
    window.addEventListener('focus', schedule);
    document.addEventListener('visibilitychange', schedule);
    return () => {
      if (frame !== undefined) {
        window.cancelAnimationFrame(frame);
      }
      window.removeEventListener('focus', schedule);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [active, id, completedSubmissionId, unreadCompletion, activity]);

  useEffect(() => {
    let timer: number | undefined;

    function schedule(now: Date) {
      const midnight = new Date(now);
      midnight.setHours(24, 0, 0, 0);
      timer = window.setTimeout(refresh, midnight.getTime() - now.getTime());
    }

    function refresh() {
      window.clearTimeout(timer);
      const now = new Date();
      setToday((previous) => (previous.toDateString() === now.toDateString() ? previous : now));
      schedule(now);
    }

    schedule(new Date());
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);

  // Resolve the preceding user prompt for one-click retry when the latest assistant turn failed.
  let retryPrompt: string | undefined;
  if (
    onRetry &&
    !isRunning &&
    !session.archivedAt &&
    latestMessage?.role === 'assistant' &&
    latestMessage.activity?.state === 'failed'
  ) {
    const latestIndex = session.messages.lastIndexOf(latestMessage);
    for (let index = latestIndex - 1; index >= 0; index -= 1) {
      const candidate = session.messages[index];
      if (candidate.role === 'user') {
        if (candidate.text.trim() && !candidate.attachments?.length) {
          retryPrompt = candidate.text;
        }
        break;
      }
    }
  }

  const handleRetry = retryPrompt
    ? () => {
        if (retrying || retryBlocked || !onRetry || !retryPrompt) {
          return;
        }
        const prompt = retryPrompt;
        void onRetry(prompt).catch((caught: unknown) => {
          toast.add({
            type: 'error',
            title:
              caught instanceof Error && caught.message
                ? caught.message
                : 'Could not retry the last message.',
          });
        });
      }
    : undefined;

  return (
    <MessageScrollerProvider key={session.id} defaultScrollPosition="end" autoScroll>
      <MessageScroller>
        <MessageScrollerViewport>
          <MessageScrollerContent
            aria-label="Messages"
            aria-live="polite"
            data-chat-font-size={fontSize}
            className={cn('mx-auto w-full max-w-3xl px-4 py-6', traceScaleClasses[fontSize])}
          >
            {session.messages.map((message) => {
              return (
                <MessageScrollerItem key={message.id} messageId={message.id}>
                  <Message align={message.role === 'user' ? 'end' : 'start'}>
                    <MessageContent className="gap-0 md:gap-1.5">
                      {message.role === 'context' ? (
                        <Trace>
                          <ContextLine
                            changes={message.changes}
                            text={message.text}
                            skill={message.skill}
                          />
                        </Trace>
                      ) : message.role === 'user' ? (
                        <>
                          <span className="sr-only">You: </span>
                          {message.attachments?.length ? (
                            <MessageAttachments attachments={message.attachments} />
                          ) : null}
                          {message.text && (
                            <Bubble variant="muted" align="end">
                              <BubbleContent>
                                <p className={cn('break-words whitespace-pre-wrap', fontClassName)}>
                                  {message.text}
                                </p>
                              </BubbleContent>
                            </Bubble>
                          )}
                          <MessageActions
                            role="user"
                            text={message.text}
                            timestamp={message.sentAt}
                            today={today}
                          />
                        </>
                      ) : (
                        <AssistantResponse
                          parts={message.parts}
                          activity={message.activity}
                          active={active}
                          completedAt={message.completedAt}
                          today={today}
                          latest={message === latestMessage}
                          fontClassName={fontClassName}
                          workDetails={workDetails}
                          workCollapse={workCollapse}
                          onRetry={message === latestMessage ? handleRetry : undefined}
                          retrying={retrying}
                          retryDisabled={retryBlocked}
                        />
                      )}
                    </MessageContent>
                  </Message>
                </MessageScrollerItem>
              );
            })}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton aria-label="Scroll to bottom" />
      </MessageScroller>
    </MessageScrollerProvider>
  );
}
