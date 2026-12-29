import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

test('preserves official Codex transport defaults, lets in-flight streams finish on disconnect, and cleans up on close', async ({
  onTestFinished,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'beluga-codex-provider-'));
  const codexHome = join(dataDir, 'codex-home');
  const payload = Buffer.from(
    JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-test' } }),
  ).toString('base64');
  const fakeToken = `e30.${payload}.sig`;
  await mkdir(codexHome, { recursive: true });
  await writeFile(
    join(codexHome, 'auth.json'),
    JSON.stringify({ tokens: { access_token: fakeToken } }),
    'utf8',
  );

  const registered: Parameters<Parameters<ReturnType<typeof openModelProviders>>[0]>[0][] = [];
  let cleanupCalls = 0;
  const unregisterCleanup = registerSessionResourceCleanup(() => {
    cleanupCalls += 1;
  });

  const models = createModels();
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  let providers: ReturnType<ReturnType<typeof openModelProviders>>;
  try {
    providers = openModelProviders(
      join(dataDir, 'providers.sqlite'),
      dataDir,
    )((provider) => {
      registered.push(provider);
      models.setProvider(provider);
    });
  } finally {
    if (previousCodexHome === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = previousCodexHome;
    }
  }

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

  // Verify codexProvider preserves pi-ai's official 'auto' transport (WebSocket first, then SSE fallback)
  // using the isolated CODEX_HOME auth.json without depending on any host machine login.
  let upgradeMode: 'reject' | 'stream' = 'reject';
  let upgradeCount = 0;
  let sseFallbackCount = 0;
  let activeStreamReady!: () => void;
  const activeStreamReadyPromise = new Promise<void>((resolve) => {
    activeStreamReady = resolve;
  });
  let finishActiveStream!: () => void;
  const finishActiveStreamPromise = new Promise<void>((resolve) => {
    finishActiveStream = resolve;
  });

  const endpoint = createServer((_request, response) => {
    sseFallbackCount += 1;
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'stop after fallback verification' } }));
  });
  endpoint.on('upgrade', (request, socket) => {
    upgradeCount += 1;
    if (upgradeMode === 'reject') {
      socket.destroy();
      return;
    }
    const key = request.headers['sec-websocket-key'];
    assert(typeof key === 'string');
    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.once('data', () => {
      activeStreamReady();
      void finishActiveStreamPromise.then(() => {
        if (socket.destroyed) {
          return;
        }
        const events = [
          {
            type: 'response.output_item.added',
            item: {
              type: 'message',
              id: 'msg_1',
              role: 'assistant',
              status: 'in_progress',
              content: [],
            },
          },
          {
            type: 'response.content_part.added',
            part: { type: 'output_text', text: '' },
          },
          { type: 'response.output_text.delta', delta: 'Still alive' },
          {
            type: 'response.output_item.done',
            item: {
              type: 'message',
              id: 'msg_1',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'Still alive' }],
            },
          },
          {
            type: 'response.completed',
            response: {
              id: 'resp_1',
              status: 'completed',
              usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
            },
          },
        ];
        for (const event of events) {
          socket.write(encodeWsTextFrame(JSON.stringify(event)));
        }
      });
    });
  });
  endpoint.listen(0, '127.0.0.1');
  onTestFinished(() => {
    endpoint.close();
    endpoint.closeAllConnections();
  });
  await once(endpoint, 'listening');
  const address = endpoint.address();
  assert(address && typeof address !== 'string');

  const testModel = { ...codexModel, baseUrl: `http://127.0.0.1:${address.port}` };
  const context = {
    messages: [{ role: 'user' as const, content: 'Hello', timestamp: Date.now() }],
  };

  const fallbackResult = await models.streamSimple(testModel, context).result();
  expect(fallbackResult.stopReason).toBe('error');
  expect(upgradeCount).toBe(1);
  expect(sseFallbackCount).toBe(1);

  // Disconnecting Codex while a WebSocket response is in-flight must let it finish cleanly
  // while rejecting subsequent requests; cleanupSessionResources runs on host close().
  upgradeMode = 'stream';
  const inFlight = models.streamSimple(testModel, context, { sessionId: 'codex-in-flight' });
  await activeStreamReadyPromise;

  await providers.setCodexConnected(false);
  expect(cleanupCalls).toBe(0);

  finishActiveStream();
  const completed = await inFlight.result();
  expect(completed).toMatchObject({
    stopReason: 'stop',
    content: [{ type: 'text', text: 'Still alive' }],
  });

  // New requests after disconnect are rejected before opening a socket or HTTP fallback.
  const rejected = await models
    .streamSimple(testModel, context, { sessionId: 'codex-after' })
    .result();
  expect(rejected.stopReason).toBe('error');
  expect(upgradeCount).toBe(2);
  expect(sseFallbackCount).toBe(1);

  providers.close();
  expect(cleanupCalls).toBe(1);
});
