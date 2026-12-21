import {
  DEFAULT_REMOTE_PORT,
  DESKTOP_SSH_HOSTS_PATH,
  type SshHostEntry,
  type SshInstallScope,
  type SshInstallTarget,
  sshHostsResponseSchema,
} from '@workspace/protocol/host';
import { Button } from '@workspace/ui/components/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@workspace/ui/components/collapsible';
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
import { ShellButton } from '@workspace/ui/components/shell-button';
import { Spinner } from '@workspace/ui/components/spinner';
import { ChevronDown, RefreshCw, Server } from 'lucide-react';
import { type RefObject, type SubmitEvent, useEffect, useId, useState } from 'react';
import type { DesktopHostView } from './HostSwitcher.tsx';

export class ConnectionError extends Error {
  readonly needsCode: boolean;
  readonly details?: string;

  constructor(message: string, needsCode = false, details?: string) {
    super(message);
    this.needsCode = needsCode;
    this.details = details;
  }
}

export interface SshInstallConsent {
  target: SshInstallTarget;
  host: string;
  remotePort: number;
  nodeVersion: string;
  installDir: string;
  packageSpec: string;
  message: string;
}

export type SshConnectOutcome =
  | { status: 'connected' }
  | { status: 'consent'; consent: SshInstallConsent };

export type ConnectSshFn = (options: {
  host: string;
  remotePort: number;
  installScope: SshInstallScope;
  signal: AbortSignal;
  onStage: (message: string) => void;
}) => Promise<SshConnectOutcome>;

export type SshFeedback = { target: string; remotePort?: number } & (
  | { state: 'progress'; stage: string }
  | { state: 'error'; error: string; details?: string }
  | { state: 'consent'; consent: SshInstallConsent }
);

export function matchesSshHost(host: DesktopHostView, target: string, port: number) {
  return (
    host.kind === 'ssh' &&
    host.label === target &&
    (host.remotePort ?? DEFAULT_REMOTE_PORT) === port
  );
}

