import type { ConversationActivity } from '@workspace/protocol/host';
import { Slot, type ViewRegistry } from '@workspace/runtime/react';
import { BelugaMark } from '@workspace/ui/components/beluga-mark';
import { Button } from '@workspace/ui/components/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@workspace/ui/components/collapsible';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@workspace/ui/components/context-menu';
import { Dialog, DialogTrigger } from '@workspace/ui/components/dialog';
import { DisclosureButton } from '@workspace/ui/components/disclosure-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@workspace/ui/components/dropdown-menu';
import { Input } from '@workspace/ui/components/input';
import { ShellButton } from '@workspace/ui/components/shell-button';
import { toast } from '@workspace/ui/components/toast';
import {
  Archive,
  ChevronDown,
  Folder,
  FolderOpen,
  FolderPlus,
  MessageCirclePlus,
  PanelLeft,
  Search,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLocation, useNavigate } from 'react-router';
import type { WorkspaceClient } from '../../workspaces/contract.js';
import { getEmptySnapshot, subscribeToEmptyStore } from '../../../state/store.js';
import { useLayout } from '../../../workbench/contract.js';
import { type ConversationClient, type Session, sessionTitle } from '../contract.js';
import { SessionActivity } from './session-activity.js';
import { RemoveWorkspaceDialog, RenameSessionDialog } from './session-dialogs.js';
import { SessionRow, type SessionRowActions } from './session-row.js';
import { WorkspaceDialogContent, WorkspaceStart } from './workspace-form.js';
import { workspaceLabel } from './workspace-label.js';

const listRowSpacing = 'gap-2 px-2';

