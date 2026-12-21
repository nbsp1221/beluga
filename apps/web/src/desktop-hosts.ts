import type { Runtime } from '@workspace/runtime';
import {
  DESKTOP_CONNECTIONS_PATH,
  type DesktopConnectionSummary,
  desktopConnectionsListSchema,
} from '@workspace/protocol/host';
import type { DesktopHostView } from './HostSwitcher.tsx';
import { deleteConnection, parseConnectionResponse } from './desktop-remote-transport.ts';

type HostSummary =
  | DesktopConnectionSummary
  | (Omit<DesktopConnectionSummary, 'kind'> & { kind: 'local' });

type Workspace =
  | { state: 'idle' }
  | { state: 'loading'; result: Promise<void> }
  | { state: 'ready'; runtime: Runtime }
  | { state: 'failed'; message: string };

export class ManagedHost {
  path = '/chat';
  runningCount = 0;
  unreadCount = 0;
  stopObserving?: () => void;
  readonly lifetime = new AbortController();
  workspace: Workspace;
  mutation?: { kind: 'reconnect' | 'disconnect'; result: Promise<void> };

  summary: HostSummary;
  constructor(summary: HostSummary, runtime?: Runtime) {
    this.summary = summary;
    this.workspace = runtime ? { state: 'ready', runtime } : { state: 'idle' };
  }

  get runtime() {
    return this.workspace.state === 'ready' ? this.workspace.runtime : undefined;
  }
  get id() {
    return this.summary.id;
  }
  get kind() {
    return this.summary.kind;
  }
  get label() {
    return this.summary.label;
  }
  get status() {
    if (this.mutation?.kind === 'reconnect') {
      return 'connecting';
    }
    if (this.summary.status !== 'connected') {
      return this.summary.status;
    }
    if (this.workspace.state === 'failed') {
      return 'disconnected';
    }
    return this.runtime ? 'connected' : 'connecting';
  }
  get disconnectReason() {
    return this.workspace.state === 'failed' && this.summary.status === 'connected'
      ? this.workspace.message
      : this.summary.disconnectReason;
  }

  async dispose() {
    this.lifetime.abort();
    this.stopObserving?.();
    await this.runtime?.dispose();
  }
}

export function toHostView(host: ManagedHost): DesktopHostView {
  return {
    ...host.summary,
    status: host.status,
    ready: Boolean(host.runtime),
    busy: Boolean(host.mutation),
    disconnectReason: host.disconnectReason,

    runningCount: host.runningCount,
    unreadCount: host.unreadCount,
  };
}

