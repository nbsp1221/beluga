import type { SessionSummary } from '@workspace/protocol/host';
import { expect, test, vi } from 'vitest';
import type { Session } from '../src/features/conversation/contract.js';
import type { HostRequest } from '../src/transport/host-http.js';
import { createConnectedAgentPresets } from '../src/features/agent-presets/data/connected.js';
import {
  readChatFontSize,
  readWorkCollapse,
  readWorkDetails,
  setChatFontSize,
  setWorkCollapse,
  setWorkDetails,
} from '../src/features/chat/chat-preferences.js';
import { createConnectedConversation } from '../src/features/conversation/data/connected.js';
import { createDemoConversation } from '../src/features/conversation/data/demo.js';
import { formatSessionMarkdown } from '../src/features/conversation/shell/export-markdown.js';
import { createConnectedModelProviders } from '../src/features/model-providers/data/connected.js';
import { createConnectedWorkspaces } from '../src/features/workspaces/data/connected.js';
import { createDemoWorkspaces } from '../src/features/workspaces/data/demo.js';

test('chat display preferences fall back cleanly and update in memory when storage is unavailable', () => {
  setChatFontSize('default');
  setWorkDetails('standard');
  setWorkCollapse('after-turn');
  expect(readChatFontSize()).toBe('default');
  expect(readWorkDetails()).toBe('standard');
  expect(readWorkCollapse()).toBe('after-turn');

  setChatFontSize('large');
  setWorkDetails('compact');
  setWorkCollapse('always');
  expect(readChatFontSize()).toBe('large');
  expect(readWorkDetails()).toBe('compact');
  expect(readWorkCollapse()).toBe('always');

  setChatFontSize('default');
  setWorkDetails('standard');
  setWorkCollapse('after-turn');
});

test('formatSessionMarkdown exports user prompts, attachments, and assistant text cleanly', () => {
  const session: Session = {
    id: 's1',
    workspaceId: 'w1',
    title: 'Debug CI',
    draft: '',
    messages: [
      {
        id: 'u1',
        role: 'user',
        text: 'Why did build fail?',
        attachments: [{ id: 'att1', mediaType: 'image/png', filename: 'log.png' }],
      },
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          { type: 'reasoning', id: 'r1', text: 'Checking logs', streaming: false },
          { type: 'text', id: 't1', text: 'Missing import in foo.ts.', streaming: false },
        ],
      },
    ],
  };

  const md = formatSessionMarkdown(session, session.messages);
  expect(md).toContain('# Debug CI');
  expect(md).toContain('## User\n\nWhy did build fail?\n\n- Attachment: log.png');
  expect(md).toContain('## Assistant\n\nMissing import in foo.ts.');
  expect(md).not.toContain('Checking logs');
});

