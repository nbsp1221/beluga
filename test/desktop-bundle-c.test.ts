import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import type { SshTunnel } from '../apps/desktop/host/ssh-tunnel.js';

type SshInstallScope = 'none' | 'service' | 'cli';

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
const DESKTOP_PREFERENCES_PATH = '/api/desktop/preferences';
const DESKTOP_DRAFTS_PATH = '/api/desktop/drafts';
const maxPreferenceBatch = 43;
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
    runSshBootstrap: async ({ host, remotePort, installScope, onStage, signal }) => {
      expect(host).toBe('devbox');
      expect(remotePort).toBe(8917);
      expect(installScope).toBe('none');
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

function addSsh(installScope: SshInstallScope = 'none', signal?: AbortSignal) {
  return new Request(desktopOrigin + connectionsBase + '/ssh/bootstrap', {
    method: 'POST',
    headers: { 'Origin': desktopOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: 'demo', remotePort: 8917, installScope }),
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
  const a = await service.handle(addSsh('none', first.signal));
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
  const intents: SshInstallScope[] = [];
  const service = createDesktopConnections(desktopOrigin, () => true, {
    runSshBootstrap: async ({ installScope, onStage }) => {
      intents.push(installScope);
      if (installScope === 'cli') {
        onStage?.('installing', 'Installing Beluga');
        return { outcome: 'node_missing' };
      }
      await gate;
      return {
        outcome: 'consent_required',
        target: 'cli',
        nodeVersion: '24',
        installDir: 'cli',
        packageSpec: 'beluga',
      };
    },
  });
  onTestFinished(() => service.stop());
  const probe = await service.handle(addSsh());
  const install = await service.handle(addSsh('cli'));
  expect(intents).toEqual(['none']);
  finish();
  expect(await probe?.text()).toContain('"target":"cli"');
  expect(await install?.text()).toContain('Installing Beluga');
  expect(intents).toEqual(['none', 'cli']);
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

test('reconnect re-bootstraps when the remote Host is unavailable behind a live SSH tunnel and reuses healthy hosts', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-ssh-health-'));
  onTestFinished(() =>
    rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );

  let bootstrapCalls = 0;
  let remoteAlive = true;
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      if (!remoteAlive) {
        return Promise.reject(new TypeError('connect ECONNREFUSED'));
      }
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith('/api/auth/visit')) {
        return Promise.resolve(
          new Response(null, {
            status: 204,
            headers: {
              'Set-Cookie': `beluga_session=${validToken}; Max-Age=86400; HttpOnly`,
            },
          }),
        );
      }
      return Promise.resolve(Response.json({ ok: true }));
    }),
  );

  const service = createDesktopConnections(desktopOrigin, () => true, {
    dataDir,
    runSshBootstrap: () => {
      bootstrapCalls += 1;
      remoteAlive = true;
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
  onTestFinished(() => service.stop());

  const initial = await service.handle(
    new Request(`${desktopOrigin}${connectionsBase}/ssh/bootstrap`, {
      method: 'POST',
      headers: { 'Origin': desktopOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: 'devbox', remotePort: 8917 }),
    }),
  );
  expect(initial?.status).toBe(200);
  expect(await initial?.text()).toContain('"type":"connected"');
  expect(bootstrapCalls).toBe(1);

  const listRes = await service.handle(new Request(`${desktopOrigin}${connectionsBase}`));
  const id = readConnections(await listRes?.json())[0]?.id;
  expect(id).toBeTruthy();

  // Healthy remote Host behind live tunnel is reused without a second bootstrap.
  const healthyRetry = await service.handle(
    new Request(`${desktopOrigin}${connectionsBase}/${id}/reconnect`, {
      method: 'POST',
      headers: { Origin: desktopOrigin },
    }),
  );
  expect(healthyRetry?.status).toBe(200);
  expect(bootstrapCalls).toBe(1);

  // Stop the remote Host while leaving the SSH tunnel open: proxy returns 502, reconnect re-bootstraps to 200.
  remoteAlive = false;
  const failingProxy = await service.handle(
    new Request(`${desktopOrigin}${connectionsBase}/${id}/api/conversations`),
  );
  expect(failingProxy?.status).toBe(502);

  const recovered = await service.handle(
    new Request(`${desktopOrigin}${connectionsBase}/${id}/reconnect`, {
      method: 'POST',
      headers: { Origin: desktopOrigin },
    }),
  );
  expect(recovered?.status).toBe(200);
  expect(bootstrapCalls).toBe(2);

  const recoveredProxy = await service.handle(
    new Request(`${desktopOrigin}${connectionsBase}/${id}/api/conversations`),
  );
  expect(recoveredProxy?.status).toBe(200);
});

