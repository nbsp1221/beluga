import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import type { SshTunnel } from '../apps/desktop/host/ssh-tunnel.js';
import {
  type DesktopNotifyMessage,
  createDesktopBridge,
  parseShellCommand,
} from '../apps/desktop/host/desktop-bridge.js';
import { createDesktopConnections } from '../apps/desktop/host/desktop-connections.js';
import { createSavedConnectionsStore } from '../apps/desktop/host/saved-connections.js';

const desktopOrigin = 'http://127.0.0.1:32199';
const connectionsBase = '/api/desktop/connections';
const DESKTOP_NOTIFY_PATH = '/api/desktop/notify';
const DESKTOP_EVENTS_PATH = '/api/desktop/events';
const validToken = '00112233-4455-6677-8899-aabbccddeeff';

interface ConnectionRow {
  id: string;
  label: string;
  status: string;
  disconnectReason?: string;
}

function readJsonRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    throw new Error('Expected JSON object');
  }
  return Object.fromEntries(Object.entries(value));
}

function readConnections(value: unknown): ConnectionRow[] {
  const record = readJsonRecord(value);
  if (!Array.isArray(record.connections)) {
    throw new Error('Expected connections array');
  }
  return record.connections.map((item) => {
    const row = readJsonRecord(item);
    return {
      id: typeof row.id === 'string' ? row.id : '',
      label: typeof row.label === 'string' ? row.label : '',
      status: typeof row.status === 'string' ? row.status : '',
      disconnectReason: typeof row.disconnectReason === 'string' ? row.disconnectReason : undefined,
    };
  });
}

function fakeTunnel(): SshTunnel {
  let open = true;
  const listeners = new Set<(reason: string) => void>();
  return {
    localPort: 45123,
    transportOrigin: 'http://127.0.0.1:45123',
    isOpen: () => open,
    onClose(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      open = false;
      return Promise.resolve();
    },
  };
}

test('saved connections store persists only SSH metadata and recovers cleanly from corrupt JSON', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-saved-ssh-'));
  onTestFinished(() =>
    rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );

  const store = createSavedConnectionsStore(dataDir);
  expect(store.load()).toEqual([]);

  store.upsert('devbox', 8917);
  store.upsert('ops@staging', 18917);
  store.upsert('devbox', 8917);

  const raw = await readFile(join(dataDir, 'desktop-connections.json'), 'utf8');
  expect(raw).not.toMatch(/token|cookie|password|code|secret|key/i);
  const loaded = createSavedConnectionsStore(dataDir).load();
  expect(loaded.map(({ host, remotePort }) => ({ host, remotePort }))).toEqual([
    { host: 'devbox', remotePort: 8917 },
    { host: 'ops@staging', remotePort: 18917 },
  ]);

  store.remove('devbox', 8917);
  expect(
    createSavedConnectionsStore(dataDir)
      .load()
      .map(({ host }) => host),
  ).toEqual(['ops@staging']);

  await writeFile(join(dataDir, 'desktop-connections.json'), '{not-json', 'utf8');
  expect(createSavedConnectionsStore(dataDir).load()).toEqual([]);
});

