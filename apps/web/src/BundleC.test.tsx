import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  DESKTOP_PREFERENCES_PATH,
  type DesktopNotificationMode,
  type DesktopNotificationRequest,
  desktopPreferencePatchSchema,
} from '@workspace/protocol/host';
import { createRuntime } from '@workspace/runtime';
import { readPreference, writePreference } from '@workspace/ui/lib/browser-storage';
import { expect, test, vi } from 'vitest';
import { ConnectionError, Connections } from './desktop/Connections.tsx';
import { type DesktopHostView, HostSwitcher } from './desktop/HostSwitcher.tsx';
import { ManagedHost, createRemoteHosts, toHostView } from './desktop/desktop-hosts.ts';
import {
  DesktopNotificationsSettingsField,
  createDesktopNotifier,
  createNotificationSettings,
} from './desktop/desktop-notifications.tsx';
import { hydrateDesktopPreferences } from './desktop/desktop-preferences.ts';

vi.mock('@workspace/client/workbench', () => ({
  useLayout: () => ({
    closeDrawer: vi.fn(),
    openSettings: vi.fn(),
  }),
}));

const host = { id: 'remote-1', kind: 'ssh' as const, label: 'devbox' };
const idle = { running: false, lastActivityAt: '2026-12-20T00:00:00.000Z' };

function notifications(mode: DesktopNotificationMode, focused = false) {
  const sent: DesktopNotificationRequest[] = [];
  let time = 10000;
  const notifier = createDesktopNotifier({
    send: (payload) => {
      sent.push(payload);
    },
    isFocused: () => focused,
    getMode: () => mode,
    now: () => time,
  });

  const observe = (
    item: { running?: boolean; unreadCompletion?: string; lastFailure?: string },
    elapsed = 3000,
  ) => {
    time += elapsed;
    void notifier.observe(host, { session: { ...idle, ...item } }, () => 'Fix login bug');
  };

  observe({ unreadCompletion: 'historical' });
  return { sent, observe };
}

test('only new completions and failures notify, once per turn and outside the host cooldown', () => {
  const { sent, observe } = notifications('unfocused');
  observe({ running: true });
  observe({});
  expect(sent).toEqual([]);
  observe({ unreadCompletion: 'new' });
  observe({ lastFailure: 'too-soon' }, 500);
  observe({ unreadCompletion: 'new' });
  observe({ lastFailure: 'failed' });
  expect(sent).toEqual(
    ['Response ready', 'Response failed'].map((body) => ({
      title: 'Fix login bug · devbox',
      body,
      hostId: host.id,
      sessionId: 'session',
    })),
  );
  // Manual "Mark as unread" never fires a desktop completion notification.
  observe({ unreadCompletion: 'manual' });
  expect(sent).toHaveLength(2);
});

test.each([
  ['always', true, 1],
  ['unfocused', true, 0],
  ['off', false, 0],
] as const)('mode %s respects window focus (%s)', (mode, focused, count) => {
  const { sent, observe } = notifications(mode, focused);
  observe({ unreadCompletion: 'new' });
  expect(sent).toHaveLength(count);
});

test('DesktopNotificationsSettingsField persists 3-option mode selection', async () => {
  const user = userEvent.setup();
  vi.stubGlobal('fetch', (_input: unknown, init?: RequestInit) =>
    Promise.resolve(
      new Response(typeof init?.body === 'string' ? init.body : JSON.stringify('unfocused')),
    ),
  );
  const settings = createNotificationSettings();
  render(<DesktopNotificationsSettingsField settings={settings} />);

  const select = screen.getByRole('combobox', { name: 'Desktop notifications' });
  await waitFor(() => expect(select).toHaveTextContent('Only when unfocused'));

  await user.click(select);
  await user.click(await screen.findByRole('option', { name: 'Always' }));
  expect(settings.getMode()).toBe('always');

  await user.click(select);
  await user.click(await screen.findByRole('option', { name: 'Off' }));
  expect(settings.getMode()).toBe('off');
});