test('saved connections store rejects writes on unreadable storage and preserves entries once readable again', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-saved-read-error-'));
  onTestFinished(() =>
    rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );

  const file = join(dataDir, 'desktop-connections.json');
  const backup = join(dataDir, 'desktop-connections.bak');
  const store = createSavedConnectionsStore(dataDir);
  store.upsert('first-host', 8917);

  // Simulate a transient unreadable file (EISDIR works identically on Windows and Linux).
  await rename(file, backup);
  await mkdir(file);
  expect(store.load()).toEqual([]);
  expect(() => store.upsert('second-host', 8917)).toThrow();
  expect(() => store.remove('first-host', 8917)).toThrow();

  // Restore the original file and verify saving a second target preserves the first.
  await rm(file, { recursive: true, force: true });
  await rename(backup, file);
  store.upsert('second-host', 8917);
  expect(store.load().map(({ host }) => host)).toEqual(['second-host', 'first-host']);
});

test('failed reconnect retains established hosts evicted from the 20-entry saved list and drops unestablished targets', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-ssh-eviction-'));
  onTestFinished(() =>
    rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );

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

  const failHosts = new Set<string>(['never-connected']);
  const tunnels = new Map<string, { closeWith: (reason: string) => void }>();

  const service = createDesktopConnections(desktopOrigin, () => true, {
    dataDir,
    runSshBootstrap: ({ host }) => {
      if (failHosts.has(host)) {
        return Promise.reject(new Error(`Host ${host} offline`));
      }
      return Promise.resolve({
        outcome: 'ready',
        remoteBind: '127.0.0.1',
        remoteOrigin: 'http://127.0.0.1:8917',
        sessionToken: validToken,
        sessionMaxAge: 86400,
      });
    },
    openSshTunnel: ({ host }) => {
      let open = true;
      const listeners = new Set<(reason: string) => void>();
      tunnels.set(host, {
        closeWith: (reason) => {
          open = false;
          for (const listener of listeners) {
            listener(reason);
          }
        },
      });
      return Promise.resolve({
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
      });
    },
  });
  onTestFinished(() => service.stop());

  // Connect 21 distinct hosts so host-00 is evicted from the 20-entry saved store.
  for (let index = 0; index < 21; index += 1) {
    const host = `host-${String(index).padStart(2, '0')}`;
    const res = await service.handle(
      new Request(`${desktopOrigin}${connectionsBase}/ssh/bootstrap`, {
        method: 'POST',
        headers: { 'Origin': desktopOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ host, remotePort: 8917 }),
      }),
    );
    expect(await res?.text()).toContain('"type":"connected"');
  }

  expect(createSavedConnectionsStore(dataDir).load()).toHaveLength(20);
  const initialRows = readConnections(
    await (await service.handle(new Request(`${desktopOrigin}${connectionsBase}`)))?.json(),
  );
  expect(initialRows).toHaveLength(21);
  const oldest = initialRows.find((row) => row.label === 'host-00');
  expect(oldest).toBeDefined();

  // Drop host-00 and fail its reconnect: it stays in the active list as disconnected.
  tunnels.get('host-00')?.closeWith('Tunnel dropped');
  failHosts.add('host-00');
  const failedReconnect = await service.handle(
    new Request(`${desktopOrigin}${connectionsBase}/${oldest?.id}/reconnect`, {
      method: 'POST',
      headers: { Origin: desktopOrigin },
    }),
  );
  expect(failedReconnect?.status).toBe(502);

  // A never-connected provisional host IS removed after failing its first attempt.
  const provisional = await service.handle(
    new Request(`${desktopOrigin}${connectionsBase}/ssh/bootstrap`, {
      method: 'POST',
      headers: { 'Origin': desktopOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: 'never-connected', remotePort: 8917 }),
    }),
  );
  expect(await provisional?.text()).toContain('"type":"error"');

  const finalRows = readConnections(
    await (await service.handle(new Request(`${desktopOrigin}${connectionsBase}`)))?.json(),
  );
  expect(finalRows).toHaveLength(21);
  expect(finalRows.find((row) => row.label === 'host-00')?.status).toBe('disconnected');
  expect(finalRows.find((row) => row.label === 'never-connected')).toBeUndefined();
});

