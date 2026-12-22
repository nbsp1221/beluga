import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import { ConnectionError, Connections } from './desktop/Connections.tsx';
import { type DesktopHostView, HostSwitcher } from './desktop/HostSwitcher.tsx';

afterEach(() => {
  vi.unstubAllGlobals();
});

test('returns to this computer while a remote connection attempt is pending', async () => {
  const user = userEvent.setup();
  let signal: AbortSignal | undefined;
  const connect = vi.fn((_address: string, _code: string, requestSignal: AbortSignal) => {
    signal = requestSignal;
    return new Promise<void>((resolve) => {
      requestSignal.addEventListener('abort', () => resolve(), { once: true });
    });
  });
  const selectLocal = vi.fn(() => Promise.resolve());
  render(
    <Connections
      activeId="remote-1"
      hosts={[
        {
          id: 'local',
          kind: 'local',
          label: 'This computer',
          address: 'local',
          status: 'connected',
          runningCount: 0,
          unreadCount: 0,
        },
        {
          id: 'remote-1',
          kind: 'url',
          label: 'https://previous.example',
          address: 'https://previous.example',
          status: 'connected',
          runningCount: 0,
          unreadCount: 0,
        },
      ]}
      remoteAddress="https://previous.example"
      connect={connect}
      selectLocal={selectLocal}
    />,
  );

  const connectButton = screen.getByRole('button', { name: 'Connect' });
  await user.click(connectButton);
  await waitFor(() => expect(connect).toHaveBeenCalledOnce());
  expect(connectButton).toBeDisabled();

  const openLocal = screen.getByRole('button', { name: 'Open' });
  expect(openLocal).toBeEnabled();
  await user.click(openLocal);

  expect(selectLocal).toHaveBeenCalledOnce();
  expect(signal?.aborted).toBe(true);
});

test('discovers SSH hosts, handles install consent, and reveals collapsible error details', async () => {
  const user = userEvent.setup();
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string) => {
      if (input.endsWith('/ssh-hosts')) {
        return Promise.resolve(
          Response.json({
            sshAvailable: true,
            hosts: [{ alias: 'devbox-main', hostname: '192.0.2.10', user: 'alice' }],
          }),
        );
      }
      return Promise.resolve(Response.json({ address: '', connections: [] }));
    }),
  );

  const connectSsh = vi.fn(({ installScope }: { installScope: string }) => {
    if (installScope === 'none') {
      return Promise.resolve({
        status: 'consent' as const,
        consent: {
          target: 'cli' as const,
          host: 'devbox-main',
          remotePort: 8917,
          nodeVersion: '24.2.0',
          installDir: '/home/alice/.local/share/beluga/cli',
          packageSpec: '@retn0/beluga@preview',
          message: 'Install @retn0/beluga@preview on devbox-main?',
        },
      });
    }
    return Promise.reject(new ConnectionError('Install failed.', false, 'npm ERR! EACCES'));
  });

  render(
    <Connections
      activeId="local"
      hosts={[
        {
          id: 'local',
          kind: 'local',
          label: 'This computer',
          address: 'local',
          status: 'connected',
          runningCount: 0,
          unreadCount: 0,
        },
      ]}
      connect={vi.fn(() => Promise.resolve())}
      connectSsh={connectSsh}
      selectLocal={vi.fn(() => Promise.resolve())}
    />,
  );

  await waitFor(() => expect(screen.getByText('devbox-main')).toBeInTheDocument());
  const rowConnect = screen.getAllByRole('button', { name: 'Connect' })[0];
  await user.click(rowConnect);

  await waitFor(() =>
    expect(screen.getByText('Install @retn0/beluga@preview on devbox-main?')).toBeInTheDocument(),
  );
  await user.click(screen.getByRole('button', { name: /Install & connect/i }));

  await waitFor(() => expect(screen.getByText('Install failed.')).toBeInTheDocument());
  expect(screen.queryByPlaceholderText('Enter access code')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: /Show details/i }));
  expect(screen.getByText('npm ERR! EACCES')).toBeInTheDocument();
});

test('allows direct SSH connections with an overridden remote port inside Advanced', async () => {
  const user = userEvent.setup();
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(Response.json({ sshAvailable: true, hosts: [] }))),
  );
  const connectSsh = vi.fn(() => Promise.resolve({ status: 'connected' as const }));

  render(
    <Connections
      activeId="local"
      hosts={[]}
      connect={vi.fn(() => Promise.resolve())}
      connectSsh={connectSsh}
      selectLocal={vi.fn(() => Promise.resolve())}
    />,
  );

  await user.click(screen.getByRole('button', { name: /Advanced · Remote Beluga port 8917/i }));
  const portInput = screen.getByLabelText('Remote Beluga port');
  await user.clear(portInput);
  await user.type(portInput, '18997');

  await user.type(screen.getByLabelText('SSH host'), 'ops@devbox');
  await user.click(screen.getByRole('button', { name: 'Connect' }));

  await waitFor(() =>
    expect(connectSsh).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'ops@devbox',
        remotePort: 18997,
        installScope: 'none',
      }),
    ),
  );
});

test('HostSwitcher stays hidden for local-only mode and supports switching plus inline reconnect for multi-host', async () => {
  const user = userEvent.setup();
  const localOnly: DesktopHostView[] = [
    {
      id: 'local',
      kind: 'local',
      label: 'This computer',
      address: 'local',
      status: 'connected',
      runningCount: 0,
      unreadCount: 0,
    },
  ];
  const { rerender } = render(
    <HostSwitcher
      activeId="local"
      hosts={localOnly}
      onSelect={vi.fn()}
      onReconnect={vi.fn(() => Promise.resolve())}
    />,
  );
  expect(screen.queryByRole('button', { name: /Active host/i })).not.toBeInTheDocument();

  const onSelect = vi.fn();
  const onReconnect = vi.fn(() => Promise.resolve());
  const multiHosts: DesktopHostView[] = [
    ...localOnly,
    {
      id: 'remote-1',
      kind: 'ssh',
      label: 'devbox-main',
      address: 'ssh://devbox-main:8917',
      remotePort: 8917,
      status: 'disconnected',
      disconnectReason: 'SSH tunnel closed.',
      runningCount: 0,
      unreadCount: 0,
    },
  ];

  rerender(
    <HostSwitcher
      activeId="remote-1"
      hosts={multiHosts}
      onSelect={onSelect}
      onReconnect={onReconnect}
    />,
  );

  expect(screen.getByRole('button', { name: 'Active host: devbox-main' })).toBeInTheDocument();
  expect(screen.getByText('SSH tunnel closed.')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Reconnect' }));
  await waitFor(() => expect(onReconnect).toHaveBeenCalledWith('remote-1'));

  await user.click(screen.getByRole('button', { name: 'Active host: devbox-main' }));
  const localItem = await screen.findByRole('menuitem', { name: /This computer/i });
  await user.click(localItem);
  expect(onSelect).toHaveBeenCalledWith('local');
});
