import {
  type CallToolResult,
  Client,
  StreamableHTTPClientTransport,
  type Transport,
} from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import {
  type McpServerCreate,
  type McpServerStatus,
  type McpServerSummary,
  type McpServerUpdate,
  truncateUtf8,
  utf8ByteLength,
} from '@workspace/protocol/host';
import {
  type McpBoundTool,
  McpNotFoundError,
  type McpService,
  McpValidationError,
} from './contract.js';
import { buildMcpToolEntries } from './naming.js';
import { type McpServerStore, type StoredMcpServerConfig, openMcpServerStore } from './store.js';

export interface McpManagerOptions {
  startupTimeoutMs?: number;
  toolCallTimeoutMs?: number;
  closeTimeoutMs?: number;
  maxOutputBytes?: number;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const DEFAULT_TOOL_CALL_TIMEOUT_MS = 60_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const STDERR_TAIL_MAX_CHARS = 1_000;
const SENSITIVE_ENV_NAME = /KEY|PASSWORD|SECRET|TOKEN/i;
const BELUGA_ENV_NAME = /^BELUGA_/i;

interface ManagerSettings {
  startupTimeoutMs: number;
  toolCallTimeoutMs: number;
  closeTimeoutMs: number;
  maxOutputBytes: number;
}

function scrubbedStdioEnv(overrides: Record<string, string>): Record<string, string> {
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(getDefaultEnvironment())) {
    if (!SENSITIVE_ENV_NAME.test(key) && !BELUGA_ENV_NAME.test(key)) {
      base[key] = value;
    }
  }
  return { ...base, ...overrides };
}

function safeEncodeURIComponent(value: string): string | undefined {
  try {
    return encodeURIComponent(value);
  } catch {
    return undefined;
  }
}

function buildSecretCandidates(secretValues: readonly string[]): string[] {
  const candidates = new Set<string>();
  for (const value of secretValues) {
    if (value.length > 0) {
      candidates.add(value);
      const encoded = safeEncodeURIComponent(value);
      if (encoded && encoded !== value) {
        candidates.add(encoded);
      }
    }
  }
  return [...candidates].sort((left, right) => right.length - left.length);
}

function findMergedSecretRanges(
  text: string,
  candidates: readonly string[],
): Array<[number, number]> {
  if (!text || candidates.length === 0) {
    return [];
  }
  const ranges: Array<[number, number]> = [];
  for (const secret of candidates) {
    let from = 0;
    while (from <= text.length - secret.length) {
      const index = text.indexOf(secret, from);
      if (index === -1) {
        break;
      }
      ranges.push([index, index + secret.length]);
      from = index + 1;
    }
  }
  if (ranges.length <= 1) {
    return ranges;
  }
  ranges.sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  const merged: Array<[number, number]> = [[ranges[0][0], ranges[0][1]]];
  for (let index = 1; index < ranges.length; index += 1) {
    const current = ranges[index];
    const last = merged[merged.length - 1];
    if (current[0] <= last[1]) {
      last[1] = Math.max(last[1], current[1]);
    } else {
      merged.push([current[0], current[1]]);
    }
  }
  return merged;
}

function redactWithCandidates(text: string, candidates: readonly string[]): string {
  const ranges = findMergedSecretRanges(text, candidates);
  if (ranges.length === 0) {
    return text;
  }
  let output = '';
  let cursor = 0;
  for (const [start, end] of ranges) {
    output += text.slice(cursor, start);
    output += '[redacted]';
    cursor = end;
  }
  return output + text.slice(cursor);
}

export function redactSecrets(text: string, secretValues: readonly string[]): string {
  if (!text || secretValues.length === 0) {
    return text;
  }
  return redactWithCandidates(text, buildSecretCandidates(secretValues));
}