test('direct retry send preserves composer draft, markUnread hits unread route, and deleteSession removes session', async ({
  onTestFinished,
}) => {
  const controller = new AbortController();
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
  onTestFinished(() => {
    controller.abort();
    vi.unstubAllGlobals();
  });

  const requests: { path: string; method?: string }[] = [];

  const request: HostRequest = (path, _body, method) => {
    requests.push({ path, method });
    return Promise.resolve(undefined);
  };

  const sentBodies: string[] = [];
  const fetchHost = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
    if (init?.method === 'POST') {
      const parsed: unknown = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
      if (
        parsed &&
        typeof parsed === 'object' &&
        'body' in parsed &&
        typeof parsed.body === 'string'
      ) {
        sentBodies.push(parsed.body);
      }
      return Promise.resolve(
        Response.json(
          {
            submissionId: 'sub-retry-1',
            streamUrl: `http://localhost/api/conversations/${url.pathname.split('/').at(-1)}`,
            offset: '-1',
          },
          { status: 202 },
        ),
      );
    }
    if (url.searchParams.get('view') === 'updates') {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  const summary: SessionSummary = {
    id: 'conv-retry',
    title: 'Retry chat',
    workspaceId: 'ws-a',
    agentPresetId: 'preset',
    agentPresetName: 'Standard',
    agentPresetVersion: 1,
    agentPresetCapabilities: [],
    runSettings: { model: 'provider/model', effort: 'low' },
    accessMode: 'read-only',
  };

  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost,
    sessions: [summary],
    workspaces: createConnectedWorkspaces(request, [{ id: 'ws-a', name: 'A', path: '/a' }]),
    agentPresets: createConnectedAgentPresets(request, {
      presets: [
        {
          id: 'preset',
          name: 'Standard',
          description: '',
          instructions: 'Help.',
          capabilities: [],
          version: 1,
        },
      ],
      capabilities: [],
      defaultPresetId: 'preset',
    }),
    modelProviders: createConnectedModelProviders(request, {
      models: [{ id: 'provider/model', name: 'Model', providerName: 'Provider', efforts: ['low'] }],
      defaultModel: 'provider/model',
    }),
  });

  // Direct text send retries the failed prompt without clobbering the user's unsent draft.
  client.setDraft('conv-retry', 'draft in progress');
  const sendPromise = client.send('conv-retry', {
    mode: 'Standard mode',
    attachments: [],
    text: 'Retry failed turn',
  });
  await vi.waitFor(() => expect(sentBodies).toEqual(['Retry failed turn']));
  expect(client.getSnapshot().sessions.find(({ id }) => id === 'conv-retry')?.draft).toBe(
    'draft in progress',
  );

  // Mark unread calls PUT /api/conversations/:id/unread.
  await client.activity?.markUnread?.('conv-retry');
  expect(requests).toContainEqual({
    path: '/api/conversations/conv-retry/unread',
    method: 'PUT',
  });

  // Permanent delete calls DELETE /api/conversations/:id and removes from snapshot.
  await client.deleteSession?.('conv-retry');
  expect(requests).toContainEqual({ path: '/api/conversations/conv-retry', method: 'DELETE' });
  expect(client.getSnapshot().sessions.find(({ id }) => id === 'conv-retry')).toBeUndefined();

  controller.abort();
  await Promise.allSettled([sendPromise]);
});