test('an unknown notification mode never shows Off and can be repaired from the field', async () => {
  const user = userEvent.setup();
  let read!: (value: Response) => void;
  const reading = new Promise<Response>((resolve) => {
    read = resolve;
  });
  vi.stubGlobal(
    'fetch',
    vi.fn().mockReturnValueOnce(reading).mockResolvedValueOnce(Response.json('off')),
  );
  const settings = createNotificationSettings();
  render(<DesktopNotificationsSettingsField settings={settings} />);
  const select = screen.getByRole('combobox', { name: 'Desktop notifications' });
  expect(select).toHaveTextContent('Loading');
  read(Response.json(null));
  expect(await screen.findByRole('alert')).toHaveTextContent(/notification settings/i);
  expect(select).not.toHaveTextContent('Off');
  await user.click(select);
  await user.click(await screen.findByRole('option', { name: 'Off' }));
  await waitFor(() => expect(select).toHaveTextContent('Off'));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test('a connecting host is disabled and a failed inactive retry stays visible after the menu closes', async () => {
  const user = userEvent.setup();
  const onReconnect = vi.fn(() => Promise.resolve());
  const hosts: DesktopHostView[] = [
    {
      id: 'local',
      kind: 'local',
      label: 'This computer',
      address: 'local',
      status: 'connected',
      ready: true,
      runningCount: 0,
      unreadCount: 0,
    },
    {
      id: 'ssh-connecting',
      kind: 'ssh',
      label: 'buildbox',
      address: 'ssh://buildbox:8917',
      remotePort: 8917,
      status: 'connecting',
      ready: false,
      runningCount: 0,
      unreadCount: 0,
    },
    {
      id: 'ssh-offline',
      kind: 'ssh',
      label: 'labbox',
      address: 'ssh://labbox:8917',
      remotePort: 8917,
      status: 'disconnected',
      ready: false,
      disconnectReason: 'Could not reach "labbox".',
      runningCount: 0,
      unreadCount: 0,
    },
  ];

  render(
    <HostSwitcher activeId="local" hosts={hosts} onSelect={vi.fn()} onReconnect={onReconnect} />,
  );

  await user.click(screen.getByRole('button', { name: 'Active host: This computer' }));
  const connectingItem = await screen.findByRole('menuitem', { name: /buildbox/i });
  expect(connectingItem).toHaveAttribute('aria-disabled', 'true');
  expect(connectingItem).toHaveTextContent('Connecting…');

  const offlineItem = screen.getByRole('menuitem', { name: /labbox/i });
  expect(offlineItem).toHaveTextContent('Reconnect');
  await user.click(offlineItem);
  await waitFor(() => expect(onReconnect).toHaveBeenCalledWith('ssh-offline'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not reach "labbox".');
});

test.for(['settings', 'sidebar'])(
  '%s shows one copy of the active host failure after reconnect',
  async (view, { onTestFinished }) => {
    const user = userEvent.setup();
    const local: DesktopHostView = {
      id: 'local',
      label: 'Local',
      kind: 'local',
      address: 'local',
      status: 'connected',
      runningCount: 0,
      unreadCount: 0,
    };
    const reason = 'SSH connection timed out.';
    const address = 'ssh://devbox:8917';
    const active = new ManagedHost(
      {
        ...host,
        identity: address,
        address,
        status: 'disconnected',
        disconnectReason: 'Connection lost',
      },
      await createRuntime([]),
    );
    const hosts = new Map([[active.id, active]]);
    vi.stubGlobal('fetch', () =>
      Promise.resolve(Response.json({ error: reason }, { status: 504 })),
    );
    const actions = createRemoteHosts({
      hosts,
      mount: vi.fn(),
      removed: vi.fn(),
      reset: vi.fn(),
      changed: () => rerender(panel()),
    });
    onTestFinished(() => actions.dispose());

    function panel() {
      const rows = [local, toHostView(active)];
      return view === 'settings' ? (
        <Connections
          activeId={active.id}
          hosts={rows}
          remoteAddress="http://localhost"
          connect={vi.fn()}
          selectLocal={vi.fn()}
          reconnectHost={actions.reconnect}
        />
      ) : (
        <HostSwitcher
          activeId={active.id}
          hosts={rows}
          onSelect={vi.fn()}
          onReconnect={actions.reconnect}
        />
      );
    }

    const { rerender } = render(panel());
    await user.click(screen.getByRole('button', { name: 'Reconnect' }));
    expect(await screen.findAllByText(reason)).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent(reason);
  },
);

test('adding a saved SSH target keeps one diagnostic with details and clears it on retry', async () => {
  const user = userEvent.setup();
  vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ sshAvailable: true, hosts: [] })));
  const reason = 'SSH unavailable';
  const offline: DesktopHostView = {
    ...host,
    address: 'ssh://devbox:8917',
    remotePort: 8917,
    status: 'disconnected',
    disconnectReason: reason,
    runningCount: 0,
    unreadCount: 0,
  };
  const connectSsh = vi.fn(() =>
    Promise.reject(new ConnectionError(reason, false, 'Connection refused')),
  );
  const onRetry = vi.fn(() => Promise.resolve());

  const panel = (row: DesktopHostView) => (
    <Connections
      hosts={[row]}
      connect={vi.fn()}
      selectLocal={vi.fn()}
      connectSsh={connectSsh}
      reconnectHost={onRetry}
    />
  );

  const { rerender } = render(panel(offline));
  await user.type(screen.getByLabelText('SSH host'), host.label);
  await user.click(screen.getByRole('button', { name: 'Connect' }));
  await user.click(await screen.findByRole('button', { name: 'Show details' }));
  expect(screen.getByText('Connection refused')).toBeInTheDocument();
  expect(screen.getAllByText(reason)).toHaveLength(1);
  await user.click(screen.getByRole('button', { name: 'Reconnect' }));
  expect(onRetry).toHaveBeenCalledWith(host.id);
  rerender(panel({ ...offline, status: 'connected', disconnectReason: undefined }));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test('hydrateDesktopPreferences loads saved desktop values and coalesces sequential PATCH writes', async () => {
  const patches: { entries: { key: string; value: string }[] }[] = [];
  let releaseFirstPatch!: () => void;
  const firstPatchGate = new Promise<void>((resolve) => {
    releaseFirstPatch = resolve;
  });

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === DESKTOP_PREFERENCES_PATH && (!init?.method || init.method === 'GET')) {
        return Response.json({
          'theme': 'dark',
          'beluga:busy-send-behavior': 'stop-and-send',
          'invalid-ignored': 'nope',
        });
      }
      if (url === DESKTOP_PREFERENCES_PATH && init?.method === 'PATCH') {
        const raw = typeof init.body === 'string' ? init.body : '';
        const body = desktopPreferencePatchSchema.parse(JSON.parse(raw));
        patches.push(body);
        if (patches.length === 1) {
          await firstPatchGate;
        }
        return Response.json(body);
      }
      return new Response(null, { status: 404 });
    }),
  );

  const dispose = await hydrateDesktopPreferences();
  try {
    expect(readPreference('theme')).toBe('dark');
    expect(readPreference('beluga:busy-send-behavior')).toBe('stop-and-send');
    expect(readPreference('invalid-ignored')).toBeNull();

    // Rapid updates to the same key coalesce while the first PATCH is in flight.
    writePreference('theme', 'light');
    writePreference('theme', 'system');
    writePreference('theme', 'dark');
    expect(readPreference('theme')).toBe('dark');

    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ entries: [{ key: 'theme', value: 'light' }] });

    releaseFirstPatch();
    await waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[1]).toEqual({ entries: [{ key: 'theme', value: 'dark' }] });
  } finally {
    dispose();
  }
  expect(readPreference('theme')).toBeNull();
});