test('startup auto-restore reports service consent diagnostic without installing when systemd unit is absent', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-ssh-service-consent-'));
  onTestFinished(() =>
    rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );

  createSavedConnectionsStore(dataDir).upsert('devbox', 8917);
  const installScopesSeen: SshInstallScope[] = [];
  const service = createDesktopConnections(desktopOrigin, () => true, {
    dataDir,
    runSshBootstrap: ({ installScope }) => {
      installScopesSeen.push(installScope);
      return Promise.resolve({
        outcome: 'consent_required',
        target: 'service',
        nodeVersion: '24.22.2',
        installDir: '/home/alice/.local/share/beluga/cli',
        packageSpec: '@retn0/beluga@preview',
      });
    },
    openSshTunnel: () => Promise.resolve(fakeTunnel()),
  });
  onTestFinished(() => service.stop());

  await vi.waitFor(async () => {
    const rows = readConnections(
      await (await service.handle(new Request(`${desktopOrigin}${connectionsBase}`)))?.json(),
    );
    expect(rows[0]?.status).toBe('disconnected');
    expect(rows[0]?.disconnectReason).toContain('beluga.service');
  });
  expect(installScopesSeen).toEqual(['none']);
});

test('overlapping SSH reconnect and connect share one health verification and recovery outcome', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-ssh-concurrent-probe-'));
  onTestFinished(() =>
    rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );

  let visitCalls = 0;
  let releaseProbe!: () => void;
  const probeGate = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  let probePending = false;
  let bootstrapCalls = 0;

  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      visitCalls += 1;
      if (probePending) {
        await probeGate;
        throw new TypeError('connect ECONNREFUSED');
      }
      return new Response(null, {
        status: 204,
        headers: { 'Set-Cookie': `beluga_session=${validToken}; Max-Age=86400; HttpOnly` },
      });
    }),
  );

  const service = createDesktopConnections(desktopOrigin, () => true, {
    dataDir,
    runSshBootstrap: () => {
      bootstrapCalls += 1;
      if (bootstrapCalls > 1) {
        return Promise.reject(new Error('Recovery failed'));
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
  onTestFinished(() => service.stop());

  const initial = await service.handle(
    new Request(`${desktopOrigin}${connectionsBase}/ssh/bootstrap`, {
      method: 'POST',
      headers: { 'Origin': desktopOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: 'devbox', remotePort: 8917 }),
    }),
  );
  expect(await initial?.text()).toContain('"type":"connected"');
  const id = readConnections(
    await (await service.handle(new Request(`${desktopOrigin}${connectionsBase}`)))?.json(),
  )[0]?.id;
  expect(id).toBeTruthy();

  // Hold the next health probe and issue overlapping Reconnect + Connect requests.
  visitCalls = 0;
  probePending = true;
  const reconnectPromise = service.handle(
    new Request(`${desktopOrigin}${connectionsBase}/${id}/reconnect`, {
      method: 'POST',
      headers: { Origin: desktopOrigin },
    }),
  );
  const connectPromise = service.handle(
    new Request(`${desktopOrigin}${connectionsBase}/ssh/bootstrap`, {
      method: 'POST',
      headers: { 'Origin': desktopOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: 'devbox', remotePort: 8917 }),
    }),
  );

  await vi.waitFor(() => expect(visitCalls).toBe(1));
  releaseProbe();

  const [reconnectRes, connectRes] = await Promise.all([reconnectPromise, connectPromise]);
  expect(reconnectRes?.status).toBe(502);
  const connectText = await connectRes?.text();
  expect(connectText).toContain('"type":"error"');
  expect(connectText).not.toContain('"type":"connected"');
  expect(visitCalls).toBe(1);
  expect(bootstrapCalls).toBe(2);
});

