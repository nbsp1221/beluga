import type {
  McpServerCreateInput,
  McpServerSummary,
  McpServerUpdateInput,
  McpServersResponse,
} from '@workspace/protocol/host';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mcpClient } from '@workspace/client/mcp';
import { workbenchClient } from '@workspace/client/workbench';
import { createRuntime } from '@workspace/runtime';
import { afterEach, expect, test, vi } from 'vitest';

interface FakeMcpClient {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => { servers: readonly McpServerSummary[] | undefined };
  refresh: ReturnType<typeof vi.fn<() => Promise<void>>>;
  createServer: ReturnType<
    typeof vi.fn<(input: McpServerCreateInput) => Promise<McpServersResponse>>
  >;
  updateServer: ReturnType<
    typeof vi.fn<(name: string, input: McpServerUpdateInput) => Promise<McpServersResponse>>
  >;
  toggleServer: ReturnType<
    typeof vi.fn<(name: string, enabled: boolean) => Promise<McpServersResponse>>
  >;
  reconnectServer: ReturnType<typeof vi.fn<(name: string) => Promise<McpServersResponse>>>;
  deleteServer: ReturnType<typeof vi.fn<(name: string) => Promise<McpServersResponse>>>;
  setServers: (servers: readonly McpServerSummary[]) => void;
}

function createFakeMcpClient(initial: readonly McpServerSummary[]): FakeMcpClient {
  let snapshot: { servers: readonly McpServerSummary[] | undefined } = { servers: initial };
  const listeners = new Set<() => void>();

  const setServers = (servers: readonly McpServerSummary[]) => {
    snapshot = { servers };
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    refresh: vi.fn(() => Promise.resolve()),
    createServer: vi.fn(() => Promise.resolve({ servers: [...(snapshot.servers ?? [])] })),
    updateServer: vi.fn(() => Promise.resolve({ servers: [...(snapshot.servers ?? [])] })),
    toggleServer: vi.fn(() => Promise.resolve({ servers: [...(snapshot.servers ?? [])] })),
    reconnectServer: vi.fn(() => Promise.resolve({ servers: [...(snapshot.servers ?? [])] })),
    deleteServer: vi.fn(() => Promise.resolve({ servers: [] })),
    setServers,
  };
}

async function renderMcpSettings(client: FakeMcpClient) {
  const runtime = await createRuntime([
    workbenchClient,
    {
      id: 'test-mcp-deps',
      requires: [],
      provides: ['mcpServers'],
      setup(context) {
        context.provide('mcpServers', client);
      },
    },
    mcpClient,
  ]);
  const section = runtime
    .get('destinations')
    .getSettings()
    .find((entry) => entry.id === 'mcp');
  const Section = section?.component;
  if (!Section) {
    throw new Error('MCP settings section was not registered.');
  }
  const utils = render(<Section />);
  return { runtime, ...utils };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test('preserves saved credentials when a key edit is undone and requires a value when renamed', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const initialServer: McpServerSummary = {
    name: 'local',
    transport: 'stdio',
    enabled: true,
    command: 'node',
    args: ['server.mjs'],
    envKeys: ['API_KEY'],
    status: 'connected',
    tools: [],
  };
  const client = createFakeMcpClient([initialServer]);
  const { runtime } = await renderMcpSettings(client);
  onTestFinished(() => runtime.dispose());

  await user.click(screen.getByRole('button', { name: 'Edit' }));

  const keyInput = screen.getByRole('textbox', { name: 'Variable name' });
  await user.clear(keyInput);
  await user.type(keyInput, 'API_KEY_RENAMED');
  await user.click(screen.getByRole('button', { name: 'Save changes' }));

  expect(
    screen.getByText('Enter a value for renamed environment variable API_KEY_RENAMED.'),
  ).toBeInTheDocument();
  expect(client.updateServer).not.toHaveBeenCalled();

  // Undo the key rename back to API_KEY and save with a blank value -> keeps saved secret.
  await user.clear(keyInput);
  await user.type(keyInput, 'API_KEY');
  await user.click(screen.getByRole('button', { name: 'Save changes' }));

  await waitFor(() => {
    expect(client.updateServer).toHaveBeenCalledTimes(1);
  });
  expect(client.updateServer).toHaveBeenCalledWith('local', {
    transport: 'stdio',
    command: 'node',
    args: ['server.mjs'],
    keepEnvKeys: ['API_KEY'],
  });
});

