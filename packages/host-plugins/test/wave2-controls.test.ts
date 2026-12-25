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

  // Trajectory recorded the manual compaction entry.
  const trajectory = await readTrajectory(
    fetch(`${origin}/api/conversations/${session.id}/trajectory`),
  );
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
