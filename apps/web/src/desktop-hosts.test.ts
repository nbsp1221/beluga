import type { DesktopConnectionSummary } from '@workspace/protocol/host';
import { type Runtime, createRuntime } from '@workspace/runtime';
import { type TestContext, expect, test, vi } from 'vitest';
import { type ManagedHost, createRemoteHosts } from './desktop-hosts.ts';
import { createDesktopProduct } from './desktop-product.tsx';
import { runBootstrapStream, subscribeDesktopEvents } from './desktop-remote-transport.ts';

const ssh: DesktopConnectionSummary = {
  id: 'remote',
  identity: 'ssh://demo:8917',
  kind: 'ssh',
  label: 'demo',
  address: 'ssh://demo:8917',
  remotePort: 8917,
  status: 'connected',
};

const listing = () => Response.json({ address: '', connections: [ssh] });

function setup({ onTestFinished }: TestContext) {
  const hosts = new Map<string, ManagedHost>();
  const mount = vi.fn(() => createRuntime([]));
  const request = vi.fn(() => Promise.resolve(listing()));
  vi.stubGlobal('fetch', request);
  const remote = createRemoteHosts({
    hosts,
    mount,
    changed: vi.fn(),
    removed: vi.fn(),
    reset: vi.fn(),
  });
  onTestFinished(() => remote.dispose());
  return { remote, mount, request, hosts };
}

test.for(['manual', 'restore'])(
  '%s first shares one live workspace when restoration overlaps manual opening',
  async (first, context) => {
    const { remote, mount, hosts } = setup(context);
    let finish!: (value: Runtime) => void;
    const loading = new Promise<Runtime>((resolve) => {
      finish = resolve;
    });
    mount.mockReturnValueOnce(loading);

    const open = () => remote.open(ssh, new AbortController().signal);

    if (first === 'restore') {
      await remote.refresh();
    }
    const opened = open();
    if (first === 'manual') {
      await remote.refresh();
    }
    const runtime = await createRuntime([]);
    finish(runtime);
    await opened;
    await remote.refresh();
    expect(hosts.get(ssh.id)?.runtime).toBe(runtime);
    expect(mount).toHaveBeenCalledOnce();
  },
);

test.for(['ssh', 'url'] as const)(
  'failed %s workspace waits for one explicit retry across views',
  async (kind, context) => {
    const { remote, mount, request, hosts } = setup(context);
    const summary = { ...ssh, kind };
    request.mockImplementation(() =>
      Promise.resolve(Response.json({ address: '', connections: [summary] })),
    );
    mount.mockRejectedValueOnce(new Error('catalog unavailable'));
    // Authentication succeeded. Only the host row owns a subsequent mount failure.
    await remote.open(summary, new AbortController().signal);
    expect(hosts.get(ssh.id)?.status).toBe('disconnected');
    expect(hosts.get(ssh.id)?.disconnectReason).toContain('workspace');
    await remote.refresh();
    expect(mount).toHaveBeenCalledOnce();
    request.mockClear();
    request.mockResolvedValueOnce(Response.json(summary));
    await Promise.all([remote.reconnect(ssh.id), remote.reconnect(ssh.id)]);
    expect(request).toHaveBeenCalledTimes(kind === 'ssh' ? 1 : 0);
    expect(mount).toHaveBeenCalledTimes(2);
    expect(hosts.get(ssh.id)?.status).toBe('connected');
  },
);

test('both views share one reconnect and one forget, including when a list arrives mid-request', async (context) => {
  const { remote, request, hosts } = setup(context);

  const offline = () =>
    Response.json({ address: '', connections: [{ ...ssh, status: 'disconnected' }] });

  request.mockResolvedValueOnce(offline());
  await remote.refresh();
  let gate!: (value: Response) => void;
  const gateResponse = new Promise<Response>((resolve) => {
    gate = resolve;
  });
  request.mockClear().mockReturnValueOnce(gateResponse).mockResolvedValueOnce(offline());
  const first = remote.reconnect(ssh.id);
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  await remote.refresh();
  const second = remote.reconnect(ssh.id);
  gate(Response.json(ssh));
  await Promise.all([first, second]);
  expect(request).toHaveBeenCalledTimes(2);
  expect(hosts.get(ssh.id)?.status).toBe('connected');
  request.mockClear().mockResolvedValue(new Response(null, { status: 204 }));
  await Promise.all([remote.disconnect(ssh.id), remote.disconnect(ssh.id)]);
  expect(request).toHaveBeenCalledOnce();
  expect(hosts.has(ssh.id)).toBe(false);
});

test('malformed desktop events do not swallow a later navigation', () => {
  const source = { onmessage: (_: MessageEvent<string>) => {}, close: vi.fn() };
  vi.stubGlobal(
    'EventSource',
    vi.fn(function () {
      return source;
    }),
  );
  const opened = vi.fn();
  const controller = new AbortController();
  subscribeDesktopEvents(controller.signal, opened);
  const open = { type: 'open', hostId: 'remote', sessionId: 'chat' };
  for (const data of ['{', JSON.stringify(open)]) {
    source.onmessage(new MessageEvent('message', { data }));
  }
  expect(opened).toHaveBeenCalledExactlyOnceWith(open);
  controller.abort();
});

