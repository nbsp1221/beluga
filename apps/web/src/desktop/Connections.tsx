import { DEFAULT_REMOTE_PORT, DESKTOP_CONNECTIONS_PATH } from '@workspace/protocol/host';
import { Button } from '@workspace/ui/components/button';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
  FieldTitle,
} from '@workspace/ui/components/field';
import { Input } from '@workspace/ui/components/input';
import { Spinner } from '@workspace/ui/components/spinner';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@workspace/ui/components/tabs';
import { Monitor, Server } from 'lucide-react';
import { type RefObject, type SubmitEvent, useEffect, useId, useRef, useState } from 'react';
import type { DesktopHostView } from './HostSwitcher.tsx';
import {
  type ConnectSshFn,
  ConnectionError,
  type SshConnectOutcome,
  SshConnectionTab,
  type SshFeedback,
  type SshInstallConsent,
  matchesSshHost,
} from './connections-ssh.tsx';

export { type SshConnectOutcome, type SshInstallConsent, ConnectionError };

export function Connections({
  activeId = 'local',
  hosts = [],
  remoteAddress,
  connect,
  connectSsh,
  selectHost,
  selectLocal,
  reconnectHost,
  disconnectHost,
}: {
  activeId?: string;
  hosts?: readonly DesktopHostView[];
  remoteAddress?: string;
  connect: (address: string, code: string, signal: AbortSignal) => Promise<void>;
  connectSsh?: ConnectSshFn;
  selectHost?: (id: string) => void;
  selectLocal: () => Promise<void>;
  reconnectHost?: (id: string) => Promise<void>;
  disconnectHost?: (id: string) => Promise<void>;
}) {
  const remoteHosts = hosts.filter((host) => host.kind !== 'local');
  const isLocalActive = activeId === 'local';

  const [tab, setTab] = useState<string>(connectSsh ? 'ssh' : 'url');
  const [anyBusy, setAnyBusy] = useState(false);
  const [feedback, setFeedback] = useState<SshFeedback | null>(null);
  const [rowError, setRowError] = useState('');
  const operationRef = useRef<AbortController>(null);
  // An explicit bootstrap owns progress, consent and diagnostics for this host and port.
  const editingPort = feedback?.remotePort;
  const editing =
    feedback && editingPort
      ? remoteHosts.find((host) => matchesSshHost(host, feedback.target, editingPort))
      : undefined;

  function clearFeedback(id: string) {
    setRowError('');
    if (editing?.id === id) {
      setFeedback(null);
    }
  }

  useEffect(() => () => operationRef.current?.abort(), []);

  const trackOperation = (controller: AbortController) => {
    operationRef.current = controller;
    return () => {
      operationRef.current = null;
    };
  };

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <ActiveHostsSection
        activeId={activeId}
        isLocalActive={isLocalActive}
        remoteHosts={remoteHosts}
        anyBusy={anyBusy}
        rowError={rowError}
        editingId={tab === 'ssh' ? editing?.id : undefined}
        onOpenLocal={() => {
          operationRef.current?.abort();
          void selectLocal().catch(() => setRowError('Could not open this computer. Try again.'));
        }}
        onOpenHost={
          selectHost
            ? (id) => {
                operationRef.current?.abort();
                selectHost(id);
              }
            : undefined
        }
        onReconnect={
          reconnectHost
            ? (host) => {
                clearFeedback(host.id);
                void reconnectHost(host.id);
              }
            : undefined
        }
        onDisconnect={
          disconnectHost
            ? (host) => {
                clearFeedback(host.id);
                void disconnectHost(host.id).catch((error: unknown) =>
                  setRowError(
                    error instanceof Error ? error.message : `Could not disconnect ${host.label}.`,
                  ),
                );
              }
            : undefined
        }
      />

      {connectSsh ? (
        <FieldSet>
          <FieldLegend>Add connection</FieldLegend>
          <Tabs value={tab} onValueChange={setTab} className="gap-4">
            <TabsList variant="line">
              <TabsTrigger value="ssh">SSH</TabsTrigger>
              <TabsTrigger value="url">Server URL</TabsTrigger>
            </TabsList>
            <TabsContent value="ssh">
              <SshConnectionTab
                activeId={activeId}
                feedback={feedback}
                setFeedback={setFeedback}
                remoteHosts={remoteHosts}
                anyBusy={anyBusy}
                operationRef={operationRef}
                trackOperation={trackOperation}
                onBusyChange={setAnyBusy}
                connectSsh={connectSsh}
                selectHost={selectHost}
              />
            </TabsContent>
            <TabsContent value="url">
              <UrlConnectionForm
                remoteAddress={remoteAddress}
                anyBusy={anyBusy}
                operationRef={operationRef}
                trackOperation={trackOperation}
                onBusyChange={setAnyBusy}
                connect={connect}
              />
            </TabsContent>
          </Tabs>
        </FieldSet>
      ) : (
        <FieldSet>
          <FieldLegend>Add connection</FieldLegend>
          <UrlConnectionForm
            remoteAddress={remoteAddress}
            anyBusy={anyBusy}
            operationRef={operationRef}
            trackOperation={trackOperation}
            onBusyChange={setAnyBusy}
            connect={connect}
          />
        </FieldSet>
      )}
    </div>
  );
}

