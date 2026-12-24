import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type AssistantMessage,
  type Provider,
  createAssistantMessageEventStream,
} from '@earendil-works/pi-ai';
import { instrument } from '@flue/runtime';
import {
  type TrajectoryRecord,
  conversationUsageSchema,
  trajectoryModelInputResponseSchema,
} from '@workspace/protocol/host';
import { Hono } from 'hono';
import { expect, test } from 'vitest';
import { mountTrajectoryRoutes } from '../src/trajectory/http.js';
import { createTrajectoryStore } from '../src/trajectory/store.js';
import { origin, readTrajectory, setupHarness } from './fixtures/harness.js';
import { fixtureProvider } from './fixtures/model-provider.js';

test.for(['allowed', 'cancelled'] as const)(
  'records the model step and commits its input only after execution is allowed (%s)',
  async (execution, context) => {
    let reportTurnId!: (turnId: string) => void;
    const reached = new Promise<string>((resolve) => {
      reportTurnId = resolve;
    });
    let releaseModel!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseModel = resolve;
    });
    const harness = await setupHarness(context, []);
    const instructions = 'TRAJECTORY_WORKSPACE_RULE';
    await writeFile(join(harness.project, 'AGENTS.md'), instructions);
    const workspace = await harness.prepareWorkspace();
    const preset = await harness.createPreset(['agent-instructions']);
    const { id } = await harness.create(workspace.id, preset.id);
    const client = harness.sdk(id);
    const url = `${origin}/api/conversations/${id}/trajectory`;
    const dispose = instrument({
      observe() {},
      dispose() {},
      async interceptor(operation, _context, next) {
        if (operation.type === 'model') {
          reportTurnId(operation.turnId);
          await held;
        }
        return next();
      },
    });
    try {
      const receipt = await client.send({ message: { kind: 'user', body: 'Review these notes' } });
      const settled = Promise.allSettled([client.wait(receipt, { signal: context.signal })]);
      const turnId = await Promise.race([
        reached,
        settled.then(() => {
          throw new Error('Model interceptor was not reached');
        }),
      ]);
      const cancelled = execution === 'cancelled';
      const aborted = cancelled && (await client.abort()).aborted;
      expect(aborted).toBe(cancelled);
      releaseModel();
      const [result] = await settled;
      const [turn] = await readTrajectory(harness.fetch(url));
      const input = await harness.fetch(`${url}/${turn.id}/model:${turnId}`);

      expect(result.status).toBe(cancelled ? 'rejected' : 'fulfilled');
      expect(harness.observed).toHaveLength(cancelled ? 0 : 1);
      expect(
        harness.observed.some(({ workspaceInstructions }) =>
          workspaceInstructions.includes(instructions),
        ),
      ).toBe(!cancelled);
      expect(turn.status).toBe(cancelled ? 'interrupted' : 'completed');
      expect(turn.records.map(({ kind }) => kind)).toEqual(
        cancelled ? ['user', 'assistant'] : ['system', 'user', 'context', 'assistant'],
      );
      expect(turn.records.at(-1)).toMatchObject({
        id: `model:${turnId}`,
        kind: 'assistant',
        inputAvailable: !cancelled,
        status: cancelled ? 'interrupted' : 'completed',
      });
      expect(input.status).toBe(cancelled ? 404 : 200);
      const messages = input.ok
        ? trajectoryModelInputResponseSchema.parse(await input.json()).messages
        : [];
      expect(JSON.stringify(messages).includes(instructions)).toBe(!cancelled);
    } finally {
      releaseModel();
      await dispose();
    }
  },
);

