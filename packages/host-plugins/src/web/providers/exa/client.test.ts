import type { Socket } from 'node:net';
import { type RequestListener, createServer } from 'node:http';
import { expect, test, vi } from 'vitest';
import { DEFAULT_EXA_MCP_URL, DEFAULT_EXA_REST_URL, createExaSearchClient } from './client.js';

function serverPort(server: ReturnType<typeof createServer>) {
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected an IP server address.');
  }
  return address.port;
}

function sseResponse(payload: unknown) {
  return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('searches via Exa public MCP over SSE without an API key and normalizes results', async () => {
  const fetchMock = vi.fn<typeof fetch>(() =>
    Promise.resolve(
      sseResponse({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                results: [
                  {
                    url: 'https://beluga.example/docs',
                    title: '  Beluga   Docs ',
                    publishedDate: '2026-12-01',
                    highlights: ['First\n highlight', 'Second highlight'],
                  },
                  {
                    url: 'https://beluga.example/docs',
                    title: 'Duplicate URL',
                  },
                  {
                    url: 'javascript:alert(1)',
                    title: 'Non-HTTP scheme',
                  },
                  {
                    url: 'https://beluga.example/summary',
                    summary: 'Summary fallback text',
                  },
                ],
              }),
            },
          ],
        },
      }),
    ),
  );

  const search = createExaSearchClient({ fetch: fetchMock });
  const result = await search({ query: 'beluga docs', maxResults: 5 });

  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe(DEFAULT_EXA_MCP_URL);
  expect(init?.method).toBe('POST');
  expect(init?.redirect).toBe('error');
  expect(JSON.parse(typeof init?.body === 'string' ? init.body : '')).toEqual({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'web_search_advanced_exa',
      arguments: {
        query: 'beluga docs',
        numResults: 5,
        type: 'auto',
        enableHighlights: true,
      },
    },
  });

  expect(result).toEqual({
    sources: [
      {
        url: 'https://beluga.example/docs',
        title: 'Beluga Docs',
        snippet: 'First highlight … Second highlight',
        publishedAt: '2026-12-01',
      },
      {
        url: 'https://beluga.example/summary',
        snippet: 'Summary fallback text',
      },
    ],
    truncated: false,
  });
});

test('routes to Exa REST API when an API key is configured', async () => {
  const fetchMock = vi.fn<typeof fetch>(() =>
    Promise.resolve(
      Response.json({
        results: [
          {
            url: 'https://api.example/page',
            title: 'API Result',
            highlights: ['Keyed highlight'],
          },
        ],
      }),
    ),
  );

  const search = createExaSearchClient({ apiKey: '  exa-test-key  ', fetch: fetchMock });
  const result = await search({ query: 'exa rest', maxResults: 4 });

  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe(DEFAULT_EXA_REST_URL);
  expect(init?.headers).toEqual({
    'content-type': 'application/json',
    'x-api-key': 'exa-test-key',
  });
  expect(JSON.parse(typeof init?.body === 'string' ? init.body : '')).toEqual({
    query: 'exa rest',
    type: 'auto',
    numResults: 4,
    contents: { highlights: true },
  });
  expect(result.sources).toEqual([
    { url: 'https://api.example/page', title: 'API Result', snippet: 'Keyed highlight' },
  ]);
});

test('handles empty MCP results and classifies rate limits, JSON-RPC errors, and aborts', async () => {
  const emptySearch = createExaSearchClient({
    fetch: () =>
      Promise.resolve(
        Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: { content: [{ type: 'text', text: 'No search results found.' }] },
        }),
      ),
  });
  expect(await emptySearch({ query: 'nothing' })).toEqual({ sources: [], truncated: false });

  const rateLimited = createExaSearchClient({
    fetch: () => Promise.resolve(new Response('Too Many Requests', { status: 429 })),
  });
  await expect(rateLimited({ query: 'busy' })).rejects.toMatchObject({
    code: 'WEB_RATE_LIMITED',
  });

  const rpcFailure = createExaSearchClient({
    fetch: () =>
      Promise.resolve(
        sseResponse({
          jsonrpc: '2.0',
          id: 1,
          result: { isError: true, content: [{ type: 'text', text: 'Rate limit exceeded (429)' }] },
        }),
      ),
  });
  await expect(rpcFailure({ query: 'quota' })).rejects.toMatchObject({
    code: 'WEB_RATE_LIMITED',
  });

  const controller = new AbortController();
  controller.abort();
  const abortedSearch = createExaSearchClient({
    fetch: vi.fn<typeof fetch>(),
  });
  await expect(abortedSearch({ query: 'cancelled' }, controller.signal)).rejects.toMatchObject({
    code: 'WEB_ABORTED',
  });
});

test('rejects malformed REST responses missing results while accepting an empty results array', async () => {
  const malformed = createExaSearchClient({
    apiKey: 'exa-test-key',
    fetch: () => Promise.resolve(Response.json({ message: 'Search temporarily unavailable' })),
  });
  await expect(malformed({ query: 'outage' })).rejects.toMatchObject({
    code: 'WEB_PROVIDER_ERROR',
  });

  const empty = createExaSearchClient({
    apiKey: 'exa-test-key',
    fetch: () => Promise.resolve(Response.json({ results: [] })),
  });
  expect(await empty({ query: 'empty' })).toEqual({ sources: [], truncated: false });
});

