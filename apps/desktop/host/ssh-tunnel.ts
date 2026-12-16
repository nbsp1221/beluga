import { type ChildProcess, spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { createConnection, createServer, isIP } from 'node:net';
import { join } from 'node:path';

const tunnelReadyTimeoutMs = 12_000;
const tunnelPollIntervalMs = 100;
const maxStderrBytes = 8192;

export interface SshTunnel {
  readonly localPort: number;
  readonly transportOrigin: string;
  isOpen(): boolean;
  onClose(listener: (reason: string) => void): () => void;
  close(): Promise<void>;
}

export type SshErrorStatus = 400 | 422 | 502 | 504;

export class SshError extends Error {
  readonly status: SshErrorStatus;
  readonly details?: string;

  constructor(message: string, status: SshErrorStatus = 502, details?: string) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function resolveSshBinary(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === 'win32') {
    const systemRoot = env.SystemRoot || 'C:\\Windows';
    const windowsSsh = join(systemRoot, 'System32', 'OpenSSH', 'ssh.exe');
    try {
      accessSync(windowsSsh, constants.X_OK);
      return windowsSsh;
    } catch {
      return 'ssh.exe';
    }
  }
  for (const candidate of ['/usr/bin/ssh', '/usr/local/bin/ssh']) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return 'ssh';
}

export function isSshAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  const binary = resolveSshBinary(env);
  if (binary.includes('/') || binary.includes('\\')) {
    try {
      accessSync(binary, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  const pathEnv = env.PATH || env.Path || '';
  const delimiter = process.platform === 'win32' ? ';' : ':';
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) {
      continue;
    }
    try {
      accessSync(join(dir, binary), constants.X_OK);
      return true;
    } catch {
      // Keep searching PATH.
    }
  }
  return false;
}

export function classifySshStderr(host: string, stderr: string, errorCode?: string): SshError {
  const details = stderr.trim() || undefined;
  if (errorCode === 'ENOENT') {
    return new SshError(
      process.platform === 'win32'
        ? 'OpenSSH client (ssh) was not found. Enable the OpenSSH Client feature in Windows Settings.'
        : 'OpenSSH client (ssh) was not found on PATH.',
      502,
      details,
    );
  }
  if (/host key verification failed|remote host identification has changed/i.test(stderr)) {
    return new SshError(
      `Host key for "${host}" is not trusted yet. Run "ssh ${host}" once in a terminal to verify its fingerprint.`,
      502,
      details,
    );
  }
  if (
    /permission denied|passphrase|no more authentication methods|authentication failed/i.test(
      stderr,
    )
  ) {
    return new SshError(
      `SSH authentication failed for "${host}". Ensure your key is loaded in ssh-agent or configured in ~/.ssh/config.`,
      502,
      details,
    );
  }
  if (
    /could not resolve hostname|connection timed out|no route to host|connection refused|network is unreachable|temporary failure in name resolution/i.test(
      stderr,
    )
  ) {
    return new SshError(
      `Could not reach "${host}" over SSH. Check the hostname, network, and ~/.ssh/config.`,
      502,
      details,
    );
  }
  if (
    /could not request local forwarding|port forwarding failed|address already in use/i.test(stderr)
  ) {
    return new SshError(`Could not open a local SSH port forward to "${host}".`, 502, details);
  }
  return new SshError(`SSH connection to "${host}" failed.`, 502, details);
}

export function buildSshTunnelArgs(
  host: string,
  localPort: number,
  remotePort: number,
  remoteBind = '127.0.0.1',
): string[] {
  const ipVersion = isIP(remoteBind);
  if (ipVersion === 0) {
    throw new SshError('Invalid remote bind address.', 400);
  }
  const formattedBind = ipVersion === 6 ? `[${remoteBind}]` : remoteBind;
  return [
    '-N',
    '-T',
    '-o',
    'ExitOnForwardFailure=yes',
    '-o',
    'BatchMode=yes',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    '-o',
    'ConnectTimeout=10',
    '-L',
    `127.0.0.1:${localPort}:${formattedBind}:${remotePort}`,
    '--',
    host,
  ];
}

export async function openSshTunnel(options: {
  host: string;
  remotePort: number;
  remoteBind?: string;
  signal: AbortSignal;
  sshBinary?: string;
}): Promise<SshTunnel> {
  const { host, remotePort, remoteBind = '127.0.0.1', signal } = options;
  signal.throwIfAborted();
  const localPort = await allocateLoopbackPort();
  const binary = options.sshBinary ?? resolveSshBinary();
  const args = buildSshTunnelArgs(host, localPort, remotePort, remoteBind);

  const child = spawn(binary, args, {
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    if (stderr.length < maxStderrBytes) {
      stderr += chunk.slice(0, maxStderrBytes - stderr.length);
    }
  });

  let closed = false;
  let intentionalClose = false;
  let exitReason = '';
  const listeners = new Set<(reason: string) => void>();

  const notifyClosed = (reason: string) => {
    if (closed) {
      return;
    }
    closed = true;
    exitReason = reason;
    for (const listener of listeners) {
      listener(reason);
    }
    listeners.clear();
  };

  let spawnErrorCode: string | undefined;
  child.once('error', (error: NodeJS.ErrnoException) => {
    spawnErrorCode = error.code;
    notifyClosed(classifySshStderr(host, stderr, error.code).message);
  });
  child.once('exit', (code, exitSignal) => {
    const reason = intentionalClose
      ? 'Disconnected.'
      : stderr.trim()
        ? classifySshStderr(host, stderr).message
        : `SSH tunnel to "${host}" closed (${exitSignal ?? `exit ${code ?? 'unknown'}`}).`;
    notifyClosed(reason);
  });

  const killChild = () =>
    stopChildProcess(child, () => {
      intentionalClose = true;
    });

  try {
    await waitForTunnelReady({
      localPort,
      signal,
      isClosed: () => closed,
      getFailure: () => classifySshStderr(host, stderr, spawnErrorCode),
    });
  } catch (error) {
    await killChild();
    if (error instanceof SshError) {
      throw error;
    }
    throw signal.aborted
      ? new SshError(`SSH connection to "${host}" was cancelled.`, 502)
      : classifySshStderr(host, stderr, spawnErrorCode);
  }

  return {
    localPort,
    transportOrigin: `http://127.0.0.1:${localPort}`,
    isOpen: () => !closed,
    onClose(listener) {
      if (closed) {
        listener(exitReason);
        return () => {};
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close: killChild,
  };
}

function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Could not reserve a local loopback port.')));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function waitForTunnelReady({
  localPort,
  signal,
  isClosed,
  getFailure,
}: {
  localPort: number;
  signal: AbortSignal;
  isClosed: () => boolean;
  getFailure: () => SshError;
}) {
  const deadline = Date.now() + tunnelReadyTimeoutMs;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    if (isClosed()) {
      throw getFailure();
    }
    if (await probeLoopbackPort(localPort)) {
      if (isClosed()) {
        throw getFailure();
      }
      return;
    }
    await delay(tunnelPollIntervalMs, signal);
  }
  if (isClosed()) {
    throw getFailure();
  }
  throw new SshError('Timed out waiting for the SSH tunnel to open.', 502);
}

function probeLoopbackPort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });

    const done = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };

    socket.setTimeout(500);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
  });
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };

    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function stopChildProcess(child: ChildProcess, markIntentional: () => void): Promise<void> {
  markIntentional();
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already-exited process.
      }
      resolve();
    }, 2000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}