test('desktop preferences persist across bridge restarts, validate inputs, and cap dynamic workspace keys', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-prefs-'));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
  const controller1 = new AbortController();
  onTestFinished(() => controller1.abort());

  const makeBridge = (origin: string, signal: AbortSignal) =>
    createDesktopBridge({
      dataDir,
      localOrigin: origin,
      authenticate: () => true,
      emitNotify: () => Promise.resolve(),
      signal,
    });

  const bridge1 = makeBridge(desktopOrigin, controller1.signal);
  const initialRes = await bridge1.handle(
    new Request(`${desktopOrigin}${DESKTOP_PREFERENCES_PATH}`),
  );
  expect(initialRes?.status).toBe(200);
  expect(await initialRes?.json()).toEqual({});

  // Reject empty batches, oversized batches, unknown keys, invalid values, and prototype keys.
  for (const invalid of [
    { entries: [] },
    { entries: [{ key: 'unknown-key', value: 'x' }] },
    { entries: [{ key: '__proto__', value: 'polluted' }] },
    {
      entries: [
        { key: 'theme', value: 'dark' },
        { key: '__proto__', value: 'polluted' },
      ],
    },
    { entries: [{ key: 'theme', value: 'neon' }] },
    { entries: [{ key: 'beluga:busy-send-behavior', value: 'drop' }] },
    { entries: [{ key: 'beluga.trajectory.duration', value: 'yes' }] },
    { entries: [{ key: 'beluga:chat-font-size', value: 'huge' }] },
    { entries: [{ key: 'beluga:work-details', value: 'verbose' }] },
    { entries: [{ key: 'beluga:work-collapse', value: 'sometimes' }] },
    { entries: [{ key: 'beluga:sidebar-width', value: '100' }] },
    { entries: [{ key: 'beluga:sidebar-width', value: '999' }] },
    { entries: [{ key: 'beluga:panel-width', value: '150' }] },
    { entries: [{ key: 'beluga:panel-width', value: '999' }] },
    { entries: [{ key: 'beluga:diff-style', value: 'side-by-side' }] },
    {
      entries: Array.from({ length: maxPreferenceBatch + 1 }, (_, index) => ({
        key: `beluga:last-workspace:ssh://overflow-${index}:8917`,
        value: `ws-${index}`,
      })),
    },
  ]) {
    const res = await bridge1.handle(
      new Request(`${desktopOrigin}${DESKTOP_PREFERENCES_PATH}`, {
        method: 'PATCH',
        headers: { 'Origin': desktopOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify(invalid),
      }),
    );
    expect(res?.status).toBe(400);
  }

  // Persist valid preferences in a single ordered batch.
  const fixedRes = await bridge1.handle(
    new Request(`${desktopOrigin}${DESKTOP_PREFERENCES_PATH}`, {
      method: 'PATCH',
      headers: { 'Origin': desktopOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        entries: [
          { key: 'theme', value: 'dark' },
          { key: 'beluga:busy-send-behavior', value: 'stop-and-send' },
          { key: 'beluga.trajectory.duration', value: 'true' },
          { key: 'beluga:chat-font-size', value: 'large' },
          { key: 'beluga:work-details', value: 'detailed' },
          { key: 'beluga:work-collapse', value: 'never' },
          { key: 'beluga:sidebar-collapsed', value: 'true' },
          { key: 'beluga:sidebar-width', value: '280' },
          { key: 'beluga:panel-width', value: '520' },
          { key: 'beluga:diff-style', value: 'split' },
          { key: 'beluga:last-workspace', value: 'ws-local-1' },
        ],
      }),
    }),
  );
  expect(fixedRes?.status).toBe(200);

  // Dynamic remote workspace keys are bounded to 32 LRU entries.
  for (let i = 1; i <= 35; i += 1) {
    const res = await bridge1.handle(
      new Request(`${desktopOrigin}${DESKTOP_PREFERENCES_PATH}`, {
        method: 'PATCH',
        headers: { 'Origin': desktopOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entries: [
            {
              key: `beluga:last-workspace:ssh://host-${i}:8917`,
              value: `ws-${i}`,
            },
          ],
        }),
      }),
    );
    expect(res?.status).toBe(200);
  }

  // Simulate desktop restart on a new random port: all saved preferences survive.
  const newOrigin = 'http://127.0.0.1:45678';
  const controller2 = new AbortController();
  onTestFinished(() => controller2.abort());
  const bridge2 = makeBridge(newOrigin, controller2.signal);
  const reloadedRes = await bridge2.handle(new Request(`${newOrigin}${DESKTOP_PREFERENCES_PATH}`));
  expect(reloadedRes?.status).toBe(200);
  const reloaded = readJsonRecord(await reloadedRes?.json());
  expect(reloaded.theme).toBe('dark');
  expect(reloaded['beluga:busy-send-behavior']).toBe('stop-and-send');
  expect(reloaded['beluga.trajectory.duration']).toBe('true');
  expect(reloaded['beluga:chat-font-size']).toBe('large');
  expect(reloaded['beluga:work-details']).toBe('detailed');
  expect(reloaded['beluga:work-collapse']).toBe('never');
  expect(reloaded['beluga:sidebar-collapsed']).toBe('true');
  expect(reloaded['beluga:sidebar-width']).toBe('280');
  expect(reloaded['beluga:panel-width']).toBe('520');
  expect(reloaded['beluga:diff-style']).toBe('split');
  expect(reloaded['beluga:last-workspace']).toBe('ws-local-1');
  expect(reloaded['beluga:last-workspace:ssh://host-1:8917']).toBeUndefined();
  expect(reloaded['beluga:last-workspace:ssh://host-35:8917']).toBe('ws-35');

  // Corrupt preferences JSON recovers cleanly to {} without failing GET or blocking future PATCH.
  await writeFile(join(dataDir, 'desktop-preferences.json'), '{broken', 'utf8');
  const corruptRes = await bridge2.handle(new Request(`${newOrigin}${DESKTOP_PREFERENCES_PATH}`));
  expect(corruptRes?.status).toBe(200);
  expect(await corruptRes?.json()).toEqual({});
});