function sameSidebarSessions(prev: readonly Session[], next: readonly Session[]) {
  if (prev === next) {
    return true;
  }
  if (prev.length !== next.length) {
    return false;
  }
  for (let i = 0; i < prev.length; i += 1) {
    const left = prev[i];
    const right = next[i];
    if (
      left.id !== right.id ||
      left.title !== right.title ||
      left.workspaceId !== right.workspaceId ||
      left.isDraft !== right.isDraft ||
      left.createdOrder !== right.createdOrder ||
      left.pinnedAt !== right.pinnedAt ||
      left.archivedAt !== right.archivedAt ||
      left.activeSubmissionId !== right.activeSubmissionId ||
      left.completedSubmissionId !== right.completedSubmissionId
    ) {
      return false;
    }
  }
  return true;
}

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
    !searchTerm && (!mobile || routeSessionId) && currentSession?.isDraft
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
    const latestSessions = client.getSnapshot().sessions;
    const next =
      latestSessions.find(
        (item) => !removedIds.has(item.id) && !item.archivedAt && !item.isDraft,
      ) ?? latestSessions.find((item) => !removedIds.has(item.id) && !item.archivedAt);
    if (next) {
      await navigate(`/chat/${next.id}`);
      return;
    }
    const activeWorkspaces = workspaceClient.getSnapshot();
    if (activeWorkspaces.length > 0) {
      try {
        const fallbackWorkspaceId =
          client.mode === 'demo' ? (activeWorkspaces[0]?.id ?? null) : null;
        await navigate(`/chat/${await client.createSession(fallbackWorkspaceId)}`);
        return;
      } catch {
        // Fall through to /chat if creating a replacement draft fails.
      }
    }
    await navigate('/chat');
  };

  const sessionActions = createSidebarSessionActions({
    client,
    onRename: setRenaming,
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
          renaming={renaming}
          removingWorkspace={removingWorkspace}
          onCloseRename={() => setRenaming(null)}
          onCloseRemoveWorkspace={() => setRemovingWorkspace(null)}
          onSaveRename={async (id, title) => {
            await client.updateSession?.(id, { title });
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

function EmptySearchResults({ query, onClear }: { query: string; onClear: () => void }) {
  return (
    <div className="px-2 py-4 text-sm text-muted-foreground">
      <p className="break-words">No sessions match “{query}”.</p>
      <Button variant="link" className="touch-target px-0" onClick={onClear}>
        Clear search
      </Button>
    </div>
  );
}

function SidebarLifecycleDialogs({
  renaming,
  removingWorkspace,
  onCloseRename,
  onCloseRemoveWorkspace,
  onSaveRename,
  onConfirmRemoveWorkspace,
}: {
  renaming: Session | null;
  removingWorkspace: { id: string; label: string } | null;
  onCloseRename: () => void;
  onCloseRemoveWorkspace: () => void;
  onSaveRename: (id: string, title: string) => Promise<void>;
  onConfirmRemoveWorkspace: (id: string) => Promise<void>;
}) {
  return (
    <>
      <RenameSessionDialog
        session={renaming}
        onOpenChange={(open) => {
          if (!open) {
            onCloseRename();
          }
        }}
        onSave={onSaveRename}
      />
      <RemoveWorkspaceDialog
        workspace={removingWorkspace}
        onOpenChange={(open) => {
          if (!open) {
            onCloseRemoveWorkspace();
          }
        }}
        onConfirm={onConfirmRemoveWorkspace}
      />
    </>
  );
}

function WorkspacesToolbar({
  searching,
  query,
  sortByName,
  showArchived,
  canArchive,
  searchInputRef,
  searchButtonRef,
  onQueryChange,
  onOpenSearch,
  onCloseSearch,
  onToggleSort,
  onToggleArchived,
}: {
  searching: boolean;
  query: string;
  sortByName: boolean;
  showArchived: boolean;
  canArchive: boolean;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  searchButtonRef: React.RefObject<HTMLButtonElement | null>;
  onQueryChange: (value: string) => void;
  onOpenSearch: () => void;
  onCloseSearch: () => void;
  onToggleSort: () => void;
  onToggleArchived: () => void;
}) {
  return (
    <div className={`flex min-h-9 shrink-0 items-center gap-1${searching ? '' : ' ps-2'}`}>
      {searching ? (
        <>
          <Input
            ref={searchInputRef}
            className="touch-target"
            autoFocus
            aria-label="Search sessions"
            placeholder="Search sessions"
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.stopPropagation();
                onCloseSearch();
              }
            }}
          />
          <ShellButton label="Close search" onClick={onCloseSearch}>
            <X />
          </ShellButton>
        </>
      ) : (
        <>
          <span className="mr-auto text-xs font-medium text-muted-foreground">Workspaces</span>
          <ShellButton label="Search sessions" ref={searchButtonRef} onClick={onOpenSearch}>
            <Search />
          </ShellButton>
          <DropdownMenu>
            <DropdownMenuTrigger render={<ShellButton label="View options" />}>
              <SlidersHorizontal />
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem className="touch-target" onClick={onToggleSort}>
                {sortByName ? 'Sort by creation' : 'Sort by name'}
              </DropdownMenuItem>
              {canArchive && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem className="touch-target" onClick={onToggleArchived}>
                    <Archive />
                    {showArchived ? 'Hide archived' : 'Show archived'}
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          <DialogTrigger render={<ShellButton label="Add workspace" />}>
            <FolderPlus />
          </DialogTrigger>
        </>
      )}
    </div>
  );
}

function createSidebarSessionActions({
  client,
  onRename,
  onArchiveDone,
  onRestore,
}: {
  client: ConversationClient;
  onRename: (session: Session) => void;
  onArchiveDone: (id: string) => void;
  onRestore: (id: string) => Promise<void>;
}): SessionRowActions | undefined {
  if (!client.updateSession) {
    return undefined;
  }
  return {
    onRename,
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

function WorkspaceSection({
  label,
  expanded,
  searching,
  sessions,
  currentId,
  canRemove,
  sessionActivity,
  sessionActions,
  onExpandedChange,
  onNewSession,
  onRemove,
  onOpenSession,
}: {
  label: string;
  expanded: boolean;
  searching: boolean;
  sessions: readonly Session[];
  currentId: string | undefined;
  canRemove: boolean;
  sessionActivity: (session: Session) => { running: boolean; unread: boolean };
  sessionActions?: SessionRowActions;
  onExpandedChange: (open: boolean) => void;
  onNewSession: () => void;
  onRemove: () => void;
  onOpenSession: () => void;
}) {
  return (
    <Collapsible open={expanded} onOpenChange={onExpandedChange} render={<section />}>
      <ContextMenu>
        <ContextMenuTrigger className="group/workspace flex items-center rounded-lg hover:bg-sidebar-accent has-focus-visible:bg-sidebar-accent">
          <CollapsibleTrigger
            render={
              <DisclosureButton
                className={`min-w-0 flex-1 hover:bg-transparent aria-expanded:bg-transparent dark:hover:bg-transparent ${listRowSpacing}`}
              />
            }
          >
            <span aria-hidden="true" className="group-hover/workspace:hidden">
              {expanded ? <FolderOpen /> : <Folder />}
            </span>
            <ChevronDown
              aria-hidden="true"
              className={
                expanded
                  ? 'hidden group-hover/workspace:block'
                  : 'hidden -rotate-90 group-hover/workspace:block'
              }
            />
            <span className="truncate text-left">{label}</span>
          </CollapsibleTrigger>
          {!searching && (
            <ShellButton
              label={`New session in ${label}`}
              data-collapsed={!expanded || undefined}
              className="text-muted-foreground [@media(hover:hover)]:not-group-hover/workspace:not-group-focus-within/workspace:hidden [@media(hover:none)]:data-collapsed:hidden"
              onClick={onNewSession}
            >
              <MessageCirclePlus />
            </ShellButton>
          )}
        </ContextMenuTrigger>
        {canRemove && (
          <ContextMenuContent aria-label="Workspace actions" className="w-52">
            <DropdownMenuItem variant="destructive" className="touch-target" onClick={onRemove}>
              <Trash2 />
              Remove workspace
            </DropdownMenuItem>
          </ContextMenuContent>
        )}
      </ContextMenu>
      <CollapsibleContent className="flex flex-col gap-0.5 not-empty:pt-0.5">
        {sessions.map((session) => (
          <SessionRow
            key={session.id}
            session={session}
            current={session.id === currentId}
            {...sessionActivity(session)}
            nested
            actions={sessionActions}
            onClick={onOpenSession}
          />
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}

function resolveFallbackSession(sessions: readonly Session[], initialId: string) {
  return (
    sessions.find((session) => session.id === initialId && !session.archivedAt) ??
    sessions.find((session) => !session.archivedAt && session.isDraft) ??
    sessions.find((session) => !session.archivedAt)
  );
}

function groupActiveSessions(
  sessions: readonly Session[],
  searchTerm: string,
  sortByName: boolean,
) {
  const matches = sessions.filter(
    (session) =>
      !session.isDraft &&
      !session.archivedAt &&
      sessionTitle(session).toLowerCase().includes(searchTerm),
  );
  matches.sort((left, right) => {
    const leftPinned = left.pinnedAt ?? '';
    const rightPinned = right.pinnedAt ?? '';
    if (leftPinned !== rightPinned) {
      if (!leftPinned) {
        return 1;
      }
      if (!rightPinned) {
        return -1;
      }
      return rightPinned.localeCompare(leftPinned);
    }
    if (sortByName) {
      return sessionTitle(left).localeCompare(sessionTitle(right));
    }
    return (right.createdOrder ?? 0) - (left.createdOrder ?? 0);
  });
  const groups = new Map<Session['workspaceId'], Session[]>();
  for (const session of matches) {
    const group = groups.get(session.workspaceId);
    if (group) {
      group.push(session);
    } else {
      groups.set(session.workspaceId, [session]);
    }
  }
  return groups;
}

function filterArchivedSessions(sessions: readonly Session[], searchTerm: string) {
  return sessions
    .filter(
      (session) =>
        !session.isDraft &&
        Boolean(session.archivedAt) &&
        sessionTitle(session).toLowerCase().includes(searchTerm),
    )
    .sort((left, right) => (right.archivedAt ?? '').localeCompare(left.archivedAt ?? ''));
}

function ArchivedSection({
  sessions,
  currentId,
  actions,
  onOpen,
}: {
  sessions: readonly Session[];
  currentId: string | undefined;
  actions?: SessionRowActions;
  onOpen: () => void;
}) {
  return (
    <Collapsible defaultOpen render={<section aria-label="Archived" />}>
      <CollapsibleTrigger
        render={
          <DisclosureButton
            size="sm"
            className="group/archived gap-2 px-2 text-xs text-muted-foreground"
          />
        }
      >
        <Archive className="size-3.5" />
        <span>Archived</span>
        <span>{sessions.length}</span>
        <ChevronDown
          aria-hidden="true"
          className="ms-auto -rotate-90 group-aria-expanded/archived:rotate-0"
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-0.5 pt-0.5">
        {sessions.length === 0 ? (
          <p className="px-2 py-1 text-xs text-muted-foreground">No archived conversations.</p>
        ) : (
          sessions.map((session) => (
            <SessionRow
              key={session.id}
              session={session}
              current={session.id === currentId}
              running={false}
              unread={false}
              actions={actions}
              onClick={onOpen}
            />
          ))
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}

function SidebarHeader({
  mobile,
  drawer,
  toggleSidebar,
}: {
  mobile: boolean;
  drawer: boolean;
  toggleSidebar: () => void;
}) {
  return (
    <div className="flex min-h-9 shrink-0 items-center justify-between gap-2 ps-2">
      {mobile ? (
        <h1 className="truncate text-base font-semibold">Chats</h1>
      ) : (
        <div className="flex min-w-0 items-center gap-2 text-base font-semibold">
          <span className="grid size-5 shrink-0 place-items-center rounded-md bg-primary text-primary-foreground">
            <BelugaMark className="size-4 text-current" />
          </span>
          <span className="truncate">Beluga</span>
        </div>
      )}
      {drawer && !mobile && (
        <ShellButton data-sidebar-toggle label="Close sidebar" onClick={toggleSidebar}>
          <PanelLeft />
        </ShellButton>
      )}
    </div>
  );
}

function getSessionActivity(
  session: Session,
  activity: ConversationActivity | undefined,
  currentId: string,
) {
  const status = activity?.[session.id];
  return {
    running: Boolean(status?.running || (session.id === currentId && session.activeSubmissionId)),
    unread: Boolean(status?.unreadCompletion),
  };
}
