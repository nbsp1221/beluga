import type { Plugin, Runtime } from '@workspace/runtime';
import {
  type ConversationActivity,
  DESKTOP_CONNECTIONS_PATH,
  type SshInstallScope,
  conversationActivitySchema,
} from '@workspace/protocol/host';
import { Network } from 'lucide-react';
import { useSyncExternalStore } from 'react';
import { createStore } from 'zustand/vanilla';
import { createProduct } from '../product.ts';
import { Connections, type SshConnectOutcome } from './Connections.tsx';
import { type DesktopHostView, HostSwitcher } from './HostSwitcher.tsx';
import { ManagedHost, createRemoteHosts, toHostView } from './desktop-hosts.ts';
import {
  DesktopNotificationsSettingsField,
  createDesktopNotifier,
  createNotificationSettings,
} from './desktop-notifications.tsx';
import {
  createRemoteRuntime,
  parseConnectionResponse,
  runBootstrapStream,
  subscribeDesktopEvents,
} from './desktop-remote-transport.ts';

export { hydrateDesktopDrafts } from './desktop-drafts.ts';
export { hydrateDesktopPreferences } from './desktop-preferences.ts';

export interface DesktopTarget {
  id: string;
  runtime: Runtime;
  path: string;
  navigationSeq?: number;
}

interface HostSnapshot {
  activeId: string;
  hosts: readonly DesktopHostView[];
}

const fastPollMs = 1500;
const idlePollMs = 5000;

export async function createDesktopProduct(publish: (target: DesktopTarget) => void) {
  const hosts = new Map<string, ManagedHost>();

  const lifetime = new AbortController();
  const settings = createNotificationSettings();
  const notifier = createDesktopNotifier(settings);
  let activeId = 'local';
  let navigationSeq = 0;
  let statusTimer: number | undefined;
  let polling = false;
  const hostStore = createStore<HostSnapshot>(() => ({ activeId: 'local', hosts: [] }));

  const isDisposed = () => lifetime.signal.aborted;

  const rebuildSnapshot = () => {
    hostStore.setState(
      {
        activeId,
        hosts: [...hosts.values()].map(toHostView),
      },
      true,
    );
  };

  const subscribe = (listener: () => void) => hostStore.subscribe(() => listener());
  const getSnapshot = () => hostStore.getState();

  const syncActiveActivity = () => {
    for (const host of hosts.values()) {
      if ((host.id !== activeId || host.status !== 'connected') && host.stopObserving) {
        host.stopObserving();
        host.stopObserving = undefined;
      }
    }
    const active = hosts.get(activeId);
    if (active?.runtime && active.status === 'connected' && !active.stopObserving) {
      attachActivityObserver(active, notifier, rebuildSnapshot);
    }
  };

  const pollBackgroundActivity = () =>
    pollInactiveActivities(hosts, () => activeId, isDisposed, notifier);

  const scheduleNextPoll = () => {
    if (isDisposed()) {
      return;
    }
    if (statusTimer !== undefined) {
      window.clearTimeout(statusTimer);
    }
    const hasPending = [...hosts.values()].some((host) => host.status === 'connecting');
    statusTimer = window.setTimeout(
      () => {
        void syncConnectionStatuses();
      },
      hasPending ? fastPollMs : idlePollMs,
    );
  };

  const desktopPlugin = createDesktopUiPlugin({
    settings,
    subscribe,
    getSnapshot,
    connectUrl,
    connectSsh,
    selectHost,
    selectLocal,
    reconnectHost: (id) => remotes.reconnect(id),
    disconnectHost: (id) => remotes.disconnect(id),
  });

  const remotes = createRemoteHosts({
    hosts,
    mount: (summary, signal) =>
      createRemoteRuntime({
        summary,
        desktopPlugin,
        signal,
        onUnavailable: () => void syncConnectionStatuses(),
      }),
    resync: async (host) => {
      if (!host.runtime) {
        return;
      }
      const conversation = host.runtime.get('conversation');
      notifier.resetHost(host.id);
      conversation.activity?.reconnect?.();
      void host.runtime
        .get('agentPresets')
        .refresh()
        .catch(() => undefined);
      void host.runtime
        .get('modelProviders')
        .refresh()
        .catch(() => undefined);
      const refresh = conversation.refreshCatalog?.();
      if (!refresh) {
        return;
      }
      const deadline = AbortSignal.any([host.lifetime.signal, AbortSignal.timeout(10_000)]);
      await Promise.race([
        refresh,
        new Promise<never>((_, reject) => {
          deadline.addEventListener(
            'abort',
            () => reject(new Error(`Could not refresh workspace on "${host.label}".`)),
            { once: true },
          );
        }),
      ]);
    },
    changed: () => {
      syncActiveActivity();
      rebuildSnapshot();
    },
    reset: (id) => notifier.resetHost(id),
    removed: (id) => {
      if (id === activeId) {
        activate('local');
      }
    },
  });

  const syncConnectionStatuses = async () => {
    if (isDisposed() || polling) {
      return;
    }
    polling = true;
    try {
      await remotes.refresh();
      if (await pollBackgroundActivity()) {
        rebuildSnapshot();
      }
    } finally {
      polling = false;
      scheduleNextPoll();
    }
  };

  const localRuntime = await createProduct(true, { plugins: [desktopPlugin] });
  const localHost = new ManagedHost(
    {
      id: 'local',
      kind: 'local',
      label: 'This computer',
      address: 'local',
      identity: 'local',
      status: 'connected',
    },
    localRuntime,
  );
  localHost.path = window.location.pathname + window.location.search;
  hosts.set('local', localHost);
  syncActiveActivity();
  rebuildSnapshot();

  void syncConnectionStatuses();
  subscribeDesktopEvents(lifetime.signal, (event) => {
    openSession(event.hostId, event.sessionId);
  });

  function activate(id: string, bumpNavigation = false) {
    const target = hosts.get(id);
    if (!target?.runtime) {
      return;
    }
    activeId = target.id;
    if (bumpNavigation) {
      navigationSeq += 1;
    }
    syncActiveActivity();
    rebuildSnapshot();
    publish({ id: target.id, runtime: target.runtime, path: target.path, navigationSeq });
    if (hosts.size > 1) {
      void pollBackgroundActivity().then((changed) => {
        if (!isDisposed() && changed) {
          rebuildSnapshot();
        }
      });
    }
  }

  function openSession(hostId: string, sessionId: string) {
    const target = hosts.get(hostId);
    if (!target?.runtime) {
      return;
    }
    target.path = `/chat/${encodeURIComponent(sessionId)}`;
    activate(hostId, true);
  }

  function selectHost(id: string) {
    if (hosts.get(id)?.runtime && id !== activeId) {
      activate(id);
    }
  }

  function selectLocal() {
    activate('local');
    return Promise.resolve();
  }

  async function connectUrl(address: string, code: string, signal: AbortSignal) {
    const response = await fetch(DESKTOP_CONNECTIONS_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'url', address, code }),
      signal,
    });
    const summary = await parseConnectionResponse(response);
    await remotes.open(summary, signal);
    activate(summary.id);
  }

  async function connectSsh({
    host,
    remotePort,
    installScope,
    signal,
    onStage,
  }: {
    host: string;
    remotePort: number;
    installScope: SshInstallScope;
    signal: AbortSignal;
    onStage: (message: string) => void;
  }): Promise<SshConnectOutcome> {
    const boot = await runBootstrapStream({ host, remotePort, installScope, signal, onStage });
    if (boot.status === 'consent') {
      return boot;
    }
    await remotes.open(boot.connection, signal);
    activate(boot.connection.id);
    return { status: 'connected' };
  }

  return {
    initial: { id: localHost.id, runtime: localRuntime, path: localHost.path, navigationSeq },
    trackRoute: (id: string, path: string) => {
      const target = hosts.get(id);
      if (target) {
        target.path = path;
      }
    },
    async dispose() {
      lifetime.abort();
      if (statusTimer !== undefined) {
        window.clearTimeout(statusTimer);
      }
      await remotes.dispose();
      localHost.stopObserving?.();
      await localRuntime.dispose();
      hosts.clear();
    },
  };
}