test('keeps confirmed model input when cancelled during provider authentication', async (context) => {
  let reportAuthStarted!: () => void;
  const authStarted = new Promise<void>((resolve) => {
    reportAuthStarted = resolve;
  });
  let releaseAuth!: () => void;
  const authHeld = new Promise<void>((resolve) => {
    releaseAuth = resolve;
  });
  const harness = await setupHarness(context, [], undefined, (observed, beforeToolCall) => {
    const provider = fixtureProvider(observed, beforeToolCall);
    const apiKey = provider.auth.apiKey;
    if (!apiKey) {
      throw new Error('Expected fixture credential resolver');
    }
    return {
      ...provider,
      auth: {
        apiKey: {
          ...apiKey,
          async resolve(options) {
            reportAuthStarted();
            await authHeld;
            return apiKey.resolve(options);
          },
        },
      },
    };
  });

  const instructions = 'TRAJECTORY_RULE_CONFIRMED_BEFORE_AUTH';
  await writeFile(join(harness.project, 'AGENTS.md'), instructions);
  const workspace = await harness.prepareWorkspace();
  const preset = await harness.createPreset(['agent-instructions']);
  const { id } = await harness.create(workspace.id, preset.id);
  const client = harness.sdk(id);
  const url = `${origin}/api/conversations/${id}/trajectory`;

  try {
    const receipt = await client.send({ message: { kind: 'user', body: 'Review these notes' } });
    const settled = Promise.allSettled([client.wait(receipt, { signal: context.signal })]);
    await Promise.race([
      authStarted,
      settled.then(() => {
        throw new Error('Provider authentication was not reached');
      }),
    ]);
    const [activeTurn] = await readTrajectory(harness.fetch(url));
    const activeModel = activeTurn.records.at(-1);
    expect(activeModel).toMatchObject({ kind: 'assistant', status: 'in-progress' });
    const inputUrl = `${url}/${activeTurn.id}/${activeModel?.id}`;
    expect((await harness.fetch(inputUrl)).status).toBe(200);

    expect((await client.abort()).aborted).toBe(true);
    releaseAuth();
    expect((await settled)[0].status).toBe('rejected');
    expect(harness.observed).toHaveLength(0);

    const [turn] = await readTrajectory(harness.fetch(url));
    expect(turn.status).toBe('interrupted');
    expect(turn.records.map(({ kind }) => kind)).toEqual([
      'system',
      'user',
      'context',
      'assistant',
    ]);
    const model = turn.records.at(-1);
    expect(model).toMatchObject({
      id: activeModel?.id,
      kind: 'assistant',
      inputAvailable: true,
      status: 'interrupted',
    });
    const input = await harness.fetch(inputUrl);
    expect(input.status).toBe(200);
    const { messages } = trajectoryModelInputResponseSchema.parse(await input.json());
    expect(JSON.stringify(messages)).toContain(instructions);
  } finally {
    releaseAuth();
  }
});

test('preserves prototype methods when observing a class-based model provider', async (context) => {
  class ClassFixtureProvider implements Provider {
    readonly #inner: Provider;

    constructor(inner: Provider) {
      this.#inner = inner;
    }

    get id() {
      return this.#inner.id;
    }

    get name() {
      return this.#inner.name;
    }

    get auth() {
      return this.#inner.auth;
    }

    getModels() {
      return this.#inner.getModels();
    }

    stream(...args: Parameters<Provider['stream']>) {
      return this.#inner.stream(...args);
    }

    streamSimple(...args: Parameters<Provider['streamSimple']>) {
      return this.#inner.streamSimple(...args);
    }
  }

  const harness = await setupHarness(context, [], undefined, (observed, beforeToolCall) => {
    return new ClassFixtureProvider(fixtureProvider(observed, beforeToolCall));
  });
  const workspace = await harness.prepareWorkspace();
  const preset = await harness.createPreset([]);
  const { id } = await harness.create(workspace.id, preset.id);

  await harness.turn(id, 'Say hello');
  expect(harness.observed).toHaveLength(1);
  const [turn] = await readTrajectory(
    harness.fetch(`${origin}/api/conversations/${id}/trajectory`),
  );
  expect(turn.records.at(-1)).toMatchObject({
    kind: 'assistant',
    inputAvailable: true,
    status: 'completed',
  });
});

