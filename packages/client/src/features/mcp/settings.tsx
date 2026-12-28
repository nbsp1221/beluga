import type {
  McpServerCreateInput,
  McpServerSummary,
  McpServerUpdateInput,
  McpServersResponse,
} from '@workspace/protocol/host';
import { Badge } from '@workspace/ui/components/badge';
import { Button } from '@workspace/ui/components/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@workspace/ui/components/collapsible';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@workspace/ui/components/dialog';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldTitle,
} from '@workspace/ui/components/field';
import { Spinner } from '@workspace/ui/components/spinner';
import { Switch } from '@workspace/ui/components/switch';
import { cn } from '@workspace/ui/lib/utils';
import { ChevronRight, Plus, RefreshCw } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { McpServersClient } from './contract.js';
import { McpServerForm } from './server-form.js';

function statusBadge(server: McpServerSummary) {
  if (server.status === 'connected') {
    const count = server.tools.length;
    return {
      variant: 'secondary' as const,
      label: `Connected · ${count} ${count === 1 ? 'tool' : 'tools'}`,
    };
  }
  if (server.status === 'connecting') {
    return { variant: 'secondary' as const, label: 'Connecting…' };
  }
  if (server.status === 'error') {
    return { variant: 'destructive' as const, label: 'Error' };
  }
  return { variant: 'outline' as const, label: 'Disabled' };
}

function targetSummary(server: McpServerSummary) {
  if (server.transport === 'stdio') {
    const commandLine = [server.command, ...server.args].join(' ');
    return server.cwd ? `${commandLine} (cwd: ${server.cwd})` : commandLine;
  }
  return server.url;
}

function describeServerOutcome(
  result: McpServersResponse,
  name: string,
  action: 'saved' | 'updated' | 'enabled' | 'reconnected',
): string {
  const server = result.servers.find((item) => item.name === name);
  if (action === 'reconnected') {
    if (server?.status === 'connected') {
      return `Reconnected MCP server ${name}.`;
    }
    if (server?.status === 'error') {
      return `Could not reconnect MCP server ${name}.`;
    }
    if (server?.status === 'connecting') {
      return `Reconnecting MCP server ${name}…`;
    }
    return `Updated MCP server ${name}.`;
  }
  if (action === 'enabled') {
    return server?.status === 'error'
      ? `Enabled MCP server ${name}, but connection failed.`
      : `Enabled MCP server ${name}.`;
  }
  if (action === 'saved') {
    return server?.status === 'error'
      ? `Saved MCP server ${name}, but connection failed.`
      : `Saved MCP server ${name}.`;
  }
  return server?.status === 'error'
    ? `Updated MCP server ${name}, but connection failed.`
    : `Updated MCP server ${name}.`;
}

function McpServerRow({
  server,
  busy,
  onToggle,
  onReconnect,
  onEdit,
  onRemove,
}: {
  server: McpServerSummary;
  busy: boolean;
  onToggle: (checked: boolean) => void;
  onReconnect: () => void;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const badge = statusBadge(server);
  return (
    <li className="min-w-0 py-3 first:pt-0 last:pb-0">
      <div className="flex min-w-0 flex-col gap-2">
        <Field orientation="responsive">
          <FieldContent className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <FieldTitle className="min-w-0 break-words">{server.name}</FieldTitle>
              <Badge variant="outline">{server.transport === 'stdio' ? 'stdio' : 'HTTP'}</Badge>
              <Badge variant={badge.variant}>{badge.label}</Badge>
            </div>

            <FieldDescription className="break-all">
              {targetSummary(server)}
              {server.serverVersion ? ` · ${server.serverVersion}` : ''}
            </FieldDescription>
          </FieldContent>

          <div className="flex shrink-0 flex-wrap items-center gap-2 self-start sm:self-center">
            <Switch
              checked={server.enabled}
              disabled={busy}
              aria-label={`${server.enabled ? 'Disable' : 'Enable'} ${server.name}`}
              onCheckedChange={onToggle}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="touch-target"
              disabled={busy || !server.enabled}
              aria-label={`Reconnect ${server.name}`}
              onClick={onReconnect}
            >
              <RefreshCw data-icon="inline-start" />
              Reconnect
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="touch-target"
              disabled={busy}
              onClick={onEdit}
            >
              Edit
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="touch-target"
              disabled={busy}
              onClick={onRemove}
            >
              Remove
            </Button>
          </div>
        </Field>

        {server.lastError && <FieldError>{server.lastError}</FieldError>}

        {server.tools.length > 0 && (
          <Collapsible>
            <CollapsibleTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="group -ml-2 text-muted-foreground"
                />
              }
            >
              <ChevronRight className="size-3.5 transition-transform group-data-[panel-open]:rotate-90" />
              View tools ({server.tools.length})
            </CollapsibleTrigger>
            <CollapsibleContent className="pt-2">
              <ul className="flex flex-col gap-2 border-l pl-3">
                {server.tools.map((tool) => (
                  <li key={tool.publicName} className="min-w-0 text-xs">
                    <div className="font-mono break-all text-foreground">{tool.publicName}</div>
                    {tool.description && (
                      <div className="line-clamp-2 text-muted-foreground">{tool.description}</div>
                    )}
                  </li>
                ))}
              </ul>
            </CollapsibleContent>
          </Collapsible>
        )}
      </div>
    </li>
  );
}