function ActiveHostsSection({
  activeId,
  isLocalActive,
  remoteHosts,
  anyBusy,
  rowError,
  editingId,
  onOpenLocal,
  onOpenHost,
  onReconnect,
  onDisconnect,
}: {
  activeId: string;
  isLocalActive: boolean;
  remoteHosts: readonly DesktopHostView[];
  anyBusy: boolean;
  rowError: string;
  editingId?: string;
  onOpenLocal: () => void;
  onOpenHost?: (id: string) => void;
  onReconnect?: (host: DesktopHostView) => void;
  onDisconnect?: (host: DesktopHostView) => void;
}) {
  return (
    <FieldSet>
      <FieldLegend>Active hosts</FieldLegend>
      <FieldGroup>
        <ul className="flex min-w-0 flex-col divide-y">
          <li className="min-w-0 py-3 first:pt-0 last:pb-0">
            <Field orientation="responsive">
              <FieldContent className="min-w-0">
                <div className="flex items-center gap-2">
                  <Monitor className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <FieldTitle className="truncate">This computer</FieldTitle>
                </div>
                <FieldDescription>
                  {isLocalActive ? 'Current connection' : 'Local Host'}
                </FieldDescription>
              </FieldContent>
              {!isLocalActive && (
                <Button
                  type="button"
                  variant="outline"
                  className="touch-target shrink-0 self-center"
                  onClick={onOpenLocal}
                >
                  Open
                </Button>
              )}
            </Field>
          </li>

          {remoteHosts.map((host) => {
            const isCurrent = host.id === activeId;
            const isRowBusy = host.busy;
            const isConnecting =
              host.status === 'connecting' || (host.status === 'connected' && host.ready === false);
            const isDisconnected = host.status === 'disconnected';
            const subtitle =
              host.kind === 'ssh'
                ? `SSH · 127.0.0.1:${host.remotePort ?? DEFAULT_REMOTE_PORT}`
                : host.address;
            const statusText = isConnecting
              ? 'Connecting…'
              : isDisconnected
                ? 'Disconnected'
                : isCurrent
                  ? 'Current connection'
                  : 'Connected';

            return (
              <li key={host.id} className="flex min-w-0 flex-col gap-1.5 py-3 first:pt-0 last:pb-0">
                <Field orientation="responsive">
                  <FieldContent className="min-w-0">
                    <div className="flex items-center gap-2">
                      <Server
                        className="size-4 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <FieldTitle className="truncate">{host.label}</FieldTitle>
                      {isConnecting ? (
                        <Spinner
                          className="size-3 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                      ) : (
                        <span
                          className={`size-1.5 shrink-0 rounded-full ${isDisconnected ? 'bg-warning' : 'bg-primary'}`}
                          aria-hidden="true"
                        />
                      )}
                    </div>
                    <FieldDescription className="truncate tabular-nums">
                      {subtitle} · {statusText}
                      {host.remoteVersion ? ` · v${host.remoteVersion}` : ''}
                    </FieldDescription>
                  </FieldContent>
                  <div className="flex shrink-0 items-center gap-1.5 self-center">
                    {isDisconnected && onReconnect && (
                      <Button
                        type="button"
                        variant="outline"
                        className="touch-target"
                        disabled={isRowBusy || anyBusy}
                        onClick={() => onReconnect(host)}
                      >
                        Reconnect
                      </Button>
                    )}
                    {!isConnecting && !isDisconnected && !isCurrent && onOpenHost && (
                      <Button
                        type="button"
                        variant="outline"
                        className="touch-target"
                        disabled={isRowBusy}
                        onClick={() => onOpenHost(host.id)}
                      >
                        Open
                      </Button>
                    )}
                    {onDisconnect && (
                      <Button
                        type="button"
                        variant="ghost"
                        className="touch-target text-muted-foreground hover:text-foreground"
                        disabled={isRowBusy || (host.id === editingId && anyBusy)}
                        onClick={() => onDisconnect(host)}
                      >
                        Disconnect
                      </Button>
                    )}
                  </div>
                </Field>
                {isDisconnected && host.id !== editingId && host.disconnectReason && (
                  <FieldError>{host.disconnectReason}</FieldError>
                )}
                {host.kind === 'ssh' && host.lingerEnabled === false && (
                  <p className="text-xs text-muted-foreground">
                    Runs while logged in. Run <code>beluga service install --boot</code> on the
                    remote host to keep it running after logout.
                  </p>
                )}
              </li>
            );
          })}
        </ul>
        {rowError && <FieldError>{rowError}</FieldError>}
      </FieldGroup>
    </FieldSet>
  );
}

