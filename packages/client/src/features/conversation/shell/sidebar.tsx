import { MANUAL_UNREAD_MARKER } from '@workspace/protocol/host';
import { Slot, type ViewRegistry } from '@workspace/runtime/react';
import { Button } from '@workspace/ui/components/button';
import { Dialog } from '@workspace/ui/components/dialog';
import { toast } from '@workspace/ui/components/toast';
import { copyText } from '@workspace/ui/lib/clipboard';
import { MessageCirclePlus } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLocation, useNavigate } from 'react-router';
import type { WorkspaceClient } from '../../workspaces/contract.js';
import type { ConversationClient, Session } from '../contract.js';
import { getEmptySnapshot, subscribeToEmptyStore } from '../../../state/store.js';
import { useLayout } from '../../../workbench/contract.js';
import type { SessionRowActions } from './session-row.js';
import { downloadSessionMarkdown } from './export-markdown.js';
import { SessionActivity } from './session-activity.js';
import {
  filterArchivedSessions,
  getSessionActivity,
  groupActiveSessions,
  resolveFallbackSession,
  sameSidebarSessions,
} from './sidebar-grouping.js';
import {
  ArchivedSection,
  EmptySearchResults,
  SidebarHeader,
  SidebarLifecycleDialogs,
  WorkspaceSection,
  WorkspacesToolbar,
} from './sidebar-sections.js';
import { WorkspaceDialogContent, WorkspaceStart } from './workspace-form.js';
import { workspaceLabel } from './workspace-label.js';

function useSidebarSessions(client: ConversationClient): readonly Session[] {
  const [sessions, setSessions] = useState(() => client.getSnapshot().sessions);
  const currentRef = useRef(sessions);
  useEffect(() => {
    const sync = () => {
      const next = client.getSnapshot().sessions;
      if (!sameSidebarSessions(currentRef.current, next)) {
        currentRef.current = next;
        setSessions(next);
      }
    };

    sync();
    return client.subscribe(sync);
  }, [client]);
  return sessions;
}

async function resolvePostRemovalPath(
  client: ConversationClient,
  workspaceClient: WorkspaceClient,
  removedIds: ReadonlySet<string>,
): Promise<string> {
  const latestSessions = client.getSnapshot().sessions;
  const next =
    latestSessions.find((item) => !removedIds.has(item.id) && !item.archivedAt && !item.isDraft) ??
    latestSessions.find((item) => !removedIds.has(item.id) && !item.archivedAt);
  if (next) {
    return `/chat/${next.id}`;
  }
  const activeWorkspaces = workspaceClient.getSnapshot();
  if (activeWorkspaces.length > 0) {
    try {
      const fallbackWorkspaceId = client.mode === 'demo' ? (activeWorkspaces[0]?.id ?? null) : null;
      return `/chat/${await client.createSession(fallbackWorkspaceId)}`;
    } catch {
      // Fall through to /chat if creating a replacement draft fails.
    }
  }
  return '/chat';
}