test('preserves model catalog when observing a frozen model provider', async (context) => {
  const harness = await setupHarness(context, [], undefined, (observed, beforeToolCall) => {
    const base = fixtureProvider(observed, beforeToolCall);
    const apiKey = base.auth.apiKey ? Object.freeze({ ...base.auth.apiKey }) : undefined;
    const auth = Object.freeze({ ...base.auth, ...(apiKey ? { apiKey } : {}) });
    return Object.freeze({ ...base, auth });
  });
  const workspace = await harness.prepareWorkspace();
  const preset = await harness.createPreset([]);
  const { id } = await harness.create(workspace.id, preset.id);

  await harness.turn(id, 'Say hello from frozen provider');
  expect(harness.observed).toHaveLength(1);
  const [turn] = await readTrajectory(
    harness.fetch(`${origin}/api/conversations/${id}/trajectory`),
  );
  expect(turn.records.at(-1)).toMatchObject({
    kind: 'assistant',
    inputAvailable: true,
    status: 'completed',
  });
});

test('does not evaluate lazy provider stream getters during registration', async (context) => {
  let initialized = false;
  const harness = await setupHarness(context, [], undefined, (observed, beforeToolCall) => {
    const base = fixtureProvider(observed, beforeToolCall);
    const apiKey = base.auth.apiKey;
    if (!apiKey) {
      throw new Error('Expected fixture credential resolver');
    }
    const lazyProvider: Provider = {
      id: base.id,
      name: base.name,
      auth: {
        apiKey: {
          ...apiKey,
          async resolve(input) {
            initialized = true;
            return apiKey.resolve(input);
          },
        },
      },
      getModels: () => base.getModels(),
      get stream() {
        if (!initialized) {
          throw new Error('stream transport not initialized');
        }
        return base.stream.bind(base);
      },
      get streamSimple() {
        if (!initialized) {
          throw new Error('stream transport not initialized');
        }
        return base.streamSimple.bind(base);
      },
    };
    return lazyProvider;
  });
  expect(initialized).toBe(false);
  const workspace = await harness.prepareWorkspace();
  const preset = await harness.createPreset([]);
  const { id } = await harness.create(workspace.id, preset.id);

  await harness.turn(id, 'Say hello from lazy provider');
  expect(initialized).toBe(true);
  expect(harness.observed).toHaveLength(1);
  const [turn] = await readTrajectory(
    harness.fetch(`${origin}/api/conversations/${id}/trajectory`),
  );
  expect(turn.records.at(-1)).toMatchObject({
    kind: 'assistant',
    inputAvailable: true,
    status: 'completed',
  });
});

