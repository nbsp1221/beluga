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
  status: 'connecting' | 'connected' | 'disconnected';
  ready?: boolean;
  busy?: boolean;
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
  const [retryId, setRetryId] = useState<string>();
  // Keep the sidebar untouched when only the local Host is present.
  if (hosts.length <= 1) {
    return null;
  }

  const active = hosts.find((host) => host.id === activeId) ?? hosts[0];

  const otherHosts = hosts.filter((host) => host.id !== active.id);
  const otherConnecting = otherHosts.some(
    (host) => host.status === 'connecting' || (host.status === 'connected' && host.ready === false),
  );
  const otherRunning = otherHosts.some((host) => host.runningCount > 0);
  const otherUnread = !otherRunning && otherHosts.some((host) => host.unreadCount > 0);
  const disconnected = active.status === 'disconnected';
  const ActiveIcon = active.kind === 'local' ? Monitor : Server;

  const retry = hosts.find(
    (host) => host.id === retryId && host.id !== active.id && host.status === 'disconnected',
  );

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
            {!disconnected && (otherRunning || otherConnecting) && (
              <Spinner
                className="size-3 text-muted-foreground"
                aria-label={
                  otherConnecting ? 'Connecting to another host' : 'Activity on another host'
                }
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
            const isConnecting =
              host.status === 'connecting' || (host.status === 'connected' && host.ready === false);
            const canSelect = host.ready !== false;
            return (
              <DropdownMenuItem
                key={host.id}
                disabled={isConnecting || host.busy}
                className="flex touch-target items-center justify-between gap-2"
                onClick={() => {
                  setRetryId(canSelect ? undefined : host.id);
                  if (canSelect) {
                    onSelect(host.id);
                    closeDrawer();
                  } else if (host.status === 'disconnected') {
                    void onReconnect(host.id);
                  }
                }}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate">{host.label}</span>
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {isConnecting ? (
                    <>
                      <Spinner className="size-3 text-muted-foreground" aria-hidden="true" />
                      <span className="text-xs text-muted-foreground">Connecting…</span>
                    </>
                  ) : host.status === 'disconnected' ? (
                    <span className="text-xs text-warning">
                      {canSelect ? 'Disconnected' : 'Reconnect'}
                    </span>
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
      {retry?.disconnectReason && (
        <p role="alert" className="px-1 text-xs text-destructive">
          {retry.disconnectReason}
        </p>
      )}
      {disconnected && (
        <div role="alert" className="flex flex-col gap-1.5 rounded-lg border px-2.5 py-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 wrap-anywhere text-muted-foreground">
              {active.disconnectReason || 'Connection lost'}
            </span>
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="touch-target shrink-0"
              disabled={active.busy}
              onClick={() => void onReconnect(active.id)}
            >
              <RefreshCw className="size-3" aria-hidden="true" />
              Reconnect
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