export function SshConnectionTab({
  activeId,
  remoteHosts,
  feedback,
  setFeedback,
  anyBusy,
  operationRef,
  trackOperation,
  onBusyChange,
  connectSsh,
  selectHost,
}: {
  activeId: string;
  feedback: SshFeedback | null;
  setFeedback: (value: SshFeedback | null) => void;
  remoteHosts: readonly DesktopHostView[];
  anyBusy: boolean;
  operationRef: RefObject<AbortController | null>;
  trackOperation: (controller: AbortController) => () => void;
  onBusyChange: (busy: boolean) => void;
  connectSsh: ConnectSshFn;
  selectHost?: (id: string) => void;
}) {
  const sshHostId = useId();
  const sshPortId = useId();

  const [sshHosts, setSshHosts] = useState<readonly SshHostEntry[]>([]);
  const [sshAvailable, setSshAvailable] = useState(true);
  const [hostsLoaded, setHostsLoaded] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);

  const [directHost, setDirectHost] = useState('');
  const [sshPort, setSshPort] = useState(String(DEFAULT_REMOTE_PORT));
  const [advancedOpen, setAdvancedOpen] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void fetch(DESKTOP_SSH_HOSTS_PATH, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          return;
        }
        const parsed = sshHostsResponseSchema.safeParse(await response.json());
        if (parsed.success) {
          setSshHosts(parsed.data.hosts);
          setSshAvailable(parsed.data.sshAvailable);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!controller.signal.aborted) {
          setHostsLoaded(true);
        }
      });
    return () => controller.abort();
  }, [refreshTick]);

  const parsedRemotePort = () => {
    const value = Number(sshPort.trim() || DEFAULT_REMOTE_PORT);
    return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : undefined;
  };

  async function runConnect(targetHost: string, remotePort: number, installScope: SshInstallScope) {
    if (operationRef.current) {
      return;
    }
    const trimmed = targetHost.trim();
    if (!trimmed) {
      setFeedback({
        target: '',
        state: 'error',
        error: 'Enter an SSH host alias or user@hostname.',
      });
      return;
    }

    const controller = new AbortController();
    const release = trackOperation(controller);
    onBusyChange(true);
    const target = { target: trimmed, remotePort };

    const progress = (stage: string) => setFeedback({ ...target, state: 'progress', stage });

    progress(`Connecting to ${trimmed} via SSH…`);

    try {
      const outcome = await connectSsh({
        host: trimmed,
        remotePort,
        installScope,
        signal: controller.signal,
        onStage: (message) => {
          if (!controller.signal.aborted) {
            progress(message);
          }
        },
      });
      if (controller.signal.aborted) {
        return;
      }
      setFeedback(
        outcome.status === 'consent'
          ? { ...target, state: 'consent', consent: outcome.consent }
          : null,
      );
    } catch (cause) {
      if (!controller.signal.aborted) {
        const error =
          cause instanceof ConnectionError
            ? cause
            : new ConnectionError(`Could not connect to "${trimmed}".`);
        setFeedback({ ...target, state: 'error', error: error.message, details: error.details });
      }
    } finally {
      release();
      onBusyChange(false);
    }
  }

  function submitDirect(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const port = parsedRemotePort();
    if (!port) {
      setFeedback({
        target: directHost.trim(),
        state: 'error',
        error: 'Use a remote port between 1 and 65535.',
      });
      return;
    }
    void runConnect(directHost, port, 'none');
  }

  const isTargetInConfig = Boolean(
    feedback?.target && sshHosts.some((entry) => entry.alias === feedback.target),
  );
  const directFeedback = feedback && !isTargetInConfig ? feedback : null;
  const activePort = parsedRemotePort() ?? DEFAULT_REMOTE_PORT;

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <SshConfigHostList
        activeId={activeId}
        remoteHosts={remoteHosts}
        remotePort={activePort}
        sshHosts={sshHosts}
        sshAvailable={sshAvailable}
        hostsLoaded={hostsLoaded}
        anyBusy={anyBusy}
        feedback={feedback}
        onRefresh={() => {
          setHostsLoaded(false);
          setRefreshTick((tick) => tick + 1);
        }}
        onConnect={(alias) => void runConnect(alias, activePort, 'none')}
        onSelectHost={selectHost}
        onConsentInstall={(consent) =>
          void runConnect(consent.host, consent.remotePort, consent.target)
        }
        onDismiss={() => setFeedback(null)}
      />

      <FieldSet>
        <FieldLegend variant="label">Direct SSH</FieldLegend>
        <FieldGroup className="gap-3">
          <form className="flex min-w-0 flex-col gap-3" onSubmit={submitDirect}>
            <div className="flex min-w-0 items-center gap-2">
              <label htmlFor={sshHostId} className="sr-only">
                SSH host
              </label>
              <Input
                id={sshHostId}
                type="text"
                required
                placeholder="devbox or user@hostname"
                value={directHost}
                disabled={anyBusy}
                className="touch-target min-w-0 flex-1"
                onChange={(event) => {
                  setDirectHost(event.target.value);
                  if (directFeedback) {
                    setFeedback(null);
                  }
                }}
              />
              <Button
                type="submit"
                className="touch-target shrink-0"
                disabled={anyBusy || !sshAvailable}
              >
                {directFeedback?.state === 'progress' && (
                  <Spinner data-icon="inline-start" aria-hidden="true" />
                )}
                Connect
              </Button>
            </div>
            {directFeedback && (
              <SshInlineFeedback
                feedback={directFeedback}
                anyBusy={anyBusy}
                onConsentInstall={(consent) =>
                  void runConnect(consent.host, consent.remotePort, consent.target)
                }
                onDismiss={() => setFeedback(null)}
              />
            )}
          </form>

          <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
            <CollapsibleTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="-ms-1.5 touch-target text-muted-foreground"
                />
              }
            >
              <ChevronDown
                className={`size-3.5 transition-transform duration-150 ${advancedOpen ? '' : '-rotate-90'}`}
                aria-hidden="true"
              />
              <span className="tabular-nums">
                Advanced · Remote Beluga port {sshPort.trim() || DEFAULT_REMOTE_PORT}
              </span>
            </CollapsibleTrigger>
            <CollapsibleContent className="pt-3">
              <Field orientation="responsive">
                <FieldContent>
                  <FieldLabel htmlFor={sshPortId}>Remote Beluga port</FieldLabel>
                  <FieldDescription>
                    Port where the remote Beluga Host listens (default 8917).
                  </FieldDescription>
                </FieldContent>
                <Input
                  id={sshPortId}
                  type="number"
                  min={1}
                  max={65535}
                  value={sshPort}
                  disabled={anyBusy}
                  className="w-28 tabular-nums"
                  onChange={(event) => {
                    setSshPort(event.target.value);
                    if (feedback) {
                      setFeedback(null);
                    }
                  }}
                />
              </Field>
            </CollapsibleContent>
          </Collapsible>
        </FieldGroup>
      </FieldSet>
    </div>
  );
}

