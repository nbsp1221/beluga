import { Worker } from 'node:worker_threads';
import {
  Agent,
  type Dispatcher,
  type RequestInit as UndiciRequestInit,
  type Response as UndiciResponse,
  fetch as undiciFetch,
} from 'undici';
import { WebError, type WebFetchRequest, type WebFetchResult } from '../../contract.js';
import type { ExtractHtmlInput, ExtractHtmlOutput } from './extract-html.js';
import {
  type ExtractedWebContent,
  decodeDirectText,
  isHtmlMime,
  isSupportedContentType,
  parseContentTypeHeader,
} from './extract.js';
import { type DnsLookupFn, createSafeLookup, parseAndValidateUrl } from './ssrf.js';

export const DEFAULT_HTTP_FETCH_TIMEOUT_MS = 20_000;
export const DEFAULT_HTTP_FETCH_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_HTTP_FETCH_MAX_REDIRECTS = 5;
export const DEFAULT_HTTP_FETCH_USER_AGENT =
  'Beluga-Host/1.0 (+https://github.com/nbsp1221/beluga)';
export const DEFAULT_HTTP_FETCH_ACCEPT =
  'text/markdown, text/plain;q=0.9, text/html;q=0.8, application/xhtml+xml;q=0.7, application/json;q=0.7, */*;q=0.1';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const EXTRACT_WORKER_URL = new URL(
  import.meta.url.endsWith('.ts') ? './extract-worker.ts' : './extract-worker.js',
  import.meta.url,
);

type ExtractWorkerMessage =
  | { readonly ok: true; readonly result: ExtractHtmlOutput }
  | { readonly ok: false; readonly message: string };

export interface HttpFetchBodyLike {
  getReader(): {
    read(): Promise<{ done: boolean; value?: Uint8Array }>;
    cancel(): Promise<unknown>;
    releaseLock(): void;
  };
  cancel(): Promise<unknown>;
}

export interface HttpFetchResponseLike {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: { get(name: string): string | null };
  readonly body: HttpFetchBodyLike | null;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type HttpFetchTransport = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    redirect: 'manual';
    signal: AbortSignal;
    dispatcher?: Dispatcher;
  },
) => Promise<HttpFetchResponseLike>;

export interface HttpFetchClientOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  userAgent?: string;
  lookup?: DnsLookupFn;
  fetch?: HttpFetchTransport;
}

export interface HttpFetchClient {
  fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult>;
  close(): Promise<void>;
}

function findWebError(error: unknown): WebError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== undefined && current !== null; depth += 1) {
    if (current instanceof WebError) {
      return current;
    }
    if (typeof current === 'object' && 'cause' in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return undefined;
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError' || error.name === 'DOMException')
  );
}

function cancelBody(response: HttpFetchResponseLike): void {
  try {
    void response.body?.cancel().catch(() => {});
  } catch {
    // Ignore body cancellation errors during cleanup.
  }
}

function throwIfSignalAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException('Aborted', 'AbortError');
  }
}