test('measures first-output timing from stream entry across turn_start and authentication delays', async (context) => {
  let reportDelta!: () => void;
  const deltaObserved = new Promise<void>((resolve) => {
    reportDelta = resolve;
  });
  let turnStartTimestamp: string | undefined;
  let turnRequestTimestamp: string | undefined;
  const dispose = instrument({
    observe(event) {
      if (event.type === 'turn_start') {
        turnStartTimestamp = event.timestamp;
        const until = Date.now() + 120;
        while (Date.now() < until) {
          // Separate turn_start from turn_request.
        }
      } else if (event.type === 'turn_request') {
        turnRequestTimestamp = event.timestamp;
      } else if (event.type === 'text_delta') {
        reportDelta();
      }
    },
    interceptor(_operation, _context, next) {
      return next();
    },
    dispose() {},
  });
  context.onTestFinished(() => dispose());

  const harness = await setupHarness(context, [], undefined, (observed, beforeToolCall) => {
    const base = fixtureProvider(observed, beforeToolCall);
    const apiKey = base.auth.apiKey;
    if (!apiKey) {
      throw new Error('Expected fixture credential resolver');
    }

    const streamTimed: Provider['streamSimple'] = (selected) => {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: 'assistant',
        content: [{ type: 'text', text: 'Timed output.' }],
        api: selected.api,
        provider: selected.provider,
        model: selected.id,
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        timestamp: Date.now(),
      };
      stream.push({ type: 'start', partial: message });
      stream.push({ type: 'text_start', contentIndex: 0, partial: message });
      stream.push({
        type: 'text_delta',
        contentIndex: 0,
        delta: 'Timed output.',
        partial: message,
      });
      void deltaObserved.then(() => {
        setTimeout(() => {
          stream.push({
            type: 'text_end',
            contentIndex: 0,
            content: 'Timed output.',
            partial: message,
          });
          stream.push({ type: 'done', reason: 'stop', message });
        }, 60);
      });
      return stream;
    };

    return {
      ...base,
      auth: {
        apiKey: {
          ...apiKey,
          async resolve(input) {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 160);
            });
            return apiKey.resolve(input);
          },
        },
      },
      stream: (selected, input) => streamTimed(selected, input),
      streamSimple: streamTimed,
    };
  });
  const workspace = await harness.prepareWorkspace();
  const preset = await harness.createPreset([]);
  const { id } = await harness.create(workspace.id, preset.id);

  await harness.turn(id, 'Measure first output');
  const [turn] = await readTrajectory(
    harness.fetch(`${origin}/api/conversations/${id}/trajectory`),
  );
  const model = turn.records.find((record) => record.kind === 'assistant');
  const usageResponse = await harness.fetch(`${origin}/api/conversations/${id}/usage`);
  expect(usageResponse.status).toBe(200);
  const usage = conversationUsageSchema.parse(await usageResponse.json());
  expect(turnStartTimestamp).toBeDefined();
  expect(turnRequestTimestamp).toBeDefined();
  expect(model?.timestamp).toBeDefined();
  expect(model?.firstOutputAt).toBeDefined();
  const turnStartMs = Date.parse(turnStartTimestamp ?? '');
  const turnRequestMs = Date.parse(turnRequestTimestamp ?? '');
  const modelStartMs = Date.parse(model?.timestamp ?? '');
  const firstOutputMs = Date.parse(model?.firstOutputAt ?? '');
  expect(modelStartMs - turnStartMs).toBeGreaterThanOrEqual(200);
  expect(modelStartMs - turnRequestMs).toBeGreaterThanOrEqual(120);
  expect(usage.averageFirstOutputMs).not.toBeNull();
  expect(usage.averageFirstOutputMs).toBeGreaterThanOrEqual(0);
  expect(usage.averageFirstOutputMs).toBeLessThan(firstOutputMs - turnRequestMs);
  expect(usage.outputTokensPerSecond).not.toBeNull();
});

