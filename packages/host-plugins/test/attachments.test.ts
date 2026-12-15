import assert from 'node:assert/strict';
import {
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
  type Provider,
  createAssistantMessageEventStream,
} from '@earendil-works/pi-ai';
import { IMAGE_DATA_OMITTED } from '@flue/runtime';
import { createFlueClient } from '@flue/sdk';
import {
  conversationCatalogSchema,
  sessionSummarySchema,
  trajectoryModelInputResponseSchema,
  trajectoryPageSchema,
} from '@workspace/protocol/host';
import { expect, test } from 'vitest';
import { origin, setupHarness } from './fixtures/harness.js';

// Minimal valid 1x1 transparent PNG.
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function createVisionProvider(captured: Context[]): Provider {
  const model: Model<'openai-responses'> = {
    id: 'fixture',
    name: 'Vision Fixture',
    provider: 'test-read',
    api: 'openai-responses',
    baseUrl: 'https://beluga.example',
    input: ['text', 'image'],
    reasoning: true,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_000,
    maxTokens: 4_000,
  };

  const stream = <T extends Api>(selected: Model<T>, context: Context) => {
    captured.push(context);
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = {
      role: 'assistant',
      api: selected.api,
      provider: selected.provider,
      model: selected.id,
      content: [{ type: 'text', text: 'I can see the attached image.' }],
      usage: {
        input: 10,
        output: 6,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 16,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: Date.now(),
    };
    queueMicrotask(() => {
      stream.push({ type: 'start', partial: message });
      stream.push({ type: 'done', reason: 'stop', message });
    });
    return stream;
  };

  return {
    id: 'test-read',
    name: 'Vision Fixture',
    getModels: () => [model],
    auth: {
      apiKey: {
        name: 'Fixture key',
        resolve: () => Promise.resolve({ type: 'api_key', auth: { apiKey: 'fixture' } }),
      },
    },
    stream,
    streamSimple: stream,
  };
}

test('stores user image attachments, serves bytes behind auth, and redacts base64 in Trajectory', async (context) => {
  const capturedContexts: Context[] = [];
  const { prepareWorkspace, createPreset, fetch, post, getRuntime } = await setupHarness(
    context,
    undefined,
    undefined,
    () => createVisionProvider(capturedContexts),
  );
  const workspace = await prepareWorkspace();
  const preset = await createPreset();

  const created = await post('/api/conversations', {
    workspaceId: workspace.id,
    agentPresetId: preset.id,
    runSettings: { model: 'test-read/fixture', effort: 'high' },
  });
  expect(created.status).toBe(201);
  const session = sessionSummarySchema.parse(await created.json());

  const flue = createFlueClient({
    url: `${origin}/api/conversations/${session.id}`,
    fetch,
  });
  const receipt = await flue.send({
    message: {
      kind: 'user',
      body: '',
      attachments: [
        {
          type: 'image',
          mimeType: 'image/png',
          data: TINY_PNG_BASE64,
          filename: 'ui-bug.png',
        },
      ],
    },
  });
  await flue.wait(receipt);

  // First session title falls back to attachment filename when body is empty.
  const catalog = conversationCatalogSchema.parse(
    await (await fetch(`${origin}/api/conversations`)).json(),
  );
  expect(catalog.sessions.find(({ id }) => id === session.id)?.title).toBe('ui-bug.png');

  // Model provider received the multimodal image block.
  const firstContext = capturedContexts.at(0);
  const userMessage = firstContext?.messages.find((item) => item.role === 'user');
  assert(userMessage);
  assert(Array.isArray(userMessage.content));
  const imagePart = userMessage.content.find((part) => part.type === 'image');
  expect(imagePart).toMatchObject({
    type: 'image',
    mimeType: 'image/png',
    data: TINY_PNG_BASE64,
  });

  // Projected Flue history exposes a hosted attachment URL that returns exact PNG bytes with safe headers.
  const history = await flue.history();
  const projectedUser = history.messages.find((item) => item.role === 'user');
  const filePart = projectedUser?.parts.find((part) => part.type === 'file');
  assert(filePart);
  expect(filePart.mediaType).toBe('image/png');
  expect(filePart.filename).toBe('ui-bug.png');
  assert(filePart.url);

  const download = await fetch(filePart.url);
  expect(download.status).toBe(200);
  expect(download.headers.get('content-type')).toContain('image/png');
  expect(download.headers.get('x-content-type-options')).toBe('nosniff');
  expect(download.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
  const downloadedBytes = Buffer.from(await download.arrayBuffer());
  expect(downloadedBytes.equals(Buffer.from(TINY_PNG_BASE64, 'base64'))).toBe(true);

  // Unauthenticated access to the attachment route is rejected.
  const unauth = await getRuntime().get('http').fetch(new Request(filePart.url));
  expect(unauth.status).toBe(401);

  // Trajectory records attachment summary and keeps base64 redacted in modelInput.
  const page = trajectoryPageSchema.parse(
    await (await fetch(`${origin}/api/conversations/${session.id}/trajectory`)).json(),
  );
  const userRecord = page.requests[0]?.request.records.find((item) => item.kind === 'user');
  expect(userRecord).toMatchObject({
    kind: 'user',
    text: '',
    attachments: [
      { filename: 'ui-bug.png', mimeType: 'image/png', size: downloadedBytes.byteLength },
    ],
  });

  const modelRecord = page.requests[0]?.request.records.find((item) => item.kind === 'assistant');
  assert(modelRecord);
  const inputResp = trajectoryModelInputResponseSchema.parse(
    await (
      await fetch(
        `${origin}/api/conversations/${session.id}/trajectory/${receipt.submissionId}/${modelRecord.id}`,
      )
    ).json(),
  );
  expect(JSON.stringify(inputResp.messages)).toContain(IMAGE_DATA_OMITTED);
  expect(JSON.stringify(inputResp.messages)).not.toContain(TINY_PNG_BASE64);
});
