import { type TestContext, expect, test, vi } from 'vitest';
import type { SshTunnel } from '../apps/desktop/host/ssh-tunnel.js';
import {
  type DesktopConnectionsDeps,
  createDesktopConnections,
} from '../apps/desktop/host/desktop-connections.js';

const desktop = 'http://127.0.0.1:32100';
const base = '/api/desktop/connections';
const sessionA = '00112233-4455-6677-8899-aabbccddeeff';
const sessionB = '11223344-5566-7788-99aa-bbccddeeff00';

const http = 'http://a.example:8917';
const https = 'https://a.example:8917';
const conversation = '/api/conversations/shared-id';

function desktopFixture({ onTestFinished }: TestContext, deps?: DesktopConnectionsDeps) {
  const service = createDesktopConnections(desktop, () => true, deps);
  onTestFinished(() => {
    service.stop();
    vi.unstubAllGlobals();
  });
  const upstream = vi.fn((input: URL, init: RequestInit) => {
    const url = input;
    const token = url.protocol === 'http:' ? sessionA : sessionB;
    const headers = new Headers(init.headers);
    expect(headers.get('origin')).toBe(url.origin);
    expect(headers.get('authorization')).toBeNull();
    expect(init.redirect).toBe('error');
    const expectedCookie = url.pathname === '/api/auth/login' ? null : 'beluga_session=' + token;
    expect(headers.get('cookie')).toBe(expectedCookie);
    if (url.pathname === '/api/auth/login' || url.pathname === '/api/auth/visit') {
      return new Response(null, {
        status: 204,
        headers: {
          'Set-Cookie': `beluga_session=${token}; Max-Age=86400; HttpOnly${url.protocol === 'https:' ? '; Secure' : ''}`,
        },
      });
    }
    if (url.pathname.endsWith('/usage')) {
      return new Response('<script>throw 1</script>', {
        headers: { 'Content-Type': 'text/html', 'Clear-Site-Data': '"cookies"' },
      });
    }
    if (url.pathname === '/api/conversations/activity') {
      return new Response('data: {"session":{"running":true}}\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    if (url.pathname === `${conversation}/attachments/att-png`) {
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        headers: { 'Content-Type': 'image/png' },
      });
    }
    if (url.pathname === `${conversation}/attachments/att-svg`) {
      return new Response('<svg/>', {
        headers: { 'Content-Type': 'image/svg+xml' },
      });
    }
    if (init.method === 'POST') {
      return Response.json(
        { streamUrl: 'https://wrong.example/api/conversations/other', submissionId: 'submission' },
        {
          status: 202,
          headers: {
            'Location': 'https://wrong.example',
            'Set-Cookie': 'injected=value',
            'Stream-Next-Offset': '3',
          },
        },
      );
    }
    return Response.json({ origin: url.origin });
  });
  vi.stubGlobal('fetch', upstream);

  const request = async (path: string, method = 'GET', body?: object, cookie?: string) => {
    const response = await service.handle(
      new Request(desktop + base + path, {
        method,
        headers: {
          Origin: desktop,
          Authorization: 'local-only',
          Cookie: cookie ?? 'local-only=cookie',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body && method !== 'GET' ? { body: JSON.stringify(body) } : {}),
      }),
    );
    if (!response) {
      throw new Error('Expected a desktop API response.');
    }
    return response;
  };

  return request;
}

