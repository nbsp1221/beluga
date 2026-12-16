import { useLayout } from '@workspace/client/workbench';
import { Button } from '@workspace/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@workspace/ui/components/dropdown-menu';
import { Spinner } from '@workspace/ui/components/spinner';
import {
  AlertTriangle,
  Check,
  ChevronsUpDown,
  Monitor,
  RefreshCw,
  Server,
  Settings,
} from 'lucide-react';
import { useState } from 'react';

export interface DesktopHostView {
  id: string;
  kind: 'local' | 'url' | 'ssh';
  label: string;
  address: string;
  remotePort?: number;
  status: 'connected' | 'disconnected';
  disconnectReason?: string;
  remoteVersion?: string;
  lingerEnabled?: boolean;
  runningCount: number;
  unreadCount: number;
}

export function HostSwitcher({
  activeId,
  hosts,
  onSelect,
  onReconnect,
}: {
  activeId: string;
  hosts: readonly DesktopHostView[];
  onSelect: (id: string) => void;
  onReconnect: (id: string) => Promise<void>;
}) {
  const { closeDrawer, openSettings } = useLayout();
  const [reconnecting, setReconnecting] = useState(false);
  const [reconnectError, setReconnectError] = useState('');

  // Keep the sidebar untouched when only the local Host is present.
  if (hosts.length <= 1) {
    return null;
  }

  const active = hosts.find((host) => host.id === activeId) ?? hosts[0];

  const otherHosts = hosts.filter((host) => host.id !== active.id);
  const otherRunning = otherHosts.some((host) => host.runningCount > 0);
  const otherUnread = !otherRunning && otherHosts.some((host) => host.unreadCount > 0);
  const disconnected = active.status === 'disconnected';
  const ActiveIcon = active.kind === 'local' ? Monitor : Server;

  async function handleReconnect() {
    if (reconnecting) {
      return;
    }
    setReconnectError('');
    setReconnecting(true);
    try {
      await onReconnect(active.id);
    } catch (error) {
      setReconnectError(
        error instanceof Error ? error.message : `Could not reconnect to ${active.label}.`,
      );
    } finally {
      setReconnecting(false);
    }
  }

  return (
    <div className="flex shrink-0 flex-col gap-1.5">
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={`Active host: ${active.label}`}
          render={
            <Button
              type="button"
              variant="outline"
              className="touch-target w-full justify-between gap-2 px-2.5 font-medium"
            />
          }
        >
          <span className="flex min-w-0 items-center gap-2">
            <ActiveIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="truncate">{active.label}</span>
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            {disconnected && (
              <AlertTriangle className="size-3.5 text-warning" aria-label="Disconnected" />
            )}
            {!disconnected && otherRunning && (
              <Spinner
                className="size-3 text-muted-foreground"
                aria-label="Activity on another host"
              />
            )}
            {!disconnected && otherUnread && (
              <span
                className="size-2 rounded-full bg-primary"
                aria-label="Unread completion on another host"
              />
            )}
            <ChevronsUpDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
          </span>
        </DropdownMenuTrigger>
        <DropdownMenuContent className="w-64">
          {hosts.map((host) => {
            const Icon = host.kind === 'local' ? Monitor : Server;
            const selected = host.id === active.id;
            return (
              <DropdownMenuItem
                key={host.id}
                className="flex touch-target items-center justify-between gap-2"
                onClick={() => {
                  onSelect(host.id);
                  closeDrawer();
                }}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate">{host.label}</span>
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {host.status === 'disconnected' ? (
                    <span className="text-xs text-warning">Disconnected</span>
                  ) : host.runningCount > 0 ? (
                    <Spinner className="size-3 text-muted-foreground" aria-label="Running" />
                  ) : host.unreadCount > 0 ? (
                    <span className="size-2 rounded-full bg-primary" aria-label="Done" />
                  ) : null}
                  {selected && <Check className="size-4 shrink-0" aria-hidden="true" />}
                </span>
              </DropdownMenuItem>
            );
          })}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            className="flex touch-target items-center gap-2"
            onClick={() => {
              closeDrawer();
              openSettings('connections');
            }}
          >
            <Settings className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>Manage connections…</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {disconnected && (
        <div role="alert" className="flex flex-col gap-1.5 rounded-lg border px-2.5 py-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate text-muted-foreground">
              {active.disconnectReason || 'Connection lost'}
            </span>
            {active.kind === 'ssh' && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="touch-target shrink-0"
                disabled={reconnecting}
                onClick={() => void handleReconnect()}
              >
                {reconnecting ? (
                  <Spinner className="size-3" aria-hidden="true" />
                ) : (
                  <RefreshCw className="size-3" aria-hidden="true" />
                )}
                Reconnect
              </Button>
            )}
          </div>
          {reconnectError && <p className="text-destructive">{reconnectError}</p>}
        </div>
      )}
    </div>
  );
}