function createStderrRedactor(secretValues: readonly string[]) {
  const candidates = buildSecretCandidates(secretValues);
  const maxLength = candidates[0]?.length ?? 0;
  const overlap = Math.max(0, maxLength - 1);
  const maxRawBuffer = Math.max(STDERR_TAIL_MAX_CHARS * 2, maxLength * 4);
  let committed = '';
  let rawPending = '';

  const commit = (text: string) => {
    if (text) {
      committed = (committed + text).slice(-STDERR_TAIL_MAX_CHARS);
    }
  };

  return {
    push(chunk: string) {
      if (!chunk) {
        return;
      }
      if (candidates.length === 0) {
        commit(chunk);
        return;
      }

      rawPending += chunk;
      if (rawPending.length <= overlap) {
        return;
      }

      const safeCut = rawPending.length - overlap;
      const ranges = findMergedSecretRanges(rawPending, candidates);
      let cursor = 0;
      let stopAt = safeCut;

      for (const [start, end] of ranges) {
        if (start >= safeCut) {
          break;
        }
        if (end <= safeCut) {
          commit(rawPending.slice(cursor, start));
          commit('[redacted]');
          cursor = end;
        } else if (rawPending.length - start <= maxRawBuffer) {
          commit(rawPending.slice(cursor, start));
          cursor = start;
          stopAt = start;
          break;
        } else {
          commit(rawPending.slice(cursor, start));
          commit('[redacted]');
          cursor = safeCut;
          stopAt = safeCut;
          break;
        }
      }

      if (cursor < stopAt) {
        commit(rawPending.slice(cursor, stopAt));
      }
      rawPending = rawPending.slice(stopAt);
    },
    read() {
      return (committed + redactWithCandidates(rawPending, candidates)).slice(
        -STDERR_TAIL_MAX_CHARS,
      );
    },
  };
}

function formatError(error: unknown, secretValues: readonly string[], stderrTail?: string): string {
  const base = error instanceof Error ? error.message : String(error);
  const tail = stderrTail?.trim();
  const combined = tail && !base.includes(tail) ? `${base} (${tail})` : base;
  return redactSecrets(combined, secretValues);
}

