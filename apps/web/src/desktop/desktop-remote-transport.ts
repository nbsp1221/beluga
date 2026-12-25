import type { Plugin, Runtime } from '@workspace/runtime';
import {
  DESKTOP_CONNECTIONS_PATH,
  DESKTOP_EVENTS_PATH,
  DESKTOP_SSH_BOOTSTRAP_PATH,
  type DesktopConnectionSummary,
  type DesktopShellEvent,
  type SshInstallScope,
  desktopConnectionStreamEventSchema,
  desktopConnectionSummarySchema,
  desktopShellEventSchema,
} from '@workspace/protocol/host';
import { EventSourceParserStream } from 'eventsource-parser/stream';
import { createProduct } from '../product.ts';
import { ConnectionError, type SshInstallConsent } from './Connections.tsx';

function eventData(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return undefined;
  }
}

export function subscribeDesktopEvents(
  signal: AbortSignal,
  onEvent: (event: DesktopShellEvent) => void,
) {
  const stream = new EventSource(DESKTOP_EVENTS_PATH);
  stream.onmessage = ({ data }: MessageEvent<string>) => {
    const parsed = desktopShellEventSchema.safeParse(eventData(data));
    if (parsed.success) {
      onEvent(parsed.data);
    }
  };
  signal.addEventListener('abort', () => stream.close(), { once: true });
}

export async function createRemoteRuntime({
  summary,
  desktopPlugin,
  signal,
  onUnavailable,
}: {
  summary: DesktopConnectionSummary;
  desktopPlugin: Plugin;
  signal: AbortSignal;
  onUnavailable: () => void;
}) {
  const prefix = DESKTOP_CONNECTIONS_PATH + '/' + summary.id;
  let staging = true;
  let runtime: Runtime | undefined;
  try {
    runtime = await createProduct(true, {
      prefix,
      workspaceStorageKey: 'beluga:last-workspace:' + summary.identity,
      draftHostScope: summary.identity,
      hostLabel: summary.label,
      plugins: [desktopPlugin],
      async fetchHost(input, init) {
        const request = new Request(
          typeof input === 'string' ? new URL(input, window.location.origin) : input,
          init,
        );
        const url = new URL(request.url);
        if (url.origin !== window.location.origin) {
          throw new Error('The API request belongs to another Host.');
        }
        if (!url.pathname.startsWith(prefix + '/api/')) {
          if (!url.pathname.startsWith('/api/')) {
            throw new Error('Invalid Host API request.');
          }
          url.pathname = prefix + url.pathname;
        }
        const response = await fetch(url, {
          ...init,
          method: request.method,
          headers: request.headers,
          body: init?.body ?? (request.body ? await request.arrayBuffer() : undefined),
          signal: staging
            ? AbortSignal.any([request.signal, signal, AbortSignal.timeout(10_000)])
            : request.signal,
        });
        if (response.status === 503 || response.status === 401) {
          onUnavailable();
        }
        return response;
      },
    });
    signal.throwIfAborted();
    staging = false;
    return runtime;
  } catch (error) {
    await runtime?.dispose();
    throw error;
  }
}

export async function runBootstrapStream({
  host,
  remotePort,
  installScope,
  signal,
  onStage,
}: {
  host: string;
  remotePort: number;
  installScope: SshInstallScope;
  signal: AbortSignal;
  onStage: (message: string) => void;
}): Promise<
  | { status: 'consent'; consent: SshInstallConsent }
  | { status: 'connected'; connection: DesktopConnectionSummary }
> {
  const bootstrapResponse = await fetch(DESKTOP_SSH_BOOTSTRAP_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host, remotePort, installScope }),
    signal,
  });
  if (!bootstrapResponse.ok) {
    throw await readConnectionError(bootstrapResponse, `Could not connect to "${host}".`);
  }
  if (!bootstrapResponse.body) {
    throw new ConnectionError(`Could not read SSH bootstrap status for "${host}".`);
  }
  const reader = bootstrapResponse.body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(new EventSourceParserStream())
    .getReader();

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      const parsed = desktopConnectionStreamEventSchema.safeParse(eventData(value.data));
      if (!parsed.success) {
        continue;
      }
      const event = parsed.data;
      if (event.type === 'stage') {
        onStage(event.message);
      } else if (event.type === 'consent') {
        await reader.cancel().catch(() => undefined);
        return {
          status: 'consent',
          consent: {
            target: event.target,
            host: event.host,
            remotePort,
            nodeVersion: event.nodeVersion,
            installDir: event.installDir,
            packageSpec: event.packageSpec,
            message: event.message,
          },
        };
      } else if (event.type === 'error') {
        await reader.cancel().catch(() => undefined);
        throw new ConnectionError(event.message, false, event.details);
      } else {
        return { status: 'connected', connection: event.connection };
      }
    }
    throw new ConnectionError(`SSH bootstrap for "${host}" ended unexpectedly.`);
  } finally {
    reader.releaseLock();
  }
}

export async function parseConnectionResponse(
  response: Response,
): Promise<DesktopConnectionSummary> {
  if (!response.ok) {
    throw await readConnectionError(response, 'Could not connect to the server.');
  }
  const parsed = desktopConnectionSummarySchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    throw new ConnectionError('The desktop Host returned an invalid connection.');
  }
  return parsed.data;
}

export async function readConnectionError(response: Response, fallback: string) {
  const result: unknown = await response.json().catch(() => undefined);
  const message =
    result && typeof result === 'object' && 'error' in result && typeof result.error === 'string'
      ? result.error
      : fallback;
  const details =
    result &&
    typeof result === 'object' &&
    'details' in result &&
    typeof result.details === 'string'
      ? result.details
      : undefined;
  return new ConnectionError(message, response.status === 401, details);
}

export async function deleteConnection(id: string) {
  const response = await fetch(DESKTOP_CONNECTIONS_PATH + '/' + id, {
    method: 'DELETE',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw await readConnectionError(response, 'Could not disconnect. Try again.');
  }
}