test.for(['setup-error', 'untimed-response'] as const)(
  'keeps model duration within endedAt after authentication (%s)',
  async (scenario, context) => {
    let turnRequestTimestamp: string | undefined;
    const dispose = instrument({
      observe(event) {
        if (event.type === 'turn_request') {
          turnRequestTimestamp = event.timestamp;
        }
      },
      interceptor(_operation, _context, next) {
        return next();
      },
      dispose() {},
    });
    context.onTestFinished(() => dispose());

    const harness = await setupHarness(context, [], undefined, (observed, beforeToolCall) => {
      const base = fixtureProvider(observed, beforeToolCall);
      const apiKey = base.auth.apiKey;
      if (!apiKey) {
        throw new Error('Expected fixture credential resolver');
      }

      const streamCase: Provider['streamSimple'] = (selected) => {
        if (scenario === 'setup-error') {
          throw new Error('Synchronous stream setup failure');
        }
        const message: AssistantMessage = {
          role: 'assistant',
          content: [{ type: 'text', text: 'Untimed output.' }],
          api: selected.api,
          provider: selected.provider,
          model: selected.id,
          usage: {
            input: 10,
            output: 5,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 15,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'stop',
          // Earlier timestamp prevents EventStream from stamping message.durationMs,
          // exercising Flue's turn_request fallback duration.
          timestamp: Date.now() - 10_000,
        };
        const stream = createAssistantMessageEventStream();
        stream.push({ type: 'start', partial: message });
        stream.push({ type: 'text_start', contentIndex: 0, partial: message });
        stream.push({
          type: 'text_delta',
          contentIndex: 0,
          delta: 'Untimed output.',
          partial: message,
        });
        setTimeout(() => {
          stream.push({
            type: 'text_end',
            contentIndex: 0,
            content: 'Untimed output.',
            partial: message,
          });
          stream.push({ type: 'done', reason: 'stop', message });
        }, 40);
        return stream;
      };

      return {
        ...base,
        auth: {
          apiKey: {
            ...apiKey,
            async resolve(input) {
              await new Promise<void>((resolve) => {
                setTimeout(resolve, 180);
              });
              return apiKey.resolve(input);
            },
          },
        },
        stream: (selected, input) => streamCase(selected, input),
        streamSimple: streamCase,
      };
    });
    const workspace = await harness.prepareWorkspace();
    const preset = await harness.createPreset([]);
    const { id } = await harness.create(workspace.id, preset.id);
    const client = harness.sdk(id);
    const receipt = await client.send({ message: { kind: 'user', body: 'Check duration bound' } });
    const [result] = await Promise.allSettled([client.wait(receipt, { signal: context.signal })]);
    expect(result.status).toBe(scenario === 'setup-error' ? 'rejected' : 'fulfilled');

    const [turn] = await readTrajectory(
      harness.fetch(`${origin}/api/conversations/${id}/trajectory`),
    );
    const model = turn.records.find((record) => record.kind === 'assistant');
    expect(turnRequestTimestamp).toBeDefined();
    expect(model?.timestamp).toBeDefined();
    expect(model?.endedAt).toBeDefined();
    expect(model?.durationMs).toBeDefined();
    const turnRequestMs = Date.parse(turnRequestTimestamp ?? '');
    const startMs = Date.parse(model?.timestamp ?? '');
    const endedMs = Date.parse(model?.endedAt ?? '');
    const durationMs = model?.durationMs ?? -1;
    expect(startMs - turnRequestMs).toBeGreaterThanOrEqual(120);
    expect(startMs + durationMs).toBeLessThanOrEqual(endedMs);
    expect(durationMs).toBeLessThan(endedMs - turnRequestMs);
  },
);

test('pages and searches the complete Trajectory history', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const store = createTrajectoryStore(db);
    for (let index = 1; index <= 210; index++) {
      const id = String(index);
      store.put('session', id, { id, kind: 'user', text: index === 3 ? '초기 설정' : 'Work' });
      store.put('session', id, { id: 'model', kind: 'assistant', text: '', status: 'completed' });
    }

    const first = store.page('session', undefined, '', 50);
    expect(first.requests.map(({ turn }) => turn)).toEqual(
      Array.from({ length: 50 }, (_, index) => 161 + index),
    );
    expect(first.before).not.toBeNull();
    const earlier = store.page('session', first.before ?? undefined, '', 50);
    expect(earlier.requests[0]?.turn).toBe(111);
    expect(earlier.requests.at(-1)?.turn).toBe(160);
    expect(store.page('session', undefined, '초기', 50).requests[0]?.turn).toBe(3);
    expect(store.page('session', undefined, 'request #32', 50).requests[0]).toMatchObject({
      turn: 32,
      precedingModelRequests: 31,
    });
  } finally {
    db.close();
  }
});