test('startup auto-reconnect coalesces with manual reconnect via Single-Flight and forgets on Disconnect', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-auto-reconnect-'));
  onTestFinished(() =>
    rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );

  createSavedConnectionsStore(dataDir).upsert('devbox', 8917);

  const restoreDeadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(restoreDeadline.signal);
  onTestFinished(() => {
    timeout.mockRestore();
  });
  let resolveBootstrap!: () => void;
  const bootstrapGate = new Promise<void>((resolve) => {
    resolveBootstrap = resolve;
  });
  let bootstrapCalls = 0;
  let tunnelCalls = 0;

  vi.stubGlobal(
    'fetch',
    vi.fn(() =>
      Promise.resolve(
        new Response(null, {
          status: 204,
          headers: {
            'Set-Cookie': `beluga_session=${validToken}; Max-Age=86400; HttpOnly`,
          },
        }),
      ),
    ),
  );

  const service = createDesktopConnections(desktopOrigin, () => true, {
    dataDir,
    runSshBootstrap: async ({ host, remotePort, allowInstall, onStage, signal }) => {
      expect(host).toBe('devbox');
      expect(remotePort).toBe(8917);
      expect(allowInstall).toBe(false);
      bootstrapCalls += 1;
      onStage?.('probing', 'Checking version');
      await bootstrapGate;
      signal.throwIfAborted();
      return {
        outcome: 'ready',
        remoteBind: '127.0.0.1',
        remoteOrigin: 'http://127.0.0.1:8917',
        sessionToken: validToken,
        sessionMaxAge: 86400,
        remoteVersion: '0.1.0-preview.1',
        lingerEnabled: true,
      };
    },
    openSshTunnel: () => {
      tunnelCalls += 1;
      return Promise.resolve(fakeTunnel());
    },
  });
  onTestFinished(() => {
    service.stop();
    vi.unstubAllGlobals();
  });

  const list = async () => {
    const response = await service.handle(
      new Request(desktopOrigin + connectionsBase, { method: 'GET' }),
    );
    expect(response?.status).toBe(200);
    return { connections: readConnections(await response?.json()) };
  };

  // Immediately visible as connecting without blocking startup.
  const initial = await list();
  expect(initial.connections).toHaveLength(1);
  expect(initial.connections[0].label).toBe('devbox');
  expect(initial.connections[0].status).toBe('connecting');
  const id = initial.connections[0].id;

  // Concurrent manual reconnect coalesces with in-flight startup auto-reconnect (no duplicate SSH).
  const manualReconnect = service.handle(
    new Request(`${desktopOrigin}${connectionsBase}/${id}/reconnect`, {
      method: 'POST',
      headers: { 'Origin': desktopOrigin, 'Content-Type': 'application/json' },
      body: '{}',
    }),
  );

  const add = await service.handle(
    new Request(desktopOrigin + connectionsBase + '/ssh/bootstrap', {
      method: 'POST',
      headers: { 'Origin': desktopOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: 'devbox', remotePort: 8917 }),
    }),
  );
  restoreDeadline.abort(new DOMException('Deadline exceeded', 'TimeoutError'));
  resolveBootstrap();
  const stream = await add?.text();
  expect(stream).toContain('Checking version');
  expect(stream).toContain(`"id":"${id}"`);
  const reconnected = await manualReconnect;
  expect(reconnected?.status).toBe(200);
  expect(bootstrapCalls).toBe(1);
  expect(tunnelCalls).toBe(1);

  const afterConnect = await list();
  expect(afterConnect.connections[0].status).toBe('connected');

  // Explicit Disconnect removes host from active connections and desktop-connections.json.
  const del = await service.handle(
    new Request(`${desktopOrigin}${connectionsBase}/${id}`, {
      method: 'DELETE',
      headers: { Origin: desktopOrigin },
    }),
  );
  expect(del?.status).toBe(204);
  expect(createSavedConnectionsStore(dataDir).load()).toEqual([]);
});

function addSsh(allowInstall = false, signal?: AbortSignal) {
  return new Request(desktopOrigin + connectionsBase + '/ssh/bootstrap', {
    method: 'POST',
    headers: { 'Origin': desktopOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: 'demo', remotePort: 8917, allowInstall }),
    signal,
  });
}

test('closing a bootstrap stream withdraws only its own request until the last subscriber leaves', async ({
  onTestFinished,
}) => {
  const aborted = vi.fn();
  const service = createDesktopConnections(desktopOrigin, () => true, {
    runSshBootstrap: ({ signal, onStage }) =>
      new Promise((_, reject) => {
        onStage?.('probing', 'Checking version');
        signal.addEventListener('abort', () => {
          aborted();
          reject(new DOMException('Aborted', 'AbortError'));
        });
      }),
  });
  onTestFinished(() => service.stop());
  const first = new AbortController();
  const a = await service.handle(addSsh(false, first.signal));
  const b = await service.handle(addSsh());
  first.abort();
  expect(await a?.text()).toContain('was cancelled');
  expect(aborted).not.toHaveBeenCalled();
  await b?.body?.cancel();
  await vi.waitFor(() => expect(aborted).toHaveBeenCalledOnce());
  await vi.waitFor(async () =>
    expect(
      readConnections(
        await (await service.handle(new Request(desktopOrigin + connectionsBase)))?.json(),
      ),
    ).toEqual([]),
  );
});

test('an approved installation waits for an unprivileged probe and has its own stream', async ({
  onTestFinished,
}) => {
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const intents: boolean[] = [];
  const service = createDesktopConnections(desktopOrigin, () => true, {
    runSshBootstrap: async ({ allowInstall, onStage }) => {
      intents.push(allowInstall);
      if (allowInstall) {
        onStage?.('installing', 'Installing Beluga');
        return { outcome: 'node_missing' };
      }
      await gate;
      return {
        outcome: 'consent_required',
        nodeVersion: '24',
        installDir: 'cli',
        packageSpec: 'beluga',
      };
    },
  });
  onTestFinished(() => service.stop());
  const probe = await service.handle(addSsh());
  const install = await service.handle(addSsh(true));
  expect(intents).toEqual([false]);
  finish();
  expect(await probe?.text()).toContain('"type":"consent"');
  expect(await install?.text()).toContain('Installing Beluga');
  expect(intents).toEqual([false, true]);
});