test('round-trips stdio arguments verbatim including empty and multiline values', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const originalArgs = ['--flag', '', 'line1\nline2'];
  const initialServer: McpServerSummary = {
    name: 'args_server',
    transport: 'stdio',
    enabled: true,
    command: 'node',
    args: originalArgs,
    envKeys: [],
    status: 'connected',
    tools: [],
  };
  const client = createFakeMcpClient([initialServer]);
  const { runtime } = await renderMcpSettings(client);
  onTestFinished(() => runtime.dispose());

  await user.click(screen.getByRole('button', { name: 'Edit' }));
  await user.click(screen.getByRole('button', { name: 'Save changes' }));

  await waitFor(() => {
    expect(client.updateServer).toHaveBeenCalledTimes(1);
  });
  expect(client.updateServer).toHaveBeenCalledWith('args_server', {
    transport: 'stdio',
    command: 'node',
    args: originalArgs,
    keepEnvKeys: [],
  });
});

test('preserves pasted multiline stdio arguments and retains focus when clearing them', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const initialServer: McpServerSummary = {
    name: 'script_srv',
    transport: 'stdio',
    enabled: true,
    command: 'node',
    args: ['first\nsecond'],
    envKeys: [],
    status: 'connected',
    tools: [],
  };
  const client = createFakeMcpClient([initialServer]);
  const { runtime } = await renderMcpSettings(client);
  onTestFinished(() => runtime.dispose());

  await user.click(screen.getByRole('button', { name: 'Edit' }));

  const firstArg = screen.getByRole('textbox', { name: 'Argument 1' });
  await user.click(firstArg);
  await user.clear(firstArg);
  expect(document.activeElement).toBe(firstArg);

  await user.click(screen.getByRole('button', { name: 'Add argument' }));
  const secondArg = screen.getByRole('textbox', { name: 'Argument 2' });
  await user.click(secondArg);
  await user.paste('lineA\nlineB');
  await user.click(screen.getByRole('button', { name: 'Save changes' }));

  await waitFor(() => {
    expect(client.updateServer).toHaveBeenCalledTimes(1);
  });
  expect(client.updateServer).toHaveBeenCalledWith('script_srv', {
    transport: 'stdio',
    command: 'node',
    args: ['', 'lineA\nlineB'],
    keepEnvKeys: [],
  });
});

test('reports reconnect failures accurately without announcing success', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const server: McpServerSummary = {
    name: 'local',
    transport: 'stdio',
    enabled: true,
    command: 'node',
    args: ['offline.mjs'],
    envKeys: [],
    status: 'error',
    lastError: 'Server offline.',
    tools: [],
  };
  const client = createFakeMcpClient([server]);
  client.reconnectServer.mockImplementation(() => {
    client.setServers([server]);
    return Promise.resolve({ servers: [server] });
  });

  const { runtime } = await renderMcpSettings(client);
  onTestFinished(() => runtime.dispose());

  await user.click(screen.getByRole('button', { name: 'Reconnect local' }));

  await waitFor(() => {
    expect(screen.getByRole('status')).toHaveTextContent('Could not reconnect MCP server local.');
  });
  expect(screen.getByText('Server offline.')).toBeInTheDocument();
  expect(screen.queryByText('Reconnected MCP server local.')).not.toBeInTheDocument();
});

test('refreshes pending connecting servers and stops polling once settled', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers();
  const connectingServer: McpServerSummary = {
    name: 'booting',
    transport: 'stdio',
    enabled: true,
    command: 'node',
    args: ['boot.mjs'],
    envKeys: [],
    status: 'connecting',
    tools: [],
  };
  const connectedServer: McpServerSummary = {
    ...connectingServer,
    status: 'connected',
  };

  const client = createFakeMcpClient([connectingServer]);
  let pollCount = 0;
  client.refresh.mockImplementation(() => {
    pollCount += 1;
    if (pollCount >= 2) {
      client.setServers([connectedServer]);
    }
    return Promise.resolve();
  });

  const { runtime } = await renderMcpSettings(client);
  onTestFinished(() => runtime.dispose());

  // Initial mount refresh happened once.
  await act(async () => {
    await Promise.resolve();
  });
  expect(client.refresh).toHaveBeenCalledTimes(1);

  // Advance 1s: second refresh transitions server to connected.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(client.refresh).toHaveBeenCalledTimes(2);
  expect(screen.getByText('Connected · 0 tools')).toBeInTheDocument();

  // Advancing further must not poll again once no server is connecting.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000);
  });
  expect(client.refresh).toHaveBeenCalledTimes(2);
});