test('returns a fresh Trajectory response only when its ETag changes', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const store = createTrajectoryStore(db);
    store.put('session', 'turn', { id: 'input', kind: 'user', text: 'Work' });
    const app = new Hono();
    mountTrajectoryRoutes(
      app,
      (id) => id === 'session',
      store,
      () => undefined,
    );
    const url = '/api/conversations/session/trajectory';
    const response = await app.request(url);
    const tag = response.headers.get('etag');
    expect(response.status).toBe(200);
    expect(tag).toBeTruthy();
    const headers = { 'If-None-Match': tag ?? '' };
    expect((await app.request(url, { headers })).status).toBe(304);

    store.put('session', 'turn', { id: 'tool', kind: 'tool', name: 'read', status: 'completed' });
    expect((await app.request(url, { headers })).status).toBe(200);
  } finally {
    db.close();
  }
});

test('restores model inputs and only records initial or changed system prompts', async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'beluga-trajectory-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));

  const path = join(root, 'trajectory.sqlite');
  const first = {
    systemPrompt: 'original',
    messages: [{ role: 'user', content: 'question' }],
    tools: [],
  };
  const second = {
    ...first,
    messages: [...first.messages, { role: 'toolResult', content: 'result' }, ...first.messages],
  };

  let messageIds: string[] | undefined;
  const db = new DatabaseSync(path);
  try {
    const store = createTrajectoryStore(db);
    const time = '2026-11-09T00:00:00Z';
    store.put('session', 'turn', {
      id: 'input:turn',
      kind: 'user',
      text: 'question',
    });
    store.putModelInput('session', 'turn', 'model:1', time, first);
    store.putModelInput('session', 'turn', 'model:2', time, second);
    store.putModelInput('session', 'turn', 'model:3', time, {
      ...second,
      systemPrompt: 'updated',
    });
    store.put('session', 'turn', {
      kind: 'assistant',
      id: 'model:2',
      text: '',
      status: 'completed',
      contextSample: { model: 'fixture', revision: 1, contextWindow: 1000, inputTokens: 200 },
    });
    messageIds = store.modelInput('session', 'turn', 'model:2')?.messageIds;
  } finally {
    db.close();
  }

  const reopenedDb = new DatabaseSync(path);
  try {
    const reopened = createTrajectoryStore(reopenedDb);
    const input = reopened.modelInput('session', 'turn', 'model:2');
    expect(messageIds).toHaveLength(second.messages.length);
    expect(new Set(messageIds).size).toBe(second.messages.length);
    expect(input).toEqual({ ...second, messageIds });
    expect(reopened.usage('session', { model: 'fixture', revision: 1 }).context).toEqual({
      status: 'available',
      model: 'fixture',
      contextWindow: 1000,
      inputTokens: 200,
      estimatedTokens: {
        systemPrompt: 2,
        tools: 0,
        messages: 28, // The three fixture messages contain 112 UTF-8 bytes.
      },
    });
    expect(reopened.modelInput('another-session', 'turn', 'model:2')).toBe(undefined);
    expect(
      reopened
        .page('session', undefined, '', 1)
        .requests[0].request.records.filter((record) => record.kind !== 'assistant')
        .map((record) => ('text' in record ? record.text : undefined)),
    ).toEqual(['Initial System Prompt', 'question', 'System Prompt Updated']);
    expect(
      reopenedDb.prepare('SELECT COUNT(*) AS count FROM trajectory_input_content').get()?.count,
    ).toBe(5);
  } finally {
    reopenedDb.close();
  }
});

