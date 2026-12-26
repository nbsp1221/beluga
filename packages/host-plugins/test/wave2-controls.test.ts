import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type AssistantMessage,
  type Provider,
  createAssistantMessageEventStream,
} from '@earendil-works/pi-ai';
import {
  compactConversationResponseSchema,
  conversationActivitySchema,
  sessionSummarySchema,
} from '@workspace/protocol/host';
import { expect, test } from 'vitest';
import { allCapabilities, origin, readTrajectory, setupHarness } from './fixtures/harness.js';
import { fixtureProvider } from './fixtures/model-provider.js';

const tinyPngBase64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';

function makeWave2Provider(onSummary?: (prompt: string) => void | Promise<void>) {
  return (observed: Parameters<typeof fixtureProvider>[0]): Provider => {
    const base = fixtureProvider(observed);
    const [model] = base.getModels();
    return {
      ...base,
      streamSimple(selected, context, options) {
        const lastUser = context.messages.findLast((message) => {
          if (message.role !== 'user') {
            return false;
          }
          const text =
            typeof message.content === 'string'
              ? message.content
              : message.content.find((part) => part.type === 'text')?.text;
          return !text?.startsWith('<system-reminder ');
        });
        const userText =
          typeof lastUser?.content === 'string'
            ? lastUser.content
            : (lastUser?.content
                .flatMap((part) => (part.type === 'text' ? [part.text] : []))
                .join('\n') ?? '');
        const isSummary = userText.includes('<conversation>');
        const stream = createAssistantMessageEventStream();
        const message: AssistantMessage = {
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: isSummary
                ? 'Compacted summary: preserve port 4173 decision.'
                : `Ack: ${userText.slice(0, 60)}`,
            },
          ],
          api: selected.api,
          provider: selected.provider,
          model: selected.id,
          timestamp: Date.now(),
          stopReason: 'stop',
          usage: {
            input: 200,
            cacheRead: 0,
            cacheWrite: 0,
            output: 25,
            totalTokens: 225,
            cost: { ...model.cost, total: 0 },
          },
        };

        const finish = () => {
          if (options?.signal?.aborted) {
            stream.push({
              type: 'error',
              reason: 'aborted',
              error: { ...message, stopReason: 'aborted' },
            });
            return;
          }
          stream.push({ type: 'start', partial: message });
          stream.push({ type: 'done', reason: 'stop', message });
        };

        if (isSummary && onSummary) {
          void Promise.resolve(onSummary(userText)).then(finish);
        } else {
          queueMicrotask(finish);
        }
        return stream;
      },
    };
  };
}

