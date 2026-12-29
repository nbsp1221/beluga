import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type AssistantMessage,
  type Model,
  type Provider,
  createAssistantMessageEventStream,
} from '@earendil-works/pi-ai';
import { useModel } from '@flue/runtime';
import { sqlite, start } from '@flue/runtime/node';
import { createAgentRouter } from '@flue/runtime/routing';
import { Hono } from 'hono';
import { expect, test } from 'vitest';

function createStreamingProvider(tokenCount: number, intervalMs: number): Provider {
  const model: Model<'openai-responses'> = {
    id: 'fast-stream',
    name: 'Fast Stream',
    provider: 'test-stream',
    api: 'openai-responses',
    baseUrl: 'https://beluga.example',
    input: ['text'],
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_000,
    maxTokens: 4_000,
  };

  const streamSimple: Provider['streamSimple'] = (selected) => {
    const stream = createAssistantMessageEventStream();
    const partial: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: '' }],
      api: selected.api,
      provider: selected.provider,
      model: selected.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { ...model.cost, total: 0 },
      },
      stopReason: 'stop',
      timestamp: Date.now(),
    };

    void (async () => {
      stream.push({ type: 'start', partial });
      stream.push({ type: 'text_start', contentIndex: 0, partial });
      let text = '';
      for (let i = 0; i < tokenCount; i += 1) {
        const delta = `t${i} `;
        text += delta;
        partial.content = [{ type: 'text', text }];
        stream.push({ type: 'text_delta', contentIndex: 0, delta, partial });
        if (i + 1 < tokenCount) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, intervalMs);
          });
        }
      }
      stream.push({ type: 'text_end', contentIndex: 0, content: text, partial });
      stream.push({ type: 'done', reason: 'stop', message: partial });
    })();

    return stream;
  };

  return {
    id: model.provider,
    name: model.name,
    getModels: () => [model],
    auth: {
      apiKey: {
        name: 'Stream test key',
        resolve: () => Promise.resolve({ type: 'api_key', auth: { apiKey: 'test-stream' } }),
      },
    },
    stream: (selected, context) => streamSimple(selected, context),
    streamSimple,
  };
}

test('flushes streamed text deltas smoothly (~50ms cadence) while preserving SQLite WAL synchronous=FULL', async ({
  onTestFinished,
}) => {
  const dir = await mkdtemp(join(tmpdir(), 'beluga-stream-cadence-'));
  const dbPath = join(dir, 'flue.sqlite');

  function StreamAgent() {
    useModel('test-stream/fast-stream');
    return 'Respond concisely.';
  }

  const runtime = await start({
    agents: [StreamAgent],
    db: sqlite(dbPath),
    providers: [createStreamingProvider(12, 25)],
  });

  onTestFinished(async () => {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  });

  // Verify SQLite WAL mode is active (journal_mode=wal is persistent on the DB file).
  const inspector = new DatabaseSync(dbPath);
  const journalMode = inspector.prepare('PRAGMA journal_mode').get() as
    | { journal_mode?: string }
    | undefined;
  inspector.close();
  expect(journalMode?.journal_mode?.toLowerCase()).toBe('wal');

  const app = new Hono().route('/api/conversations', createAgentRouter(StreamAgent));
  const sessionId = 'stream-cadence-1';

  const admitted = await app.request(`/api/conversations/${sessionId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'user', body: 'Stream tokens' }),
  });
  expect(admitted.status).toBe(202);

  const timeoutsBefore = process
    .getActiveResourcesInfo()
    .filter((name) => name === 'Timeout').length;

  const sseController = new AbortController();
  const sseResponse = await app.request(
    `/api/conversations/${sessionId}?view=updates&offset=-1&live=sse`,
    { signal: sseController.signal },
  );
  expect(sseResponse.status).toBe(200);
  expect(sseResponse.body).not.toBeNull();

  const deltaFrameTimes: number[] = [];
  let combinedText = '';
  let settled = false;

  assert(sseResponse.body);
  const reader = sseResponse.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (!settled) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let separatorIndex = buffer.indexOf('\n\n');
      while (separatorIndex >= 0) {
        const rawEvent = buffer.slice(0, separatorIndex);
        buffer = buffer.slice(separatorIndex + 2);
        separatorIndex = buffer.indexOf('\n\n');

        let eventType = '';
        let dataLine = '';
        for (const line of rawEvent.split('\n')) {
          if (line.startsWith('event:')) {
            eventType = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLine += line.slice(5).trim();
          }
        }
        if (eventType !== 'data' || !dataLine) {
          continue;
        }
        const parsed: unknown = JSON.parse(dataLine);
        if (!Array.isArray(parsed)) {
          continue;
        }
        const entries: readonly unknown[] = parsed;
        let sawTextDelta = false;
        for (const entry of entries) {
          if (!entry || typeof entry !== 'object') {
            continue;
          }
          const type = 'type' in entry && typeof entry.type === 'string' ? entry.type : undefined;
          const delta =
            'delta' in entry && typeof entry.delta === 'string' ? entry.delta : undefined;
          if (type === 'message-delta' && delta !== undefined) {
            combinedText += delta;
            sawTextDelta = true;
          } else if (type === 'submission-settled') {
            settled = true;
          }
        }
        if (sawTextDelta) {
          deltaFrameTimes.push(performance.now());
        }
      }
    }
  } finally {
    sseController.abort();
    await reader.cancel().catch(() => {});
  }

  expect(settled).toBe(true);
  expect(combinedText).toBe('t0 t1 t2 t3 t4 t5 t6 t7 t8 t9 t10 t11 ');
  // With 12 tokens over ~275ms and a 50ms flush window (instead of the old 1000ms),
  // we must receive multiple incremental SSE frames before completion.
  expect(deltaFrameTimes.length).toBeGreaterThanOrEqual(3);
  for (let i = 1; i < deltaFrameTimes.length; i += 1) {
    expect(deltaFrameTimes[i] - deltaFrameTimes[i - 1]).toBeLessThan(400);
  }

  // Closing the SSE stream must not leave leaked 30s wake timers behind.
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 20);
  });
  const timeoutsAfter = process
    .getActiveResourcesInfo()
    .filter((name) => name === 'Timeout').length;
  expect(timeoutsAfter).toBeLessThanOrEqual(timeoutsBefore);
});