test('reuses a saved desktop session only for the same Host origin', async (context) => {
  const request = desktopFixture(context);
  const login = await request('', 'POST', { address: http, code: 'fixture' });
  expect(login.status).toBe(201);
  const firstId = await readConnectionId(login);

  const cookies = login.headers.getSetCookie();
  expect(cookies[0]).toContain('HttpOnly');
  expect(cookies[0]).toContain('Secure');
  expect(cookies[0]).toContain('Max-Age=86400');
  const reconnect = await request(
    '',
    'POST',
    { address: http, code: '' },
    cookies[0].split(';')[0],
  );
  expect(reconnect.status).toBe(201);
  expect(await readConnectionId(reconnect)).toBe(firstId);
  const newLogin = await request(
    '',
    'POST',
    { address: http, code: 'fixture' },
    cookies[0].split(';')[0],
  );
  expect(newLogin.status).toBe(201);
  expect(await readConnectionId(newLogin)).toBe(firstId);
  const listed: unknown = await (await request('')).json();
  expect(listed).toMatchObject({ connections: [{ id: firstId, identity: http }] });
  const crossOrigin = await request(
    '',
    'POST',
    { address: https, code: '' },
    cookies[0].split(';')[0],
  );
  expect(crossOrigin.status).toBe(401);
});

test('binds each desktop connection to its Host and disconnects it independently', async (context) => {
  const request = desktopFixture(context);
  const first = await readConnectionId(
    await request('', 'POST', { address: http, code: 'fixture' }),
  );
  const second = await readConnectionId(
    await request('', 'POST', { address: https, code: 'fixture' }),
  );
  expect(await (await request('/' + first + conversation)).json()).toEqual({ origin: http });
  expect(await (await request('/' + second + conversation)).json()).toEqual({ origin: https });
  expect((await request('/' + first, 'DELETE')).status).toBe(204);
  expect((await request('/' + first + conversation)).status).toBe(404);
  expect(await (await request('/' + second + conversation)).json()).toEqual({ origin: https });
});

test('forwards the activity stream from the connected Host', async (context) => {
  const request = desktopFixture(context);
  const second = await readConnectionId(
    await request('', 'POST', { address: https, code: 'fixture' }),
  );
  const statusStream = await request('/' + second + '/api/conversations/activity');
  expect(statusStream.headers.get('content-type')).toBe('text/event-stream');
  expect(await statusStream.text()).toBe('data: {"session":{"running":true}}\n\n');
});

test('rewrites a Host submission receipt to the desktop connection', async (context) => {
  const request = desktopFixture(context);
  const first = await readConnectionId(
    await request('', 'POST', { address: http, code: 'fixture' }),
  );
  const receipt = await request('/' + first + conversation, 'POST', { body: 'Hello' });
  expect(receipt.headers.get('set-cookie')).toBeNull();
  expect(receipt.headers.get('location')).toBeNull();
  expect(receipt.headers.get('stream-next-offset')).toBe('3');
  expect(await receipt.json()).toMatchObject({
    streamUrl: desktop + base + '/' + first + conversation,
  });
});

test('rejects unsupported Host responses and routes at the desktop boundary', async (context) => {
  const request = desktopFixture(context);
  const first = await readConnectionId(
    await request('', 'POST', { address: http, code: 'fixture' }),
  );
  const unsupported = await request('/' + first + conversation + '/usage');
  expect(unsupported.status).toBe(502);
  expect(unsupported.headers.get('clear-site-data')).toBeNull();
  expect(unsupported.headers.get('x-content-type-options')).toBe('nosniff');
  expect((await request('/' + first + '/api/auth/session')).status).toBe(404);
});