async function startLocalServer(
  handler: RequestListener,
  onTestFinished: (fn: () => Promise<void>) => void,
) {
  const openSockets = new Set<Socket>();
  const server = createServer(handler);
  server.on('connection', (socket) => {
    openSockets.add(socket);
    socket.on('close', () => openSockets.delete(socket));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  onTestFinished(async () => {
    for (const socket of openSockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  });
  return serverPort(server);
}

test('finishes SSE MCP searches as soon as the matching response arrives even if the stream stays open', async ({
  onTestFinished,
}) => {
  const port = await startLocalServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n');
    res.write(
      `event: message\ndata: ${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                results: [{ url: 'https://stream.example/ok', title: 'Streamed Result' }],
              }),
            },
          ],
        },
      })}\n\n`,
    );
    // Intentionally keep the SSE response open after sending the matching result.
  }, onTestFinished);

  const search = createExaSearchClient({
    mcpUrl: `http://127.0.0.1:${port}/mcp`,
    timeoutMs: 2_000,
  });

  const result = await search({ query: 'open stream' });
  expect(result).toEqual({
    sources: [{ url: 'https://stream.example/ok', title: 'Streamed Result' }],
    truncated: false,
  });
});

test('classifies caller abort and timeout failures that occur while reading a response body', async ({
  onTestFinished,
}) => {
  let flushedBody: (() => void) | undefined;
  const port = await startLocalServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"results":[');
    flushedBody?.();
  }, onTestFinished);

  const restUrl = `http://127.0.0.1:${port}/search`;

  const abortController = new AbortController();
  flushedBody = () => {
    setTimeout(() => abortController.abort(), 20);
  };
  const abortClient = createExaSearchClient({
    apiKey: 'exa-test-key',
    restUrl,
    timeoutMs: 5_000,
  });
  await expect(
    abortClient({ query: 'cancel mid-body' }, abortController.signal),
  ).rejects.toMatchObject({
    code: 'WEB_ABORTED',
  });

  flushedBody = undefined;
  const timeoutClient = createExaSearchClient({
    apiKey: 'exa-test-key',
    restUrl,
    timeoutMs: 80,
  });
  await expect(timeoutClient({ query: 'timeout mid-body' })).rejects.toMatchObject({
    code: 'WEB_TIMEOUT',
  });
});

test('ignores uncorrelated SSE events before a matching reply and preserves null-ID JSON-RPC errors', async () => {
  const sseWithNoise = [
    'event: message',
    'data: {"jsonrpc":"2.0","error":{"code":-32000,"message":"Transient notice"}}',
    '',
    'event: message',
    'data: {"jsonrpc":"2.0","result":{"content":[]}}',
    '',
    'event: message',
    `data: ${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              results: [{ url: 'https://matched.example/doc', title: 'Matched Result' }],
            }),
          },
        ],
      },
    })}`,
    '',
    '',
  ].join('\n');

  const matchedSearch = createExaSearchClient({
    fetch: () =>
      Promise.resolve(
        new Response(sseWithNoise, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
      ),
  });
  expect(await matchedSearch({ query: 'matched' })).toEqual({
    sources: [{ url: 'https://matched.example/doc', title: 'Matched Result' }],
    truncated: false,
  });

  const standaloneNullIdError = createExaSearchClient({
    fetch: () =>
      Promise.resolve(
        Response.json({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32000, message: 'Rate limit exceeded' },
        }),
      ),
  });
  await expect(standaloneNullIdError({ query: 'null id' })).rejects.toMatchObject({
    code: 'WEB_RATE_LIMITED',
    message: 'Rate limit exceeded',
  });
});

test('parses a large fragmented SSE line in small chunks and rejects asynchronously when apiKey resolver throws', async () => {
  const largeSnippet = 'a'.repeat(120_000);
  const sseText = `event: message\ndata: ${JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result: {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            results: [
              {
                url: 'https://chunked.example/page',
                title: 'Chunked Page',
                highlights: [largeSnippet],
              },
            ],
          }),
        },
      ],
    },
  })}\n\n`;
  const bytes = Buffer.from(sseText, 'utf8');

  const fragmented = createExaSearchClient({
    fetch: () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (let offset = 0; offset < bytes.length; offset += 1024) {
                controller.enqueue(bytes.subarray(offset, offset + 1024));
              }
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
      ),
  });
  const result = await fragmented({ query: 'fragmented' });
  expect(result.sources[0]?.url).toBe('https://chunked.example/page');
  expect(result.sources[0]?.snippet?.length).toBe(120_000);

  const throwingResolver = createExaSearchClient({
    apiKey: () => {
      throw new Error('Credential store locked');
    },
    fetch: vi.fn<typeof fetch>(),
  });
  let caught: unknown;
  const promise = throwingResolver({ query: 'locked' }).catch((error: unknown) => {
    caught = error;
  });
  await promise;
  expect(caught).toBeInstanceOf(Error);
  expect(caught instanceof Error ? caught.message : '').toBe('Credential store locked');
});