export function ConversationSidebar({
  client,
  workspaceClient,
  views,
}: {
  client: ConversationClient;
  workspaceClient: WorkspaceClient;
  views?: ViewRegistry;
}) {
  const sidebarSessions = useSidebarSessions(client);
  const activity = useSyncExternalStore(
    client.activity?.subscribe ?? subscribeToEmptyStore,
    client.activity?.getSnapshot ?? getEmptySnapshot,
  );
  const workspaces = useSyncExternalStore(workspaceClient.subscribe, workspaceClient.getSnapshot);
  const { mobile, drawer, toggleSidebar, closeDrawer } = useLayout();
  const navigate = useNavigate();
  const routeSessionId = useLocation().pathname.split('/')[2];
  const fallbackSession = resolveFallbackSession(
    sidebarSessions,
    client.initialSessionId ?? 'welcome',
  );
  const sessionId = routeSessionId || fallbackSession?.id || client.initialSessionId || 'welcome';
  const currentSession = sidebarSessions.find((session) => session.id === sessionId);

  const sessionActivity = (session: Session) => getSessionActivity(session, activity, sessionId);

  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchButtonRef = useRef<HTMLButtonElement>(null);
  const restoreSearchFocusRef = useRef(false);

  const closeSearch = () => {
    restoreSearchFocusRef.current = true;
    setSearching(false);
    setQuery('');
  };

  useLayoutEffect(() => {
    if (!searching && restoreSearchFocusRef.current) {
      restoreSearchFocusRef.current = false;
      searchButtonRef.current?.focus();
    }
  }, [searching]);

  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const [searchFolded, setSearchFolded] = useState<ReadonlySet<string>>(() => new Set());
  const [sortByName, setSortByName] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [adding, setAdding] = useState(false);
  const [renaming, setRenaming] = useState<Session | null>(null);
  const [deletingSession, setDeletingSession] = useState<Session | null>(null);
  const [removingWorkspace, setRemovingWorkspace] = useState<{ id: string; label: string } | null>(
    null,
  );
  const [sessionError, setSessionError] = useState('');

  const create = async (
    workspaceId = currentSession?.workspaceId ??
      (client.mode === 'demo' ? (workspaces[0]?.id ?? null) : null),
  ) => {
    setSessionError('');
    await navigate(`/chat/${await client.createSession(workspaceId)}`);
    closeDrawer();
  };

  const searchTerm = query.toLowerCase();
  const currentDraft =
    !searchTerm &&
    currentSession?.isDraft &&
    (!mobile || Boolean(routeSessionId) || Boolean(currentSession.draft.trim()))
      ? currentSession
      : undefined;

  const setGroupExpanded = (id: string, expanded: boolean) =>
    (searchTerm ? setSearchFolded : setFolded)((current) => {
      if (current.has(id) === !expanded) {
        return current;
      }
      const next = new Set(current);
      if (expanded) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });

  const startSession = async (workspaceId?: string) => {
    try {
      await create(workspaceId);
      if (workspaceId) {
        setGroupExpanded(workspaceId, true);
      }
    } catch (error) {
      setSessionError(error instanceof Error ? error.message : 'Could not start a session.');
    }
  };

  const sessionsByWorkspace = useMemo(
    () => groupActiveSessions(sidebarSessions, searchTerm, sortByName),
    [sidebarSessions, searchTerm, sortByName],
  );
  const archivedSessions = useMemo(
    () => filterArchivedSessions(sidebarSessions, searchTerm),
    [sidebarSessions, searchTerm],
  );

  const toggleShowArchived = () => {
    const next = !showArchived;
    setShowArchived(next);
    if (next) {
      void client.refreshCatalog?.().catch(() => {
        toast.add({ type: 'error', title: 'Could not refresh archived conversations.' });
      });
    }
  };

  const restoreSession = async (id: string) => {
    try {
      await client.updateSession?.(id, { archived: false });
    } catch (caught) {
      toast.add({
        type: 'error',
        title: caught instanceof Error ? caught.message : 'Could not restore this conversation.',
      });
    }
  };

  const navigateAwayFrom = async (removedIds: ReadonlySet<string>) => {
    if (!removedIds.has(sessionId)) {
      return;
    }
    await navigate(await resolvePostRemovalPath(client, workspaceClient, removedIds));
  };

  const sessionActions = createSidebarSessionActions({
    client,
    activity,
    onRename: setRenaming,
    onDelete: client.deleteSession ? setDeletingSession : undefined,
    onBranchDone: (id) => {
      closeDrawer();
      void navigate(`/chat/${id}`);
    },
    onArchiveDone: (id) => {
      void navigateAwayFrom(new Set([id]));
    },
    onRestore: restoreSession,
  });

  return (
    <Dialog open={adding} onOpenChange={setAdding}>
      <div className="flex h-full min-h-0 flex-col gap-2 p-2">
        <SidebarHeader mobile={mobile} drawer={drawer} toggleSidebar={toggleSidebar} />
        {views && <Slot views={views} name="conversation-sidebar-header" />}
        {workspaces.length ? (
          <>
            <Button
              variant="secondary"
              size="lg"
              className="touch-target"
              onClick={() => void startSession()}
            >
              <MessageCirclePlus />
              New session
            </Button>
            {sessionError && (
              <p role="alert" className="px-2 text-sm text-destructive">
                {sessionError}
              </p>
            )}
            <div className="flex min-h-0 flex-1 flex-col">
              <section aria-label="Workspaces" className="flex min-h-0 flex-1 flex-col gap-1">
                <WorkspacesToolbar
                  searching={searching}
                  query={query}
                  sortByName={sortByName}
                  showArchived={showArchived}
                  canArchive={Boolean(client.updateSession)}
                  searchInputRef={searchInputRef}
                  searchButtonRef={searchButtonRef}
                  onQueryChange={(value) => {
                    setQuery(value);
                    setSearchFolded(new Set());
                  }}
                  onOpenSearch={() => setSearching(true)}
                  onCloseSearch={closeSearch}
                  onToggleSort={() => setSortByName((value) => !value)}
                  onToggleArchived={toggleShowArchived}
                />
                <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain">
                  {workspaces.map((workspace) => {
                    const savedSessions = sessionsByWorkspace.get(workspace.id) ?? [];
                    const sessions =
                      currentDraft?.workspaceId === workspace.id
                        ? [currentDraft, ...savedSessions]
                        : savedSessions;
                    if (searchTerm && !sessions.length) {
                      return null;
                    }
                    const expanded = !(searchTerm ? searchFolded : folded).has(workspace.id);
                    const label = workspaceLabel(workspace, workspaces);
                    return (
                      <WorkspaceSection
                        key={workspace.id}
                        label={label}
                        expanded={expanded}
                        searching={Boolean(searchTerm)}
                        sessions={sessions}
                        currentId={mobile ? undefined : sessionId}
                        canRemove={Boolean(workspaceClient.removeWorkspace)}
                        sessionActivity={sessionActivity}
                        sessionActions={sessionActions}
                        onExpandedChange={(open) => setGroupExpanded(workspace.id, open)}
                        onNewSession={() => void startSession(workspace.id)}
                        onRemove={() => setRemovingWorkspace({ id: workspace.id, label })}
                        onOpenSession={closeDrawer}
                      />
                    );
                  })}
                  {showArchived && (
                    <ArchivedSection
                      sessions={archivedSessions}
                      currentId={mobile ? undefined : sessionId}
                      actions={sessionActions}
                      onOpen={closeDrawer}
                    />
                  )}
                  {query &&
                    !sessionsByWorkspace.size &&
                    (!showArchived || !archivedSessions.length) && (
                      <EmptySearchResults
                        query={query}
                        onClear={() => {
                          setQuery('');
                          searchInputRef.current?.focus();
                        }}
                      />
                    )}
                </div>
              </section>
              {client.activity && (
                <SessionActivity
                  sessions={sidebarSessions}
                  workspaces={workspaces}
                  currentId={mobile ? undefined : sessionId}
                  activity={activity}
                  actions={sessionActions}
                  onOpen={closeDrawer}
                />
              )}
            </div>
          </>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain">
            {(mobile || drawer) && <WorkspaceStart />}
            {archivedSessions.length > 0 && (
              <ArchivedSection
                sessions={archivedSessions}
                currentId={mobile ? undefined : sessionId}
                actions={sessionActions}
                onOpen={closeDrawer}
              />
            )}
          </div>
        )}
        <WorkspaceDialogContent
          client={workspaceClient}
          mobile={mobile}
          open={adding}
          onAdded={async (id) => {
            await create(id);
            setAdding(false);
          }}
        />
        <SidebarLifecycleDialogs
          mode={client.mode}
          renaming={renaming}
          deletingSession={deletingSession}
          removingWorkspace={removingWorkspace}
          onCloseRename={() => setRenaming(null)}
          onCloseDeleteSession={() => setDeletingSession(null)}
          onCloseRemoveWorkspace={() => setRemovingWorkspace(null)}
          onSaveRename={async (id, title) => {
            await client.updateSession?.(id, { title });
          }}
          onConfirmDeleteSession={async (id) => {
            await client.deleteSession?.(id);
            await navigateAwayFrom(new Set([id]));
            toast.add({ title: 'Conversation deleted' });
          }}
          onConfirmRemoveWorkspace={async (id) => {
            const affected = new Set(
              client
                .getSnapshot()
                .sessions.filter((session) => session.workspaceId === id && !session.isDraft)
                .map((session) => session.id),
            );
            await workspaceClient.removeWorkspace?.(id);
            client.pruneWorkspaceSessions?.(id);
            await navigateAwayFrom(affected);
            toast.add({ title: 'Workspace removed' });
          }}
        />
      </div>
    </Dialog>
  );
}