test('Trajectory records stay ordered and scoped to a session after updates', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const store = createTrajectoryStore(db);
    const first = {
      id: 'model:1',
      kind: 'assistant',
      status: 'in-progress',
      text: '',
    } satisfies TrajectoryRecord;
    store.put('session', 'turn', first);
    store.put('session', 'turn', {
      id: 'tool:1',
      kind: 'tool',
      name: 'read',
      status: 'failed',
      error: 'File missing',
      durationMs: 100,
    });
    store.put('session', 'turn', {
      ...first,
      status: 'completed',
      timestamp: '2026-11-09T00:00:00Z',
      firstOutputAt: '2026-11-09T00:00:00.250Z',
      durationMs: 1250,
      usage: { totalTokens: 128, input: 36, output: 40, cacheRead: 32, cacheWrite: 20 },
    });
    store.put('session', 'turn', {
      id: 'input:turn',
      kind: 'user',
      text: 'Read the file',
    });
    store.settle('session', 'turn', 'completed', '2026-11-09T00:00:00Z');

    const [{ request: turn }] = createTrajectoryStore(db).page(
      'session',
      undefined,
      '',
      1,
    ).requests;
    expect(turn.records.map(({ id }) => id)).toEqual(['input:turn', 'model:1', 'tool:1']);
    expect(turn.records[2]).toMatchObject({ durationMs: 100, status: 'failed' });
    expect(turn.status).toBe('completed');
    expect(store.page('other', undefined, '', 1).requests).toEqual([]);

    store.put('session', 'second-turn', { ...first, status: 'interrupted' });
    store.put('other', 'turn', { ...first, usage: { totalTokens: 512 } });
    expect(store.usage('session')).toEqual({
      turns: 2,
      steps: 2,
      modelMs: 1250,
      toolMs: 100,
      averageFirstOutputMs: 250,
      outputTokensPerSecond: 40,
      tokens: 128,
      input: 36,
      output: 40,
      cacheRead: 32,
      cacheWrite: 20,
    });
    expect(store.usage('empty')).toEqual({
      turns: 0,
      steps: 0,
      modelMs: null,
      toolMs: null,
      averageFirstOutputMs: null,
      outputTokensPerSecond: null,
      tokens: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
  } finally {
    db.close();
  }
});

test('Interruption ends unfinished records without changing completed steps', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const store = createTrajectoryStore(db);
    store.put('session', 'turn', {
      id: 'model:1',
      kind: 'assistant',
      text: 'Partial output',
      status: 'completed',
    });
    store.put('session', 'turn', {
      id: 'tool:1',
      kind: 'tool',
      name: 'shell',
      status: 'in-progress',
    });

    store.settle('session', 'turn', 'interrupted', '2026-11-09T00:00:00Z');
    const [{ request: turn }] = store.page('session', undefined, '', 1).requests;
    expect(turn.records[0]).toMatchObject({ status: 'completed' });
    expect(turn.records[1]).toMatchObject({ status: 'interrupted' });
  } finally {
    db.close();
  }
});