test('desktop preferences accept 255-char SSH remote identities and preserve touched LRU workspaces', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-prefs-lru-'));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
  const controller1 = new AbortController();
  onTestFinished(() => controller1.abort());

  const makeBridge = (origin: string, signal: AbortSignal) =>
    createDesktopBridge({
      dataDir,
      localOrigin: origin,
      authenticate: () => true,
      emitNotify: () => Promise.resolve(),
      signal,
    });

  const bridge1 = makeBridge(desktopOrigin, controller1.signal);

  const patch = async (
    bridge: ReturnType<typeof makeBridge>,
    origin: string,
    entries: { key: string; value: string }[],
  ) =>
    bridge.handle(
      new Request(`${origin}${DESKTOP_PREFERENCES_PATH}`, {
        method: 'PATCH',
        headers: { 'Origin': origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ entries }),
      }),
    );

  // Fill 32 dynamic remote keys, including a maximum-length 255-char SSH host alias (267-char identity).
  const longRemoteKey = `beluga:last-workspace:ssh://${'a'.repeat(255)}:8917`;
  expect(
    (await patch(bridge1, desktopOrigin, [{ key: longRemoteKey, value: 'ws-long' }]))?.status,
  ).toBe(200);
  expect(
    (
      await patch(
        bridge1,
        desktopOrigin,
        Array.from({ length: 31 }, (_, index) => ({
          key: `beluga:last-workspace:ssh://host-${index + 2}:8917`,
          value: `ws-${index + 2}`,
        })),
      )
    )?.status,
  ).toBe(200);

  // Touch the oldest long-identity key with its unchanged workspace ID so it moves to the LRU tail.
  expect(
    (await patch(bridge1, desktopOrigin, [{ key: longRemoteKey, value: 'ws-long' }]))?.status,
  ).toBe(200);

  // Add a 33rd dynamic key: host-2 (now oldest) is evicted while the touched long-identity key survives.
  expect(
    (
      await patch(bridge1, desktopOrigin, [
        { key: 'beluga:last-workspace:ssh://host-33:8917', value: 'ws-33' },
      ])
    )?.status,
  ).toBe(200);

  const newOrigin = 'http://127.0.0.1:45679';
  const controller2 = new AbortController();
  onTestFinished(() => controller2.abort());
  const bridge2 = makeBridge(newOrigin, controller2.signal);
  const reloadedRes = await bridge2.handle(new Request(`${newOrigin}${DESKTOP_PREFERENCES_PATH}`));
  expect(reloadedRes?.status).toBe(200);
  const reloaded = readJsonRecord(await reloadedRes?.json());
  expect(reloaded[longRemoteKey]).toBe('ws-long');
  expect(reloaded['beluga:last-workspace:ssh://host-2:8917']).toBeUndefined();
  expect(reloaded['beluga:last-workspace:ssh://host-33:8917']).toBe('ws-33');
});