test('an SSH deadline reports a gateway timeout even during authentication', async ({
  onTestFinished,
}) => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
  onTestFinished(() => {
    timeout.mockRestore();
    vi.unstubAllGlobals();
  });
  const authenticate = vi.fn(
    (_url: URL, { signal }: { signal: AbortSignal }) =>
      new Promise<Response>((_, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      }),
  );
  vi.stubGlobal('fetch', authenticate);
  const tunnel = fakeTunnel();
  const service = createDesktopConnections(desktopOrigin, () => true, {
    runSshBootstrap: () =>
      Promise.resolve({
        outcome: 'ready',
        remoteBind: '127.0.0.1',
        remoteOrigin: desktopOrigin,
        sessionToken: validToken,
        sessionMaxAge: 60,
      }),
    openSshTunnel: () => Promise.resolve(tunnel),
  });
  onTestFinished(() => service.stop());
  const response = await service.handle(addSsh());
  await vi.waitFor(() => expect(authenticate).toHaveBeenCalledOnce());
  deadline.abort(new DOMException('Deadline exceeded', 'TimeoutError'));
  const stream = await response?.text();
  expect(stream).toContain('"status":504');
  expect(stream).toContain('timed out');
  expect(tunnel.isOpen()).toBe(false);
});

test('offline saved SSH host settles cleanly to disconnected without blocking and recovers on manual reconnect', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-offline-ssh-'));
  onTestFinished(() =>
    rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );

  createSavedConnectionsStore(dataDir).upsert('labbox', 8917);

  let online = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(() =>
      Promise.resolve(
        new Response(null, {
          status: 204,
          headers: {
            'Set-Cookie': `beluga_session=${validToken}; Max-Age=86400; HttpOnly`,
          },
        }),
      ),
    ),
  );

  const service = createDesktopConnections(desktopOrigin, () => true, {
    dataDir,
    runSshBootstrap: () => {
      if (!online) {
        return Promise.reject(new Error('Host unreachable'));
      }
      return Promise.resolve({
        outcome: 'ready',
        remoteBind: '127.0.0.1',
        remoteOrigin: 'http://127.0.0.1:8917',
        sessionToken: validToken,
        sessionMaxAge: 86400,
      });
    },
    openSshTunnel: () => Promise.resolve(fakeTunnel()),
  });
  onTestFinished(() => {
    service.stop();
    vi.unstubAllGlobals();
  });

  await vi.waitFor(async () => {
    const res = await service.handle(new Request(desktopOrigin + connectionsBase));
    const connections = readConnections(await res?.json());
    expect(connections[0]?.status).toBe('disconnected');
    expect(connections[0]?.disconnectReason).toMatch(/labbox/);
  });

  const before = readConnections(
    await (await service.handle(new Request(desktopOrigin + connectionsBase)))?.json(),
  );
  const id = before[0].id;

  online = true;
  const retry = await service.handle(
    new Request(`${desktopOrigin}${connectionsBase}/${id}/reconnect`, {
      method: 'POST',
      headers: { 'Origin': desktopOrigin, 'Content-Type': 'application/json' },
      body: '{}',
    }),
  );
  expect(retry?.status).toBe(200);
  const body = readJsonRecord(await retry?.json());
  expect(body.status).toBe('connected');
});

