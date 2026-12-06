import * as v from 'valibot';
import {
  WebError,
  type WebSearchRequest,
  type WebSearchResult,
  type WebSearchSource,
} from '../../contract.js';

export const DEFAULT_EXA_MCP_URL = 'https://mcp.exa.ai/mcp?tools=web_search_advanced_exa';
export const DEFAULT_EXA_REST_URL = 'https://api.exa.ai/search';
const DEFAULT_TIMEOUT_MS = 25_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_NUM_RESULTS = 10;

export interface ExaSearchOptions {
  apiKey?: string | (() => string | undefined);
  mcpUrl?: string;
  restUrl?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const exaResultItemSchema = v.object({
  url: v.string(),
  title: v.optional(v.nullable(v.string())),
  publishedDate: v.optional(v.nullable(v.string())),
  highlights: v.optional(v.nullable(v.array(v.string()))),
  summary: v.optional(v.nullable(v.string())),
  text: v.optional(v.nullable(v.string())),
});

const exaPayloadSchema = v.object({
  results: v.optional(v.array(exaResultItemSchema)),
});

const mcpContentBlockSchema = v.object({
  type: v.string(),
  text: v.optional(v.string()),
});

const mcpEnvelopeSchema = v.object({
  result: v.optional(
    v.object({
      content: v.optional(v.array(mcpContentBlockSchema)),
      isError: v.optional(v.boolean()),
    }),
  ),
  error: v.optional(
    v.object({
      code: v.optional(v.number()),
      message: v.optional(v.string()),
    }),
  ),
});

function collapseWhitespace(value: string) {
  return value.replace(/\s+/g, ' ').trim();
}

function isHttpUrl(raw: string) {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function extractSnippet(item: v.InferOutput<typeof exaResultItemSchema>) {
  const highlights = item.highlights?.map(collapseWhitespace).filter(Boolean) ?? [];
  if (highlights.length > 0) {
    return highlights.join(' … ');
  }
  const summary = item.summary ? collapseWhitespace(item.summary) : '';
  if (summary) {
    return summary;
  }
  const text = item.text ? collapseWhitespace(item.text) : '';
  return text || undefined;
}

function normalizeExaResults(raw: unknown): WebSearchResult {
  const parsed = v.safeParse(exaPayloadSchema, raw);
  if (!parsed.success) {
    throw new WebError('WEB_PROVIDER_ERROR', 'Exa returned an unexpected search response shape.');
  }

  const seen = new Set<string>();
  const sources: WebSearchSource[] = [];
  for (const item of parsed.output.results ?? []) {
    const url = item.url.trim();
    if (!url || !isHttpUrl(url) || seen.has(url)) {
      continue;
    }
    seen.add(url);
    const title = item.title ? collapseWhitespace(item.title) : undefined;
    const snippet = extractSnippet(item);
    const publishedAt = item.publishedDate ? item.publishedDate.trim() : undefined;
    sources.push({
      url,
      ...(title ? { title } : {}),
      ...(snippet ? { snippet } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    });
  }

  return { sources, truncated: false };
}

async function readBoundedText(response: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new WebError('WEB_PROVIDER_ERROR', 'Exa search response exceeded the size limit.');
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new WebError('WEB_PROVIDER_ERROR', 'Exa search response exceeded the size limit.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, total).toString('utf8');
}

function parseSseJsonPayloads(body: string): unknown[] {
  const payloads: unknown[] = [];
  let dataLines: string[] = [];

  function flush() {
    if (dataLines.length === 0) {
      return;
    }
    const raw = dataLines.join('\n').trim();
    dataLines = [];
    if (!raw || raw === '[DONE]') {
      return;
    }
    try {
      payloads.push(JSON.parse(raw));
    } catch {
      // Ignore non-JSON SSE control/keepalive lines.
    }
  }

  for (const line of body.split(/\r?\n/)) {
    if (line === '') {
      flush();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  flush();
  return payloads;
}

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function isRateLimitMessage(message: string) {
  return /\b429\b|rate\s*limit|too many requests|quota/i.test(message);
}

function decodeMcpResponse(body: string, contentType: string): WebSearchResult {
  const candidates = contentType.includes('text/event-stream')
    ? parseSseJsonPayloads(body)
    : [parseJsonSafe(body)];

  let envelope: v.InferOutput<typeof mcpEnvelopeSchema> | undefined;
  for (const candidate of candidates) {
    const parsed = v.safeParse(mcpEnvelopeSchema, candidate);
    if (parsed.success && (parsed.output.result || parsed.output.error)) {
      envelope = parsed.output;
    }
  }

  if (!envelope) {
    throw new WebError('WEB_PROVIDER_ERROR', 'Exa MCP returned an unreadable response.');
  }
  if (envelope.error) {
    const message = envelope.error.message?.trim() || 'Exa MCP search failed.';
    throw new WebError(
      isRateLimitMessage(message) ? 'WEB_RATE_LIMITED' : 'WEB_PROVIDER_ERROR',
      message,
    );
  }

  const text = (envelope.result?.content ?? [])
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text ?? '')
    .join('\n')
    .trim();

  if (envelope.result?.isError) {
    const message = text || 'Exa MCP returned an error.';
    throw new WebError(
      isRateLimitMessage(message) ? 'WEB_RATE_LIMITED' : 'WEB_PROVIDER_ERROR',
      message,
    );
  }

  if (!text || /^No search results found\b/i.test(text)) {
    return { sources: [], truncated: false };
  }

  const payload = parseJsonSafe(text);
  if (payload === undefined) {
    throw new WebError('WEB_PROVIDER_ERROR', 'Exa MCP returned non-JSON search content.');
  }
  return normalizeExaResults(payload);
}

function classifyHttpError(status: number, body: string): WebError {
  const detail = collapseWhitespace(body).slice(0, 240);
  if (status === 429) {
    return new WebError(
      'WEB_RATE_LIMITED',
      detail
        ? `Exa search rate limit exceeded: ${detail}`
        : 'Exa search rate limit exceeded. Try again shortly or configure EXA_API_KEY.',
    );
  }
  if (status === 401 || status === 403) {
    return new WebError(
      'WEB_PROVIDER_ERROR',
      `Exa rejected authentication (HTTP ${status}). Check EXA_API_KEY.`,
    );
  }
  return new WebError(
    'WEB_PROVIDER_ERROR',
    detail
      ? `Exa search failed (HTTP ${status}): ${detail}`
      : `Exa search failed (HTTP ${status}).`,
  );
}

async function runRequest(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<Response> {
  if (callerSignal?.aborted) {
    throw new WebError('WEB_ABORTED', 'Web search was aborted.');
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;

  try {
    return await fetchImpl(url, { ...init, redirect: 'error', signal });
  } catch (error) {
    if (error instanceof WebError) {
      throw error;
    }
    if (callerSignal?.aborted) {
      throw new WebError('WEB_ABORTED', 'Web search was aborted.', { cause: error });
    }
    if (timeoutSignal.aborted) {
      throw new WebError('WEB_TIMEOUT', `Exa search timed out after ${timeoutMs}ms.`, {
        cause: error,
      });
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new WebError('WEB_PROVIDER_ERROR', `Exa search network error: ${reason}`, {
      cause: error,
    });
  }
}

export function createExaSearchClient(options: ExaSearchOptions = {}) {
  const fetchImpl = options.fetch ?? fetch;
  const mcpUrl = options.mcpUrl ?? DEFAULT_EXA_MCP_URL;
  const restUrl = options.restUrl ?? DEFAULT_EXA_REST_URL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  function resolveApiKey() {
    const raw = typeof options.apiKey === 'function' ? options.apiKey() : options.apiKey;
    return raw?.trim() || undefined;
  }

  return async function search(
    request: WebSearchRequest,
    signal?: AbortSignal,
  ): Promise<WebSearchResult> {
    const numResults = request.maxResults ?? DEFAULT_NUM_RESULTS;
    const apiKey = resolveApiKey();

    if (apiKey) {
      const response = await runRequest(
        fetchImpl,
        restUrl,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': apiKey,
          },
          body: JSON.stringify({
            query: request.query,
            type: 'auto',
            numResults,
            contents: { highlights: true },
          }),
        },
        signal,
        timeoutMs,
      );
      const body = await readBoundedText(response);
      if (!response.ok) {
        throw classifyHttpError(response.status, body);
      }
      const payload = parseJsonSafe(body);
      if (payload === undefined) {
        throw new WebError('WEB_PROVIDER_ERROR', 'Exa REST API returned invalid JSON.');
      }
      return normalizeExaResults(payload);
    }

    const response = await runRequest(
      fetchImpl,
      mcpUrl,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'accept': 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'web_search_advanced_exa',
            arguments: {
              query: request.query,
              numResults,
              type: 'auto',
              enableHighlights: true,
            },
          },
        }),
      },
      signal,
      timeoutMs,
    );
    const body = await readBoundedText(response);
    if (!response.ok) {
      throw classifyHttpError(response.status, body);
    }
    return decodeMcpResponse(body, response.headers.get('content-type') ?? '');
  };
}