test('forwards allowed binary attachments and large message payloads while rejecting unsafe MIME types', async (context) => {
  const request = desktopFixture(context);
  const first = await readConnectionId(
    await request('', 'POST', { address: http, code: 'fixture' }),
  );

  const image = await request('/' + first + conversation + '/attachments/att-png');
  expect(image.status).toBe(200);
  expect(image.headers.get('content-type')).toBe('image/png');
  expect(image.headers.get('x-content-type-options')).toBe('nosniff');
  expect(image.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
  expect(new Uint8Array(await image.arrayBuffer())).toEqual(
    new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
  );

  const svg = await request('/' + first + conversation + '/attachments/att-svg');
  expect(svg.status).toBe(502);

  // Message payloads over 256 KiB are allowed on sendMessage (32 MiB limit).
  const largeMessage = await request('/' + first + conversation, 'POST', {
    kind: 'user',
    body: 'a'.repeat(300 * 1024),
  });
  expect(largeMessage.status).toBe(202);
});

test('requires local desktop authentication and a same-origin mutation', async () => {
  const request = new Request(desktop + base, {
    method: 'POST',
    headers: { Origin: 'http://other.example' },
  });
  const anonymous = createDesktopConnections(desktop, () => false);
  expect((await anonymous.handle(request))?.status).toBe(401);
  const authenticated = createDesktopConnections(desktop, () => true);
  expect((await authenticated.handle(request))?.status).toBe(403);
});

test('discovers SSH hosts, streams bootstrap consent, connects via SSH tunnel with separated Origin, and reconnects in place', async (context) => {
  let closeListeners: Array<(reason: string) => void> = [];
  let tunnelOpen = true;
  let tunnelClosedCount = 0;
  let tunnelPort = 45101;
  const sshOrigin = 'http://127.0.0.1:8917';
  const mintedToken = '22334455-6677-8899-aabb-ccddeeff0011';

  const makeTunnel = (): SshTunnel => {
    const localPort = tunnelPort++;
    let open = true;
    tunnelOpen = true;
    const listeners = new Set<(reason: string) => void>();
    closeListeners = [
      (reason: string) => {
        open = false;
        tunnelOpen = false;
        for (const cb of listeners) {
          cb(reason);
        }
      },
    ];
    return {
      localPort,
      transportOrigin: `http://127.0.0.1:${localPort}`,
      isOpen: () => open && tunnelOpen,
      onClose: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      close: () => {
        if (open) {
          open = false;
          tunnelClosedCount++;
        }
        return Promise.resolve();
      },
    };
  };

  let installed = false;
  const service = createDesktopConnections(desktop, () => true, {
    isSshAvailable: () => true,
    discoverSshHosts: () =>
      Promise.resolve({
        configPath: '/home/test/.ssh/config',
        hosts: [{ alias: 'devbox-main', hostname: '192.0.2.10', user: 'alice' }],
      }),
    runSshBootstrap: ({ installScope, onStage }) => {
      onStage?.('probing', 'Checking remote…');
      if (!installed && installScope !== 'cli') {
        return Promise.resolve({
          outcome: 'consent_required',
          target: 'cli',
          nodeVersion: '24.2.0',
          installDir: '/home/alice/.local/share/beluga/cli',
          packageSpec: '@retn0/beluga@preview',
        });
      }
      if (!installed) {
        onStage?.('installing', 'Installing Beluga…');
        installed = true;
      }
      return Promise.resolve({
        outcome: 'ready',
        remoteBind: '127.0.0.1',
        remoteOrigin: sshOrigin,
        remoteVersion: '0.1.0-preview.1',
        sessionToken: mintedToken,
        sessionMaxAge: 86_400,
        lingerEnabled: true,
      });
    },
    openSshTunnel: () => Promise.resolve(makeTunnel()),
  });
  context.onTestFinished(() => {
    service.stop();
    vi.unstubAllGlobals();
  });

  vi.stubGlobal(
    'fetch',
    vi.fn((input: URL, init: RequestInit) => {
      const headers = new Headers(init.headers);
      // Local tunnel port is used for transport while Origin carries the remote Host origin.
      expect(input.hostname).toBe('127.0.0.1');
      expect(headers.get('origin')).toBe(sshOrigin);
      expect(headers.get('cookie')).toBe(`beluga_session=${mintedToken}`);
      if (input.pathname === '/api/auth/visit') {
        return new Response(null, {
          status: 204,
          headers: { 'Set-Cookie': `beluga_session=${mintedToken}; Max-Age=86400; HttpOnly` },
        });
      }
      return Response.json({ forwardedPort: input.port });
    }),
  );

  const req = async (path: string, method = 'GET', body?: object) => {
    const response = await service.handle(
      new Request(desktop + base + path, {
        method,
        headers: {
          Origin: desktop,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body && method !== 'GET' ? { body: JSON.stringify(body) } : {}),
      }),
    );
    if (!response) {
      throw new Error('Expected desktop response.');
    }
    return response;
  };

  // 1. Discover SSH hosts.
  const sshHosts: unknown = await (await req('/ssh-hosts')).json();
  expect(sshHosts).toMatchObject({
    sshAvailable: true,
    hosts: [{ alias: 'devbox-main', hostname: '192.0.2.10', user: 'alice' }],
  });

  // 2. Bootstrap without install consent returns consent event.
  const firstBoot = await req('/ssh/bootstrap', 'POST', {
    host: 'devbox-main',
    remotePort: 8917,
    installScope: 'none',
  });
  const firstEvents = parseNdjsonEvents(await firstBoot.text());
  expect(firstEvents.map((event) => event.type)).toEqual(['stage', 'consent']);

  // Explicit consent opens the tunnel and returns only the public connection.
  const secondBoot = await req('/ssh/bootstrap', 'POST', {
    host: 'devbox-main',
    remotePort: 8917,
    installScope: 'cli',
  });
  const secondEvents = parseNdjsonEvents(await secondBoot.text());
  const summary = secondEvents.find((event) => event.type === 'connected')?.connection;
  expect(JSON.stringify(summary)).not.toContain(mintedToken);
  expect(summary).toMatchObject({
    label: 'devbox-main',
    kind: 'ssh',
    status: 'connected',
    remoteVersion: '0.1.0-preview.1',
    lingerEnabled: true,
  });
  const id = readIdField(summary);
  const proxied: unknown = await (await req(`/${id}${conversation}`)).json();
  expect(proxied).toEqual({ forwardedPort: '45101' });

  // Workspace retries revalidate the live tunnel at the Host without replacing it.
  expect(await (await req(`/${id}/reconnect`, 'POST', {})).json()).toMatchObject({
    id,
    status: 'connected',
  });
  expect(await (await req(`/${id}${conversation}`)).json()).toEqual({ forwardedPort: '45101' });

  // 5. Simulate SSH tunnel drop -> proxy returns 503 and list reports disconnected.
  closeListeners[0]('SSH tunnel closed unexpectedly.');
  expect((await req(`/${id}${conversation}`)).status).toBe(503);
  const listAfterDrop: unknown = await (await req('')).json();
  expect(listAfterDrop).toMatchObject({
    connections: [
      {
        id,
        status: 'disconnected',
        disconnectReason: 'SSH tunnel closed unexpectedly.',
      },
    ],
  });

  // 6. Reconnect in-place preserves connection ID and switches to new tunnel port.
  const reconnected = await req(`/${id}/reconnect`, 'POST', {});
  expect(reconnected.status).toBe(200);
  const reconnectedBody: unknown = await reconnected.json();
  expect(reconnectedBody).toMatchObject({ id, status: 'connected' });
  const afterReconnect: unknown = await (await req(`/${id}${conversation}`)).json();
  expect(afterReconnect).toEqual({ forwardedPort: '45102' });

  // 7. Delete connection cleans up tunnel.
  expect((await req(`/${id}`, 'DELETE')).status).toBe(204);
  expect(tunnelClosedCount).toBe(1);
});

test('DELETE during an in-flight SSH reconnect closes the replacement tunnel and returns 404', async (context) => {
  let dropped = false;
  let openCalls = 0;
  let closedTunnels = 0;
  let releaseSecondTunnel!: (tunnel: SshTunnel) => void;
  const secondTunnelReady = new Promise<SshTunnel>((resolve) => {
    releaseSecondTunnel = resolve;
  });
  const sshOrigin = 'http://127.0.0.1:8917';
  const mintedToken = '33445566-7788-99aa-bbcc-ddeeff001122';

  const makeTunnel = (localPort: number): SshTunnel => {
    let open = true;
    return {
      localPort,
      transportOrigin: `http://127.0.0.1:${localPort}`,
      isOpen: () => open && !dropped,
      onClose: () => () => undefined,
      close: () => {
        if (open) {
          open = false;
          closedTunnels++;
        }
        return Promise.resolve();
      },
    };
  };

  const service = createDesktopConnections(desktop, () => true, {
    runSshBootstrap: () =>
      Promise.resolve({
        outcome: 'ready',
        remoteBind: '127.0.0.1',
        remoteOrigin: sshOrigin,
        sessionToken: mintedToken,
        sessionMaxAge: 86_400,
      }),
    openSshTunnel: () => {
      openCalls++;
      return openCalls === 1 ? Promise.resolve(makeTunnel(45201)) : secondTunnelReady;
    },
  });
  context.onTestFinished(() => {
    service.stop();
    vi.unstubAllGlobals();
  });

  vi.stubGlobal(
    'fetch',
    vi.fn((input: URL) => {
      if (input.pathname === '/api/auth/visit') {
        return new Response(null, {
          status: 204,
          headers: { 'Set-Cookie': `beluga_session=${mintedToken}; Max-Age=86400; HttpOnly` },
        });
      }
      return Response.json({ ok: true });
    }),
  );

  const req = async (path: string, method = 'GET', body?: object) => {
    const response = await service.handle(
      new Request(desktop + base + path, {
        method,
        headers: {
          Origin: desktop,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body && method !== 'GET' ? { body: JSON.stringify(body) } : {}),
      }),
    );
    if (!response) {
      throw new Error('Expected desktop response.');
    }
    return response;
  };

  const boot = parseNdjsonEvents(
    await (await req('/ssh/bootstrap', 'POST', { host: 'devbox-main', remotePort: 8917 })).text(),
  );
  const id = readIdField(boot.find((event) => event.type === 'connected')?.connection);

  // Start reconnect, delete connection while openSshTunnel is pending, then resolve the tunnel.
  dropped = true;
  const reconnectPromise = req(`/${id}/reconnect`, 'POST', {});
  await vi.waitFor(() => expect(openCalls).toBe(2));
  expect((await req(`/${id}`, 'DELETE')).status).toBe(204);
  releaseSecondTunnel(makeTunnel(45202));

  const reconnectRes = await reconnectPromise;
  expect(reconnectRes.status).toBe(404);
  expect(closedTunnels).toBe(2);
});

test('remote 401 marks an SSH connection disconnected and forwards Accept for activity snapshots', async (context) => {
  const sshOrigin = 'http://127.0.0.1:8917';
  let currentToken = '44556677-8899-aabb-ccdd-eeff00112233';
  let return401 = false;
  let seenAccept: string | null = null;

  const makeTunnel = (localPort: number): SshTunnel => ({
    localPort,
    transportOrigin: `http://127.0.0.1:${localPort}`,
    isOpen: () => true,
    onClose: () => () => undefined,
    close: () => Promise.resolve(),
  });

  const service = createDesktopConnections(desktop, () => true, {
    runSshBootstrap: () =>
      Promise.resolve({
        outcome: 'ready',
        remoteBind: '127.0.0.1',
        remoteOrigin: sshOrigin,
        sessionToken: currentToken,
        sessionMaxAge: 86_400,
      }),
    openSshTunnel: () => Promise.resolve(makeTunnel(45301)),
  });
  context.onTestFinished(() => {
    service.stop();
    vi.unstubAllGlobals();
  });

  vi.stubGlobal(
    'fetch',
    vi.fn((input: URL, init: RequestInit) => {
      const headers = new Headers(init.headers);
      if (input.pathname === '/api/auth/visit') {
        return new Response(null, {
          status: 204,
          headers: { 'Set-Cookie': `beluga_session=${currentToken}; Max-Age=86400; HttpOnly` },
        });
      }
      if (input.pathname === '/api/conversations/activity') {
        seenAccept = headers.get('accept');
        return Response.json({ s1: { running: true, lastActivityAt: '2026-01-01T00:00:00.000Z' } });
      }
      if (return401) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      }
      return Response.json({ ok: true });
    }),
  );

  const req = async (
    path: string,
    method = 'GET',
    body?: object,
    headers?: Record<string, string>,
  ) => {
    const response = await service.handle(
      new Request(desktop + base + path, {
        method,
        headers: {
          Origin: desktop,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        ...(body && method !== 'GET' ? { body: JSON.stringify(body) } : {}),
      }),
    );
    if (!response) {
      throw new Error('Expected desktop response.');
    }
    return response;
  };

  const boot = parseNdjsonEvents(
    await (await req('/ssh/bootstrap', 'POST', { host: 'devbox-main', remotePort: 8917 })).text(),
  );
  const id = readIdField(boot.find((event) => event.type === 'connected')?.connection);

  // Activity JSON negotiation forwards Accept header.
  const activity = await req(`/${id}/api/conversations/activity`, 'GET', undefined, {
    Accept: 'application/json',
  });
  expect(activity.status).toBe(200);
  expect(seenAccept).toBe('application/json');
  expect(await activity.json()).toMatchObject({ s1: { running: true } });

  // Expired remote session transitions SSH connection to disconnected so UI offers Reconnect.
  return401 = true;
  expect((await req(`/${id}${conversation}`)).status).toBe(401);
  const listAfter401: unknown = await (await req('')).json();
  expect(listAfter401).toMatchObject({
    connections: [
      {
        id,
        status: 'disconnected',
        disconnectReason: 'Remote session expired. Reconnect to resume.',
      },
    ],
  });

  // Reconnecting with a fresh token restores connected state.
  currentToken = '55667788-99aa-bbcc-ddee-ff0011223344';
  return401 = false;
  expect((await req(`/${id}/reconnect`, 'POST', {})).status).toBe(200);
  const listAfterReconnect: unknown = await (await req('')).json();
  expect(listAfterReconnect).toMatchObject({
    connections: [{ id, status: 'connected' }],
  });
});

test('proxies session lifecycle PATCH, DELETE, unread PUT, and workspace DELETE routes to remote Host', async (context) => {
  const request = desktopFixture(context);
  const connected = await request('', 'POST', { address: https, code: 'fixture' });
  expect(connected.status).toBe(201);
  const id = await readConnectionId(connected);

  expect((await request(`/${id}${conversation}`, 'PATCH', { title: 'Renamed' })).status).toBe(200);
  expect((await request(`/${id}${conversation}`, 'DELETE')).status).toBe(200);
  expect((await request(`/${id}${conversation}/unread`, 'PUT')).status).toBe(200);
  expect((await request(`/${id}${conversation}/unknown`, 'PUT')).status).toBe(404);
  expect((await request(`/${id}/api/workspaces/ws-1`, 'DELETE')).status).toBe(200);
});

function parseNdjsonEvents(body: string): Array<{ type: string; connection?: unknown }> {
  return body
    .split(/\r?\n\r?\n/)
    .map((block) =>
      block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n')
        .trim(),
    )
    .filter(Boolean)
    .map((line) => {
      const value: unknown = JSON.parse(line);
      if (
        !value ||
        typeof value !== 'object' ||
        !('type' in value) ||
        typeof value.type !== 'string'
      ) {
        throw new Error('Expected JSON object event.');
      }
      return { type: value.type, connection: 'connection' in value ? value.connection : undefined };
    });
}

function readIdField(value: unknown): string {
  if (value && typeof value === 'object' && 'id' in value && typeof value.id === 'string') {
    return value.id;
  }
  throw new Error('Expected connection id.');
}

async function readConnectionId(response: Response) {
  const value: unknown = await response.json();
  if (value && typeof value === 'object' && 'id' in value && typeof value.id === 'string') {
    return value.id;
  }
  throw new Error('Expected a desktop connection id.');
}
