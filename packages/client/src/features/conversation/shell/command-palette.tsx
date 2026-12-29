import { Badge } from '@workspace/ui/components/badge';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from '@workspace/ui/components/command';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@workspace/ui/components/dialog';
import { toast } from '@workspace/ui/components/toast';
import {
  Folder,
  GitFork,
  MessageCircle,
  MessageCirclePlus,
  Minimize2,
  PanelLeft,
  Pin,
  Settings,
  Square,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLocation, useNavigate } from 'react-router';
import type { WorkspaceClient } from '../../workspaces/contract.js';
import { getEmptySnapshot, subscribeToEmptyStore } from '../../../state/store.js';
import { useLayout } from '../../../workbench/contract.js';
import { type ConversationClient, sessionTitle } from '../contract.js';
import { workspaceLabel } from './workspace-label.js';

const DOUBLE_ESC_WINDOW_MS = 1_000;
const MAX_PALETTE_SESSIONS = 25;

function isApplePlatform() {
  if (typeof navigator === 'undefined') {
    return false;
  }
  return /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);
}

function overlayDismissSeq(state: unknown) {
  return state &&
    typeof state === 'object' &&
    'dismissOverlays' in state &&
    typeof state.dismissOverlays === 'number'
    ? state.dismissOverlays
    : undefined;
}

function hasOpenOverlay() {
  if (typeof document === 'undefined') {
    return false;
  }
  return Boolean(
    document.querySelector(
      '[role="dialog"]:not([data-slot="toast"]), [role="alertdialog"], [role="menu"], [role="listbox"], [data-slot="popover-content"], [data-slot="select-content"]',
    ),
  );
}