test('hydrateDesktopPreferences retains failed PATCH writes without retry loops and retries on later writes', async () => {
  const patches: { entries: { key: string; value: string }[] }[] = [];
  let failNextPatch = true;

  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === DESKTOP_PREFERENCES_PATH && (!init?.method || init.method === 'GET')) {
        return Promise.resolve(
          Response.json({
            'theme': 'light',
            'beluga:busy-send-behavior': 'stop-and-send',
          }),
        );
      }
      if (url === DESKTOP_PREFERENCES_PATH && init?.method === 'PATCH') {
        const raw = typeof init.body === 'string' ? init.body : '';
        const body = desktopPreferencePatchSchema.parse(JSON.parse(raw));
        patches.push(body);
        if (failNextPatch) {
          failNextPatch = false;
          return Promise.resolve(new Response('Temporary failure', { status: 500 }));
        }
        return Promise.resolve(Response.json(body));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    }),
  );

  const dispose = await hydrateDesktopPreferences();
  try {
    // First PATCH fails with HTTP 500: cache keeps the new value without spinning in a retry loop.
    writePreference('beluga:busy-send-behavior', 'queue');
    expect(readPreference('beluga:busy-send-behavior')).toBe('queue');
    await waitFor(() => expect(patches).toHaveLength(1));
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(patches).toHaveLength(1);

    // Writing a different preference flushes the retained failed write and the new one in a single batch.
    writePreference('theme', 'dark');
    await waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[1]).toEqual({
      entries: [
        { key: 'beluga:busy-send-behavior', value: 'queue' },
        { key: 'theme', value: 'dark' },
      ],
    });

    // A failed write can also be retried by re-selecting the same value directly.
    failNextPatch = true;
    writePreference('theme', 'system');
    await waitFor(() => expect(patches).toHaveLength(3));
    writePreference('theme', 'system');
    await waitFor(() => expect(patches).toHaveLength(4));
    expect(patches[3]).toEqual({ entries: [{ key: 'theme', value: 'system' }] });
  } finally {
    dispose();
  }
});

