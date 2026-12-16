import type { Plugin, Runtime } from '@workspace/runtime';
import {
  type ConversationActivity,
  DESKTOP_CONNECTIONS_PATH,
  DESKTOP_SSH_BOOTSTRAP_PATH,
  type DesktopConnectionSummary,
  conversationActivitySchema,
  desktopConnectionStreamEventSchema,
  desktopConnectionSummarySchema,
  desktopConnectionsListSchema,
} from '@workspace/protocol/host';
import { Network } from 'lucide-react';
import { useSyncExternalStore } from 'react';
import {
  ConnectionError,
  Connections,
  type SshConnectOutcome,
  type SshInstallConsent,
} from './Connections.tsx';
import { type DesktopHostView, HostSwitcher } from './HostSwitcher.tsx';
import { createProduct } from './product.ts';

export interface DesktopTarget {
  id: string;
  runtime: Runtime;
  path: string;
}

interface ManagedHost {
  id: string;
  kind: 'local' | 'url' | 'ssh';
  label: string;
  address: string;
  identity: string;
  remotePort?: number;
  status: 'connected' | 'disconnected';
  disconnectReason?: string;
  remoteVersion?: string;
  lingerEnabled?: boolean;
  runtime: Runtime;
  path: string;
  runningCount: number;
  unreadCount: number;
  stopObserving?: () => void;
}

interface HostSnapshot {
  activeId: string;
  hosts: readonly DesktopHostView[];
}