test('desktop bridge validates notifications, enforces Origin/rate limits, and streams shell open events', async ({
  onTestFinished,
}) => {
  const controller = new AbortController();
  onTestFinished(() => controller.abort());
  const emitted: DesktopNotifyMessage[] = [];

  const bridge = createDesktopBridge({
    dataDir: tmpdir(),
    localOrigin: desktopOrigin,
    authenticate: () => true,
    emitNotify: (msg) => {
      emitted.push(msg);
      return Promise.resolve();
    },
    signal: controller.signal,
  });

  // Cross-origin POST rejected.
  const badOrigin = await bridge.handle(
    new Request(desktopOrigin + DESKTOP_NOTIFY_PATH, {
      method: 'POST',
      headers: { 'Origin': 'https://evil.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Chat',
        body: 'Response ready',
        hostId: 'local',
        sessionId: 's-1',
      }),
    }),
  );
  expect(badOrigin?.status).toBe(403);

  // Invalid payload rejected.
  const invalid = await bridge.handle(
    new Request(desktopOrigin + DESKTOP_NOTIFY_PATH, {
      method: 'POST',
      headers: { 'Origin': desktopOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '',
        body: 'Response ready',
        hostId: 'local',
        sessionId: 's-1',
      }),
    }),
  );
  expect(invalid?.status).toBe(400);

  // Valid notifications accepted up to burst limit (10), then 429.
  for (let i = 0; i < 10; i++) {
    const ok = await bridge.handle(
      new Request(desktopOrigin + DESKTOP_NOTIFY_PATH, {
        method: 'POST',
        headers: { 'Origin': desktopOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: `Chat ${i}`,
          body: 'Response ready',
          hostId: 'local',
          sessionId: `s-${i}`,
        }),
      }),
    );
    expect(ok?.status).toBe(202);
  }
  const limited = await bridge.handle(
    new Request(desktopOrigin + DESKTOP_NOTIFY_PATH, {
      method: 'POST',
      headers: { 'Origin': desktopOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Burst',
        body: 'Response ready',
        hostId: 'local',
        sessionId: 's-overflow',
      }),
    }),
  );
  expect(limited?.status).toBe(429);
  expect(emitted).toHaveLength(10);

  // Shell open command parses cleanly and streams over SSE.
  const parsed = parseShellCommand('{"type":"open","hostId":"remote-1","sessionId":"sess-42"}');
  expect(parsed).toEqual({ type: 'open', hostId: 'remote-1', sessionId: 'sess-42' });
  expect(parseShellCommand('not-json')).toBeUndefined();

  const sseResponse = await bridge.handle(
    new Request(desktopOrigin + DESKTOP_EVENTS_PATH, {
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
    }),
  );
  expect(sseResponse?.status).toBe(200);
  const reader = sseResponse?.body?.pipeThrough(new TextDecoderStream()).getReader();
  expect(reader).toBeDefined();

  // Read initial comment, dispatch open event, verify SSE delivery.
  await reader?.read();
  if (parsed) {
    bridge.dispatchShellEvent(parsed);
  }
  const chunk = await reader?.read();
  expect(chunk?.value).toContain('"type":"open"');
  expect(chunk?.value).toContain('"sessionId":"sess-42"');
  await reader?.cancel();
});

test('a failed forget is visible and retryable until deletion is durable', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-forget-'));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
  createSavedConnectionsStore(dataDir).upsert('offline', 8917);
  const service = createDesktopConnections(desktopOrigin, () => true, {
    dataDir,
    runSshBootstrap: () => Promise.reject(new Error('offline')),
  });
  onTestFinished(() => service.stop());
  const url = desktopOrigin + connectionsBase;

  const list = async () => readConnections(await (await service.handle(new Request(url)))?.json());

  const [{ id }] = await list();

  const forget = () =>
    service.handle(
      new Request(url + '/' + id, { method: 'DELETE', headers: { Origin: desktopOrigin } }),
    );

  // A directory in place of the target makes rename fail even for privileged CI users.
  const file = join(dataDir, 'desktop-connections.json');
  await rename(file, file + '.original');
  await mkdir(file);
  expect((await forget())?.status).toBe(500);
  expect(await list()).toMatchObject([{ id }]);
  await rename(file, file + '.blocked');
  await rename(file + '.original', file);
  expect((await forget())?.status).toBe(204);
  expect(createSavedConnectionsStore(dataDir).load()).toEqual([]);
  expect(await list()).toEqual([]);
});

test('notification opt-out survives a new desktop Host origin', async ({ onTestFinished }) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-notification-'));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  const request = (origin: string, mode?: string) => {
    const bridge = createDesktopBridge({
      dataDir,
      localOrigin: origin,
      authenticate: () => true,
      emitNotify: () => Promise.resolve(),
      signal: new AbortController().signal,
    });
    return bridge.handle(
      new Request(
        origin + '/api/desktop/notification-mode',
        mode
          ? {
              method: 'PUT',
              headers: { 'Origin': origin, 'Content-Type': 'application/json' },
              body: JSON.stringify(mode),
            }
          : {},
      ),
    );
  };

  expect(await (await request(desktopOrigin))?.json()).toBe('unfocused');
  expect((await request(desktopOrigin, 'off'))?.status).toBe(200);
  expect((await request(desktopOrigin, 'invalid'))?.status).toBe(400);
  expect(await (await request('http://127.0.0.1:32198'))?.json()).toBe('off');

  const file = join(dataDir, 'desktop-notifications.json');
  for (const corrupt of ['{corrupt', '"unsupported"']) {
    await writeFile(file, corrupt);
    const read = await request(desktopOrigin);
    expect(read?.status).toBe(200);
    expect(await read?.json()).toBeNull();
    expect(await readFile(file, 'utf8')).toBe(corrupt);
    expect((await request(desktopOrigin, 'always'))?.status).toBe(200);
    expect(await (await request(desktopOrigin))?.json()).toBe('always');
  }
});