function SshConfigHostList({
  activeId,
  remoteHosts,
  sshHosts,
  remotePort,
  sshAvailable,
  hostsLoaded,
  anyBusy,
  feedback,
  onRefresh,
  onConnect,
  onSelectHost,
  onConsentInstall,
  onDismiss,
}: {
  activeId: string;
  remoteHosts: readonly DesktopHostView[];
  remotePort: number;
  sshHosts: readonly SshHostEntry[];
  sshAvailable: boolean;
  hostsLoaded: boolean;
  anyBusy: boolean;
  feedback: SshFeedback | null;
  onRefresh: () => void;
  onConnect: (alias: string) => void;
  onSelectHost?: (id: string) => void;
  onConsentInstall: (consent: SshInstallConsent) => void;
  onDismiss: () => void;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">From ~/.ssh/config</h3>
        <ShellButton
          label="Refresh SSH hosts"
          disabled={!hostsLoaded || anyBusy}
          onClick={onRefresh}
        >
          <RefreshCw className={!hostsLoaded ? 'animate-spin' : undefined} />
        </ShellButton>
      </div>
      <FieldGroup>
        {!sshAvailable ? (
          <FieldDescription>
            OpenSSH client (ssh) was not found. Enable the OpenSSH Client feature in Windows
            Settings.
          </FieldDescription>
        ) : sshHosts.length === 0 ? (
          <FieldDescription>
            {hostsLoaded
              ? 'No hosts found in ~/.ssh/config. Enter a host below.'
              : 'Reading ~/.ssh/config…'}
          </FieldDescription>
        ) : (
          <ul className="flex min-w-0 flex-col divide-y">
            {sshHosts.map((entry) => {
              const existing = remoteHosts.find((host) =>
                matchesSshHost(host, entry.alias, remotePort),
              );
              const detail = formatSshHostDetail(entry);
              const rowFeedback = feedback?.target === entry.alias ? feedback : null;

              return (
                <li
                  key={entry.alias}
                  className="flex min-w-0 flex-col gap-2.5 py-3 first:pt-0 last:pb-0"
                >
                  <Field orientation="responsive">
                    <FieldContent className="min-w-0">
                      <div className="flex items-center gap-2">
                        <Server
                          className="size-4 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <FieldTitle className="truncate">{entry.alias}</FieldTitle>
                      </div>
                      {detail && (
                        <FieldDescription className="truncate tabular-nums">
                          {detail}
                        </FieldDescription>
                      )}
                    </FieldContent>
                    {existing && existing.status === 'connected' && onSelectHost ? (
                      <Button
                        type="button"
                        variant="outline"
                        className="touch-target shrink-0 self-center"
                        disabled={existing.id === activeId}
                        onClick={() => onSelectHost(existing.id)}
                      >
                        {existing.id === activeId ? 'Current' : 'Open'}
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        className="touch-target shrink-0 self-center"
                        disabled={anyBusy}
                        onClick={() => onConnect(entry.alias)}
                      >
                        {rowFeedback?.state === 'progress' && (
                          <Spinner data-icon="inline-start" aria-hidden="true" />
                        )}
                        Connect
                      </Button>
                    )}
                  </Field>
                  {rowFeedback && (
                    <SshInlineFeedback
                      feedback={rowFeedback}
                      anyBusy={anyBusy}
                      onConsentInstall={onConsentInstall}
                      onDismiss={onDismiss}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </FieldGroup>
    </section>
  );
}

function SshInlineFeedback({
  feedback,
  anyBusy,
  onConsentInstall,
  onDismiss,
}: {
  feedback: SshFeedback;
  anyBusy: boolean;
  onConsentInstall: (consent: SshInstallConsent) => void;
  onDismiss: () => void;
}) {
  const errorId = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);

  if (feedback.state === 'progress') {
    return (
      <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
        <Spinner className="size-3 shrink-0" aria-hidden="true" />
        <span>{feedback.stage}</span>
      </p>
    );
  }

  if (feedback.state === 'consent') {
    const consent = feedback.consent;
    return (
      <div className="flex flex-col gap-2.5 rounded-lg border bg-muted/40 px-3 py-2.5 text-sm">
        <p className="text-xs leading-relaxed text-foreground">{consent.message}</p>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="touch-target"
            disabled={anyBusy}
            onClick={onDismiss}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            className="touch-target"
            disabled={anyBusy}
            onClick={() => onConsentInstall(consent)}
          >
            Install &amp; connect
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      <FieldError id={errorId}>{feedback.error}</FieldError>
      {feedback.details && (
        <Collapsible open={detailsOpen} onOpenChange={setDetailsOpen}>
          <CollapsibleTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="-ms-1 touch-target text-muted-foreground"
              />
            }
          >
            <ChevronDown
              className={`size-3.5 transition-transform duration-150 ${detailsOpen ? '' : '-rotate-90'}`}
              aria-hidden="true"
            />
            Show details
          </CollapsibleTrigger>
          <CollapsibleContent>
            <pre className="mt-1 max-h-36 overflow-auto rounded-md bg-muted p-2 text-xs break-all whitespace-pre-wrap">
              <code>{feedback.details}</code>
            </pre>
          </CollapsibleContent>
        </Collapsible>
      )}
    </div>
  );
}

function formatSshHostDetail(entry: SshHostEntry) {
  const parts: string[] = [];
  if (entry.user && entry.hostname) {
    parts.push(`${entry.user}@${entry.hostname}`);
  } else if (entry.hostname) {
    parts.push(entry.hostname);
  } else if (entry.user) {
    parts.push(entry.user);
  }
  if (entry.port && entry.port !== 22) {
    parts.push(`:${entry.port}`);
  }
  return parts.join(' ');
}
