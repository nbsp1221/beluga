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

interface RuntimeEntry {
  status: McpServerStatus;
  tools: Map<string, McpBoundTool>;
  serverVersion?: string;
  lastError?: string;
  client?: Client;
  transport?: Transport;
  connectAbort?: AbortController;
  generation: number;
  secretValues: string[];
}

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

export function redactSecrets(text: string, secretValues: readonly string[]): string {
  if (!text || secretValues.length === 0) {
    return text;
  }
  const candidates = new Set<string>();
  for (const value of secretValues) {
    if (value.length >= 4) {
      candidates.add(value);
      const encoded = encodeURIComponent(value);
      if (encoded !== value) {
        candidates.add(encoded);
      }
    }
  }
  const ordered = [...candidates].sort((left, right) => right.length - left.length);
  let output = text;
  for (const secret of ordered) {
    output = output.replaceAll(secret, '[redacted]');
  }
  return output;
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

async function closeConnection(entry: RuntimeEntry, closeTimeoutMs: number): Promise<void> {
  const client = entry.client;
  const transport = entry.transport;
  entry.client = undefined;
  entry.transport = undefined;
  if (client) {
    await closeWithTimeout(() => client.close(), closeTimeoutMs);
  } else if (transport) {
    await closeWithTimeout(() => transport.close(), closeTimeoutMs);
  }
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

function mergeUpdatedSecrets(
  previous: Record<string, string>,
  keepKeys: readonly string[] | undefined,
  nextEntries: Record<string, string> | undefined,
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const key of keepKeys ?? []) {
    if (Object.hasOwn(previous, key)) {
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

async function connectServerInstance({
  name,
  store,
  runtime,
  lifetime,
  settings,
}: {
  name: string;
  store: McpServerStore;
  runtime: RuntimeEntry;
  lifetime: AbortSignal;
  settings: ManagerSettings;
}): Promise<void> {
  const config = store.getConfig(name);
  runtime.generation += 1;
  const generation = runtime.generation;

  const isStale = () => lifetime.aborted || runtime.generation !== generation;

  await closeConnection(runtime, settings.closeTimeoutMs);

  if (!config || lifetime.aborted || !config.enabled) {
    runtime.status = 'disabled';
    runtime.tools = new Map();
    runtime.serverVersion = undefined;
    runtime.lastError = undefined;
    runtime.secretValues = [];
    return;
  }

  const secrets = await store.readSecrets(name);
  const secretValues = Object.values(secrets);
  runtime.status = 'connecting';
  runtime.tools = new Map();
  runtime.serverVersion = undefined;
  runtime.lastError = undefined;
  runtime.secretValues = secretValues;

  let stderrTail = '';
  const transport = createServerTransport(config, secrets, (chunk) => {
    stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_MAX_CHARS);
  });

  const client = new Client(
    { name: 'beluga', version: '0.1.0' },
    {
      versionNegotiation: {
        mode: 'auto',
        probe: { timeoutMs: Math.min(5_000, settings.startupTimeoutMs) },
      },
      listChanged: {
        tools: {
          onChanged: (error, tools) => {
            if (lifetime.aborted || runtime.generation !== generation || error || !tools) {
              return;
            }
            try {
              runtime.tools = buildMcpToolEntries(name, tools);
            } catch (toolError) {
              runtime.lastError = formatError(toolError, secretValues);
            }
          },
        },
      },
    },
  );

  runtime.client = client;
  runtime.transport = transport;
  const connectAbort = new AbortController();
  runtime.connectAbort = connectAbort;
  const startupSignal = AbortSignal.any([
    lifetime,
    connectAbort.signal,
    AbortSignal.timeout(settings.startupTimeoutMs),
  ]);

  try {
    await client.connect(transport, {
      signal: startupSignal,
      timeout: settings.startupTimeoutMs,
    });
    const listed = await client.listTools(undefined, {
      signal: startupSignal,
      timeout: settings.startupTimeoutMs,
      cacheMode: 'refresh',
    });

    if (isStale()) {
      await closeWithTimeout(() => client.close(), settings.closeTimeoutMs);
      return;
    }

    const boundTools = buildMcpToolEntries(name, listed.tools);
    const versionInfo = client.getServerVersion();
    runtime.tools = boundTools;
    runtime.serverVersion = versionInfo
      ? `${versionInfo.name}${versionInfo.version ? ` ${versionInfo.version}` : ''}`
      : undefined;
    runtime.status = 'connected';
    runtime.lastError = undefined;

    client.onclose = () => {
      if (lifetime.aborted || runtime.generation !== generation) {
        return;
      }
      runtime.status = 'error';
      runtime.tools = new Map();
      runtime.client = undefined;
      runtime.transport = undefined;
      runtime.lastError = formatError(
        new Error('MCP server connection closed unexpectedly.'),
        secretValues,
        stderrTail,
      );
    };
  } catch (error) {
    await closeConnection(runtime, settings.closeTimeoutMs);
    if (isStale()) {
      return;
    }
    runtime.status = 'error';
    runtime.tools = new Map();
    runtime.serverVersion = undefined;
    runtime.lastError = formatError(error, secretValues, stderrTail);
  } finally {
    if (runtime.connectAbort === connectAbort) {
      runtime.connectAbort = undefined;
    }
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

  const ensureRuntime = (name: string, enabled: boolean): RuntimeEntry => {
    let entry = runtimes.get(name);
    if (!entry) {
      entry = {
        status: enabled ? 'connecting' : 'disabled',
        tools: new Map(),
        generation: 0,
        secretValues: [],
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
        existing.generation += 1;
        await closeConnection(existing, settings.closeTimeoutMs);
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
    });
  };

  const interruptPendingConnect = (name: string) => {
    const entry = runtimes.get(name);
    if (entry) {
      entry.generation += 1;
      entry.connectAbort?.abort();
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
        const previousSecrets = await store.readSecrets(name);
        const enabled = input.enabled ?? existing.enabled;
        const secrets =
          input.transport === 'stdio'
            ? mergeUpdatedSecrets(previousSecrets, input.keepEnvKeys, input.env)
            : mergeUpdatedSecrets(previousSecrets, input.keepHeaderKeys, input.headers);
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
          existing.generation += 1;
          await closeConnection(existing, settings.closeTimeoutMs);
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
      serverName: string,
      publicName: string,
      args: Record<string, unknown>,
      signal?: AbortSignal,
    ) {
      const runtime = runtimes.get(serverName);
      if (!runtime || runtime.status !== 'connected' || !runtime.client) {
        throw new Error(`MCP server "${serverName}" is not connected.`);
      }
      const tool = runtime.tools.get(publicName);
      if (!tool) {
        throw new Error(`MCP tool "${publicName}" is no longer available on "${serverName}".`);
      }

      const client = runtime.client;
      const secretValues = runtime.secretValues;
      const timeoutSignal = AbortSignal.timeout(settings.toolCallTimeoutMs);
      const combinedSignal = signal
        ? AbortSignal.any([lifetime.signal, signal, timeoutSignal])
        : AbortSignal.any([lifetime.signal, timeoutSignal]);

      let result: CallToolResult;
      try {
        result = await client.callTool(
          { name: tool.rawName, arguments: args },
          { signal: combinedSignal, timeout: settings.toolCallTimeoutMs },
        );
      } catch (error) {
        throw new Error(formatError(error, secretValues), { cause: error });
      }

      const formatted = formatToolResultBlocks(result);
      if (result.isError) {
        throw new Error(
          redactSecrets(
            formatted || `MCP tool "${tool.rawName}" on "${serverName}" reported an error.`,
            secretValues,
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

      await Promise.allSettled(queues.values());

      const active = [...runtimes.values()];
      runtimes.clear();
      await Promise.allSettled(
        active.map((entry) => {
          entry.generation += 1;
          return closeConnection(entry, settings.closeTimeoutMs);
        }),
      );
      store.close();
    },
  };
}