test('deleteSession GCs orphan model inputs via compact per-session refs and upgrades v1/v2 on-disk stores without blocking startup', async ({
  onTestFinished,
}) => {
  const dir = await mkdtemp(join(tmpdir(), 'beluga-traj-v3-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'trajectory.sqlite');
  const sharedTools = [{ name: 'read', description: 'Read file', parameters: {} }];

  // Seed 100 surviving 50-turn sessions with cumulative contexts on disk (WAL/NORMAL only for fast test fixture creation).
  {
    using seedDb = new DatabaseSync(dbPath);
    seedDb.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF;');
    const seedStore = createTrajectoryStore(seedDb);
    expect(seedDb.prepare('PRAGMA user_version').get()?.user_version).toBe(3);
    expect(
      seedDb.prepare("SELECT value FROM trajectory_meta WHERE key = 'input_ref_backfilled'").get()
        ?.value,
    ).toBe('1');
    for (let s = 0; s <= 100; s += 1) {
      const sessionId = s === 0 ? 'target-session' : `survivor-${s}`;
      const cumulative: Record<string, unknown>[] = [];
      for (let t = 1; t <= 50; t += 1) {
        cumulative.push({ role: 'user', content: `${sessionId}-turn-${t}` });
        seedStore.putModelInput(sessionId, `sub-${t}`, `m-${t}`, '2026-12-23T00:00:00Z', {
          systemPrompt: `prompt-${s === 0 ? 'target-only' : 'shared-survivors'}`,
          messages: [...cumulative],
          tools: sharedTools,
        });
      }
    }
    // Overwriting an existing model input keeps the session's refs tracked so all unique hashes are GC'd on delete.
    seedStore.putModelInput('target-session', 'sub-1', 'm-1', '2026-12-23T00:00:01Z', {
      systemPrompt: 'prompt-target-replaced',
      messages: [{ role: 'user', content: 'target-session-turn-1-replaced' }],
      tools: sharedTools,
    });
    seedDb.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;');
  }

  // Reopen with default SQLite durability settings to verify real on-disk delete and v1->v3 startup upgrade timings.
  const db = new DatabaseSync(dbPath);
  try {
    const store = createTrajectoryStore(db);

    const refRowsBeforeDelete = Number(
      db.prepare('SELECT count(*) AS count FROM trajectory_input_ref').get()?.count ?? 0,
    );
    // Per-session index stays compact (~51-53 refs/session) instead of expanding O(T^2) per request.
    expect(refRowsBeforeDelete).toBeLessThan(6000);

    const startedAt = performance.now();
    store.deleteSession('target-session');
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(500);
    const remainingTargetTurns = db
      .prepare('SELECT count(*) AS count FROM trajectory_turn WHERE session_id = ?')
      .get('target-session');
    expect(remainingTargetTurns?.count).toBe(0);

    const remainingTargetInputs = db
      .prepare(
        "SELECT count(*) AS count FROM trajectory_input_content WHERE value LIKE '%target-session-turn-%' OR value LIKE '%prompt-target-%'",
      )
      .get();
    expect(remainingTargetInputs?.count).toBe(0);

    const survivingTools = db
      .prepare(
        "SELECT count(*) AS count FROM trajectory_input_content WHERE value LIKE '%Read file%'",
      )
      .get();
    expect(survivingTools?.count).toBe(1);

    // Simulate a legacy v1 on-disk DB: startup upgrade to v3 must be non-blocking (~ms, no DB bloat).
    db.exec(
      'DROP TABLE trajectory_input_ref; DROP TABLE trajectory_meta; PRAGMA user_version = 1;',
    );
    const sizeBeforeUpgrade = (await stat(dbPath)).size;
    const upgradeStart = performance.now();
    const migrated = createTrajectoryStore(db);
    const upgradeElapsedMs = performance.now() - upgradeStart;
    const sizeAfterUpgrade = (await stat(dbPath)).size;

    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(3);
    expect(upgradeElapsedMs).toBeLessThan(500);
    expect(sizeAfterUpgrade - sizeBeforeUpgrade).toBeLessThan(1024 * 1024);
    expect(
      db.prepare("SELECT value FROM trajectory_meta WHERE key = 'input_ref_backfilled'").get()
        ?.value,
    ).toBe('0');

    // Deleting a session without trajectory rows skips backfill cleanly.
    migrated.deleteSession('missing-session');
    expect(
      db.prepare("SELECT value FROM trajectory_meta WHERE key = 'input_ref_backfilled'").get()
        ?.value,
    ).toBe('0');

    // First real delete lazily backfills compact per-session refs and GCs only the deleted session's unique content.
    migrated.deleteSession('survivor-1');
    expect(
      db.prepare("SELECT value FROM trajectory_meta WHERE key = 'input_ref_backfilled'").get()
        ?.value,
    ).toBe('1');
    const deletedSurvivorContent = db
      .prepare(
        "SELECT count(*) AS count FROM trajectory_input_content WHERE value LIKE '%survivor-1-turn-%'",
      )
      .get();
    expect(deletedSurvivorContent?.count).toBe(0);
    const survivingPeerContent = db
      .prepare(
        "SELECT count(*) AS count FROM trajectory_input_content WHERE value LIKE '%survivor-2-turn-%'",
      )
      .get();
    expect(survivingPeerContent?.count).toBe(50);
  } finally {
    db.close();
  }
});