test('SSH bootstrap accepts a valid result after malformed progress', async () => {
  const controller = new AbortController();
  const result = JSON.stringify({ type: 'connected', connection: ssh });
  vi.stubGlobal('fetch', () =>
    Promise.resolve(new Response('data: {\n\ndata: ' + result + '\n\n')),
  );
  await expect(
    runBootstrapStream({
      host: 'demo',
      remotePort: 8917,
      allowInstall: false,
      signal: controller.signal,
      onStage: vi.fn(),
    }),
  ).resolves.toEqual({ status: 'connected', connection: ssh });
  controller.abort();
});

test('failed disconnect retains the host and a stale list cannot undo a successful retry', async (context) => {
  const { remote, mount, request, hosts } = setup(context);
  await remote.open(ssh, new AbortController().signal);
  request.mockResolvedValueOnce(Response.json({ error: 'Storage full' }, { status: 500 }));
  await expect(remote.disconnect(ssh.id)).rejects.toThrow('Storage full');
  expect(hosts.has(ssh.id)).toBe(true);
  let release!: (response: Response) => void;
  request.mockReturnValueOnce(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  const stale = remote.refresh();
  request.mockResolvedValueOnce(new Response(null, { status: 204 }));
  await remote.disconnect(ssh.id);
  release(listing());
  await stale;
  expect(hosts.has(ssh.id)).toBe(false);
  expect(mount).toHaveBeenCalledOnce();
});

test('desktop starts silently on historical SSE data and notifies the first new turn', async ({
  onTestFinished,
}) => {
  const sent: string[] = [];
  let preference!: (value: Response) => void;
  const preferenceResponse = new Promise<Response>((resolve) => {
    preference = resolve;
  });
  let writer!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      writer = controller;
    },
  });
  vi.stubGlobal(
    'EventSource',
    class {
      close() {}
    },
  );
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : input, window.location.origin)
      .pathname;
    switch (path) {
      case '/api/desktop/connections':
        return Promise.resolve(Response.json({ address: '', connections: [] }));
      case '/api/desktop/notification-mode':
        return preferenceResponse;
      case '/api/conversations':
        return Promise.resolve(
          Response.json({ workspaces: [], sessions: [], models: [], defaultModel: null }),
        );
      case '/api/agent-presets':
        return Promise.resolve(
          Response.json({ presets: [], capabilities: [], defaultPresetId: null }),
        );
      case '/api/conversations/activity':
        return Promise.resolve(
          new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }),
        );
      case '/api/desktop/notify':
        if (typeof init?.body === 'string') {
          sent.push(init.body);
        }
        return Promise.resolve(new Response(null, { status: 202 }));
      default:
        throw new Error(path);
    }
  });
  const app = await createDesktopProduct(vi.fn());
  onTestFinished(() => app.dispose());

  const send = (id: string) =>
    writer.enqueue(
      new TextEncoder().encode(
        'data: ' +
          JSON.stringify({
            session: {
              running: false,
              lastActivityAt: new Date().toISOString(),
              unreadCompletion: id,
            },
          }) +
          '\n\n',
      ),
    );

  send('old');
  await vi.waitFor(() =>
    expect(
      app.initial.runtime.get('conversation').activity?.getSnapshot().session?.unreadCompletion,
    ).toBe('old'),
  );
  expect(sent).toEqual([]);
  send('new');
  await vi.waitFor(() =>
    expect(
      app.initial.runtime.get('conversation').activity?.getSnapshot().session?.unreadCompletion,
    ).toBe('new'),
  );
  expect(sent).toEqual([]);
  preference(Response.json('always'));
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect(JSON.parse(sent[0])).toMatchObject({
    hostId: 'local',
    sessionId: 'session',
    body: 'Response ready',
  });
});

test('retrying a failed replacement URL workspace disposes the superseded connection for the same identity', async (context) => {
  const { remote, mount, request, hosts } = setup(context);
  const urlBase: Omit<DesktopConnectionSummary, 'id'> = {
    identity: 'https://remote.example',
    kind: 'url',
    label: 'https://remote.example',
    address: 'https://remote.example',
    status: 'connected',
  };
  const previous: DesktopConnectionSummary = { ...urlBase, id: 'url-1' };
  const replacement: DesktopConnectionSummary = { ...urlBase, id: 'url-2' };

  await remote.open(previous, new AbortController().signal);
  expect(hosts.get('url-1')?.runtime).toBeDefined();

  // Replacement fails initial workspace load: previous connection must remain untouched.
  mount.mockRejectedValueOnce(new Error('Temporary network error'));
  await remote.open(replacement, new AbortController().signal);
  expect(hosts.get('url-1')?.runtime).toBeDefined();
  expect(hosts.get('url-2')?.workspace.state).toBe('failed');
  expect(request).not.toHaveBeenCalled();

  // Successful retry on the replacement disposes and deletes the superseded connection.
  request.mockResolvedValueOnce(new Response(null, { status: 204 }));
  await remote.reconnect('url-2');
  expect(hosts.has('url-1')).toBe(false);
  expect(hosts.get('url-2')?.workspace.state).toBe('ready');
  expect(request).toHaveBeenCalledWith(
    '/api/desktop/connections/url-1',
    expect.objectContaining({ method: 'DELETE' }),
  );
});