export function McpSettings({ client }: { client: McpServersClient }) {
  const { servers } = useSyncExternalStore(client.subscribe, client.getSnapshot);
  const hasConnecting = servers?.some((server) => server.status === 'connecting') ?? false;
  const [formState, setFormState] = useState<
    { mode: 'closed' } | { mode: 'add' } | { mode: 'edit'; server: McpServerSummary }
  >({ mode: 'closed' });
  const [removing, setRemoving] = useState<McpServerSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const addTriggerRef = useRef<HTMLButtonElement>(null);
  const formInputRef = useRef<HTMLInputElement>(null);
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);

  useLayoutEffect(() => {
    if (!busy && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      (addTriggerRef.current ?? formInputRef.current)?.focus();
    }
  }, [busy, formState, servers]);

  useEffect(() => {
    let active = true;
    void client.refresh().catch(() => {
      if (active) {
        setError('Could not load MCP servers.');
      }
    });
    return () => {
      active = false;
    };
  }, [client]);

  useEffect(() => {
    if (!hasConnecting) {
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = () => {
      timer = setTimeout(() => {
        void client
          .refresh()
          .catch(() => {})
          .finally(() => {
            if (active) {
              schedule();
            }
          });
      }, 1_000);
    };

    schedule();
    return () => {
      active = false;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    };
  }, [client, hasConnecting]);

  function closeForm() {
    restoreFocusRef.current = true;
    setFormState({ mode: 'closed' });
  }

  async function apply(
    change: () => Promise<McpServersResponse>,
    describeSuccess: (result: McpServersResponse) => string,
    onSuccess?: () => void,
  ) {
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const result = await change();
      setStatus(describeSuccess(result));
      onSuccess?.();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not update MCP servers.');
    } finally {
      setBusy(false);
    }
  }

  async function handleCreate(input: McpServerCreateInput) {
    await apply(
      () => client.createServer(input),
      (result) => describeServerOutcome(result, input.name, 'saved'),
      closeForm,
    );
  }

  async function handleUpdate(name: string, input: McpServerUpdateInput) {
    await apply(
      () => client.updateServer(name, input),
      (result) => describeServerOutcome(result, name, 'updated'),
      closeForm,
    );
  }

  return (
    <FieldGroup>
      {!servers && !error && (
        <FieldDescription role="status">Loading MCP servers…</FieldDescription>
      )}

      {servers && (
        <>
          {servers.length === 0 ? (
            <FieldDescription>
              No MCP servers configured yet. Add a local stdio command or a remote Streamable HTTP
              endpoint.
            </FieldDescription>
          ) : (
            <ul className="flex min-w-0 flex-col divide-y">
              {servers.map((server) => (
                <McpServerRow
                  key={server.name}
                  server={server}
                  busy={busy}
                  onToggle={(checked) => {
                    void apply(
                      () => client.toggleServer(server.name, checked),
                      (result) =>
                        checked
                          ? describeServerOutcome(result, server.name, 'enabled')
                          : `Disabled MCP server ${server.name}.`,
                    );
                  }}
                  onReconnect={() => {
                    void apply(
                      () => client.reconnectServer(server.name),
                      (result) => describeServerOutcome(result, server.name, 'reconnected'),
                    );
                  }}
                  onEdit={() => {
                    setError('');
                    setStatus('');
                    setFormState({ mode: 'edit', server });
                  }}
                  onRemove={() => {
                    setError('');
                    setStatus('');
                    setRemoving(server);
                  }}
                />
              ))}
            </ul>
          )}

          {formState.mode === 'closed' ? (
            <Button
              ref={addTriggerRef}
              type="button"
              variant="outline"
              className="touch-target w-full"
              disabled={busy}
              onClick={() => {
                setError('');
                setStatus('');
                setFormState({ mode: 'add' });
              }}
            >
              <Plus data-icon="inline-start" /> Add MCP server
            </Button>
          ) : (
            <McpServerForm
              key={formState.mode === 'edit' ? `edit:${formState.server.name}` : 'add'}
              initial={formState.mode === 'edit' ? formState.server : undefined}
              busy={busy}
              firstInputRef={formInputRef}
              onCancel={closeForm}
              onCreate={handleCreate}
              onUpdate={handleUpdate}
            />
          )}
        </>
      )}

      {error && <FieldError>{error}</FieldError>}
      <FieldDescription role="status" className={cn(!busy && !status && 'sr-only')}>
        {busy ? (
          <span className="inline-flex items-center gap-2">
            <Spinner /> Updating MCP servers…
          </span>
        ) : (
          status
        )}
      </FieldDescription>

      <Dialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open && !busy) {
            setRemoving(null);
          }
        }}
      >
        {removing && (
          <DialogContent className="sm:max-w-md" initialFocus={cancelDeleteRef}>
            <DialogHeader>
              <DialogTitle>Remove MCP server?</DialogTitle>
              <DialogDescription>
                Remove <span className="font-medium text-foreground">{removing.name}</span> from
                this Host. Any active connection will close and its saved environment variables or
                headers will be deleted.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                ref={cancelDeleteRef}
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => setRemoving(null)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="destructive"
                disabled={busy}
                onClick={() => {
                  const target = removing;
                  void apply(
                    () => client.deleteServer(target.name),
                    () => `Removed MCP server ${target.name}.`,
                    () => {
                      setRemoving(null);
                      if (formState.mode === 'edit' && formState.server.name === target.name) {
                        setFormState({ mode: 'closed' });
                      }
                    },
                  );
                }}
              >
                {busy && <Spinner data-icon="inline-start" />}
                Remove
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </FieldGroup>
  );
}