test('hydrateDesktopPreferences refreshes dynamic workspace LRU recency once without redundant PATCHes', async () => {
  const patches: { entries: { key: string; value: string }[] }[] = [];
  const hydrated: Record<string, string> = {};
  for (let i = 1; i <= 32; i += 1) {
    hydrated[`beluga:last-workspace:ssh://host-${i}:8917`] = `ws-${i}`;
  }

  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === DESKTOP_PREFERENCES_PATH && (!init?.method || init.method === 'GET')) {
        return Promise.resolve(Response.json(hydrated));
      }
      if (url === DESKTOP_PREFERENCES_PATH && init?.method === 'PATCH') {
        const raw = typeof init.body === 'string' ? init.body : '';
        const body = desktopPreferencePatchSchema.parse(JSON.parse(raw));
        patches.push(body);
        return Promise.resolve(Response.json(body));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    }),
  );

  const dispose = await hydrateDesktopPreferences();
  try {
    // Re-selecting the oldest dynamic remote workspace with its unchanged value emits one LRU touch PATCH.
    writePreference('beluga:last-workspace:ssh://host-1:8917', 'ws-1');
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({
      entries: [{ key: 'beluga:last-workspace:ssh://host-1:8917', value: 'ws-1' }],
    });

    // Re-selecting the same key while it is already the most recent dynamic key emits zero extra PATCHes.
    writePreference('beluga:last-workspace:ssh://host-1:8917', 'ws-1');
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(patches).toHaveLength(1);
  } finally {
    dispose();
  }
});