function createSidebarSessionActions({
  client,
  activity,
  onRename,
  onDelete,
  onBranchDone,
  onArchiveDone,
  onRestore,
}: {
  client: ConversationClient;
  activity: ReturnType<NonNullable<ConversationClient['activity']>['getSnapshot']> | undefined;
  onRename: (session: Session) => void;
  onDelete?: (session: Session) => void;
  onBranchDone: (id: string) => void;
  onArchiveDone: (id: string) => void;
  onRestore: (id: string) => Promise<void>;
}): SessionRowActions {
  const sessionUrl = client.sessionUrl;
  const branchSession = client.branchSession;
  const baseActions: SessionRowActions = {
    ...(branchSession
      ? {
          onBranch: (session) => {
            void branchSession(session.id)
              .then((branched) => {
                onBranchDone(branched.id);
                toast.add({
                  title: 'Branched conversation',
                  description: 'Workspace files on disk are unchanged.',
                });
              })
              .catch((caught: unknown) => {
                toast.add({
                  type: 'error',
                  title:
                    caught instanceof Error && caught.message
                      ? caught.message
                      : 'Could not branch this conversation.',
                });
              });
          },
        }
      : {}),
    ...(sessionUrl
      ? {
          onCopyLink: (session) => {
            const url = sessionUrl(session.id);
            void copyText(url)
              .then(() => {
                toast.add({ title: 'Chat link copied' });
              })
              .catch(() => {
                toast.add({ type: 'error', title: 'Could not copy chat link' });
              });
          },
        }
      : {}),
    onExport: (session) => {
      void (async () => {
        const latestSession =
          client.getSnapshot().sessions.find((item) => item.id === session.id) ?? session;
        const messages = client.loadSessionMessages
          ? await client.loadSessionMessages(session.id)
          : latestSession.messages;
        downloadSessionMarkdown(latestSession, messages);
        toast.add({ title: 'Conversation exported' });
      })().catch((caught: unknown) => {
        toast.add({
          type: 'error',
          title:
            caught instanceof Error && caught.message
              ? caught.message
              : 'Could not export this conversation.',
        });
      });
    },
  };

  if (!client.updateSession) {
    return baseActions;
  }

  return {
    ...baseActions,
    onRename,
    onDelete,
    ...(client.activity
      ? {
          onMarkRead: (session) => {
            const submissionId = activity?.[session.id]?.unreadCompletion ?? MANUAL_UNREAD_MARKER;
            void client.activity?.acknowledge(session.id, submissionId).catch(() => {
              toast.add({ type: 'error', title: 'Could not mark conversation as read.' });
            });
          },
          ...(client.activity.markUnread
            ? {
                onMarkUnread: (session) => {
                  void client.activity?.markUnread?.(session.id).catch((caught: unknown) => {
                    toast.add({
                      type: 'error',
                      title:
                        caught instanceof Error && caught.message
                          ? caught.message
                          : 'Could not mark conversation as unread.',
                    });
                  });
                },
              }
            : {}),
        }
      : {}),
    onTogglePin: (session) => {
      void client
        .updateSession?.(session.id, { pinned: !session.pinnedAt })
        .catch((caught: unknown) => {
          toast.add({
            type: 'error',
            title: caught instanceof Error ? caught.message : 'Could not update pin state.',
          });
        });
    },
    onArchive: (session) => {
      void client
        .updateSession?.(session.id, { archived: true })
        .then(() => {
          onArchiveDone(session.id);
          toast.add({
            title: 'Conversation archived',
            actionProps: {
              children: 'Undo',
              onClick: () => {
                void onRestore(session.id);
              },
            },
          });
        })
        .catch((caught: unknown) => {
          toast.add({
            type: 'error',
            title:
              caught instanceof Error ? caught.message : 'Could not archive this conversation.',
          });
        });
    },
    onRestore: (session) => {
      void onRestore(session.id);
    },
  };
}