async function readBoundedBytes(
  response: HttpFetchResponseLike,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (signal.aborted) {
    cancelBody(response);
    throwIfSignalAborted(signal);
  }

  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      cancelBody(response);
      throw new WebError(
        'WEB_RESPONSE_TOO_LARGE',
        `Response exceeded the ${maxBytes}-byte size limit.`,
      );
    }
  }

  if (!response.body) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    throwIfSignalAborted(signal);
    if (buffer.byteLength > maxBytes) {
      throw new WebError(
        'WEB_RESPONSE_TOO_LARGE',
        `Response exceeded the ${maxBytes}-byte size limit.`,
      );
    }
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };

  signal.addEventListener('abort', onAbort, { once: true });

  try {
    throwIfSignalAborted(signal);

    while (true) {
      const { done, value } = await reader.read();
      throwIfSignalAborted(signal);
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new WebError(
          'WEB_RESPONSE_TOO_LARGE',
          `Response exceeded the ${maxBytes}-byte size limit.`,
        );
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function defaultUndiciTransport(
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    redirect: 'manual';
    signal: AbortSignal;
    dispatcher?: Dispatcher;
  },
): Promise<UndiciResponse> {
  const undiciInit: UndiciRequestInit = {
    method: init.method,
    headers: init.headers,
    redirect: init.redirect,
    signal: init.signal,
    ...(init.dispatcher ? { dispatcher: init.dispatcher } : {}),
  };
  return undiciFetch(input, undiciInit);
}

function extractHtmlInWorker(
  input: ExtractHtmlInput,
  signal: AbortSignal,
  activeWorkers: Set<Worker>,
  terminateWorker: (worker: Worker) => Promise<unknown>,
): Promise<ExtractHtmlOutput> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'),
    );
  }

  return new Promise<ExtractHtmlOutput>((resolve, reject) => {
    if (signal.aborted) {
      reject(
        signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'),
      );
      return;
    }

    const worker = new Worker(EXTRACT_WORKER_URL, {
      execArgv: [],
      workerData: { belugaHttpExtractWorker: true },
    });
    activeWorkers.add(worker);
    let settled = false;

    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
      void terminateWorker(worker);
    };

    const finishResolve = (result: ExtractHtmlOutput) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(result);
    };

    const finishReject = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    };

    const onAbort = () => {
      finishReject(
        signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'),
      );
    };

    signal.addEventListener('abort', onAbort, { once: true });

    worker.once('message', (message: ExtractWorkerMessage) => {
      if (message.ok) {
        finishResolve(message.result);
      } else {
        finishReject(
          new WebError('WEB_PROVIDER_ERROR', `HTML extraction failed: ${message.message}`),
        );
      }
    });

    worker.once('error', (error) => {
      finishReject(error instanceof Error ? error : new Error(String(error)));
    });

    worker.once('exit', (code) => {
      if (!settled) {
        finishReject(
          new WebError(
            'WEB_PROVIDER_ERROR',
            `HTML extraction worker exited unexpectedly (code ${code}).`,
          ),
        );
      }
    });

    worker.postMessage(input);
  });
}

