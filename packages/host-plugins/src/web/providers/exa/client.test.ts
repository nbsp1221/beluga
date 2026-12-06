import { expect, test, vi } from 'vitest';
import { DEFAULT_EXA_MCP_URL, DEFAULT_EXA_REST_URL, createExaSearchClient } from './client.js';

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