function UrlConnectionForm({
  remoteAddress,
  anyBusy,
  operationRef,
  trackOperation,
  onBusyChange,
  connect,
}: {
  remoteAddress?: string;
  anyBusy: boolean;
  operationRef: RefObject<AbortController | null>;
  trackOperation: (controller: AbortController) => () => void;
  onBusyChange: (busy: boolean) => void;
  connect: (address: string, code: string, signal: AbortSignal) => Promise<void>;
}) {
  const addressId = useId();
  const codeId = useId();
  const errorId = useId();
  const [address, setAddress] = useState(remoteAddress ?? '');
  const [code, setCode] = useState('');
  const [needsCode, setNeedsCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const codeFieldRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (remoteAddress) {
      return;
    }
    const controller = new AbortController();
    void fetch(DESKTOP_CONNECTIONS_PATH, { signal: controller.signal })
      .then(async (response) => {
        if (response.ok) {
          const result: unknown = await response.json();
          if (
            result &&
            typeof result === 'object' &&
            'address' in result &&
            typeof result.address === 'string'
          ) {
            const saved = result.address;
            setAddress((current) => current || saved);
          }
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [remoteAddress]);

  useEffect(() => {
    if (needsCode && !busy) {
      codeFieldRef.current?.focus();
    }
  }, [needsCode, busy]);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (operationRef.current) {
      return;
    }
    const controller = new AbortController();
    const release = trackOperation(controller);
    setError('');
    setBusy(true);
    onBusyChange(true);
    try {
      await connect(address, code, controller.signal);
      setCode('');
      setNeedsCode(false);
    } catch (cause) {
      if (controller.signal.aborted) {
        return;
      }
      if (cause instanceof ConnectionError && cause.needsCode) {
        setNeedsCode(true);
        setCode('');
        if (!code) {
          return;
        }
      }
      setError(
        cause instanceof ConnectionError ? cause.message : 'Could not connect to the server.',
      );
    } finally {
      release();
      setBusy(false);
      onBusyChange(false);
    }
  }

  return (
    <form className="flex min-w-0 flex-col gap-3" onSubmit={(event) => void submit(event)}>
      <Field>
        <FieldLabel htmlFor={addressId}>Server address</FieldLabel>
        <div className="flex min-w-0 items-center gap-2">
          <Input
            id={addressId}
            type="url"
            required
            placeholder="https://beluga.example.com"
            value={address}
            disabled={anyBusy}
            aria-describedby={error ? errorId : undefined}
            className="touch-target min-w-0 flex-1"
            onChange={(event) => {
              setAddress(event.target.value);
              setCode('');
              setNeedsCode(false);
              setError('');
            }}
          />
          <Button type="submit" className="touch-target shrink-0" disabled={anyBusy}>
            {busy && <Spinner data-icon="inline-start" aria-hidden="true" />}
            Connect
          </Button>
        </div>
      </Field>
      {needsCode && (
        <Field data-invalid={Boolean(error)}>
          <FieldLabel htmlFor={codeId}>Access code</FieldLabel>
          <Input
            ref={codeFieldRef}
            id={codeId}
            type="password"
            autoComplete="off"
            required
            placeholder="Enter access code"
            value={code}
            disabled={anyBusy}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? errorId : undefined}
            onChange={(event) => {
              setCode(event.target.value);
              setError('');
            }}
          />
        </Field>
      )}
      <FieldError id={errorId}>{error}</FieldError>
      {busy && (
        <p role="status" className="text-xs text-muted-foreground">
          Connecting…
        </p>
      )}
    </form>
  );
}
