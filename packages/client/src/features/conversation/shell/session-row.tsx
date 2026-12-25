import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@workspace/ui/components/context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@workspace/ui/components/dropdown-menu';
import { ShellButton } from '@workspace/ui/components/shell-button';
import { Spinner } from '@workspace/ui/components/spinner';
import { toast } from '@workspace/ui/components/toast';
import { copyText } from '@workspace/ui/lib/clipboard';
import { sidebarLinkClassName } from '@workspace/ui/lib/sidebar-link';
import { cn } from '@workspace/ui/lib/utils';
import {
  Archive,
  ArchiveRestore,
  Copy,
  Download,
  Ellipsis,
  Eye,
  EyeOff,
  GitFork,
  Hash,
  Link2,
  Pencil,
  Pin,
  PinOff,
  Trash2,
} from 'lucide-react';
import { useRef } from 'react';
import { Link } from 'react-router';
import { type Session, sessionTitle } from '../contract.js';

export interface SessionRowActions {
  onRename?: (session: Session) => void;
  onTogglePin?: (session: Session) => void;
  onMarkRead?: (session: Session) => void;
  onMarkUnread?: (session: Session) => void;
  onBranch?: (session: Session) => void;
  onCopyLink?: (session: Session) => void;
  onExport?: (session: Session) => void;
  onArchive?: (session: Session) => void;
  onRestore?: (session: Session) => void;
  onDelete?: (session: Session) => void;
}

export function SessionRow({
  session,
  current,
  running,
  unread,
  workspace,
  nested,
  actions,
  onClick,
}: {
  session: Session;
  current: boolean;
  running: boolean;
  unread: boolean;
  workspace?: string;
  nested?: boolean;
  actions?: SessionRowActions;
  onClick: () => void;
}) {
  const linkRef = useRef<HTMLAnchorElement>(null);
  const title = sessionTitle(session);
  const pinned = Boolean(session.pinnedAt);
  const archived = Boolean(session.archivedAt);
  const status = running ? 'Running' : unread ? 'Unread response' : undefined;
  const linkClassName = cn(
    'flex min-h-12 items-center gap-2 rounded-lg border border-transparent px-2 py-1 text-sm focus-visible:outline-sidebar-ring aria-[current=page]:font-medium md:min-h-8',
    nested && 'ps-8',
  );

  const link = (
    <Link
      ref={linkRef}
      to={`/chat/${session.id}`}
      aria-current={current ? 'page' : undefined}
      onClick={onClick}
      className={
        session.isDraft ? sidebarLinkClassName(linkClassName) : `min-w-0 flex-1 ${linkClassName}`
      }
    >
      <span className="min-w-0 flex-1 truncate">{title}</span>
      {pinned && !archived && (
        <Pin aria-label="Pinned" className="size-3 shrink-0 text-muted-foreground" />
      )}
      {workspace && (
        <span className="max-w-1/3 shrink-0 truncate text-xs text-muted-foreground">
          {workspace}
        </span>
      )}
      {status && <span className="sr-only">{status}</span>}
    </Link>
  );

  if (session.isDraft) {
    return link;
  }

  return (
    <ContextMenu>
      <ContextMenuTrigger className="group/session flex items-center rounded-lg text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground has-focus-visible:bg-sidebar-accent has-aria-[current=page]:bg-sidebar-accent has-aria-[current=page]:text-sidebar-accent-foreground has-data-popup-open:bg-sidebar-accent data-popup-open:bg-sidebar-accent">
        {link}
        <div className="grid shrink-0 grid-flow-col items-center">
          <span
            aria-hidden="true"
            className="row-start-1 grid size-4 place-items-center justify-self-center group-hover/session:invisible [@media(hover:hover)]:col-start-1 [@media(hover:hover)]:group-has-focus-visible/session:invisible [@media(hover:hover)]:group-has-data-popup-open/session:invisible [@media(hover:hover)]:group-data-popup-open/session:invisible"
          >
            {running ? (
              <Spinner className="size-3 motion-reduce:animate-none" />
            ) : (
              unread && <span className="size-1.5 rounded-full bg-primary" />
            )}
          </span>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <ShellButton
                  label={`Actions for ${title}`}
                  className="row-start-1 text-muted-foreground transition-colors group-hover/session:opacity-100 group-has-focus-visible/session:opacity-100 group-data-popup-open/session:opacity-100 data-popup-open:opacity-100 [@media(hover:hover)]:col-start-1 [@media(hover:hover)]:opacity-0"
                />
              }
            >
              <Ellipsis />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" aria-label="Session actions" className="w-52">
              <SessionMenuItems
                session={session}
                unread={unread}
                running={running}
                actions={actions}
              />
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent aria-label="Session actions" className="w-52" finalFocus={linkRef}>
        <SessionMenuItems session={session} unread={unread} running={running} actions={actions} />
      </ContextMenuContent>
    </ContextMenu>
  );
}