test('export fetches authoritative history, remote deletes reconcile and revoke previews, and pending settings gate retries', async ({
  onTestFinished,
}) => {
  const controller = new AbortController();
  const revoked: string[] = [];
  let nextBlobId = 1;
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
  const createUrlSpy = vi
    .spyOn(URL, 'createObjectURL')
    .mockImplementation(() => `blob:test-preview-${nextBlobId++}`);
  const revokeUrlSpy = vi
    .spyOn(URL, 'revokeObjectURL')
    .mockImplementation((url) => void revoked.push(url));
  onTestFinished(() => {
    controller.abort();
    createUrlSpy.mockRestore();
    revokeUrlSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  const makeSummary = (id: string, title: string): SessionSummary => ({
    id,
    title,
    workspaceId: 'ws-a',
    agentPresetId: 'preset',
    agentPresetName: 'Standard',
    agentPresetVersion: 1,
    agentPresetCapabilities: [],
    runSettings: { model: 'provider/model', effort: 'low' },
    accessMode: 'full-access',
  });

  let catalogSessions: SessionSummary[] = [
    makeSummary('conv-a', 'Alpha'),
    makeSummary('conv-b', 'Beta'),
  ];
  let resolveAccessMode!: (value: { mode: string }) => void;
  const accessModeDeferred = new Promise<{ mode: string }>((resolve) => {
    resolveAccessMode = resolve;
  });

  let deleteResponse: ((id: string) => Promise<undefined>) | undefined;

  const request: HostRequest = (path, _body, method) => {
    if (path === '/api/conversations' && method === 'GET') {
      return Promise.resolve({
        workspaces: [{ id: 'ws-a', name: 'A', path: '/a' }],
        sessions: catalogSessions,
        models: [
          { id: 'provider/model', name: 'Model', providerName: 'Provider', efforts: ['low'] },
        ],
        defaultModel: 'provider/model',
        defaultAccessMode: 'read-only',
      });
    }
    if (path === '/api/conversations/conv-a/access-mode' && method === 'PUT') {
      return accessModeDeferred;
    }
    if (method === 'DELETE' && path.startsWith('/api/conversations/') && deleteResponse) {
      return deleteResponse(path.slice('/api/conversations/'.length));
    }
    return Promise.resolve(undefined);
  };

  let historyCallCount = 0;
  let resolveFirstWait!: () => void;
  const firstWaitDeferred = new Promise<void>((resolve) => {
    resolveFirstWait = resolve;
  });
  const sentTo: string[] = [];

  const fetchHost = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
    if (init?.method === 'POST') {
      const id = url.pathname.split('/').at(-1) ?? '';
      sentTo.push(id);
      const parsed: unknown = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
      const bodyText =
        parsed && typeof parsed === 'object' && 'body' in parsed && typeof parsed.body === 'string'
          ? parsed.body
          : '';
      const subId = bodyText.startsWith('/oversized') ? 'sub-skill-fail' : `sub-${id}`;
      return Promise.resolve(
        Response.json(
          {
            submissionId: subId,
            streamUrl: `http://localhost/api/conversations/${id}`,
            offset: '-1',
          },
          { status: 202 },
        ),
      );
    }
    if (url.searchParams.get('view') === 'updates') {
      if (url.pathname.endsWith('/conv-a')) {
        return firstWaitDeferred.then(
          () =>
            new Response(
              JSON.stringify({
                messages: [],
                settlements: [{ submissionId: 'sub-conv-a', outcome: 'completed' }],
              }),
              {
                status: 200,
                headers: {
                  'content-type': 'application/json',
                  'Stream-Next-Offset': '1',
                },
              },
            ),
        );
      }
      if (url.pathname.endsWith('/conv-b')) {
        const chunk = JSON.stringify({
          type: 'submission-settled',
          submissionId: 'sub-skill-fail',
          outcome: 'failed',
          error: {
            name: 'Error',
            message: 'Skill "oversized" exceeds the context budget.',
          },
        });
        return Promise.resolve(
          new Response(`event: data\ndata: ${chunk}\n\n`, {
            status: 200,
            headers: {
              'content-type': 'text/event-stream',
              'Stream-Next-Offset': '1',
            },
          }),
        );
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }
    if (url.pathname === '/api/conversations/conv-a') {
      historyCallCount += 1;
      const messages =
        historyCallCount === 1
          ? [
              {
                id: 'm1',
                role: 'user',
                display: 'visible',
                parts: [{ type: 'text', text: 'Turn 1' }],
              },
              {
                id: 'm2',
                role: 'assistant',
                display: 'visible',
                parts: [{ type: 'text', text: 'Reply 1' }],
              },
            ]
          : [
              {
                id: 'm1',
                role: 'user',
                display: 'visible',
                parts: [{ type: 'text', text: 'Turn 1' }],
              },
              {
                id: 'm2',
                role: 'assistant',
                display: 'visible',
                parts: [{ type: 'text', text: 'Reply 1' }],
              },
              {
                id: 'm3',
                role: 'user',
                display: 'visible',
                parts: [{ type: 'text', text: 'Turn 2' }],
              },
              {
                id: 'm4',
                role: 'assistant',
                display: 'visible',
                parts: [{ type: 'text', text: 'Reply 2' }],
              },
            ];
      return Promise.resolve(
        Response.json(
          { messages, settlements: [] },
          { headers: { 'Stream-Next-Offset': String(historyCallCount) } },
        ),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  const client = createConnectedConversation({
    signal: controller.signal,
    request,
    fetchHost,
    sessions: catalogSessions,
    workspaces: createConnectedWorkspaces(request, [{ id: 'ws-a', name: 'A', path: '/a' }]),
    agentPresets: createConnectedAgentPresets(request, {
      presets: [
        {
          id: 'preset',
          name: 'Standard',
          description: '',
          instructions: 'Help.',
          capabilities: [],
          version: 1,
        },
      ],
      capabilities: [],
      defaultPresetId: 'preset',
    }),
    modelProviders: createConnectedModelProviders(request, {
      models: [{ id: 'provider/model', name: 'Model', providerName: 'Provider', efforts: ['low'] }],
      defaultModel: 'provider/model',
    }),
  });

  // 1. Export always fetches authoritative history even if session has cached messages from earlier observation.
  const firstHistory = await client.loadSessionMessages?.('conv-a');
  expect(firstHistory).toHaveLength(2);
  const freshHistory = await client.loadSessionMessages?.('conv-a');
  expect(freshHistory).toHaveLength(4);
  expect(historyCallCount).toBe(2);

  // 2. Pending access-mode mutation exposes savingAccessMode and blocks Retry dispatch synchronously.
  const accessPromise = client.setAccessMode?.('conv-a', 'read-only');
  expect(client.getSnapshot().sessions.find(({ id }) => id === 'conv-a')?.savingAccessMode).toBe(
    true,
  );
  await expect(
    client.send('conv-a', { mode: 'Standard mode', attachments: [], text: 'Should be blocked' }),
  ).rejects.toThrow(/Wait for model or permission changes/);
  expect(sentTo).toEqual([]);
  resolveAccessMode({ mode: 'read-only' });
  await accessPromise;
  expect(client.getSnapshot().sessions.find(({ id }) => id === 'conv-a')?.savingAccessMode).toBe(
    false,
  );

  // 3. Per-session retrying state isolates conv-a from conv-b, and failed skill retry does not pollute attachment-only draft.
  const pngFile = new File([new Uint8Array([1, 2, 3, 4])], 'shot.png', { type: 'image/png' });
  client.addDraftAttachments?.('conv-b', [pngFile]);
  const convBPreviewUrl = client
    .getSnapshot()
    .sessions.find(({ id }) => id === 'conv-b')
    ?.draftAttachments?.at(0)?.previewUrl;
  expect(convBPreviewUrl).toMatch(/^blob:test-preview-/);

  const retryA = client.send('conv-a', {
    mode: 'Standard mode',
    attachments: [],
    text: 'Retry A',
  });
  await vi.waitFor(() =>
    expect(client.getSnapshot().sessions.find(({ id }) => id === 'conv-a')?.retrying).toBe(true),
  );
  expect(client.getSnapshot().sessions.find(({ id }) => id === 'conv-b')?.retrying).toBeFalsy();

  // Direct-text skill failure in conv-b must leave attachment-only draft text empty.
  await client
    .send('conv-b', {
      mode: 'Standard mode',
      attachments: [],
      text: '/oversized run',
    })
    .catch(() => undefined);
  const convBAfterSkillFail = client.getSnapshot().sessions.find(({ id }) => id === 'conv-b');
  expect(convBAfterSkillFail?.draft).toBe('');
  expect(convBAfterSkillFail?.draftAttachments).toHaveLength(1);

  resolveFirstWait();
  await Promise.allSettled([retryA]);
  expect(client.getSnapshot().sessions.find(({ id }) => id === 'conv-a')?.retrying).toBe(false);

  // 4. Remote deletion drops the removed session and revokes its preview URL without fabricating a synthetic draft,
  //    while preserving standalone drafts and surviving sessions' unsent replies.
  const standaloneDraftId = await client.createSession('ws-a');
  client.setDraft(standaloneDraftId, 'Standalone new draft');
  client.setDraft('conv-a', 'Surviving session draft');
  client.setDraft('conv-b', 'Unsent follow-up reply');
  catalogSessions = [catalogSessions[0]];
  await client.refreshCatalog?.();
  expect(client.getSnapshot().sessions.find(({ id }) => id === 'conv-b')).toBeUndefined();
  expect(
    client
      .getSnapshot()
      .sessions.find((session) => session.isDraft && session.draft === 'Unsent follow-up reply'),
  ).toBeUndefined();
  expect(revoked).toContain(convBPreviewUrl);
  expect(client.getSnapshot().sessions.find(({ id }) => id === standaloneDraftId)?.draft).toBe(
    'Standalone new draft',
  );
  expect(client.getSnapshot().sessions.find(({ id }) => id === 'conv-a')?.draft).toBe(
    'Surviving session draft',
  );

  // 5. Failed DELETE reconciles with authoritative catalog: pre-commit failure keeps the session,
  //    while post-commit cleanup failure drops the already-deleted session and revokes its preview URL.
  client.addDraftAttachments?.('conv-a', [pngFile]);
  const convAPreviewUrl = client
    .getSnapshot()
    .sessions.find(({ id }) => id === 'conv-a')
    ?.draftAttachments?.at(0)?.previewUrl;

  deleteResponse = () => Promise.reject(new Error('Catalog lock failure'));
  await expect(client.deleteSession?.('conv-a')).rejects.toThrow('Catalog lock failure');
  expect(client.getSnapshot().sessions.find(({ id }) => id === 'conv-a')).toBeDefined();
  expect(revoked).not.toContain(convAPreviewUrl);

  deleteResponse = () => {
    catalogSessions = [];
    return Promise.reject(
      new Error(
        'Conversation was removed, but execution history cleanup did not finish. Retry deletion or restart the Host to finish cleanup.',
      ),
    );
  };
  await expect(client.deleteSession?.('conv-a')).rejects.toThrow(
    /Conversation was removed, but execution history cleanup did not finish/,
  );
  expect(client.getSnapshot().sessions.find(({ id }) => id === 'conv-a')).toBeUndefined();
  expect(revoked).toContain(convAPreviewUrl);

  // 6. Overlapping local DELETE + catalog refresh never resurrects a deleted session's draft or leaks its preview URL.
  const convC = makeSummary('conv-c', 'Gamma');
  catalogSessions = [convC];
  await client.refreshCatalog?.();
  client.setDraft('conv-c', 'Race draft');
  client.addDraftAttachments?.('conv-c', [pngFile]);
  const convCPreviewUrl = client
    .getSnapshot()
    .sessions.find(({ id }) => id === 'conv-c')
    ?.draftAttachments?.at(0)?.previewUrl;
  let resolveRaceDelete!: () => void;
  deleteResponse = () => {
    catalogSessions = [];
    return new Promise<undefined>((resolve) => {
      resolveRaceDelete = () => resolve(undefined);
    });
  };
  const raceDeletePromise = client.deleteSession?.('conv-c');
  await client.refreshCatalog?.();
  resolveRaceDelete();
  await raceDeletePromise;
  expect(client.getSnapshot().sessions.find(({ id }) => id === 'conv-c')).toBeUndefined();
  expect(
    client
      .getSnapshot()
      .sessions.find((session) => session.isDraft && session.draft === 'Race draft'),
  ).toBeUndefined();
  expect(revoked).toContain(convCPreviewUrl);

  // 7. Demo deleteSession also revokes draft preview URLs.
  const demo = createDemoConversation(createDemoWorkspaces());
  demo.addDraftAttachments?.('sample', [pngFile]);
  const demoPreviewUrl = demo
    .getSnapshot()
    .sessions.find(({ id }) => id === 'sample')
    ?.draftAttachments?.at(0)?.previewUrl;
  await demo.deleteSession?.('sample');
  expect(revoked).toContain(demoPreviewUrl);
});