export async function createDesktopProduct(publish: (target: DesktopTarget) => void) {
  const hosts = new Map<string, ManagedHost>();
  const listeners = new Set<() => void>();
  let activeId = 'local';
  let snapshot: HostSnapshot = { activeId: 'local', hosts: [] };
  let disposed = false;

  const isDisposed = () => disposed;

  const rebuildSnapshot = () => {
    snapshot = {
      activeId,
      hosts: [...hosts.values()].map(toHostView),
    };
    for (const listener of listeners) {
      listener();
    }
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const getSnapshot = () => snapshot;

  const syncActiveActivity = () => {
    for (const host of hosts.values()) {
      if (host.id !== activeId && host.stopObserving) {
        host.stopObserving();
        host.stopObserving = undefined;
      }
    }
    const active = hosts.get(activeId);
    if (active && !active.stopObserving) {
      attachActivityObserver(active, rebuildSnapshot);
    }
  };

  const pollBackgroundActivity = () => pollInactiveActivities(hosts, () => activeId, isDisposed);

  const syncConnectionStatuses = async () => {
    if (isDisposed() || hosts.size <= 1) {
      return;
    }
    const statusChanged = await pollRemoteStatuses(hosts);
    const activityChanged = await pollBackgroundActivity();
    if (!isDisposed() && (statusChanged || activityChanged)) {
      rebuildSnapshot();
    }
  };

  const desktopPlugin: Plugin = {
    id: 'desktop-connections',
    requires: ['destinations', 'views'] as const,
    setup(context) {
      const ConnectionsView = () => {
        const state = useSyncExternalStore(subscribe, getSnapshot);
        const active = state.hosts.find((host) => host.id === state.activeId);
        return (
          <Connections
            activeId={state.activeId}
            hosts={state.hosts}
            remoteAddress={active?.kind === 'url' ? active.address : undefined}
            connect={connectUrl}
            connectSsh={connectSsh}
            selectHost={selectHost}
            selectLocal={selectLocal}
            reconnectHost={reconnectHost}
            disconnectHost={disconnectHost}
          />
        );
      };

      const SwitcherView = () => {
        const state = useSyncExternalStore(subscribe, getSnapshot);
        return (
          <HostSwitcher
            activeId={state.activeId}
            hosts={state.hosts}
            onSelect={selectHost}
            onReconnect={reconnectHost}
          />
        );
      };

      context.onDispose(
        context.get('destinations').registerSetting({
          id: 'connections',
          label: 'Connections',
          icon: Network,
          description: 'Connect this desktop app to local or remote Beluga hosts.',
          order: -1,
          component: ConnectionsView,
        }),
      );
      context.onDispose(context.get('views').register('conversation-sidebar-header', SwitcherView));
    },
  };

  const localRuntime = await createProduct(true, { plugins: [desktopPlugin] });
  const localHost: ManagedHost = {
    id: 'local',
    kind: 'local',
    label: 'This computer',
    address: 'local',
    identity: 'local',
    status: 'connected',
    runtime: localRuntime,
    path: window.location.pathname + window.location.search,
    runningCount: 0,
    unreadCount: 0,
  };
  hosts.set('local', localHost);
  syncActiveActivity();
  rebuildSnapshot();

  const statusTimer = window.setInterval(() => {
    void syncConnectionStatuses();
  }, 5000);

  function activate(id: string) {
    const target = hosts.get(id);
    if (!target) {
      return;
    }
    activeId = target.id;
    syncActiveActivity();
    rebuildSnapshot();
    publish({ id: target.id, runtime: target.runtime, path: target.path });
    if (hosts.size > 1) {
      void pollBackgroundActivity().then((changed) => {
        if (!isDisposed() && changed) {
          rebuildSnapshot();
        }
      });
    }
  }

  function selectHost(id: string) {
    if (hosts.has(id) && id !== activeId) {
      activate(id);
    }
  }

  function selectLocal() {
    activate('local');
    return Promise.resolve();
  }

  async function mountRemoteConnection(summary: DesktopConnectionSummary, signal: AbortSignal) {
    const runtime = await createRemoteRuntime({
      summary,
      desktopPlugin,
      signal,
      onUnavailable: () => void syncConnectionStatuses(),
    });
    if (isDisposed()) {
      await disposeRemote(runtime, summary.id);
      return;
    }
    const replaced = [...hosts.values()].filter(
      (existing) => existing.kind !== 'local' && existing.identity === summary.identity,
    );
    const managed: ManagedHost = {
      id: summary.id,
      kind: summary.kind,
      label: summary.label,
      address: summary.address,
      identity: summary.identity,
      remotePort: summary.remotePort,
      status: summary.status,
      disconnectReason: summary.disconnectReason,
      remoteVersion: summary.remoteVersion,
      lingerEnabled: summary.lingerEnabled,
      runtime,
      path: '/chat',
      runningCount: 0,
      unreadCount: 0,
    };
    hosts.set(summary.id, managed);
    for (const existing of replaced) {
      hosts.delete(existing.id);
      existing.stopObserving?.();
      existing.stopObserving = undefined;
    }
    activate(summary.id);
    await Promise.allSettled(
      replaced.map((existing) => disposeRemote(existing.runtime, existing.id)),
    );
  }

  async function connectUrl(address: string, code: string, signal: AbortSignal) {
    const response = await fetch(DESKTOP_CONNECTIONS_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'url', address, code }),
      signal,
    });
    const summary = await parseConnectionResponse(response);
    await mountRemoteConnection(summary, signal);
  }

  async function connectSsh({
    host,
    remotePort,
    allowInstall,
    signal,
    onStage,
  }: {
    host: string;
    remotePort: number;
    allowInstall: boolean;
    signal: AbortSignal;
    onStage: (message: string) => void;
  }): Promise<SshConnectOutcome> {
    const boot = await runBootstrapStream({ host, remotePort, allowInstall, signal, onStage });
    if (boot.status === 'consent') {
      return boot;
    }

    onStage(`Opening secure tunnel to ${host}…`);
    const response = await fetch(DESKTOP_CONNECTIONS_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'ssh', host, remotePort, bootstrapId: boot.bootstrapId }),
      signal,
    });
    const summary = await parseConnectionResponse(response);
    await mountRemoteConnection(summary, signal);
    return { status: 'connected' };
  }

  async function reconnectHost(id: string) {
    const existing = hosts.get(id);
    if (!existing || existing.kind !== 'ssh') {
      return;
    }
    const response = await fetch(`${DESKTOP_CONNECTIONS_PATH}/${id}/reconnect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const summary = await parseConnectionResponse(response);
    if (isDisposed() || hosts.get(id) !== existing) {
      return;
    }
    existing.status = summary.status;
    existing.disconnectReason = summary.disconnectReason;
    existing.remoteVersion = summary.remoteVersion;
    existing.lingerEnabled = summary.lingerEnabled;
    if (id === activeId) {
      existing.stopObserving?.();
      existing.stopObserving = undefined;
      syncActiveActivity();
    } else {
      void pollBackgroundActivity().then((changed) => {
        if (!isDisposed() && changed) {
          rebuildSnapshot();
        }
      });
    }
    rebuildSnapshot();
  }

  async function removeHostLocally(id: string, releaseBackend: boolean) {
    const target = hosts.get(id);
    if (!target || target.kind === 'local') {
      return;
    }
    hosts.delete(id);
    target.stopObserving?.();
    target.stopObserving = undefined;
    if (activeId === id) {
      activate('local');
    } else {
      rebuildSnapshot();
    }
    if (releaseBackend) {
      await disposeRemote(target.runtime, id);
    } else {
      await target.runtime.dispose();
    }
  }

  async function disconnectHost(id: string) {
    await removeHostLocally(id, true);
  }

  return {
    initial: { id: localHost.id, runtime: localHost.runtime, path: localHost.path },
    trackRoute: (id: string, path: string) => {
      const target = hosts.get(id);
      if (target) {
        target.path = path;
      }
    },
    async dispose() {
      disposed = true;
      window.clearInterval(statusTimer);
      const remotes = [...hosts.values()].filter((host) => host.kind !== 'local');
      for (const remote of remotes) {
        remote.stopObserving?.();
      }
      localHost.stopObserving?.();
      await Promise.allSettled([
        ...remotes.map((remote) => disposeRemote(remote.runtime, remote.id)),
        localHost.runtime.dispose(),
      ]);
      hosts.clear();
    },
  };
}

function toHostView(host: ManagedHost): DesktopHostView {
  return {
    id: host.id,
    kind: host.kind,
    label: host.label,
    address: host.address,
    remotePort: host.remotePort,
    status: host.status,
    disconnectReason: host.disconnectReason,
    remoteVersion: host.remoteVersion,
    lingerEnabled: host.lingerEnabled,
    runningCount: host.runningCount,
    unreadCount: host.unreadCount,
  };
}

function countActivity(snapshot: ConversationActivity): {
  runningCount: number;
  unreadCount: number;
} {
  let runningCount = 0;
  let unreadCount = 0;
  for (const item of Object.values(snapshot)) {
    if (!item) {
      continue;
    }
    if (item.running) {
      runningCount++;
    } else if (item.unreadCompletion) {
      unreadCount++;
    }
  }
  return { runningCount, unreadCount };
}

async function pollInactiveActivities(
  hosts: Map<string, ManagedHost>,
  getActiveId: () => string,
  isDisposed: () => boolean,
): Promise<boolean> {
  if (isDisposed() || hosts.size <= 1) {
    return false;
  }
  const activeId = getActiveId();
  const inactive = [...hosts.values()].filter(
    (host) => host.id !== activeId && host.status === 'connected',
  );
  if (inactive.length === 0) {
    return false;
  }
  const results = await Promise.allSettled(
    inactive.map(async (host) => {
      const url =
        host.kind === 'local'
          ? '/api/conversations/activity'
          : `${DESKTOP_CONNECTIONS_PATH}/${host.id}/api/conversations/activity`;
      const response = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
        await response.body?.cancel();
        return false;
      }
      const parsed = conversationActivitySchema.safeParse(await response.json());
      if (
        !parsed.success ||
        isDisposed() ||
        hosts.get(host.id) !== host ||
        host.status !== 'connected' ||
        getActiveId() === host.id
      ) {
        return false;
      }
      const { runningCount, unreadCount } = countActivity(parsed.data);
      if (host.runningCount !== runningCount || host.unreadCount !== unreadCount) {
        host.runningCount = runningCount;
        host.unreadCount = unreadCount;
        return true;
      }
      return false;
    }),
  );
  return results.some((result) => result.status === 'fulfilled' && result.value);
}

function attachActivityObserver(host: ManagedHost, onChange: () => void) {
  const activityStore = host.runtime.get('conversation').activity;
  if (!activityStore) {
    return;
  }

  const updateCounts = () => {
    const { runningCount, unreadCount } = countActivity(activityStore.getSnapshot());
    if (host.runningCount !== runningCount || host.unreadCount !== unreadCount) {
      host.runningCount = runningCount;
      host.unreadCount = unreadCount;
      onChange();
    }
  };

  const stopStream = activityStore.observe();
  const stopSub = activityStore.subscribe(updateCounts);
  updateCounts();
  host.stopObserving = () => {
    stopSub();
    stopStream();
  };
}

async function pollRemoteStatuses(hosts: Map<string, ManagedHost>): Promise<boolean> {
  try {
    const response = await fetch(DESKTOP_CONNECTIONS_PATH);
    if (!response.ok) {
      return false;
    }
    const parsed = desktopConnectionsListSchema.safeParse(await response.json());
    if (!parsed.success) {
      return false;
    }
    const byId = new Map(parsed.data.connections.map((item) => [item.id, item]));
    let changed = false;
    for (const host of hosts.values()) {
      if (host.kind === 'local') {
        continue;
      }
      const remote = byId.get(host.id);
      const nextStatus = remote?.status ?? 'disconnected';
      const nextReason =
        remote?.disconnectReason ??
        (remote ? undefined : `Connection to "${host.label}" is no longer active.`);
      const resetActivity =
        nextStatus === 'disconnected' && (host.runningCount !== 0 || host.unreadCount !== 0);
      if (host.status !== nextStatus || host.disconnectReason !== nextReason || resetActivity) {
        host.status = nextStatus;
        host.disconnectReason = nextReason;
        if (nextStatus === 'disconnected') {
          host.runningCount = 0;
          host.unreadCount = 0;
        }
        changed = true;
      }
    }
    return changed;
  } catch {
    return false;
  }
}

async function createRemoteRuntime({
  summary,
  desktopPlugin,
  signal,
  onUnavailable,
}: {
  summary: DesktopConnectionSummary;
  desktopPlugin: Plugin;
  signal: AbortSignal;
  onUnavailable: () => void;
}) {
  const prefix = DESKTOP_CONNECTIONS_PATH + '/' + summary.id;
  let staging = true;
  let runtime: Runtime | undefined;
  try {
    runtime = await createProduct(true, {
      prefix,
      workspaceStorageKey: 'beluga:last-workspace:' + summary.identity,
      hostLabel: summary.label,
      plugins: [desktopPlugin],
      async fetchHost(input, init) {
        const request = new Request(
          typeof input === 'string' ? new URL(input, window.location.origin) : input,
          init,
        );
        const url = new URL(request.url);
        if (url.origin !== window.location.origin) {
          throw new Error('The API request belongs to another Host.');
        }
        if (!url.pathname.startsWith(prefix + '/api/')) {
          if (!url.pathname.startsWith('/api/')) {
            throw new Error('Invalid Host API request.');
          }
          url.pathname = prefix + url.pathname;
        }
        const response = await fetch(url, {
          ...init,
          method: request.method,
          headers: request.headers,
          body: init?.body ?? (request.body ? await request.arrayBuffer() : undefined),
          signal: staging
            ? AbortSignal.any([request.signal, signal, AbortSignal.timeout(10_000)])
            : request.signal,
        });
        if (response.status === 503 || response.status === 401) {
          onUnavailable();
        }
        return response;
      },
    });
    signal.throwIfAborted();
    staging = false;
    return runtime;
  } catch {
    await disposeRemote(runtime, summary.id);
    throw new ConnectionError(
      'Could not load the remote workspace. Check the server and try again.',
    );
  }
}

async function runBootstrapStream({
  host,
  remotePort,
  allowInstall,
  signal,
  onStage,
}: {
  host: string;
  remotePort: number;
  allowInstall: boolean;
  signal: AbortSignal;
  onStage: (message: string) => void;
}): Promise<
  { status: 'consent'; consent: SshInstallConsent } | { status: 'ready'; bootstrapId: string }
> {
  const bootstrapResponse = await fetch(DESKTOP_SSH_BOOTSTRAP_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host, remotePort, allowInstall }),
    signal,
  });
  if (!bootstrapResponse.ok) {
    throw await readConnectionError(bootstrapResponse, `Could not connect to "${host}".`);
  }
  const reader = bootstrapResponse.body?.getReader();
  if (!reader) {
    throw new ConnectionError(`Could not read SSH bootstrap status for "${host}".`);
  }
  const decoder = new TextDecoder();
  let buffer = '';
  let bootstrapId: string | undefined;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (line) {
          const parsed = desktopConnectionStreamEventSchema.safeParse(JSON.parse(line));
          if (parsed.success) {
            const event = parsed.data;
            if (event.type === 'stage') {
              onStage(event.message);
            } else if (event.type === 'consent') {
              return {
                status: 'consent',
                consent: {
                  host: event.host,
                  remotePort,
                  nodeVersion: event.nodeVersion,
                  installDir: event.installDir,
                  packageSpec: event.packageSpec,
                  message: event.message,
                },
              };
            } else if (event.type === 'error') {
              throw new ConnectionError(event.message, false, event.details);
            } else if (event.type === 'ready') {
              bootstrapId = event.bootstrapId;
            }
          }
        }
        newlineIndex = buffer.indexOf('\n');
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (!bootstrapId) {
    throw new ConnectionError(`SSH bootstrap for "${host}" ended unexpectedly.`);
  }
  return { status: 'ready', bootstrapId };
}

async function parseConnectionResponse(response: Response): Promise<DesktopConnectionSummary> {
  if (!response.ok) {
    throw await readConnectionError(response, 'Could not connect to the server.');
  }
  const parsed = desktopConnectionSummarySchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    throw new ConnectionError('The desktop Host returned an invalid connection.');
  }
  return parsed.data;
}

async function readConnectionError(response: Response, fallback: string) {
  const result: unknown = await response.json().catch(() => undefined);
  const message =
    result && typeof result === 'object' && 'error' in result && typeof result.error === 'string'
      ? result.error
      : fallback;
  const details =
    result &&
    typeof result === 'object' &&
    'details' in result &&
    typeof result.details === 'string'
      ? result.details
      : undefined;
  return new ConnectionError(message, response.status === 401, details);
}

async function disposeRemote(runtime: Runtime | undefined, id: string) {
  const results = await Promise.allSettled([
    runtime?.dispose(),
    fetch(DESKTOP_CONNECTIONS_PATH + '/' + id, {
      method: 'DELETE',
      signal: AbortSignal.timeout(10_000),
    }).then((response) => {
      if (!response.ok) {
        throw new Error('Could not release remote connection.');
      }
    }),
  ]);
  if (results.some(({ status }) => status === 'rejected')) {
    console.warn('Could not finish cleaning up the previous desktop connection.');
  }
}