async function closeWithTimeout(closeFn: () => Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      closeFn().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Single connection generation tracking its own lifetime and idempotent
 * single-flight teardown (DSH `McpGeneration` + OpenCode `terminateSession`).
 */
class McpConnection {
  readonly id: number;
  readonly lifetime = new AbortController();
  client?: Client;
  transport?: Transport;
  secretValues: string[] = [];
  cancelled = false;
  private closing?: Promise<void>;

  constructor(id: number) {
    this.id = id;
  }

  attach(client: Client, transport: Transport) {
    const startTransport = transport.start.bind(transport);
    transport.start = async () => {
      if (this.lifetime.signal.aborted) {
        throw this.lifetime.signal.reason instanceof Error
          ? this.lifetime.signal.reason
          : new Error('MCP connection aborted.');
      }
      await startTransport();
    };

    const closeTransport = transport.close.bind(transport);
    let closingTransport: Promise<void> | undefined;
    transport.close = () => {
      closingTransport ??= closeTransport();
      return closingTransport;
    };

    this.client = client;
    this.transport = transport;
  }

  cancel(closeTimeoutMs: number): Promise<void> {
    this.cancelled = true;
    return this.close(closeTimeoutMs);
  }

  close(closeTimeoutMs: number): Promise<void> {
    this.closing ??= this.finish(closeTimeoutMs);
    return this.closing;
  }

  private async finish(closeTimeoutMs: number): Promise<void> {
    this.lifetime.abort(new Error('MCP connection closed.'));
    const client = this.client;
    const transport = this.transport;
    if (transport instanceof StreamableHTTPClientTransport && transport.sessionId) {
      await closeWithTimeout(() => transport.terminateSession(), Math.min(1_000, closeTimeoutMs));
    }
    if (client?.transport !== undefined) {
      await closeWithTimeout(() => client.close(), closeTimeoutMs);
    } else if (transport) {
      await closeWithTimeout(() => transport.close(), closeTimeoutMs);
    }
  }
}

interface RuntimeEntry {
  status: McpServerStatus;
  tools: Map<string, McpBoundTool>;
  serverVersion?: string;
  lastError?: string;
  active?: McpConnection;
  pending?: McpConnection;
}

function formatToolResultBlocks(result: CallToolResult): string {
  const parts: string[] = [];
  for (const block of result.content) {
    switch (block.type) {
      case 'text':
        parts.push(block.text);
        break;
      case 'resource_link':
        parts.push(`[${block.name || block.uri}](${block.uri})`);
        break;
      case 'resource': {
        const resource = block.resource;
        if ('text' in resource && typeof resource.text === 'string') {
          parts.push(resource.text);
        } else {
          const mime = resource.mimeType ? ` (${resource.mimeType})` : '';
          parts.push(`[Embedded resource: ${resource.uri}${mime}]`);
        }
        break;
      }
      case 'image':
        parts.push(
          `[Image content (${block.mimeType}) — binary image blocks are not displayed inline.]`,
        );
        break;
      case 'audio':
        parts.push(`[Audio content (${block.mimeType}) — audio blocks are not supported.]`);
        break;
    }
  }

  const text = parts.join('\n').trim();
  if (text) {
    return text;
  }
  if (result.structuredContent !== undefined) {
    return JSON.stringify(result.structuredContent, null, 2);
  }
  return '';
}

function truncateToolOutput(text: string, maxBytes: number): string {
  if (utf8ByteLength(text) <= maxBytes) {
    return text;
  }
  const notice = `\n\n[Output truncated at ${Math.round(maxBytes / 1024)} KiB.]`;
  const budget = Math.max(0, maxBytes - utf8ByteLength(notice));
  return `${truncateUtf8(text, budget)}${notice}`;
}

async function resolveUpdatedSecrets(
  name: string,
  store: McpServerStore,
  input: McpServerUpdate,
): Promise<Record<string, string>> {
  const keepKeys =
    input.transport === 'stdio' ? (input.keepEnvKeys ?? []) : (input.keepHeaderKeys ?? []);
  const nextEntries = input.transport === 'stdio' ? input.env : input.headers;
  const merged: Record<string, string> = {};

  if (keepKeys.length > 0) {
    let previous: Record<string, string>;
    try {
      previous = await store.readSecrets(name);
    } catch (error) {
      throw new McpValidationError(
        `Could not load saved credentials for MCP server "${name}". Re-enter the values to update this server.`,
        { cause: error },
      );
    }
    for (const key of keepKeys) {
      if (!Object.hasOwn(previous, key)) {
        throw new McpValidationError(
          `Saved credential "${key}" for MCP server "${name}" is missing. Re-enter its value to update this server.`,
        );
      }
      merged[key] = previous[key];
    }
  }

  for (const [key, value] of Object.entries(nextEntries ?? {})) {
    merged[key] = value;
  }
  return merged;
}

function buildStoredConfig(
  name: string,
  enabled: boolean,
  input: McpServerCreate | McpServerUpdate,
  secrets: Record<string, string>,
): StoredMcpServerConfig {
  const keys = Object.keys(secrets).sort();
  return input.transport === 'stdio'
    ? {
        name,
        transport: 'stdio',
        enabled,
        command: input.command,
        args: input.args,
        ...(input.cwd ? { cwd: input.cwd } : {}),
        envKeys: keys,
      }
    : {
        name,
        transport: 'streamable-http',
        enabled,
        url: input.url,
        headerKeys: keys,
      };
}

function buildSummary(config: StoredMcpServerConfig, runtime: RuntimeEntry): McpServerSummary {
  const tools = [...runtime.tools.values()].map((tool) => ({
    name: tool.rawName,
    publicName: tool.publicName,
    description: tool.description,
  }));
  const base = {
    name: config.name,
    enabled: config.enabled,
    status: runtime.status,
    ...(runtime.serverVersion ? { serverVersion: runtime.serverVersion } : {}),
    tools,
    ...(runtime.lastError ? { lastError: runtime.lastError } : {}),
  };
  return config.transport === 'stdio'
    ? {
        ...base,
        transport: 'stdio',
        command: config.command,
        args: config.args,
        ...(config.cwd ? { cwd: config.cwd } : {}),
        envKeys: config.envKeys,
      }
    : {
        ...base,
        transport: 'streamable-http',
        url: config.url,
        headerKeys: config.headerKeys,
      };
}

function createServerTransport(
  config: StoredMcpServerConfig,
  secrets: Record<string, string>,
  onStderr: (chunk: string) => void,
): Transport {
  if (config.transport === 'stdio') {
    const stdio = new StdioClientTransport({
      command: config.command,
      args: config.args,
      env: scrubbedStdioEnv(secrets),
      ...(config.cwd ? { cwd: config.cwd } : {}),
      stderr: 'pipe',
    });
    stdio.stderr?.on('error', () => {});
    stdio.stderr?.on('data', (chunk: Buffer | string) => {
      onStderr(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    });
    return stdio;
  }
  return new StreamableHTTPClientTransport(new URL(config.url), {
    requestInit: {
      headers: secrets,
      redirect: 'error',
    },
  });
}

async function closeRuntimeConnections(
  runtime: RuntimeEntry,
  closeTimeoutMs: number,
): Promise<void> {
  const active = runtime.active;
  const pending = runtime.pending;
  runtime.active = undefined;
  runtime.pending = undefined;
  await Promise.allSettled([
    active ? active.cancel(closeTimeoutMs) : Promise.resolve(),
    pending && pending !== active ? pending.cancel(closeTimeoutMs) : Promise.resolve(),
  ]);
}

async function connectServerInstance({
  name,
  store,
  runtime,
  lifetime,
  settings,
  nextId,
}: {
  name: string;
  store: McpServerStore;
  runtime: RuntimeEntry;
  lifetime: AbortSignal;
  settings: ManagerSettings;
  nextId: () => number;
}): Promise<void> {
  const config = store.getConfig(name);
  await closeRuntimeConnections(runtime, settings.closeTimeoutMs);

  if (!config || lifetime.aborted || !config.enabled) {
    runtime.status = 'disabled';
    runtime.tools = new Map();
    runtime.serverVersion = undefined;
    runtime.lastError = undefined;
    return;
  }

  const conn = new McpConnection(nextId());

  const isCancelled = () => lifetime.aborted || conn.cancelled;

  runtime.pending = conn;
  runtime.status = 'connecting';
  runtime.tools = new Map();
  runtime.serverVersion = undefined;
  runtime.lastError = undefined;

  const timeoutSignal = AbortSignal.timeout(settings.startupTimeoutMs);
  const startupSignal = AbortSignal.any([lifetime, conn.lifetime.signal, timeoutSignal]);
  let stderr = createStderrRedactor([]);

  try {
    const secrets = await store.readSecrets(name);
    if (isCancelled()) {
      return;
    }

    const secretValues = Object.values(secrets);
    conn.secretValues = secretValues;
    stderr = createStderrRedactor(secretValues);

    const serverTransport = createServerTransport(config, secrets, (chunk) => {
      stderr.push(chunk);
    });

    const refresh = { ready: false, inFlight: false, pending: false };

    const isRefreshActive = () =>
      !lifetime.aborted && !conn.lifetime.signal.aborted && runtime.active === conn;

    const drainToolsRefresh = async (): Promise<void> => {
      if (refresh.inFlight || !isRefreshActive() || !conn.client) {
        return;
      }
      const activeClient = conn.client;
      refresh.inFlight = true;
      try {
        while (refresh.pending && isRefreshActive()) {
          refresh.pending = false;
          try {
            const refreshSignal = AbortSignal.any([
              lifetime,
              conn.lifetime.signal,
              AbortSignal.timeout(settings.startupTimeoutMs),
            ]);
            const listed = await activeClient.listTools(undefined, {
              signal: refreshSignal,
              timeout: settings.startupTimeoutMs,
              cacheMode: 'refresh',
            });
            if (!isRefreshActive()) {
              return;
            }
            runtime.tools = buildMcpToolEntries(name, conn.id, listed.tools);
            runtime.lastError = undefined;
          } catch (toolError) {
            if (!isRefreshActive()) {
              return;
            }
            runtime.lastError = formatError(toolError, secretValues);
          }
        }
      } finally {
        refresh.inFlight = false;
      }
    };

    const scheduleToolsRefresh = () => {
      if (lifetime.aborted || conn.lifetime.signal.aborted) {
        return;
      }
      refresh.pending = true;
      if (refresh.ready && !refresh.inFlight) {
        void drainToolsRefresh();
      }
    };

    const mcpClient = new Client(
      { name: 'beluga', version: '0.1.0' },
      {
        versionNegotiation: {
          mode: 'auto',
          probe: { timeoutMs: Math.min(5_000, settings.startupTimeoutMs) },
        },
        listChanged: {
          tools: {
            autoRefresh: false,
            debounceMs: 0,
            onChanged: () => {
              scheduleToolsRefresh();
            },
          },
        },
      },
    );
    conn.attach(mcpClient, serverTransport);

    // Abort listener during connect() only: invokes the SDK's discovery-probe close hook
    // without interfering with normal listTools() teardown or HTTP session termination.
    const onConnectAbort = () => {
      void conn.close(settings.closeTimeoutMs);
    };

    if (startupSignal.aborted) {
      throw startupSignal.reason instanceof Error
        ? startupSignal.reason
        : new Error('MCP connection aborted.');
    }
    startupSignal.addEventListener('abort', onConnectAbort, { once: true });
    try {
      await mcpClient.connect(serverTransport, {
        signal: startupSignal,
        timeout: settings.startupTimeoutMs,
      });
    } finally {
      startupSignal.removeEventListener('abort', onConnectAbort);
    }

    const listed = await mcpClient.listTools(undefined, {
      signal: startupSignal,
      timeout: settings.startupTimeoutMs,
      cacheMode: 'refresh',
    });

    if (isCancelled() || runtime.pending !== conn) {
      await conn.close(settings.closeTimeoutMs);
      return;
    }

    const boundTools = buildMcpToolEntries(name, conn.id, listed.tools);
    const versionInfo = mcpClient.getServerVersion();
    runtime.pending = undefined;
    runtime.active = conn;
    runtime.tools = boundTools;
    runtime.serverVersion = versionInfo
      ? `${versionInfo.name}${versionInfo.version ? ` ${versionInfo.version}` : ''}`
      : undefined;
    runtime.status = 'connected';
    runtime.lastError = undefined;

    mcpClient.onclose = () => {
      if (lifetime.aborted || conn.lifetime.signal.aborted || runtime.active !== conn) {
        return;
      }
      conn.lifetime.abort(new Error('MCP server connection closed unexpectedly.'));
      runtime.active = undefined;
      runtime.status = 'error';
      runtime.tools = new Map();
      runtime.lastError = formatError(
        new Error('MCP server connection closed unexpectedly.'),
        secretValues,
        stderr.read(),
      );
    };

    refresh.ready = true;
    if (refresh.pending) {
      void drainToolsRefresh();
    }
  } catch (error) {
    if (runtime.pending === conn) {
      runtime.pending = undefined;
    }
    await conn.close(settings.closeTimeoutMs);
    if (isCancelled()) {
      return;
    }
    runtime.status = 'error';
    runtime.tools = new Map();
    runtime.serverVersion = undefined;
    runtime.lastError = formatError(
      timeoutSignal.aborted ? timeoutSignal.reason : error,
      conn.secretValues,
      stderr.read(),
    );
  }
}

export function createMcpManager(
  databasePath: string,
  dataDir: string,
  options: McpManagerOptions = {},
): McpService & { start(): void } {
  const settings: ManagerSettings = {
    startupTimeoutMs: options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
    toolCallTimeoutMs: options.toolCallTimeoutMs ?? DEFAULT_TOOL_CALL_TIMEOUT_MS,
    closeTimeoutMs: options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS,
    maxOutputBytes: options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
  };

  const store = openMcpServerStore(databasePath, dataDir);
  const runtimes = new Map<string, RuntimeEntry>();
  const queues = new Map<string, Promise<void>>();
  const lifetime = new AbortController();
  let nextGeneration = 0;

  const nextId = () => {
    nextGeneration += 1;
    return nextGeneration;
  };

  const ensureRuntime = (name: string, enabled: boolean): RuntimeEntry => {
    let entry = runtimes.get(name);
    if (!entry) {
      entry = {
        status: enabled ? 'connecting' : 'disabled',
        tools: new Map(),
      };
      runtimes.set(name, entry);
    }
    return entry;
  };

  for (const config of store.listConfigs()) {
    ensureRuntime(config.name, config.enabled);
  }

  const enqueue = <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const previous = queues.get(name) ?? Promise.resolve();
    const result = previous.then(run);
    const tail = result.then(
      () => {},
      () => {},
    );
    queues.set(name, tail);
    void tail.finally(() => {
      if (queues.get(name) === tail) {
        queues.delete(name);
      }
    });
    return result;
  };

  const connectLocked = async (name: string): Promise<void> => {
    const config = store.getConfig(name);
    if (!config) {
      const existing = runtimes.get(name);
      if (existing) {
        await closeRuntimeConnections(existing, settings.closeTimeoutMs);
        runtimes.delete(name);
      }
      return;
    }
    await connectServerInstance({
      name,
      store,
      runtime: ensureRuntime(name, config.enabled),
      lifetime: lifetime.signal,
      settings,
      nextId,
    });
  };

  const interruptPendingConnect = (name: string) => {
    const entry = runtimes.get(name);
    if (entry?.pending) {
      void entry.pending.cancel(settings.closeTimeoutMs);
    }
  };

  const summaryFor = (config: StoredMcpServerConfig) =>
    buildSummary(config, ensureRuntime(config.name, config.enabled));

  return {
    start() {
      for (const config of store.listConfigs()) {
        if (config.enabled) {
          void enqueue(config.name, () => connectLocked(config.name));
        }
      }
    },
    list() {
      return store.listConfigs().map(summaryFor);
    },
    create(input: McpServerCreate) {
      return enqueue(input.name, async () => {
        if (lifetime.signal.aborted) {
          throw new McpValidationError('MCP manager is shutting down.');
        }
        const secrets = input.transport === 'stdio' ? (input.env ?? {}) : (input.headers ?? {});
        const config = buildStoredConfig(input.name, input.enabled, input, secrets);
        await store.create(config, secrets);
        await connectLocked(config.name);
        const saved = store.getConfig(config.name);
        if (!saved) {
          throw new McpNotFoundError(`MCP server "${config.name}" was not found.`);
        }
        return summaryFor(saved);
      });
    },
    update(name: string, input: McpServerUpdate) {
      interruptPendingConnect(name);
      return enqueue(name, async () => {
        if (lifetime.signal.aborted) {
          throw new McpValidationError('MCP manager is shutting down.');
        }
        const existing = store.getConfig(name);
        if (!existing) {
          throw new McpNotFoundError(`MCP server "${name}" was not found.`);
        }
        const secrets = await resolveUpdatedSecrets(name, store, input);
        const enabled = input.enabled ?? existing.enabled;
        const nextConfig = buildStoredConfig(name, enabled, input, secrets);
        await store.update(name, nextConfig, secrets);
        await connectLocked(name);
        const saved = store.getConfig(name);
        if (!saved) {
          throw new McpNotFoundError(`MCP server "${name}" was not found.`);
        }
        return summaryFor(saved);
      });
    },
    setEnabled(name: string, enabled: boolean) {
      interruptPendingConnect(name);
      return enqueue(name, async () => {
        if (lifetime.signal.aborted) {
          throw new McpValidationError('MCP manager is shutting down.');
        }
        const updated = store.setEnabled(name, enabled);
        await connectLocked(name);
        return summaryFor(updated);
      });
    },
    reconnect(name: string) {
      interruptPendingConnect(name);
      return enqueue(name, async () => {
        if (lifetime.signal.aborted) {
          throw new McpValidationError('MCP manager is shutting down.');
        }
        const config = store.getConfig(name);
        if (!config) {
          throw new McpNotFoundError(`MCP server "${name}" was not found.`);
        }
        if (config.enabled) {
          await connectLocked(name);
        }
        return summaryFor(config);
      });
    },
    remove(name: string) {
      interruptPendingConnect(name);
      return enqueue(name, async () => {
        const existing = runtimes.get(name);
        if (existing) {
          await closeRuntimeConnections(existing, settings.closeTimeoutMs);
          runtimes.delete(name);
        }
        return store.remove(name);
      });
    },
    snapshotTools() {
      const all: McpBoundTool[] = [];
      for (const config of store.listConfigs()) {
        const runtime = runtimes.get(config.name);
        if (config.enabled && runtime?.status === 'connected') {
          all.push(...runtime.tools.values());
        }
      }
      return all;
    },
    async callTool(
      tool: Pick<McpBoundTool, 'serverName' | 'generation' | 'publicName'>,
      args: Record<string, unknown>,
      signal?: AbortSignal,
    ) {
      const runtime = runtimes.get(tool.serverName);
      const conn = runtime?.active;
      if (
        !runtime ||
        runtime.status !== 'connected' ||
        !conn?.client ||
        conn.id !== tool.generation
      ) {
        throw new Error(
          `MCP server "${tool.serverName}" connection changed; retry with the updated tools.`,
        );
      }
      const current = runtime.tools.get(tool.publicName);
      if (!current || current.generation !== tool.generation) {
        throw new Error(
          `MCP tool "${tool.publicName}" is no longer available on "${tool.serverName}".`,
        );
      }

      const client = conn.client;
      const secretValues = conn.secretValues;
      const timeoutSignal = AbortSignal.timeout(settings.toolCallTimeoutMs);
      const combinedSignal = signal
        ? AbortSignal.any([lifetime.signal, conn.lifetime.signal, signal, timeoutSignal])
        : AbortSignal.any([lifetime.signal, conn.lifetime.signal, timeoutSignal]);

      let result: CallToolResult;
      try {
        result = await client.callTool(
          { name: current.rawName, arguments: args },
          { signal: combinedSignal, timeout: settings.toolCallTimeoutMs },
        );
      } catch (error) {
        throw new Error(
          truncateToolOutput(formatError(error, secretValues), settings.maxOutputBytes),
          { cause: error },
        );
      }

      const formatted = formatToolResultBlocks(result);
      if (result.isError) {
        throw new Error(
          truncateToolOutput(
            redactSecrets(
              formatted ||
                `MCP tool "${current.rawName}" on "${tool.serverName}" reported an error.`,
              secretValues,
            ),
            settings.maxOutputBytes,
          ),
        );
      }
      return truncateToolOutput(formatted, settings.maxOutputBytes);
    },
    async close() {
      if (lifetime.signal.aborted) {
        return;
      }
      lifetime.abort(new Error('MCP manager closed.'));

      const entries = [...runtimes.values()];
      for (const entry of entries) {
        if (entry.pending) {
          void entry.pending.cancel(settings.closeTimeoutMs);
        }
      }

      await Promise.allSettled(queues.values());

      const active = [...runtimes.values()];
      runtimes.clear();
      await Promise.allSettled(
        active.map((entry) => closeRuntimeConnections(entry, settings.closeTimeoutMs)),
      );
      store.close();
    },
  };
}
