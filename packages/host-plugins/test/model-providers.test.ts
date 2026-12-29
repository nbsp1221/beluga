import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { createModels } from '@earendil-works/pi-ai';
import { registerSessionResourceCleanup } from '@earendil-works/pi-ai/session-resources';
import { expect, test } from 'vitest';
import { openModelProviders } from '../src/model-providers/adapter.js';

test('discovers models and streams with an API key at the configured HTTP endpoint', async ({
  onTestFinished,
}) => {
  const apiKey = 'test-provider-key';
  const modelId = 'test-model';
  const requests: { method?: string; path?: string; authorization?: string }[] = [];
  const completions: unknown[] = [];
  const endpoint = createServer((request, response) => {
    requests.push({
      method: request.method,
      path: request.url,
      authorization: request.headers.authorization,
    });
    if (request.headers.authorization !== `Bearer ${apiKey}`) {
      response.writeHead(401).end();
    } else if (request.url === '/v1/models') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ data: [{ id: modelId }] }));
    } else if (request.url === '/v1/chat/completions') {
      void json(request).then(
        (body) => {
          completions.push(body);
          const chunk = { id: 'chatcmpl-test', object: 'chat.completion.chunk', model: modelId };
          response.writeHead(200, { 'Content-Type': 'text/event-stream' });
          response.write(
            `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: null }] })}\n\n`,
          );
          response.write(
            `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
          );
          response.end('data: [DONE]\n\n');
        },
        () => response.writeHead(400).end(),
      );
    } else {
      response.writeHead(404).end();
    }
  });

  // An isolated listener on an address excluded by the former three-name allowlist.
  const hostname = '127.0.0.2';
  endpoint.listen(0, hostname);
  onTestFinished(() => {
    endpoint.close();
    endpoint.closeAllConnections();
  });
  await once(endpoint, 'listening');
  const address = endpoint.address();
  assert(address && typeof address !== 'string');

  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-provider-'));
  let closeProviders: (() => void) | undefined;
  onTestFinished(async () => {
    try {
      closeProviders?.();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
  const models = createModels();
  const providers = openModelProviders(
    join(dataDir, 'providers.sqlite'),
    dataDir,
  )((provider) => {
    models.setProvider(provider);
  });
  closeProviders = () => providers.close();

  await providers.connect({
    name: 'HTTP fixture',
    baseUrl: `http://${hostname}:${address.port}/v1`,
    apiKey,
    models: [],
  });
  const compatible = (await providers.list()).find(({ kind }) => kind === 'openai-compatible');
  assert(compatible);
  const model = models.getModel(compatible.id, modelId);
  assert(model);

  const context = {
    messages: [{ role: 'user' as const, content: 'Hello', timestamp: Date.now() }],
  };
  const result = await models.streamSimple(model, context).result();
  expect(result).toMatchObject({ stopReason: 'stop', content: [{ type: 'text', text: 'Hello' }] });
  expect(completions[0]).not.toHaveProperty('max_tokens');
  expect(completions[0]).not.toHaveProperty('max_completion_tokens');

  const limited = await models.streamSimple(model, context, { maxTokens: 64 }).result();
  expect(limited.stopReason).toBe('stop');
  expect(completions[1]).toHaveProperty('max_tokens', 64);
  expect(requests).toEqual([
    { method: 'GET', path: '/v1/models', authorization: `Bearer ${apiKey}` },
    { method: 'POST', path: '/v1/chat/completions', authorization: `Bearer ${apiKey}` },
    { method: 'POST', path: '/v1/chat/completions', authorization: `Bearer ${apiKey}` },
  ]);
});

test('preserves official Codex transport defaults and cleans up session resources on disconnect and close', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-codex-provider-'));
  const registered: Parameters<Parameters<ReturnType<typeof openModelProviders>>[0]>[0][] = [];
  let cleanupCalls = 0;
  const unregisterCleanup = registerSessionResourceCleanup(() => {
    cleanupCalls += 1;
  });

  const models = createModels();
  const providers = openModelProviders(
    join(dataDir, 'providers.sqlite'),
    dataDir,
  )((provider) => {
    registered.push(provider);
    models.setProvider(provider);
  });

  onTestFinished(async () => {
    unregisterCleanup();
    try {
      providers.close();
    } catch {
      // Already closed in the test body.
    }
    await rm(dataDir, { recursive: true, force: true });
  });

  const codex = registered.find((provider) => provider.id === 'openai-codex');
  assert(codex);
  const codexModel = codex.getModels()[0];
  assert(codexModel);

  // Verify codexProvider preserves pi-ai's official 'auto' transport (WebSocket first, then SSE fallback).
  let sawWebSocketUpgrade = false;
  let sawSseFallback = false;
  const endpoint = createServer((_request, response) => {
    sawSseFallback = true;
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'stop after fallback verification' } }));
  });
  endpoint.on('upgrade', (_request, socket) => {
    sawWebSocketUpgrade = true;
    socket.destroy();
  });
  endpoint.listen(0, '127.0.0.1');
  onTestFinished(() => {
    endpoint.close();
    endpoint.closeAllConnections();
  });
  await once(endpoint, 'listening');
  const address = endpoint.address();
  assert(address && typeof address !== 'string');

  const payload = Buffer.from(
    JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-test' } }),
  ).toString('base64');
  const fakeToken = `e30.${payload}.sig`;
  const result = await models
    .streamSimple(
      { ...codexModel, baseUrl: `http://127.0.0.1:${address.port}` },
      { messages: [{ role: 'user', content: 'Hello', timestamp: Date.now() }] },
      { apiKey: fakeToken },
    )
    .result();
  expect(result.stopReason).toBe('error');
  expect(sawWebSocketUpgrade).toBe(true);
  expect(sawSseFallback).toBe(true);

  await providers.setCodexConnected(true);
  expect(cleanupCalls).toBe(0);

  await providers.setCodexConnected(false);
  expect(cleanupCalls).toBe(1);

  providers.close();
  expect(cleanupCalls).toBe(2);
});