test('desktop drafts persist across port changes with Origin CSRF guard, LRU 50 cap, 32 KiB validation, delete, and corrupt recovery', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-drafts-'));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
  const controller1 = new AbortController();
  onTestFinished(() => controller1.abort());

  const makeBridge = (origin: string, signal: AbortSignal) =>
    createDesktopBridge({
      dataDir,
      localOrigin: origin,
      authenticate: () => true,
      emitNotify: () => Promise.resolve(),
      signal,
    });

  const bridge1 = makeBridge(desktopOrigin, controller1.signal);

  const patch = (
    bridge: ReturnType<typeof makeBridge>,
    origin: string,
    entries: { key: string; text: string | null; updatedAt?: number }[],
    headerOrigin = origin,
  ) =>
    bridge.handle(
      new Request(`${origin}${DESKTOP_DRAFTS_PATH}`, {
        method: 'PATCH',
        headers: { 'Origin': headerOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ entries }),
      }),
    );

  // Rejects mismatched Origin (CSRF) and oversized draft (>32 KiB).
  expect(
    (
      await patch(
        bridge1,
        desktopOrigin,
        [{ key: 'local:session:s1', text: 'hi', updatedAt: 1 }],
        'http://evil.example',
      )
    )?.status,
  ).toBe(403);
  expect(
    (
      await patch(bridge1, desktopOrigin, [
        { key: 'local:session:s1', text: 'a'.repeat(32_769), updatedAt: 1 },
      ])
    )?.status,
  ).toBe(400);
  // Multi-byte UTF-8 draft exceeding 32,768 bytes (15,000 Korean chars = 45,000 bytes) is rejected; <= 32,768 bytes succeeds.
  expect(
    (
      await patch(bridge1, desktopOrigin, [
        { key: 'local:session:s1', text: '한'.repeat(15_000), updatedAt: 1 },
      ])
    )?.status,
  ).toBe(400);
  expect(
    (
      await patch(bridge1, desktopOrigin, [
        { key: 'local:session:utf8-ok', text: '한'.repeat(10_922), updatedAt: 1 },
      ])
    )?.status,
  ).toBe(200);
  expect(
    (await patch(bridge1, desktopOrigin, [{ key: 'local:session:utf8-ok', text: null }]))?.status,
  ).toBe(200);

  // Persist host-scoped drafts, delete one via null, and verify LRU 50 eviction.
  expect(
    (
      await patch(bridge1, desktopOrigin, [
        { key: 'local:session:s1', text: 'local draft', updatedAt: 10 },
        { key: 'remote-1:session:s1', text: 'remote draft', updatedAt: 20 },
      ])
    )?.status,
  ).toBe(200);
  expect(
    (await patch(bridge1, desktopOrigin, [{ key: 'local:session:s1', text: null }]))?.status,
  ).toBe(200);

  const manyEntries = Array.from({ length: 50 }, (_, index) => ({
    key: `local:session:lru-${index}`,
    text: `draft-${index}`,
    updatedAt: 100 + index,
  }));
  expect((await patch(bridge1, desktopOrigin, manyEntries))?.status).toBe(200);

  // Restart on a different random loopback port: desktop-drafts.json persists independently of origin.
  const newOrigin = 'http://127.0.0.1:45681';
  const controller2 = new AbortController();
  onTestFinished(() => controller2.abort());
  const bridge2 = makeBridge(newOrigin, controller2.signal);
  const reloadedRes = await bridge2.handle(new Request(`${newOrigin}${DESKTOP_DRAFTS_PATH}`));
  expect(reloadedRes?.status).toBe(200);
  const reloaded = readJsonRecord(await reloadedRes?.json());
  expect(Object.keys(reloaded)).toHaveLength(50);
  expect(reloaded['local:session:s1']).toBeUndefined();
  expect(reloaded['remote-1:session:s1']).toBeUndefined();
  expect(readJsonRecord(reloaded['local:session:lru-49']).text).toBe('draft-49');

  // Corrupt JSON recovers cleanly to {}.
  await writeFile(join(dataDir, 'desktop-drafts.json'), '{corrupt', 'utf8');
  const corruptRes = await bridge2.handle(new Request(`${newOrigin}${DESKTOP_DRAFTS_PATH}`));
  expect(corruptRes?.status).toBe(200);
  expect(await corruptRes?.json()).toEqual({});
});
