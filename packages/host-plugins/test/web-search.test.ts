import assert from 'node:assert/strict';
import { agentPresetsSchema } from '@workspace/protocol/host';
import { expect, test, vi } from 'vitest';
import { webSearchCapability } from '../src/agent-capabilities/web/search/host.js';
import { createWebHost } from '../src/web/host.js';
import { createExaWebSearchHost } from '../src/web/providers/exa/host.js';
import { origin, readTrajectory, resultText, setupHarness } from './fixtures/harness.js';

test('exposes web_search only when enabled on the preset and runs through the web service', async (context) => {
  const fetchMock = vi.fn<typeof fetch>(() =>
    Promise.resolve(
      new Response(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  results: [
                    {
                      url: 'https://beluga.example/release',
                      title: 'Beluga Release Notes',
                      highlights: ['Plugin-composed web search is available.'],
                      publishedDate: '2026-12-04',
                    },
                  ],
                }),
              },
            ],
          },
        })}\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
    ),
  );

  const { prepareWorkspace, fetch, createPreset, create, observed, sdk } = await setupHarness(
    context,
    [webSearchCapability],
    undefined,
    undefined,
    [createWebHost(), createExaWebSearchHost({ apiKey: undefined, fetch: fetchMock })],
  );
  const workspace = await prepareWorkspace();

  async function sendPayload(sessionId: string, body: string) {
    const client = sdk(sessionId);
    const before = observed.length;
    const receipt = await client.send({
      message: { kind: 'user', body },
      idempotencyKey: crypto.randomUUID(),
      signal: context.signal,
    });
    await client.wait(receipt, { signal: context.signal });
    return observed.slice(before);
  }

  const catalog = agentPresetsSchema.parse(
    await (await fetch(origin + '/api/agent-presets')).json(),
  );
  const webCapability = catalog.capabilities.find(({ id }) => id === 'web.search');
  expect(webCapability).toMatchObject({
    id: 'web.search',
    name: 'Web search',
  });
  expect(webCapability?.access).toBeUndefined();

  const withoutSearch = await createPreset([]);
  const offlineSession = await create(workspace.id, withoutSearch.id);
  const offlineTurn = await sendPayload(
    offlineSession.id,
    JSON.stringify({ tool: 'web_search', queries: ['blocked'] }),
  );
  expect(offlineTurn[0].toolNames).not.toContain('web_search');
  expect(offlineTurn[0].instructions).not.toContain('Use web_search');
  expect(fetchMock).not.toHaveBeenCalled();

  const withSearch = await createPreset(['web.search']);
  const searchSession = await create(workspace.id, withSearch.id);
  const searchTurn = await sendPayload(
    searchSession.id,
    JSON.stringify({ tool: 'web_search', queries: ['beluga release notes'] }),
  );
  expect(searchTurn[0].toolNames).toContain('web_search');
  expect(searchTurn[0].instructions).toContain('Use web_search');
  expect(fetchMock).toHaveBeenCalledTimes(1);

  const toolResult = searchTurn.find((request) => request.result)?.result;
  assert(toolResult);
  expect(resultText(toolResult)).toContain(
    '- [Beluga Release Notes](https://beluga.example/release) — Plugin-composed web search is available. (2026-12-04)',
  );

  const requests = await readTrajectory(
    fetch(`${origin}/api/conversations/${searchSession.id}/trajectory`),
  );
  expect(
    requests.some((request) =>
      request.records.some((record) => record.kind === 'tool' && record.name === 'web_search'),
    ),
  ).toBe(true);
});