function createDesktopUiPlugin({
  settings,
  subscribe,
  getSnapshot,
  connectUrl,
  connectSsh,
  selectHost,
  selectLocal,
  reconnectHost,
  disconnectHost,
}: {
  settings: ReturnType<typeof createNotificationSettings>;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => HostSnapshot;
  connectUrl: (address: string, code: string, signal: AbortSignal) => Promise<void>;
  connectSsh: (options: {
    host: string;
    remotePort: number;
    installScope: SshInstallScope;
    signal: AbortSignal;
    onStage: (message: string) => void;
  }) => Promise<SshConnectOutcome>;
  selectHost: (id: string) => void;
  selectLocal: () => Promise<void>;
  reconnectHost: (id: string) => Promise<void>;
  disconnectHost: (id: string) => Promise<void>;
}): Plugin {
  return {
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
      context.onDispose(
        context
          .get('views')
          .register('settings-general-notifications', () => (
            <DesktopNotificationsSettingsField settings={settings} />
          )),
      );
    },
  };
}

function resolveSessionTitle(host: ManagedHost, sessionId: string): string {
  const session = host.runtime
    ?.get('conversation')
    .getSnapshot()
    .sessions.find((item) => item.id === sessionId);
  return session?.title?.trim() || 'New session';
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
  notifier: ReturnType<typeof createDesktopNotifier>,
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
      void notifier.observe(host, parsed.data, (sessionId) => resolveSessionTitle(host, sessionId));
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

function attachActivityObserver(
  host: ManagedHost,
  notifier: ReturnType<typeof createDesktopNotifier>,
  onChange: () => void,
) {
  const activityStore = host.runtime?.get('conversation').activity;
  if (!activityStore) {
    return;
  }

  const updateCounts = () => {
    const snapshot = activityStore.getSnapshot();
    if (activityStore.hasSnapshot()) {
      void notifier.observe(host, snapshot, (sessionId) => resolveSessionTitle(host, sessionId));
    } else {
      notifier.resetHost(host.id);
    }
    const { runningCount, unreadCount } = countActivity(snapshot);
    if (host.runningCount !== runningCount || host.unreadCount !== unreadCount) {
      host.runningCount = runningCount;
      host.unreadCount = unreadCount;
      onChange();
    }
  };

  const stopStream = activityStore.observe();
  const stopSub = activityStore.subscribe(updateCounts);
  host.stopObserving = () => {
    stopSub();
    stopStream();
  };
  updateCounts();
}
