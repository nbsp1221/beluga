import type { Plugin } from '@workspace/runtime';
import { toast } from '@workspace/ui/components/toast';
import { createElement, useEffect } from 'react';
import { useNavigate } from 'react-router';
import type { ConversationClient, Session } from '../conversation/contract.js';
import '../../workbench/contract.js';
import { chatMarkdown } from './chat-markdown.js';
import { ChatDisplaySettingsFields } from './chat-settings-fields.js';
import { createClientModule } from './module-client.js';

const chatView = createClientModule(() => import('./chat-view.js'));

function hasAnswerText(session: Session) {
  return session.messages.some(
    (message) => message.role === 'assistant' && message.parts.some(({ type }) => type === 'text'),
  );
}

function prepareMarkdown() {
  // ChatMarkdown handles errors from the shared request when it renders.
  void chatMarkdown.prepare().catch(() => undefined);
}

function prepareChat(session: Session) {
  if (!session.messages.length) {
    return;
  }

  void chatView.prepare().catch(() => undefined);
  if (hasAnswerText(session)) {
    prepareMarkdown();
  }
}

function ChatPane({
  session,
  active,
  client,
}: {
  session: Session;
  active?: boolean;
  client: ConversationClient;
}) {
  const navigate = useNavigate();
  const { module: view, failed } = chatView.useModule();
  const hasAnswer = active && hasAnswerText(session);

  useEffect(() => {
    if (hasAnswer) {
      prepareMarkdown();
    }
  }, [hasAnswer]);

  if (failed) {
    return (
      <p role="status" className="px-4 py-6 text-sm text-muted-foreground">
        Chat could not load. Refresh the page to try again.
      </p>
    );
  }
  const branchSession = client.branchSession;
  return view
    ? createElement(view.ChatView, {
        session,
        active,
        activity: client.activity,
        onRetry: async (text: string) => {
          await client.send(session.id, { mode: 'Standard mode', attachments: [], text });
        },
        ...(branchSession
          ? {
              onBranch: async (options: {
                upToSubmissionId?: string;
                beforeSubmissionId?: string;
              }) => {
                const branched = await branchSession(session.id, options);
                await navigate(`/chat/${branched.id}`);
                toast.add({
                  title: 'Branched conversation',
                  description: 'Workspace files on disk are unchanged.',
                });
              },
              onEditAndBranch: async (beforeSubmissionId: string, editedText: string) => {
                const branched = await branchSession(session.id, { beforeSubmissionId });
                await navigate(`/chat/${branched.id}`);
                toast.add({
                  title: 'Branched conversation',
                  description: 'Workspace files on disk are unchanged.',
                });

                const sendEdited = (branchId: string, text: string) => {
                  let accepted = false;
                  let superseded = false;
                  let used = false;
                  let toastId: string | undefined;

                  const dismiss = () => {
                    if (toastId !== undefined) {
                      toast.close(toastId);
                      toastId = undefined;
                    }
                  };

                  void client
                    .send(branchId, {
                      mode: 'Standard mode',
                      attachments: [],
                      text,
                      onAccepted: () => {
                        accepted = true;
                        dismiss();
                      },
                      onSuperseded: () => {
                        superseded = true;
                        dismiss();
                      },
                    })
                    .catch((caught: unknown) => {
                      const latest = client
                        .getSnapshot()
                        .sessions.find((item) => item.id === branchId);
                      const restoreDraft =
                        !accepted && !superseded && Boolean(latest) && !latest?.draft.trim();
                      if (restoreDraft) {
                        client.setDraft(branchId, text);
                      }
                      const canRetry = !accepted && !superseded && !restoreDraft && Boolean(latest);
                      toastId = toast.add({
                        type: 'error',
                        title:
                          caught instanceof Error && caught.message
                            ? caught.message
                            : 'Could not send the edited message.',
                        ...(canRetry
                          ? {
                              actionProps: {
                                children: 'Retry',
                                onClick: () => {
                                  if (used || superseded) {
                                    return;
                                  }
                                  used = true;
                                  dismiss();
                                  sendEdited(branchId, text);
                                },
                              },
                            }
                          : {}),
                      });
                    });
                };

                sendEdited(branched.id, editedText);
              },
            }
          : {}),
      })
    : null;
}

export const chatClient: Plugin = {
  id: 'chat',
  requires: ['conversationViews', 'conversation', 'views'],
  setup(context) {
    const client = context.get('conversation');
    const views = context.get('views');
    context.onDispose(views.register('settings-general-chat-display', ChatDisplaySettingsFields));
    context.onDispose(
      context.get('conversationViews').register({
        id: 'chat',
        label: 'Chat',
        component: (props) => createElement(ChatPane, { ...props, client }),
        prepare: prepareChat,
        composer: true,
      }),
    );
  },
};