export function createRemoteHosts({
  hosts,
  mount,
  resync,
  changed,
  removed,
  reset,
}: {
  hosts: Map<string, ManagedHost>;
  mount: (summary: DesktopConnectionSummary, signal: AbortSignal) => Promise<Runtime>;
  resync?: (host: ManagedHost) => Promise<void>;
  changed: () => void;
  removed: (id: string) => void;
  reset: (id: string) => void;
}) {
  let revision = 0;
  const lifetime = new AbortController();

  function remember(summary: DesktopConnectionSummary) {
    const host = hosts.get(summary.id) ?? new ManagedHost(summary);
    if (host.summary.status !== summary.status && summary.status !== 'connected') {
      reset(summary.id);
      host.runningCount = 0;
      host.unreadCount = 0;
    }
    host.summary = summary;
    hosts.set(summary.id, host);
    return host;
  }

  async function remove(host: ManagedHost) {
    hosts.delete(host.id);
    reset(host.id);
    removed(host.id);
    changed();
    await host.dispose();
  }

  // One workspace per Host connection. A failed load is retried only by explicit user intent.
  function ensureWorkspace(host: ManagedHost, summary: DesktopConnectionSummary) {
    if (host.workspace.state === 'loading') {
      return host.workspace.result;
    }
    if (host.runtime) {
      return Promise.resolve();
    }
    const result = mount(summary, host.lifetime.signal)
      .then(async (runtime) => {
        if (host.lifetime.signal.aborted) {
          await runtime.dispose();
          return;
        }
        host.workspace = { state: 'ready', runtime };
      })
      .catch(() => {
        host.workspace = {
          state: 'failed',
          message: `Could not load workspace on "${host.label}".`,
        };
      })
      .finally(() => {
        if (!host.lifetime.signal.aborted) {
          changed();
        }
      });
    host.workspace = { state: 'loading', result };
    changed();
    return result;
  }

  async function refresh() {
    const readRevision = revision;
    try {
      const response = await fetch(DESKTOP_CONNECTIONS_PATH, { signal: lifetime.signal });
      if (!response.ok) {
        return;
      }
      const { connections } = desktopConnectionsListSchema.parse(await response.json());
      // Mutations committed while this list was in flight supersede it.
      if (lifetime.signal.aborted || revision !== readRevision) {
        return;
      }
      const present = new Set(connections.map((remote) => remote.id));
      for (const host of hosts.values()) {
        if (host.kind !== 'local' && !host.mutation && !present.has(host.id)) {
          void remove(host);
        }
      }
      for (const summary of connections) {
        if (hosts.get(summary.id)?.mutation) {
          continue;
        }
        const host = remember(summary);
        if (summary.status === 'connected' && host.workspace.state === 'idle') {
          void ensureWorkspace(host, summary);
        }
      }
      changed();
    } catch {
      // Preserve the last confirmed list on transport failures.
    }
  }

  // Both views issue commands against the same host, even across remounts.
  function mutate(host: ManagedHost, kind: 'disconnect' | 'reconnect', run: () => Promise<void>) {
    if (host.mutation) {
      return host.mutation.kind === kind
        ? host.mutation.result
        : Promise.reject(new Error('Another connection change is in progress.'));
    }
    const result = Promise.resolve()
      .then(run)
      .finally(() => {
        revision++;
        host.mutation = undefined;
        if (!host.lifetime.signal.aborted) {
          changed();
        }
      });
    host.mutation = { kind, result };
    changed();
    return result;
  }

  async function disconnect(id: string) {
    const host = hosts.get(id);
    if (!host || host.kind === 'local') {
      return;
    }
    await mutate(host, 'disconnect', async () => {
      await deleteConnection(id);
      await remove(host);
    });
  }

  async function open(summary: DesktopConnectionSummary, signal: AbortSignal) {
    lifetime.signal.throwIfAborted();
    signal.throwIfAborted();
    revision++;
    const wasMounted = Boolean(hosts.get(summary.id)?.runtime);
    const host = remember(summary);
    await ensureWorkspace(host, summary);
    signal.throwIfAborted();
    host.lifetime.signal.throwIfAborted();
    if (wasMounted && host.runtime) {
      await resync?.(host);
      signal.throwIfAborted();
      host.lifetime.signal.throwIfAborted();
    }
  }

  async function reconnect(id: string) {
    const host = hosts.get(id);
    if (!host || host.summary.kind === 'local' || host.mutation?.kind === 'disconnect') {
      return;
    }
    const current = host.summary;
    await mutate(host, 'reconnect', async () => {
      // Only the Host knows if an SSH tunnel is still live. URL retries reuse the session.
      const wasMounted = Boolean(host.runtime);
      let summary = current;
      if (current.kind === 'ssh') {
        try {
          const response = await fetch(`${DESKTOP_CONNECTIONS_PATH}/${id}/reconnect`, {
            method: 'POST',
            signal: host.lifetime.signal,
          });
          summary = await parseConnectionResponse(response);
        } catch (error) {
          if (!host.lifetime.signal.aborted) {
            remember({
              ...current,
              status: 'disconnected',
              disconnectReason:
                error instanceof Error ? error.message : `Could not reconnect to ${host.label}.`,
            });
          }
          return;
        }
        if (host.lifetime.signal.aborted) {
          return;
        }
        remember(summary);
      }
      await ensureWorkspace(host, summary);

      const isHostActive = () => !host.lifetime.signal.aborted;

      if (wasMounted && host.runtime && isHostActive()) {
        try {
          await resync?.(host);
        } catch (error) {
          if (isHostActive()) {
            remember({
              ...summary,
              status: 'disconnected',
              disconnectReason:
                error instanceof Error
                  ? error.message
                  : `Could not refresh workspace on "${host.label}".`,
            });
          }
        }
      }
    });
  }

  async function dispose() {
    lifetime.abort();
    await Promise.allSettled(
      [...hosts.values()].filter((host) => host.kind !== 'local').map((host) => host.dispose()),
    );
  }

  return { open, reconnect, disconnect, refresh, dispose };
}