test('hydrateDesktopPreferences coalesces identical writes while a PATCH is still in flight', async () => {
  const patches: { entries: { key: string; value: string }[] }[] = [];
  let releaseFirstPatch!: () => void;
  const firstPatchGate = new Promise<void>((resolve) => {
    releaseFirstPatch = resolve;
  });

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === DESKTOP_PREFERENCES_PATH && (!init?.method || init.method === 'GET')) {
        return Response.json({});
      }
      if (url === DESKTOP_PREFERENCES_PATH && init?.method === 'PATCH') {
        const raw = typeof init.body === 'string' ? init.body : '';
        const body = desktopPreferencePatchSchema.parse(JSON.parse(raw));
        patches.push(body);
        if (patches.length === 1) {
          await firstPatchGate;
        }
        return Response.json(body);
      }
      return new Response(null, { status: 404 });
    }),
  );

  const dispose = await hydrateDesktopPreferences();
  try {
    writePreference('beluga:last-workspace:ssh://host-1:8917', 'ws-1');
    await waitFor(() => expect(patches).toHaveLength(1));

    // A second identical write while the first PATCH is still pending is coalesced.
    writePreference('beluga:last-workspace:ssh://host-1:8917', 'ws-1');
    releaseFirstPatch();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(patches).toHaveLength(1);
  } finally {
    dispose();
  }
});

test('hydrateDesktopPreferences preserves dynamic workspace LRU order when an earlier save fails while a newer save succeeds', async () => {
  const serverStore = new Map<string, string>();
  let releaseFirstPatch!: () => void;
  const firstPatchGate = new Promise<void>((resolve) => {
    releaseFirstPatch = resolve;
  });
  let patchCount = 0;

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === DESKTOP_PREFERENCES_PATH && (!init?.method || init.method === 'GET')) {
        return Response.json(Object.fromEntries(serverStore));
      }
      if (url === DESKTOP_PREFERENCES_PATH && init?.method === 'PATCH') {
        const raw = typeof init.body === 'string' ? init.body : '';
        const body = desktopPreferencePatchSchema.parse(JSON.parse(raw));
        patchCount += 1;
        if (patchCount === 1) {
          await firstPatchGate;
          return new Response('Temporary failure', { status: 500 });
        }
        for (const { key, value } of body.entries) {
          serverStore.delete(key);
          serverStore.set(key, value);
        }
        const dynamicKeys = [...serverStore.keys()].filter((key) =>
          key.startsWith('beluga:last-workspace:'),
        );
        while (dynamicKeys.length > 32) {
          const oldest = dynamicKeys.shift();
          if (oldest) {
            serverStore.delete(oldest);
          }
        }
        return Response.json(body);
      }
      return new Response(null, { status: 404 });
    }),
  );

  const dispose = await hydrateDesktopPreferences();
  try {
    // remote-1 PATCH starts and is delayed; remote-2 is queued while remote-1 is in flight.
    writePreference('beluga:last-workspace:ssh://host-1:8917', 'ws-1');
    await waitFor(() => expect(patchCount).toBe(1));
    writePreference('beluga:last-workspace:ssh://host-2:8917', 'ws-2');

    // remote-1 fails (500), then remote-2 succeeds (200) on the server.
    releaseFirstPatch();
    await waitFor(() =>
      expect(serverStore.get('beluga:last-workspace:ssh://host-2:8917')).toBe('ws-2'),
    );

    // Selecting remotes 3..33 retries remote-1 before remote-2 so remote-1 is evicted and remote-2 survives.
    for (let i = 3; i <= 33; i += 1) {
      writePreference(`beluga:last-workspace:ssh://host-${i}:8917`, `ws-${i}`);
    }
    await waitFor(() =>
      expect(serverStore.get('beluga:last-workspace:ssh://host-33:8917')).toBe('ws-33'),
    );

    expect(serverStore.get('beluga:last-workspace:ssh://host-1:8917')).toBeUndefined();
    expect(serverStore.get('beluga:last-workspace:ssh://host-2:8917')).toBe('ws-2');
    expect(serverStore.size).toBe(32);
  } finally {
    dispose();
  }
});