function useGlobalCommandShortcuts({
  open,
  setOpen,
  getCurrentSession,
  canStop,
  startNewSession,
  stopCurrentSession,
}: {
  open: boolean;
  setOpen: (updater: (current: boolean) => boolean) => void;
  getCurrentSession: () => { id: string; activeSubmissionId?: string } | undefined;
  canStop: boolean;
  startNewSession: () => Promise<void>;
  stopCurrentSession: () => Promise<void>;
}) {
  const lastEscRef = useRef<{ at: number; sessionId: string; submissionId: string } | null>(null);
  const actionsRef = useRef({
    open,
    getCurrentSession,
    startNewSession,
    stopCurrentSession,
  });

  useEffect(() => {
    actionsRef.current = { open, getCurrentSession, startNewSession, stopCurrentSession };
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) {
        return;
      }

      const key = event.key.toLowerCase();
      const mod = event.ctrlKey || event.metaKey;

      if (mod && !event.altKey && !event.shiftKey && key === 'k') {
        event.preventDefault();
        setOpen((current) => !current);
        return;
      }

      const isNewSessionShortcut =
        mod &&
        !event.altKey &&
        ((event.shiftKey && key === 'o') || (!event.shiftKey && key === 'n'));
      if (isNewSessionShortcut) {
        event.preventDefault();
        void actionsRef.current.startNewSession();
        return;
      }

      const currentSession = actionsRef.current.getCurrentSession();
      if (
        event.key === 'Escape' &&
        !event.repeat &&
        !event.defaultPrevented &&
        !mod &&
        !event.altKey &&
        !event.shiftKey &&
        !actionsRef.current.open &&
        currentSession?.activeSubmissionId &&
        canStop &&
        !hasOpenOverlay()
      ) {
        const now = Date.now();
        const sessionId = currentSession.id;
        const submissionId = currentSession.activeSubmissionId;
        const pending = lastEscRef.current;
        if (
          pending &&
          pending.sessionId === sessionId &&
          pending.submissionId === submissionId &&
          now - pending.at <= DOUBLE_ESC_WINDOW_MS
        ) {
          lastEscRef.current = null;
          event.preventDefault();
          void actionsRef.current.stopCurrentSession();
        } else {
          lastEscRef.current = { at: now, sessionId, submissionId };
          toast.add({ title: 'Press Esc again to stop the response.' });
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [canStop, setOpen]);
}

async function runPaletteCompact(client: ConversationClient, sessionId: string) {
  if (!client.compactSession) {
    return;
  }
  try {
    const result = await client.compactSession(sessionId);
    toast.add({ title: result.compacted ? 'Context compacted' : 'Nothing to compact yet' });
  } catch (caught) {
    toast.add({
      type: 'error',
      title:
        caught instanceof Error && caught.message ? caught.message : 'Could not compact context.',
    });
  }
}

async function runPaletteBranch(
  client: ConversationClient,
  sessionId: string,
  onNavigated: (id: string) => Promise<void>,
) {
  if (!client.branchSession) {
    return;
  }
  try {
    const branched = await client.branchSession(sessionId);
    await onNavigated(branched.id);
    toast.add({
      title: 'Branched conversation',
      description: 'Workspace files on disk are unchanged.',
    });
  } catch (caught) {
    toast.add({
      type: 'error',
      title:
        caught instanceof Error && caught.message
          ? caught.message
          : 'Could not branch this conversation.',
    });
  }
}

export function CommandPalette({
  client,
  workspaceClient,
}: {
  client: ConversationClient;
  workspaceClient: WorkspaceClient;
}) {
  const [open, setOpen] = useState(false);
  const { closeDrawer } = useLayout();
  const navigate = useNavigate();
  const location = useLocation();
  const dismissSeq = overlayDismissSeq(location.state);
  const [handledDismissSeq, setHandledDismissSeq] = useState<number | undefined>(dismissSeq);
  if (dismissSeq !== undefined && dismissSeq !== handledDismissSeq) {
    setHandledDismissSeq(dismissSeq);
    if (open) {
      setOpen(false);
    }
  }

  const routeSessionId = location.pathname.startsWith('/chat/')
    ? location.pathname.split('/')[2]
    : undefined;

  const getCurrentSession = () =>
    routeSessionId
      ? client.getSnapshot().sessions.find((session) => session.id === routeSessionId)
      : undefined;

  const startNewSession = async (workspaceId?: string | null) => {
    const currentSession = getCurrentSession();
    const workspaces = workspaceClient.getSnapshot();
    const targetWorkspace =
      workspaceId !== undefined
        ? workspaceId
        : (currentSession?.workspaceId ??
          (client.mode === 'demo' ? (workspaces[0]?.id ?? null) : null));
    try {
      const createdId = await client.createSession(targetWorkspace);
      setOpen(false);
      closeDrawer();
      await navigate(`/chat/${createdId}`);
    } catch (error) {
      toast.add({
        type: 'error',
        title:
          error instanceof Error && error.message
            ? error.message
            : 'Could not start a new session.',
      });
    }
  };

  const stopCurrentSession = async () => {
    const currentSession = getCurrentSession();
    if (!currentSession?.activeSubmissionId || !client.stop) {
      return;
    }
    try {
      await client.stop(currentSession.id, currentSession.activeSubmissionId);
    } catch {
      toast.add({ type: 'error', title: 'Could not stop the response. Try again.' });
    }
  };

  useGlobalCommandShortcuts({
    open,
    setOpen,
    getCurrentSession,
    canStop: Boolean(client.stop),
    startNewSession: () => startNewSession(),
    stopCurrentSession,
  });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        showCloseButton={false}
        className="top-1/3 translate-y-0 overflow-hidden rounded-xl p-0 sm:max-w-lg"
      >
        <DialogTitle className="sr-only">Command Palette</DialogTitle>
        <DialogDescription className="sr-only">
          Search sessions, workspaces, and commands.
        </DialogDescription>
        <CommandPaletteContent
          client={client}
          workspaceClient={workspaceClient}
          routeSessionId={routeSessionId}
          onClose={() => setOpen(false)}
          onStartNewSession={startNewSession}
          onStopCurrentSession={stopCurrentSession}
        />
      </DialogContent>
    </Dialog>
  );
}

function CommandPaletteContent({
  client,
  workspaceClient,
  routeSessionId,
  onClose,
  onStartNewSession,
  onStopCurrentSession,
}: {
  client: ConversationClient;
  workspaceClient: WorkspaceClient;
  routeSessionId: string | undefined;
  onClose: () => void;
  onStartNewSession: (workspaceId?: string | null) => Promise<void>;
  onStopCurrentSession: () => Promise<void>;
}) {
  const snapshot = useSyncExternalStore(client.subscribe, client.getSnapshot);
  const workspaces = useSyncExternalStore(workspaceClient.subscribe, workspaceClient.getSnapshot);
  const activity = useSyncExternalStore(
    client.activity?.subscribe ?? subscribeToEmptyStore,
    client.activity?.getSnapshot ?? getEmptySnapshot,
  );
  const { toggleSidebar, openSettings, closeDrawer } = useLayout();
  const navigate = useNavigate();
  const isMac = useMemo(() => isApplePlatform(), []);
  const currentSession = snapshot.sessions.find((session) => session.id === routeSessionId);

  const compactCurrentSession = () =>
    currentSession ? runPaletteCompact(client, currentSession.id) : Promise.resolve();

  const branchCurrentSession = () =>
    currentSession
      ? runPaletteBranch(client, currentSession.id, async (id) => {
          closeDrawer();
          await navigate(`/chat/${id}`);
        })
      : Promise.resolve();

  const workspaceNames = useMemo(
    () =>
      new Map(workspaces.map((workspace) => [workspace.id, workspaceLabel(workspace, workspaces)])),
    [workspaces],
  );

  const recentSessions = useMemo(
    () =>
      snapshot.sessions
        .filter((session) => !session.isDraft && !session.archivedAt)
        .sort((left, right) => {
          const pinnedDiff = Number(Boolean(right.pinnedAt)) - Number(Boolean(left.pinnedAt));
          if (pinnedDiff !== 0) {
            return pinnedDiff;
          }
          const leftActivity = activity?.[left.id]?.lastActivityAt ?? '';
          const rightActivity = activity?.[right.id]?.lastActivityAt ?? '';
          if (leftActivity !== rightActivity) {
            return rightActivity.localeCompare(leftActivity);
          }
          return (right.createdOrder ?? 0) - (left.createdOrder ?? 0);
        })
        .slice(0, MAX_PALETTE_SESSIONS),
    [activity, snapshot.sessions],
  );

  const canStopCurrent = Boolean(currentSession?.activeSubmissionId && client.stop);
  const canCompactCurrent = Boolean(
    currentSession &&
    !currentSession.isDraft &&
    !currentSession.archivedAt &&
    !currentSession.activeSubmissionId &&
    !currentSession.compacting &&
    client.compactSession,
  );
  const canBranchCurrent = Boolean(
    currentSession &&
    !currentSession.isDraft &&
    !currentSession.archivedAt &&
    !currentSession.activeSubmissionId &&
    !currentSession.compacting &&
    !currentSession.branching &&
    client.branchSession,
  );
  const newSessionHint = isMac ? '⌘⇧O' : 'Ctrl+Shift+O';
  const sidebarHint = isMac ? '⌘B' : 'Ctrl+B';
  const settingsHint = isMac ? '⌘,' : 'Ctrl+,';

  return (
    <Command>
      <CommandInput placeholder="Search sessions, workspaces, or commands…" />
      <CommandList>
        <CommandEmpty>No matching commands or sessions.</CommandEmpty>
        <CommandGroup heading="Actions">
          <CommandItem
            value="New session create chat"
            onSelect={() => {
              void onStartNewSession();
            }}
          >
            <MessageCirclePlus aria-hidden="true" />
            <span>New session</span>
            <CommandShortcut>{newSessionHint}</CommandShortcut>
          </CommandItem>
          {canStopCurrent && (
            <CommandItem
              value="Stop current response abort cancel"
              onSelect={() => {
                onClose();
                void onStopCurrentSession();
              }}
            >
              <Square aria-hidden="true" />
              <span>Stop current response</span>
              <CommandShortcut>Esc ×2</CommandShortcut>
            </CommandItem>
          )}
          {canCompactCurrent && (
            <CommandItem
              value="Compact conversation context summarize /compact"
              onSelect={() => {
                onClose();
                void compactCurrentSession();
              }}
            >
              <Minimize2 aria-hidden="true" />
              <span>Compact conversation</span>
              <CommandShortcut>/compact</CommandShortcut>
            </CommandItem>
          )}
          {canBranchCurrent && (
            <CommandItem
              value="Branch conversation fork duplicate chat"
              onSelect={() => {
                onClose();
                void branchCurrentSession();
              }}
            >
              <GitFork aria-hidden="true" />
              <span>Branch conversation</span>
            </CommandItem>
          )}
          <CommandItem
            value="Toggle sidebar navigation"
            onSelect={() => {
              onClose();
              toggleSidebar();
            }}
          >
            <PanelLeft aria-hidden="true" />
            <span>Toggle sidebar</span>
            <CommandShortcut>{sidebarHint}</CommandShortcut>
          </CommandItem>
          <CommandItem
            value="Open Settings preferences"
            onSelect={() => {
              onClose();
              openSettings('general');
            }}
          >
            <Settings aria-hidden="true" />
            <span>Open Settings</span>
            <CommandShortcut>{settingsHint}</CommandShortcut>
          </CommandItem>
        </CommandGroup>

        {recentSessions.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Sessions">
              {recentSessions.map((session) => {
                const title = sessionTitle(session);
                const wsName = session.workspaceId
                  ? workspaceNames.get(session.workspaceId)
                  : undefined;
                const running = Boolean(
                  activity?.[session.id]?.running ||
                  (session.id === routeSessionId && session.activeSubmissionId),
                );
                const Icon = session.pinnedAt ? Pin : MessageCircle;
                return (
                  <CommandItem
                    key={session.id}
                    value={`${title} ${wsName ?? ''} ${session.id}`}
                    onSelect={() => {
                      onClose();
                      closeDrawer();
                      void navigate(`/chat/${session.id}`);
                    }}
                  >
                    <Icon aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{title}</span>
                    {wsName && (
                      <span className="max-w-36 truncate text-xs text-muted-foreground">
                        {wsName}
                      </span>
                    )}
                    {running && <Badge variant="secondary">Working</Badge>}
                  </CommandItem>
                );
              })}
            </CommandGroup>
          </>
        )}

        {workspaces.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="New session in workspace">
              {workspaces.map((workspace) => {
                const label = workspaceLabel(workspace, workspaces);
                return (
                  <CommandItem
                    key={workspace.id}
                    value={`workspace ${label} ${workspace.path} ${workspace.id}`}
                    onSelect={() => {
                      void onStartNewSession(workspace.id);
                    }}
                  >
                    <Folder aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{label}</span>
                  </CommandItem>
                );
              })}
            </CommandGroup>
          </>
        )}
      </CommandList>
    </Command>
  );
}
