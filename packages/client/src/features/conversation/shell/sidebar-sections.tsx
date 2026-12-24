import type { RefObject } from 'react';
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
import { DialogTrigger } from '@workspace/ui/components/dialog';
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
import type { ConversationClient, Session } from '../contract.js';
import {
  DeleteSessionDialog,
  RemoveWorkspaceDialog,
  RenameSessionDialog,
} from './session-dialogs.js';
import { SessionRow, type SessionRowActions } from './session-row.js';

const listRowSpacing = 'gap-2 px-2';

export function EmptySearchResults({ query, onClear }: { query: string; onClear: () => void }) {
  return (
    <div className="px-2 py-4 text-sm text-muted-foreground">
      <p className="break-words">No sessions match “{query}”.</p>
      <Button variant="link" className="touch-target px-0" onClick={onClear}>
        Clear search
      </Button>
    </div>
  );
}

export function SidebarLifecycleDialogs({
  mode,
  renaming,
  deletingSession,
  removingWorkspace,
  onCloseRename,
  onCloseDeleteSession,
  onCloseRemoveWorkspace,
  onSaveRename,
  onConfirmDeleteSession,
  onConfirmRemoveWorkspace,
}: {
  mode: ConversationClient['mode'];
  renaming: Session | null;
  deletingSession: Session | null;
  removingWorkspace: { id: string; label: string } | null;
  onCloseRename: () => void;
  onCloseDeleteSession: () => void;
  onCloseRemoveWorkspace: () => void;
  onSaveRename: (id: string, title: string) => Promise<void>;
  onConfirmDeleteSession: (id: string) => Promise<void>;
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
      <DeleteSessionDialog
        session={deletingSession}
        mode={mode}
        onOpenChange={(open) => {
          if (!open) {
            onCloseDeleteSession();
          }
        }}
        onConfirm={onConfirmDeleteSession}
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

export function WorkspacesToolbar({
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
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchButtonRef: RefObject<HTMLButtonElement | null>;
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

export function WorkspaceSection({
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

export function ArchivedSection({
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

export function SidebarHeader({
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