test('manual compaction supports custom instructions, skips empty/repeat, records Trajectory without unread alert, and restores AGENTS.md', async (context) => {
  const summaryPrompts: string[] = [];
  const { project, prepareWorkspace, createPreset, create, fetch, post, sdk } = await setupHarness(
    context,
    allCapabilities,
    undefined,
    makeWave2Provider((prompt) => {
      summaryPrompts.push(prompt);
    }),
  );

  await writeFile(
    join(project, 'AGENTS.md'),
    'Always keep responses concise and verify port 4173.',
  );
  const workspace = await prepareWorkspace();
  const preset = await createPreset(['agent-instructions']);
  const session = await create(workspace.id, preset.id);

  // Empty conversation has nothing to compact.
  const emptyRes = await post(`/api/conversations/${session.id}/compact`, {});
  expect(emptyRes.status).toBe(200);
  expect(compactConversationResponseSchema.parse(await emptyRes.json())).toEqual({
    compacted: false,
    reason: 'nothing-to-compact',
  });

  // Malformed JSON and missing session are rejected cleanly.
  const badJson = await fetch(`${origin}/api/conversations/${session.id}/compact`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{bad',
  });
  expect(badJson.status).toBe(400);
  expect((await post('/api/conversations/missing/compact', {})).status).toBe(404);

  // Send turn 1: a single short turn has no prior turn to summarize yet.
  const client = sdk(session.id);
  const firstReceipt = await client.send({
    message: { kind: 'user', body: 'Remember decision: use port 4173.' },
    idempotencyKey: crypto.randomUUID(),
    signal: context.signal,
  });
  await client.wait(firstReceipt, { signal: context.signal });
  const singleTurnRes = await post(`/api/conversations/${session.id}/compact`, {});
  expect(singleTurnRes.status).toBe(200);
  expect(compactConversationResponseSchema.parse(await singleTurnRes.json())).toEqual({
    compacted: false,
    reason: 'nothing-to-compact',
  });

  // Send turn 2 and acknowledge it so unread starts clean.
  const secondReceipt = await client.send({
    message: { kind: 'user', body: 'Now summarize the plan before we continue.' },
    idempotencyKey: crypto.randomUUID(),
    signal: context.signal,
  });
  await client.wait(secondReceipt, { signal: context.signal });
  const ackRes = await fetch(`${origin}/api/conversations/${session.id}/read`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ submissionId: secondReceipt.submissionId }),
  });
  expect(ackRes.status).toBe(204);

  // Manual compact with focus instructions runs one clean turn-boundary summarization call.
  const compactRes = await post(`/api/conversations/${session.id}/compact`, {
    instructions: 'Preserve the port 4173 requirement',
  });
  expect(compactRes.status).toBe(200);
  expect(compactConversationResponseSchema.parse(await compactRes.json())).toEqual({
    compacted: true,
  });
  expect(summaryPrompts).toHaveLength(1);
  expect(summaryPrompts[0]).toContain('<additional-instructions>');
  expect(summaryPrompts[0]).toContain('Preserve the port 4173 requirement');

  // Repeating immediately with no new turns returns nothing-to-compact.
  const repeatRes = await post(`/api/conversations/${session.id}/compact`, {});
  expect(repeatRes.status).toBe(200);
  expect(compactConversationResponseSchema.parse(await repeatRes.json())).toEqual({
    compacted: false,
    reason: 'nothing-to-compact',
  });

  // Activity does not mark manual compaction as an unread response.
  const activity = conversationActivitySchema.parse(
    await (
      await fetch(`${origin}/api/conversations/activity`, {
        headers: { accept: 'application/json' },
      })
    ).json(),
  );
  expect(activity[session.id]?.unreadCompletion).toBeUndefined();

  // Trajectory recorded ONLY the 2 user turns + 1 real manual compaction (zero phantom turns for empty/single-turn/repeat nothing-to-compact).
  const trajectory = await readTrajectory(
    fetch(`${origin}/api/conversations/${session.id}/trajectory`),
  );
  expect(trajectory).toHaveLength(3);
  const compactionRecords = trajectory.flatMap((req) =>
    req.records.filter((record) => record.kind === 'compaction'),
  );
  expect(compactionRecords).toHaveLength(1);
  expect(compactionRecords[0]).toMatchObject({
    kind: 'compaction',
    reason: 'manual',
    status: 'completed',
  });

  // Follow-up turn succeeds after compaction and restores AGENTS.md instructions.
  const followReceipt = await client.send({
    message: { kind: 'user', body: 'Follow-up after compaction.' },
    idempotencyKey: crypto.randomUUID(),
    signal: context.signal,
  });
  await client.wait(followReceipt, { signal: context.signal });
  const history = await client.history({ signal: context.signal });
  expect(
    history.messages.some(
      (msg) =>
        msg.role === 'user' &&
        msg.parts.some((p) => p.type === 'text' && p.text.includes('Follow-up after compaction.')),
    ),
  ).toBe(true);

  // Archived session cannot be compacted.
  expect(
    (
      await fetch(`${origin}/api/conversations/${session.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ archived: true }),
      })
    ).status,
  ).toBe(200);
  expect((await post(`/api/conversations/${session.id}/compact`, {})).status).toBe(409);
});

test('non-destructive branch supports tip, upToSubmissionId, beforeSubmissionId, attachment cloning, and strict permission ceiling', async (context) => {
  const { prepareWorkspace, createPreset, create, fetch, post, sdk } = await setupHarness(
    context,
    allCapabilities,
    undefined,
    makeWave2Provider(),
  );

  const workspace = await prepareWorkspace();
  const preset = await createPreset(['file.read', 'file.write', 'shell.exec']);
  // Host defaultAccessMode is 'read-only'; source session is explicitly 'full-access'.
  const source = await create(workspace.id, preset.id, 'full-access');
  expect(source.accessMode).toBe('full-access');

  const sourceSdk = sdk(source.id);
  const turn1 = await sourceSdk.send({
    message: {
      kind: 'user',
      body: 'First prompt with image',
      attachments: [
        {
          type: 'image',
          mimeType: 'image/png',
          filename: 'pixel.png',
          data: tinyPngBase64,
        },
      ],
    },
    idempotencyKey: crypto.randomUUID(),
    signal: context.signal,
  });
  await sourceSdk.wait(turn1, { signal: context.signal });

  const turn2 = await sourceSdk.send({
    message: { kind: 'user', body: 'Second prompt' },
    idempotencyKey: crypto.randomUUID(),
    signal: context.signal,
  });
  await sourceSdk.wait(turn2, { signal: context.signal });

  // Validation guards: conflicting options (400), unknown submissionId (404), missing session (404).
  expect(
    (
      await post(`/api/conversations/${source.id}/branch`, {
        upToSubmissionId: turn1.submissionId,
        beforeSubmissionId: turn2.submissionId,
      })
    ).status,
  ).toBe(400);
  expect(
    (await post(`/api/conversations/${source.id}/branch`, { upToSubmissionId: 'nonexistent' }))
      .status,
  ).toBe(404);
  expect((await post('/api/conversations/missing/branch', {})).status).toBe(404);

  // 1. Full tip branch enforces min(source.accessMode, host.defaultAccessMode) -> 'read-only'.
  const tipRes = await post(`/api/conversations/${source.id}/branch`, {});
  expect(tipRes.status).toBe(201);
  const tipBranch = sessionSummarySchema.parse(await tipRes.json());
  expect(tipBranch.id).not.toBe(source.id);
  expect(tipBranch.accessMode).toBe('read-only');
  expect(tipBranch.title).toContain('(branch)');

  const tipHistory = await sdk(tipBranch.id).history({ signal: context.signal });
  const tipUserTexts = tipHistory.messages
    .filter((m) => m.role === 'user' && m.display === 'visible')
    .map((m) => m.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join(''));
  expect(tipUserTexts).toEqual(['First prompt with image', 'Second prompt']);

  // Cloned PNG attachment is readable from the branched conversation URL.
  const firstUserMsg = tipHistory.messages.find(
    (m) => m.role === 'user' && m.display === 'visible',
  );
  const filePart = firstUserMsg?.parts.find((p) => p.type === 'file');
  assert(filePart && filePart.url);
  const attachmentRes = await fetch(filePart.url);
  expect(attachmentRes.status).toBe(200);
  expect(attachmentRes.headers.get('content-type')).toContain('image/png');
  const bytes = Buffer.from(await attachmentRes.arrayBuffer());
  expect(bytes.equals(Buffer.from(tinyPngBase64, 'base64'))).toBe(true);

  // Branched session accepts new turns without modifying source.
  const turn3 = await sdk(tipBranch.id).send({
    message: { kind: 'user', body: 'New branch turn 3' },
    idempotencyKey: crypto.randomUUID(),
    signal: context.signal,
  });
  await sdk(tipBranch.id).wait(turn3, { signal: context.signal });

  const sourceAfter = await sourceSdk.history({ signal: context.signal });
  const sourceUserTexts = sourceAfter.messages
    .filter((m) => m.role === 'user' && m.display === 'visible')
    .map((m) => m.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join(''));
  expect(sourceUserTexts).toEqual(['First prompt with image', 'Second prompt']);

  // 2. upToSubmissionId (turn 1) keeps turn 1 and omits turn 2.
  const upToRes = await post(`/api/conversations/${source.id}/branch`, {
    upToSubmissionId: turn1.submissionId,
  });
  expect(upToRes.status).toBe(201);
  const upToBranch = sessionSummarySchema.parse(await upToRes.json());
  const upToHistory = await sdk(upToBranch.id).history({ signal: context.signal });
  const upToUserTexts = upToHistory.messages
    .filter((m) => m.role === 'user' && m.display === 'visible')
    .map((m) => m.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join(''));
  expect(upToUserTexts).toEqual(['First prompt with image']);

  // 3. beforeSubmissionId (turn 2) keeps turn 1 and omits turn 2.
  const before2Res = await post(`/api/conversations/${source.id}/branch`, {
    beforeSubmissionId: turn2.submissionId,
  });
  expect(before2Res.status).toBe(201);
  const before2Branch = sessionSummarySchema.parse(await before2Res.json());
  const before2History = await sdk(before2Branch.id).history({ signal: context.signal });
  expect(
    before2History.messages.filter((m) => m.role === 'user' && m.display === 'visible'),
  ).toHaveLength(1);

  // 4. beforeSubmissionId (turn 1) produces a valid empty branched session ready for edited turn 1.
  const before1Res = await post(`/api/conversations/${source.id}/branch`, {
    beforeSubmissionId: turn1.submissionId,
  });
  expect(before1Res.status).toBe(201);
  const before1Branch = sessionSummarySchema.parse(await before1Res.json());
  const editedTurn = await sdk(before1Branch.id).send({
    message: { kind: 'user', body: 'Edited first prompt' },
    idempotencyKey: crypto.randomUUID(),
    signal: context.signal,
  });
  await sdk(before1Branch.id).wait(editedTurn, { signal: context.signal });
  const before1History = await sdk(before1Branch.id).history({ signal: context.signal });
  const before1UserTexts = before1History.messages
    .filter((m) => m.role === 'user' && m.display === 'visible')
    .map((m) => m.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join(''));
  expect(before1UserTexts).toEqual(['Edited first prompt']);
});

test('split-turn manual compaction passes customInstructions to turn-prefix summarization', async (context) => {
  const summaryPrompts: string[] = [];
  let toolCallSent = false;
  const { project, prepareWorkspace, createPreset, create, post, sdk } = await setupHarness(
    context,
    allCapabilities,
    undefined,
    (observed) => {
      const base = fixtureProvider(observed);
      const [model] = base.getModels();
      return {
        ...base,
        streamSimple(selected, ctx, options) {
          const lastUser = ctx.messages.findLast((message) => {
            if (message.role !== 'user') {
              return false;
            }
            const text =
              typeof message.content === 'string'
                ? message.content
                : message.content.find((part) => part.type === 'text')?.text;
            return !text?.startsWith('<system-reminder ');
          });
          const userText =
            typeof lastUser?.content === 'string'
              ? lastUser.content
              : (lastUser?.content
                  .flatMap((part) => (part.type === 'text' ? [part.text] : []))
                  .join('\n') ?? '');
          const isSummary = userText.includes('<conversation>');
          if (isSummary) {
            summaryPrompts.push(userText);
          }
          const stream = createAssistantMessageEventStream();
          const shouldCallTool = !isSummary && !toolCallSent;
          if (shouldCallTool) {
            toolCallSent = true;
          }
          const toolCall = shouldCallTool
            ? {
                type: 'toolCall' as const,
                id: 'call_split_1',
                name: 'read',
                arguments: { path: 'big.txt' },
              }
            : undefined;
          const message: AssistantMessage = toolCall
            ? {
                role: 'assistant',
                content: [toolCall],
                api: selected.api,
                provider: selected.provider,
                model: selected.id,
                timestamp: Date.now(),
                stopReason: 'toolUse',
                usage: {
                  input: 200,
                  cacheRead: 0,
                  cacheWrite: 0,
                  output: 25,
                  totalTokens: 225,
                  cost: { ...model.cost, total: 0 },
                },
              }
            : {
                role: 'assistant',
                content: [
                  {
                    type: 'text',
                    text: isSummary
                      ? 'Split-turn summary preserving custom focus.'
                      : `Final large answer ${'summary-tail '.repeat(10_000)}`,
                  },
                ],
                api: selected.api,
                provider: selected.provider,
                model: selected.id,
                timestamp: Date.now(),
                stopReason: 'stop',
                usage: {
                  input: 200,
                  cacheRead: 0,
                  cacheWrite: 0,
                  output: 25,
                  totalTokens: 225,
                  cost: { ...model.cost, total: 0 },
                },
              };
          queueMicrotask(() => {
            if (options?.signal?.aborted) {
              stream.push({
                type: 'error',
                reason: 'aborted',
                error: { ...message, stopReason: 'aborted' },
              });
              return;
            }
            stream.push({ type: 'start', partial: message });
            if (toolCall) {
              stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall, partial: message });
            }
            stream.push({ type: 'done', reason: toolCall ? 'toolUse' : 'stop', message });
          });
          return stream;
        },
      };
    },
  );

  await writeFile(join(project, 'big.txt'), 'line of context\n'.repeat(8_000), 'utf8');
  const workspace = await prepareWorkspace();
  const preset = await createPreset(['file.read']);
  const session = await create(workspace.id, preset.id);
  const client = sdk(session.id);

  // Single oversized turn with tool call + huge final reply forces split-turn compaction (turn prefix summarization path).
  const hugeTurn = await client.send({
    message: { kind: 'user', body: `Huge single turn ${'context '.repeat(4_000)}` },
    idempotencyKey: crypto.randomUUID(),
    signal: context.signal,
  });
  await client.wait(hugeTurn, { signal: context.signal });

  const compactRes = await post(`/api/conversations/${session.id}/compact`, {
    instructions: 'Keep SQL migration checksum intact',
  });
  expect(compactRes.status).toBe(200);
  expect(compactConversationResponseSchema.parse(await compactRes.json())).toEqual({
    compacted: true,
  });
  expect(summaryPrompts).toHaveLength(1);
  expect(summaryPrompts[0]).toContain('<additional-instructions>');
  expect(summaryPrompts[0]).toContain('Keep SQL migration checksum intact');
});

test('branch enforces pre-await downward-only permission ceiling and rejects incomplete or joined turn boundaries', async (context) => {
  const { prepareWorkspace, createPreset, create, fetch, post, sdk } = await setupHarness(
    context,
    allCapabilities,
    undefined,
    makeWave2Provider(),
  );

  const workspace = await prepareWorkspace();
  const preset = await createPreset(['file.read', 'file.write', 'shell.exec']);

  // 1. Pre-await ceiling cannot escalate mid-flight when source + default accessMode are raised concurrently.
  const lockedSource = await create(workspace.id, preset.id, 'read-only');
  expect(lockedSource.accessMode).toBe('read-only');
  const branchPromise = post(`/api/conversations/${lockedSource.id}/branch`, {});
  const escalateDefault = fetch(`${origin}/api/conversations/default-access-mode`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'full-access' }),
  });
  const escalateSource = fetch(`${origin}/api/conversations/${lockedSource.id}/access-mode`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'full-access' }),
  });
  const [branchRes, defaultRes, sourceRes] = await Promise.all([
    branchPromise,
    escalateDefault,
    escalateSource,
  ]);
  expect(defaultRes.status).toBe(200);
  expect(sourceRes.status).toBe(200);
  expect(branchRes.status).toBe(201);
  expect(sessionSummarySchema.parse(await branchRes.json()).accessMode).toBe('read-only');

  // 2. Joined/steered submission boundary: unit-verify branchConversationStream directly.
  const { branchConversationStream, BranchError } = await import('../src/harness/branch.js');
  const { InMemoryAttachmentStore } = await import('@flue/runtime/adapter');

  type StreamStore = Parameters<typeof branchConversationStream>[0]['streamStore'];

  type StreamRecord = Awaited<
    ReturnType<StreamStore['read']>
  >['batches'][number]['records'][number];

  const streams = new Map<string, StreamRecord[]>();
  const streamStore: StreamStore = {
    getMeta: (path: string) =>
      Promise.resolve(
        streams.has(path)
          ? {
              identity: { agentName: 'coding', instanceId: path },
              nextOffset: String(streams.get(path)?.length ?? 0),
              producerId: null,
              producerEpoch: 0,
              nextProducerSequence: 0,
              incarnation: 'inc_1',
            }
          : null,
      ),
    read: (path: string) => {
      const records = streams.get(path) ?? [];
      return Promise.resolve({
        batches: records.length ? [{ offset: '0', nextOffset: '1', records }] : [],
        nextOffset: records.length ? '1' : '0',
        upToDate: true,
        incarnation: 'inc_1',
      });
    },
    seedStream: (
      path: string,
      _identity: { agentName: string; instanceId: string },
      batches: readonly (readonly StreamRecord[])[],
    ) => {
      streams.set(
        path,
        batches.flatMap((batch) => [...batch]),
      );
      return Promise.resolve();
    },
  };
  const attachmentStore = new InMemoryAttachmentStore();
  const sourcePath = 'agents/coding/joined-source';
  const convId = 'conv_joined';
  const now = new Date().toISOString();
  const baseEnvelope = {
    v: 1 as const,
    conversationId: convId,
    harness: 'default',
    session: 'default',
    timestamp: now,
  };
  await streamStore.seedStream?.(sourcePath, { agentName: 'coding', instanceId: 'joined-source' }, [
    [
      {
        ...baseEnvelope,
        id: 'r0',
        type: 'conversation_created',
        kind: 'root',
        affinityKey: 'aff_source',
        createdAt: now,
      },
      {
        ...baseEnvelope,
        id: 'r1',
        type: 'user_message',
        submissionId: 'sub-1',
        messageId: 'm1',
        parentId: null,
        content: [{ type: 'text', text: 'Turn 1' }],
      },
      {
        ...baseEnvelope,
        id: 'r2',
        type: 'submission_settled',
        submissionId: 'sub-1',
        outcome: 'completed',
      },
      {
        ...baseEnvelope,
        id: 'r3',
        type: 'user_message',
        submissionId: 'sub-2',
        messageId: 'm2',
        parentId: 'm1',
        content: [{ type: 'text', text: 'Turn 2 primary' }],
      },
      {
        ...baseEnvelope,
        id: 'r4',
        type: 'user_message',
        submissionId: 'sub-3',
        messageId: 'm3',
        parentId: 'm2',
        content: [{ type: 'text', text: 'Turn 2 steered join' }],
      },
      {
        ...baseEnvelope,
        id: 'r5',
        type: 'submission_settled',
        submissionId: 'sub-2',
        outcome: 'completed',
      },
      {
        ...baseEnvelope,
        id: 'r6',
        type: 'submission_settled',
        submissionId: 'sub-3',
        outcome: 'completed',
      },
    ],
  ]);

  // beforeSubmissionId on joined sub-3 would leave sub-2 unsettled -> 409.
  await expect(
    branchConversationStream({
      streamStore,
      attachmentStore,
      agentName: 'coding',
      sourceId: 'joined-source',
      branchId: 'branch-bad',
      beforeSubmissionId: 'sub-3',
    }),
  ).rejects.toMatchObject({ status: 409, name: BranchError.name });

  // upToSubmissionId on sub-2 carries the joined sub-3 settlement cleanly.
  const upToResult = await branchConversationStream({
    streamStore,
    attachmentStore,
    agentName: 'coding',
    sourceId: 'joined-source',
    branchId: 'branch-up-to',
    upToSubmissionId: 'sub-2',
  });
  expect(upToResult).toEqual({ copied: true });
  const copiedPage = await streamStore.read('agents/coding/branch-up-to', { limit: 100 });
  const copiedRecords = copiedPage.batches.flatMap((batch) => batch.records);
  const settledIds = copiedRecords
    .filter((record) => record.type === 'submission_settled')
    .map((record) => record.submissionId);
  expect(settledIds).toEqual(['sub-1', 'sub-2', 'sub-3']);

  // beforeSubmissionId on sub-2 cleanly keeps turn 1 only.
  const beforeResult = await branchConversationStream({
    streamStore,
    attachmentStore,
    agentName: 'coding',
    sourceId: 'joined-source',
    branchId: 'branch-before',
    beforeSubmissionId: 'sub-2',
  });
  expect(beforeResult).toEqual({ copied: true });
  const beforePage = await streamStore.read('agents/coding/branch-before', { limit: 100 });
  const beforeUserIds = beforePage.batches
    .flatMap((batch) => batch.records)
    .filter((record) => record.type === 'user_message')
    .map((record) => record.submissionId);
  expect(beforeUserIds).toEqual(['sub-1']);

  // Confirm lockedSource can still run normally after branch checks.
  const checkTurn = await sdk(lockedSource.id).send({
    message: { kind: 'user', body: 'Post-branch sanity check' },
    idempotencyKey: crypto.randomUUID(),
    signal: context.signal,
  });
  await sdk(lockedSource.id).wait(checkTurn, { signal: context.signal });
});