// Base UI exposes the same item and submenu primitives in both menu roots.
function SessionMenuItems({
  session,
  unread,
  running,
  actions,
}: {
  session: Session;
  unread: boolean;
  running: boolean;
  actions?: SessionRowActions;
}) {
  const pinned = Boolean(session.pinnedAt);
  const archived = Boolean(session.archivedAt);

  async function copySessionId() {
    try {
      await copyText(session.id);
      toast.add({ title: 'Session ID copied' });
    } catch {
      toast.add({ type: 'error', title: 'Could not copy session ID' });
    }
  }

  if (archived) {
    return (
      <>
        <DropdownMenuGroup>
          <DropdownMenuItem
            className="touch-target"
            disabled={!actions?.onRestore}
            onClick={() => actions?.onRestore?.(session)}
          >
            <ArchiveRestore />
            Restore
          </DropdownMenuItem>
          {actions?.onExport && (
            <DropdownMenuItem className="touch-target" onClick={() => actions.onExport?.(session)}>
              <Download />
              Export chat
            </DropdownMenuItem>
          )}
          <DropdownMenuItem className="touch-target" onClick={() => void copySessionId()}>
            <Hash />
            Copy session ID
          </DropdownMenuItem>
        </DropdownMenuGroup>
        {actions?.onDelete && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuItem
                variant="destructive"
                className="touch-target"
                onClick={() => actions.onDelete?.(session)}
              >
                <Trash2 />
                Delete permanently
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </>
        )}
      </>
    );
  }

  const canToggleRead = unread ? Boolean(actions?.onMarkRead) : Boolean(actions?.onMarkUnread);

  return (
    <>
      <DropdownMenuGroup>
        <DropdownMenuItem
          className="touch-target"
          disabled={!actions?.onRename}
          onClick={() => actions?.onRename?.(session)}
        >
          <Pencil />
          Rename
        </DropdownMenuItem>
        <DropdownMenuItem
          className="touch-target"
          disabled={!actions?.onTogglePin}
          onClick={() => actions?.onTogglePin?.(session)}
        >
          {pinned ? <PinOff /> : <Pin />}
          {pinned ? 'Unpin' : 'Pin'}
        </DropdownMenuItem>
        {canToggleRead && (
          <DropdownMenuItem
            className="touch-target"
            disabled={running}
            onClick={() => {
              if (unread) {
                actions?.onMarkRead?.(session);
              } else {
                actions?.onMarkUnread?.(session);
              }
            }}
          >
            {unread ? <Eye /> : <EyeOff />}
            {unread ? 'Mark as read' : 'Mark as unread'}
          </DropdownMenuItem>
        )}
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        {actions?.onBranch && (
          <DropdownMenuItem
            className="touch-target"
            disabled={running || Boolean(session.branching)}
            onClick={() => actions.onBranch?.(session)}
          >
            <GitFork />
            Branch chat
          </DropdownMenuItem>
        )}
        {actions?.onCopyLink ? (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger className="touch-target">
              <Copy />
              Copy
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuGroup>
                <DropdownMenuItem
                  className="touch-target"
                  onClick={() => actions.onCopyLink?.(session)}
                >
                  <Link2 />
                  Chat link
                </DropdownMenuItem>
                <DropdownMenuItem className="touch-target" onClick={() => void copySessionId()}>
                  <Hash />
                  Session ID
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ) : (
          <DropdownMenuItem className="touch-target" onClick={() => void copySessionId()}>
            <Hash />
            Copy session ID
          </DropdownMenuItem>
        )}
        {actions?.onExport && (
          <DropdownMenuItem className="touch-target" onClick={() => actions.onExport?.(session)}>
            <Download />
            Export chat
          </DropdownMenuItem>
        )}
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuItem
          className="touch-target"
          disabled={!actions?.onArchive || running}
          onClick={() => actions?.onArchive?.(session)}
        >
          <Archive />
          Archive
        </DropdownMenuItem>
      </DropdownMenuGroup>
    </>
  );
}