export function createHttpFetchClient(options: HttpFetchClientOptions = {}): HttpFetchClient {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_HTTP_FETCH_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_HTTP_FETCH_MAX_REDIRECTS;
  const userAgent = options.userAgent ?? DEFAULT_HTTP_FETCH_USER_AGENT;
  const agent = new Agent({
    connect: {
      lookup: createSafeLookup(options.lookup),
    },
  });
  const transport: HttpFetchTransport = options.fetch ?? defaultUndiciTransport;
  const activeWorkers = new Set<Worker>();
  const pendingTerminations = new Set<Promise<unknown>>();
  const shutdownController = new AbortController();
  const inFlight = new Set<Promise<unknown>>();

  function terminateWorker(worker: Worker): Promise<unknown> {
    activeWorkers.delete(worker);
    const termination = worker
      .terminate()
      .catch(() => {})
      .finally(() => {
        pendingTerminations.delete(termination);
      });
    pendingTerminations.add(termination);
    return termination;
  }

  function isClosed() {
    return shutdownController.signal.aborted;
  }

  async function executeRequest<T>(
    run: (signal: AbortSignal) => Promise<T>,
    callerSignal?: AbortSignal,
  ): Promise<T> {
    if (isClosed()) {
      throw new WebError('WEB_ABORTED', 'Web fetch client has been closed.');
    }
    if (callerSignal?.aborted) {
      throw new WebError('WEB_ABORTED', 'Web fetch was aborted.');
    }

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signals: AbortSignal[] = [timeoutSignal, shutdownController.signal];
    if (callerSignal) {
      signals.push(callerSignal);
    }
    const signal = AbortSignal.any(signals);

    const pending = run(signal);
    inFlight.add(pending);

    try {
      return await pending;
    } catch (error) {
      const existing = findWebError(error);
      if (existing) {
        throw existing;
      }
      if (isClosed()) {
        throw new WebError('WEB_ABORTED', 'Web fetch client has been closed.', { cause: error });
      }
      if (callerSignal?.aborted) {
        throw new WebError('WEB_ABORTED', 'Web fetch was aborted.', { cause: error });
      }
      if (timeoutSignal.aborted) {
        throw new WebError('WEB_TIMEOUT', `Web fetch timed out after ${timeoutMs}ms.`, {
          cause: error,
        });
      }
      if (isAbortError(error)) {
        throw new WebError('WEB_ABORTED', 'Web fetch was aborted.', { cause: error });
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new WebError('WEB_PROVIDER_ERROR', `Web fetch network error: ${message}`, {
        cause: error,
      });
    } finally {
      inFlight.delete(pending);
    }
  }

  return {
    async fetch(request: WebFetchRequest, callerSignal?: AbortSignal): Promise<WebFetchResult> {
      const initialUrl = parseAndValidateUrl(request.url);

      return executeRequest(async (signal) => {
        let currentUrl = initialUrl;

        for (let hop = 0; hop <= maxRedirects; hop += 1) {
          const response = await transport(currentUrl.href, {
            method: 'GET',
            headers: {
              'Accept': DEFAULT_HTTP_FETCH_ACCEPT,
              'User-Agent': userAgent,
            },
            redirect: 'manual',
            signal,
            dispatcher: agent,
          });

          if (signal.aborted) {
            cancelBody(response);
            throwIfSignalAborted(signal);
          }

          if (REDIRECT_STATUSES.has(response.status)) {
            const location = response.headers.get('location');
            cancelBody(response);

            if (!location) {
              throw new WebError(
                'WEB_PROVIDER_ERROR',
                `Redirect (${response.status}) missing Location header from ${currentUrl.href}.`,
              );
            }
            if (hop === maxRedirects) {
              throw new WebError(
                'WEB_TOO_MANY_REDIRECTS',
                `Exceeded maximum redirect limit (${maxRedirects}) while fetching ${initialUrl.href}.`,
              );
            }

            let resolvedLocation: string;
            try {
              resolvedLocation = new URL(location, currentUrl).href;
            } catch {
              throw new WebError(
                'WEB_INVALID_URL',
                `Invalid redirect target "${location}" from ${currentUrl.href}.`,
              );
            }
            currentUrl = parseAndValidateUrl(resolvedLocation);
            continue;
          }

          if (response.status === 429) {
            cancelBody(response);
            throw new WebError(
              'WEB_RATE_LIMITED',
              `Remote server rate-limited request to ${currentUrl.href} (HTTP 429).`,
            );
          }

          if (!response.ok) {
            cancelBody(response);
            throw new WebError(
              'WEB_PROVIDER_ERROR',
              `Remote server returned HTTP ${response.status} for ${currentUrl.href}.`,
            );
          }

          const contentTypeHeader = response.headers.get('content-type');
          if (!isSupportedContentType(contentTypeHeader)) {
            cancelBody(response);
            const { mime } = parseContentTypeHeader(contentTypeHeader);
            throw new WebError(
              'WEB_UNSUPPORTED_CONTENT_TYPE',
              `Unsupported content type "${mime}"; web_fetch only reads text, HTML, Markdown, JSON, and XML pages.`,
            );
          }

          const bytes = await readBoundedBytes(response, maxBytes, signal);
          const { mime, charset } = parseContentTypeHeader(contentTypeHeader);
          const extracted: ExtractedWebContent = isHtmlMime(mime)
            ? await extractHtmlInWorker(
                { bytes, mime, ...(charset ? { charset } : {}), url: currentUrl.href },
                signal,
                activeWorkers,
                terminateWorker,
              )
            : {
                contentType: mime,
                content: decodeDirectText(bytes, mime, charset),
              };

          if (signal.aborted) {
            throw signal.reason instanceof Error
              ? signal.reason
              : new DOMException('Aborted', 'AbortError');
          }

          return {
            url: initialUrl.href,
            finalUrl: currentUrl.href,
            contentType: extracted.contentType,
            ...(extracted.sourceContentType
              ? { sourceContentType: extracted.sourceContentType }
              : {}),
            redirectCount: hop,
            content: extracted.content,
            ...(extracted.title ? { title: extracted.title } : {}),
            ...(extracted.author ? { author: extracted.author } : {}),
            ...(extracted.publishedAt ? { publishedAt: extracted.publishedAt } : {}),
            truncated: false,
          };
        }

        throw new WebError(
          'WEB_TOO_MANY_REDIRECTS',
          `Exceeded maximum redirect limit (${maxRedirects}) while fetching ${initialUrl.href}.`,
        );
      }, callerSignal);
    },
    async close() {
      if (!shutdownController.signal.aborted) {
        shutdownController.abort(new WebError('WEB_ABORTED', 'Web fetch client has been closed.'));
      }
      for (const worker of activeWorkers) {
        void terminateWorker(worker);
      }
      await Promise.allSettled(inFlight);
      while (activeWorkers.size > 0 || pendingTerminations.size > 0) {
        for (const worker of activeWorkers) {
          void terminateWorker(worker);
        }
        await Promise.allSettled(pendingTerminations);
      }
      await agent.close();
    },
  };
}
