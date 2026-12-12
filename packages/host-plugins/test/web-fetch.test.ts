import assert from 'node:assert/strict';
import { agentPresetsSchema } from '@workspace/protocol/host';
import { expect, test, vi } from 'vitest';
import type { HttpFetchTransport } from '../src/web/providers/http/client.js';
import { webFetchCapability } from '../src/agent-capabilities/web/fetch/host.js';
import { createWebHost } from '../src/web/host.js';
import { createHttpWebFetchHost } from '../src/web/providers/http/host.js';
import { origin, readTrajectory, resultText, setupHarness } from './fixtures/harness.js';

test('exposes web_fetch only when enabled on the preset and runs through the web service', async (context) => {
  const fetchMock = vi.fn<HttpFetchTransport>(() =>
    Promise.resolve(
      new Response(
        `<!doctype html><html><head><title>Beluga Docs</title></head><body><main><article><h1>Beluga Docs</h1><p>Direct HTTP fetch with SSRF protection.</p></article></main></body></html>`,
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
      ),
    ),
  );

  const { prepareWorkspace, fetch, createPreset, create, observed, sdk } = await setupHarness(
    context,
    [webFetchCapability],
    undefined,
    undefined,
    [createWebHost(), createHttpWebFetchHost({ fetch: fetchMock })],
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
  const fetchCap = catalog.capabilities.find(({ id }) => id === 'web.fetch');
  expect(fetchCap).toMatchObject({
    id: 'web.fetch',
    name: 'Web fetch',
  });
  expect(fetchCap?.access).toBeUndefined();

  const withoutFetch = await createPreset([]);
  const offlineSession = await create(workspace.id, withoutFetch.id);
  const offlineTurn = await sendPayload(
    offlineSession.id,
    JSON.stringify({ tool: 'web_fetch', url: 'https://beluga.example/docs' }),
  );
  expect(offlineTurn[0].toolNames).not.toContain('web_fetch');
  expect(offlineTurn[0].instructions).not.toContain('Use web_fetch');
  expect(fetchMock).not.toHaveBeenCalled();

  const withFetch = await createPreset(['web.fetch']);
  const fetchSession = await create(workspace.id, withFetch.id);
  const fetchTurn = await sendPayload(
    fetchSession.id,
    JSON.stringify({ tool: 'web_fetch', url: 'https://beluga.example/docs' }),
  );
  expect(fetchTurn[0].toolNames).toContain('web_fetch');
  expect(fetchTurn[0].instructions).toContain('Use web_fetch');
  expect(fetchMock).toHaveBeenCalledTimes(1);

  const toolResult = fetchTurn.find((request) => request.result)?.result;
  assert(toolResult);
  expect(resultText(toolResult)).toContain('URL: https://beluga.example/docs');
  expect(resultText(toolResult)).toContain('Title: Beluga Docs');
  expect(resultText(toolResult)).toContain('Direct HTTP fetch with SSRF protection.');

  const blockedTurn = await sendPayload(
    fetchSession.id,
    JSON.stringify({ tool: 'web_fetch', url: 'http://127.0.0.1:8917/api/status' }),
  );
  const blockedResult = blockedTurn.find((request) => request.result)?.result;
  assert(blockedResult);
  expect(blockedResult.isError).toBe(true);
  expect(resultText(blockedResult)).toMatch(/blocked/i);
  expect(fetchMock).toHaveBeenCalledTimes(1);

  const requests = await readTrajectory(
    fetch(`${origin}/api/conversations/${fetchSession.id}/trajectory`),
  );
  expect(
    requests.some((request) =>
      request.records.some((record) => record.kind === 'tool' && record.name === 'web_fetch'),
    ),
  ).toBe(true);
});
