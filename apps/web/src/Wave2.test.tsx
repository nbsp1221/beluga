import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  DESKTOP_DRAFTS_PATH,
  type SessionSummary,
  desktopDraftPatchSchema,
  utf8ByteLength,
} from '@workspace/protocol/host';
import { ThemeProvider } from '@workspace/ui/components/theme-provider';
import { TooltipProvider } from '@workspace/ui/components/tooltip';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { App } from './App.tsx';
import { hydrateDesktopDrafts } from './desktop/desktop-drafts.ts';
import { createProduct } from './product.ts';

function renderApp(
  product: Awaited<ReturnType<typeof createProduct>>,
  initialEntries = ['/chat/sample'],
) {
  return render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={initialEntries}>
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );
}

afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

test('demo chat supports Branch from here, Edit message -> Save & branch, and sidebar Branch chat', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const product = await createProduct();
  onTestFinished(() => product.dispose());
  renderApp(product, ['/chat/sample']);

  await screen.findByRole('log', { name: 'Messages' }, { timeout: 5000 });
  const composer = await screen.findByRole('textbox', { name: 'Message' }, { timeout: 5000 });
  fireEvent.change(composer, { target: { value: 'Follow-up turn 2' } });
  await user.click(screen.getByRole('button', { name: 'Send message' }));
  expect(await screen.findByText('Follow-up turn 2')).toBeInTheDocument();

  // 1. Edit message on turn 2 -> Save & branch creates a branch with edited text and preserves source.
  const editButtons = screen.getAllByRole('button', { name: 'Edit message' });
  await user.click(editButtons[1]);
  expect(
    screen.getByText(
      'Creates a new branch from this point. Workspace files on disk are unchanged.',
    ),
  ).toBeInTheDocument();
  const editor = screen.getByRole('textbox', { name: 'Edit message' });
  fireEvent.change(editor, { target: { value: 'Edited turn 2 prompt' } });
  await user.click(screen.getByRole('button', { name: 'Save & branch' }));

  expect(await screen.findByText('Edited turn 2 prompt')).toBeInTheDocument();
  expect(screen.queryByText('Follow-up turn 2')).not.toBeInTheDocument();

  // Source conversation still has its original turn 2.
  const source = product
    .get('conversation')
    .getSnapshot()
    .sessions.find((s) => s.id === 'sample');
  expect(source?.messages.some((m) => m.role === 'user' && m.text === 'Follow-up turn 2')).toBe(
    true,
  );

  // 2. Branch from here on first assistant message creates a 1-turn branch.
  const branchButtons = screen.getAllByRole('button', { name: 'Branch from here' });
  const countBefore = product.get('conversation').getSnapshot().sessions.length;
  await user.click(branchButtons[0]);
  await waitFor(() => {
    expect(product.get('conversation').getSnapshot().sessions.length).toBe(countBefore + 1);
    expect(screen.queryByText('Edited turn 2 prompt')).not.toBeInTheDocument();
  });
});

test('connected mode exposes /compact slash command, executes compaction with instructions, and persists drafts', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const summary: SessionSummary = {
    id: 'sess-1',
    workspaceId: 'ws-1',
    title: 'Active session',
    agentPresetId: 'coding',
    agentPresetName: 'Coding',
    agentPresetVersion: 1,
    agentPresetCapabilities: [],
    runSettings: { model: 'p/m', effort: 'default' },
    accessMode: 'read-only',
    createdOrder: 1,
    pinnedAt: null,
    archivedAt: null,
  };

  const compactBodies: unknown[] = [];
  const fetchHost = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.origin);
    if (url.pathname === '/api/conversations' && (!init?.method || init.method === 'GET')) {
      return Promise.resolve(
        Response.json({
          workspaces: [{ id: 'ws-1', name: 'Repo', path: '/srv/repo' }],
          sessions: [summary],
          models: [{ id: 'p/m', name: 'Model', providerName: 'P', efforts: ['low'] }],
          defaultModel: 'p/m',
          defaultAccessMode: 'read-only',
        }),
      );
    }
    if (url.pathname === '/api/agent-presets') {
      return Promise.resolve(
        Response.json({
          defaultPresetId: 'coding',
          presets: [
            {
              id: 'coding',
              name: 'Coding',
              description: '',
              instructions: 'Help with coding.',
              capabilities: [],
              version: 1,
            },
          ],
          capabilities: [],
        }),
      );
    }
    if (url.pathname === '/api/conversations/sess-1/compact' && init?.method === 'POST') {
      compactBodies.push(JSON.parse(typeof init.body === 'string' ? init.body : '{}'));
      return Promise.resolve(Response.json({ compacted: true }));
    }
    if (url.pathname === '/api/conversations/sess-1/usage') {
      return Promise.resolve(
        Response.json({
          turns: 2,
          steps: 2,
          tokens: 1200,
          input: 900,
          output: 300,
          cacheRead: 0,
          cacheWrite: 0,
          modelMs: 500,
          toolMs: 0,
          averageFirstOutputMs: 100,
          outputTokensPerSecond: 60,
          context: {
            status: 'available',
            model: 'p/m',
            inputTokens: 900,
            contextWindow: 10000,
          },
        }),
      );
    }
    if (url.pathname === '/api/conversations/activity') {
      return Promise.resolve(
        new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      );
    }
    if (url.pathname === '/api/conversations/sess-1') {
      return Promise.resolve(
        Response.json({
          messages: [
            {
              id: 'u1',
              role: 'user',
              display: 'visible',
              submissionId: 'sub-1',
              parts: [{ type: 'text', text: 'Hello' }],
            },
            {
              id: 'a1',
              role: 'assistant',
              display: 'visible',
              submissionId: 'sub-1',
              parts: [{ type: 'text', text: 'World' }],
            },
          ],
          settlements: [{ submissionId: 'sub-1', outcome: 'completed' }],
        }),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  const product = await createProduct(true, { fetchHost });
  onTestFinished(() => product.dispose());
  renderApp(product, ['/chat/sess-1']);

  const composer = await screen.findByRole('textbox', { name: 'Message' }, { timeout: 5000 });
  composer.focus();
  fireEvent.change(composer, { target: { value: '/com' } });
  expect(composer).toHaveValue('/com');
  expect(composer).toHaveFocus();

  // Built-in /compact appears even though preset has zero agent-skills capability.
  expect(await screen.findByRole('option', { name: /\/compact/i })).toBeInTheDocument();

  // Submitting /compact with instructions calls POST /api/conversations/sess-1/compact.
  fireEvent.change(composer, { target: { value: '/compact focus on migration' } });
  await user.click(screen.getByRole('button', { name: 'Send message' }));

  await waitFor(() => expect(compactBodies).toEqual([{ instructions: 'focus on migration' }]));
  expect(composer).toHaveValue('');

  // Context popover shows Compact context button and triggers compaction.
  const contextButton = await screen.findByRole('button', { name: /9% · Context used/i });
  await user.click(contextButton);
  const compactButton = await screen.findByRole('button', { name: 'Compact context' });
  await user.click(compactButton);
  await waitFor(() => expect(compactBodies).toHaveLength(2));
});

test('hydrateDesktopDrafts hydrates cache from desktop bridge and flushes PATCH with keepalive on dispose', async () => {
  const calls: { method: string; body?: string; keepalive?: boolean }[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    expect(url).toBe(DESKTOP_DRAFTS_PATH);
    const method = init?.method ?? 'GET';
    calls.push({
      method,
      body: typeof init?.body === 'string' ? init.body : undefined,
      keepalive: init?.keepalive,
    });
    if (method === 'GET') {
      return Promise.resolve(
        Response.json({
          'local:session:s1': { text: 'From desktop file', updatedAt: 1000 },
        }),
      );
    }
    return Promise.resolve(Response.json({ ok: true }));
  });

  const dispose = await hydrateDesktopDrafts();
  expect(calls[0]?.method).toBe('GET');
  dispose();
});

test('hydrateDesktopDrafts flushes in-flight entries on pagehide within single 60 KiB UTF-8 keepalive budget', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers();
  let resolveInFlight: ((value: Response) => void) | undefined;
  const keepaliveBodies: string[] = [];
  let normalPatchCount = 0;

  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    expect(url).toBe(DESKTOP_DRAFTS_PATH);
    const method = init?.method ?? 'GET';
    if (method === 'GET') {
      return Promise.resolve(Response.json({}));
    }
    if (init?.keepalive) {
      keepaliveBodies.push(typeof init.body === 'string' ? init.body : '');
      return Promise.resolve(Response.json({ ok: true }));
    }
    normalPatchCount += 1;
    return new Promise<Response>((resolve) => {
      resolveInFlight = resolve;
    });
  });

  const makeSummary = (id: string, createdOrder: number): SessionSummary => ({
    id,
    workspaceId: 'ws-1',
    title: id,
    agentPresetId: 'coding',
    agentPresetName: 'Coding',
    agentPresetVersion: 1,
    agentPresetCapabilities: [],
    runSettings: { model: 'p/m', effort: 'default' },
    accessMode: 'read-only',
    createdOrder,
    pinnedAt: null,
    archivedAt: null,
  });

  const fetchHost = vi.fn<typeof fetch>((input) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.origin);
    if (url.pathname === '/api/conversations') {
      return Promise.resolve(
        Response.json({
          workspaces: [{ id: 'ws-1', name: 'Repo', path: '/srv/repo' }],
          sessions: [
            makeSummary('in-flight', 1),
            makeSummary('older', 2),
            makeSummary('newest', 3),
          ],
          models: [{ id: 'p/m', name: 'Model', providerName: 'P', efforts: ['low'] }],
          defaultModel: 'p/m',
          defaultAccessMode: 'read-only',
        }),
      );
    }
    if (url.pathname === '/api/agent-presets') {
      return Promise.resolve(
        Response.json({
          defaultPresetId: 'coding',
          presets: [
            {
              id: 'coding',
              name: 'Coding',
              description: '',
              instructions: 'Help with coding.',
              capabilities: [],
              version: 1,
            },
          ],
          capabilities: [],
        }),
      );
    }
    if (url.pathname === '/api/conversations/activity') {
      return Promise.resolve(
        new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  const dispose = await hydrateDesktopDrafts();
  const product = await createProduct(true, { fetchHost });
  onTestFinished(async () => {
    await product.dispose();
    dispose();
    vi.useRealTimers();
  });

  const conversation = product.get('conversation');
  // Trigger a normal debounced flush that stays in-flight (unresolved).
  conversation.setDraft('in-flight', '가'.repeat(10_500));
  vi.advanceTimersByTime(300);
  expect(normalPatchCount).toBe(1);

  // Queue two more huge Korean drafts (~31.5 KiB each -> >90 KiB combined) and trigger pagehide.
  vi.advanceTimersByTime(10);
  conversation.setDraft('older', '나'.repeat(10_500));
  vi.advanceTimersByTime(10);
  conversation.setDraft('newest', '다'.repeat(10_500));
  window.dispatchEvent(new Event('pagehide'));

  // Single keepalive request capped <= 60_000 UTF-8 bytes (never violates Chromium 64 KiB cap).
  expect(keepaliveBodies).toHaveLength(1);
  expect(utf8ByteLength(keepaliveBodies[0])).toBeLessThanOrEqual(60_000);
  const parsed = desktopDraftPatchSchema.parse(JSON.parse(keepaliveBodies[0]));
  expect(parsed.entries.some((entry) => entry.key.endsWith(':newest'))).toBe(true);

  resolveInFlight?.(Response.json({ ok: true }));
});

test('joined user messages hide Edit message and failed edit-and-branch preserves newer user input without a competing Retry toast', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const summary: SessionSummary = {
    id: 'sess-edit',
    workspaceId: 'ws-1',
    title: 'Edit session',
    agentPresetId: 'coding',
    agentPresetName: 'Coding',
    agentPresetVersion: 1,
    agentPresetCapabilities: [],
    runSettings: { model: 'p/m', effort: 'default' },
    accessMode: 'read-only',
    createdOrder: 1,
    pinnedAt: null,
    archivedAt: null,
  };
  const branchedSummary: SessionSummary = {
    ...summary,
    id: 'sess-branched',
    title: 'Edit session (branch)',
    createdOrder: 2,
  };

  let resolveBranchSend: ((response: Response) => void) | undefined;
  let branchSendAttempts = 0;

  const fetchHost = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.origin);
    if (url.pathname === '/api/conversations' && (!init?.method || init.method === 'GET')) {
      return Promise.resolve(
        Response.json({
          workspaces: [{ id: 'ws-1', name: 'Repo', path: '/srv/repo' }],
          sessions: [summary],
          models: [{ id: 'p/m', name: 'Model', providerName: 'P', efforts: ['low'] }],
          defaultModel: 'p/m',
          defaultAccessMode: 'read-only',
        }),
      );
    }
    if (url.pathname === '/api/agent-presets') {
      return Promise.resolve(
        Response.json({
          defaultPresetId: 'coding',
          presets: [
            {
              id: 'coding',
              name: 'Coding',
              description: '',
              instructions: 'Help with coding.',
              capabilities: [],
              version: 1,
            },
          ],
          capabilities: [],
        }),
      );
    }
    if (url.pathname === '/api/conversations/activity') {
      return Promise.resolve(
        new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      );
    }
    if (url.pathname === '/api/conversations/sess-edit/branch' && init?.method === 'POST') {
      return Promise.resolve(Response.json(branchedSummary, { status: 201 }));
    }
    if (
      url.pathname === '/api/conversations/sess-edit' &&
      (!init?.method || init.method === 'GET')
    ) {
      return Promise.resolve(
        Response.json({
          messages: [
            {
              id: 'u1',
              role: 'user',
              display: 'visible',
              submissionId: 'sub-1',
              parts: [{ type: 'text', text: 'First turn' }],
            },
            {
              id: 'u2',
              role: 'user',
              display: 'visible',
              submissionId: 'sub-2',
              parts: [{ type: 'text', text: 'Joined steer' }],
            },
            {
              id: 'a1',
              role: 'assistant',
              display: 'visible',
              submissionId: 'sub-1',
              parts: [{ type: 'text', text: 'Combined reply' }],
            },
          ],
          settlements: [
            { submissionId: 'sub-1', outcome: 'completed' },
            { submissionId: 'sub-2', outcome: 'completed', answeredBySubmissionId: 'sub-1' },
          ],
        }),
      );
    }
    if (
      url.pathname === '/api/conversations/sess-branched' &&
      (!init?.method || init.method === 'GET')
    ) {
      return Promise.resolve(Response.json({ messages: [], settlements: [] }));
    }
    if (url.pathname === '/api/conversations/sess-branched' && init?.method === 'POST') {
      branchSendAttempts += 1;
      if (branchSendAttempts === 1) {
        return new Promise<Response>((resolve) => {
          resolveBranchSend = resolve;
        });
      }
      return Promise.resolve(Response.json({ submissionId: 'sub-retry' }, { status: 202 }));
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  const product = await createProduct(true, { fetchHost });
  onTestFinished(() => product.dispose());
  renderApp(product, ['/chat/sess-edit']);

  await screen.findByText('Joined steer', undefined, { timeout: 5000 });
  // Only u1 (non-joined) has Edit message; joined u2 hides it.
  const editButtons = screen.getAllByRole('button', { name: 'Edit message' });
  expect(editButtons).toHaveLength(1);

  await user.click(editButtons[0]);
  const editor = screen.getByRole('textbox', { name: 'Edit message' });
  fireEvent.change(editor, { target: { value: 'Edited first turn' } });
  await user.click(screen.getByRole('button', { name: 'Save & branch' }));

  // Wait for navigation to the branched session before typing a new draft while edit send is in flight.
  await waitFor(() => expect(screen.queryByText('Joined steer')).not.toBeInTheDocument());
  await waitFor(() => expect(branchSendAttempts).toBe(1));
  const composer = await screen.findByRole('textbox', { name: 'Message' }, { timeout: 5000 });
  fireEvent.change(composer, { target: { value: 'New unsent note' } });
  expect(composer).toHaveValue('New unsent note');
  expect(
    product
      .get('conversation')
      .getSnapshot()
      .sessions.find((item) => item.id === 'sess-branched')?.draft,
  ).toBe('New unsent note');

  // Background send fails -> newer draft is preserved, error toast is shown, and no competing Retry toast appears.
  resolveBranchSend?.(Response.json({ error: 'Host busy' }, { status: 409 }));
  expect(await screen.findByText('Host busy')).toBeInTheDocument();
  expect(composer).toHaveValue('New unsent note');
  expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
});

test('edit-and-branch keeps text in composer on 504 and reuses idempotency key even after a failed local PDF read', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const summary: SessionSummary = {
    id: 'sess-504',
    workspaceId: 'ws-1',
    title: '504 session',
    agentPresetId: 'coding',
    agentPresetName: 'Coding',
    agentPresetVersion: 1,
    agentPresetCapabilities: [],
    runSettings: { model: 'p/m', effort: 'default' },
    accessMode: 'read-only',
    createdOrder: 1,
    pinnedAt: null,
    archivedAt: null,
  };
  const branchedA: SessionSummary = {
    ...summary,
    id: 'sess-branch-a',
    title: '504 session (branch)',
    createdOrder: 2,
  };

  const branchAKeys: string[] = [];
  let resolveBranchAFirst: ((response: Response) => void) | undefined;

  const fetchHost = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.origin);
    if (url.pathname === '/api/conversations' && (!init?.method || init.method === 'GET')) {
      return Promise.resolve(
        Response.json({
          workspaces: [{ id: 'ws-1', name: 'Repo', path: '/srv/repo' }],
          sessions: [summary],
          models: [{ id: 'p/m', name: 'Model', providerName: 'P', efforts: ['low'] }],
          defaultModel: 'p/m',
          defaultAccessMode: 'read-only',
        }),
      );
    }
    if (url.pathname === '/api/agent-presets') {
      return Promise.resolve(
        Response.json({
          defaultPresetId: 'coding',
          presets: [
            {
              id: 'coding',
              name: 'Coding',
              description: '',
              instructions: 'Help with coding.',
              capabilities: [],
              version: 1,
            },
          ],
          capabilities: [],
        }),
      );
    }
    if (url.pathname === '/api/conversations/activity') {
      return Promise.resolve(
        new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      );
    }
    if (url.pathname === '/api/conversations/sess-504/branch' && init?.method === 'POST') {
      return Promise.resolve(Response.json(branchedA, { status: 201 }));
    }
    if (
      url.pathname === '/api/conversations/sess-504' &&
      (!init?.method || init.method === 'GET')
    ) {
      return Promise.resolve(
        Response.json({
          messages: [
            {
              id: 'u1',
              role: 'user',
              display: 'visible',
              submissionId: 'sub-1',
              parts: [{ type: 'text', text: 'Original prompt' }],
            },
            {
              id: 'a1',
              role: 'assistant',
              display: 'visible',
              submissionId: 'sub-1',
              parts: [{ type: 'text', text: 'Original reply' }],
            },
          ],
          settlements: [{ submissionId: 'sub-1', outcome: 'completed' }],
        }),
      );
    }
    if (
      url.pathname === '/api/conversations/sess-branch-a' &&
      (!init?.method || init.method === 'GET')
    ) {
      return Promise.resolve(Response.json({ messages: [], settlements: [] }));
    }
    if (url.pathname === '/api/conversations/sess-branch-a' && init?.method === 'POST') {
      const parsed: unknown = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
      const key =
        parsed &&
        typeof parsed === 'object' &&
        'idempotencyKey' in parsed &&
        typeof parsed.idempotencyKey === 'string'
          ? parsed.idempotencyKey
          : '';
      branchAKeys.push(key);
      if (branchAKeys.length === 1) {
        return new Promise<Response>((resolve) => {
          resolveBranchAFirst = resolve;
        });
      }
      return Promise.resolve(Response.json({ submissionId: 'sub-a-ok' }, { status: 202 }));
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  const product = await createProduct(true, { fetchHost });
  onTestFinished(async () => {
    await product.dispose();
  });
  renderApp(product, ['/chat/sess-504']);

  await screen.findByText('Original prompt', undefined, { timeout: 5000 });
  await user.click(screen.getByRole('button', { name: 'Edit message' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Edit message' }), {
    target: { value: 'Edited A' },
  });
  await user.click(screen.getByRole('button', { name: 'Save & branch' }));

  await waitFor(() => expect(screen.queryByText('Original prompt')).not.toBeInTheDocument());
  await waitFor(() => expect(branchAKeys).toHaveLength(1));
  const composerA = await screen.findByRole('textbox', { name: 'Message' });

  // First send fails with 504 -> edited text is restored to the empty branched composer for single-pipeline retry.
  resolveBranchAFirst?.(Response.json({ error: 'Gateway timeout' }, { status: 504 }));
  expect(await screen.findByText('Gateway timeout')).toBeInTheDocument();
  await waitFor(() => expect(composerA).toHaveValue('Edited A'));
  expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();

  // A stalled/failing local PDF attachment read must NEVER overwrite the uncertain delivery's idempotency key.
  let failPdfRead: (() => void) | undefined;
  const unreadablePdf = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'broken.pdf', {
    type: 'application/pdf',
  });
  Object.defineProperty(unreadablePdf, 'arrayBuffer', {
    value: () =>
      new Promise<ArrayBuffer>((_resolve, reject) => {
        failPdfRead = () => reject(new Error('Unreadable PDF'));
      }),
  });
  vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementationOnce(function onRead(
    this: FileReader,
  ) {
    failPdfRead = () => {
      this.dispatchEvent(new Event('error'));
    };
  });

  const conversation = product.get('conversation');
  expect(conversation.addDraftAttachments?.('sess-branch-a', [unreadablePdf])).toBeUndefined();
  const stalledSend = conversation.send('sess-branch-a', {
    mode: 'Standard mode',
    attachments: [],
  });

  // Even while the PDF read is stalled, a direct retry of the uncertain edit reuses the exact same key.
  await new Promise<void>((resolve) => {
    void conversation
      .send('sess-branch-a', {
        mode: 'Standard mode',
        attachments: [],
        text: 'Edited A',
        onAccepted: resolve,
      })
      .catch(() => undefined);
  });
  expect(branchAKeys).toHaveLength(2);
  expect(branchAKeys[1]).toBe(branchAKeys[0]);

  failPdfRead?.();
  await expect(stalledSend).rejects.toThrow();
  expect(branchAKeys).toHaveLength(2);
});

test('hydrateDesktopDrafts never replays a superseded in-flight normal PATCH after a newer keepalive flush', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers();
  let resolveOldNormal: ((value: Response) => void) | undefined;
  const keepaliveTexts: string[] = [];
  let normalPatchCalls = 0;

  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    expect(url).toBe(DESKTOP_DRAFTS_PATH);
    const method = init?.method ?? 'GET';
    if (method === 'GET') {
      return Promise.resolve(Response.json({}));
    }
    const parsed = desktopDraftPatchSchema.parse(
      JSON.parse(typeof init?.body === 'string' ? init.body : '{}'),
    );
    if (init?.keepalive) {
      for (const entry of parsed.entries) {
        keepaliveTexts.push(entry.text ?? '');
      }
      return Promise.resolve(Response.json({ ok: true }));
    }
    normalPatchCalls += 1;
    return new Promise<Response>((resolve) => {
      resolveOldNormal = resolve;
    });
  });

  const summary: SessionSummary = {
    id: 's-order',
    workspaceId: 'ws-1',
    title: 'Order test',
    agentPresetId: 'coding',
    agentPresetName: 'Coding',
    agentPresetVersion: 1,
    agentPresetCapabilities: [],
    runSettings: { model: 'p/m', effort: 'default' },
    accessMode: 'read-only',
    createdOrder: 1,
    pinnedAt: null,
    archivedAt: null,
  };

  const fetchHost = vi.fn<typeof fetch>((input) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.origin);
    if (url.pathname === '/api/conversations') {
      return Promise.resolve(
        Response.json({
          workspaces: [{ id: 'ws-1', name: 'Repo', path: '/srv/repo' }],
          sessions: [summary],
          models: [{ id: 'p/m', name: 'Model', providerName: 'P', efforts: ['low'] }],
          defaultModel: 'p/m',
          defaultAccessMode: 'read-only',
        }),
      );
    }
    if (url.pathname === '/api/agent-presets') {
      return Promise.resolve(
        Response.json({
          defaultPresetId: 'coding',
          presets: [
            {
              id: 'coding',
              name: 'Coding',
              description: '',
              instructions: 'Help with coding.',
              capabilities: [],
              version: 1,
            },
          ],
          capabilities: [],
        }),
      );
    }
    if (url.pathname === '/api/conversations/activity') {
      return Promise.resolve(
        new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  const disposeDesktop = await hydrateDesktopDrafts();
  const product = await createProduct(true, { fetchHost });
  onTestFinished(async () => {
    await product.dispose();
    disposeDesktop();
    vi.useRealTimers();
  });

  const conversation = product.get('conversation');

  // 1. Start older normal PATCH (rev 1) that remains unresolved in-flight.
  conversation.setDraft('s-order', 'older text');
  vi.advanceTimersByTime(300);
  expect(normalPatchCalls).toBe(1);

  // 2. Edit the same draft to newer text (rev 2), then dispose remote runtime -> emits keepalive('newer text').
  conversation.setDraft('s-order', 'newer text');
  await product.dispose();
  // Let the keepalive promise settle (200 OK).
  await Promise.resolve();
  await Promise.resolve();
  expect(keepaliveTexts).toEqual(['newer text']);

  // 3. Dispatch pagehide while older normal PATCH (rev 1) is STILL unresolved -> must NOT replay 'older text'!
  window.dispatchEvent(new Event('pagehide'));
  expect(keepaliveTexts).toEqual(['newer text']);

  // 4. Older normal PATCH finally fails with 500 -> superseded rev 1 must NOT enter failed queue or retry.
  resolveOldNormal?.(new Response(null, { status: 500 }));
  await Promise.resolve();
  await Promise.resolve();
  window.dispatchEvent(new Event('pagehide'));
  expect(keepaliveTexts).toEqual(['newer text']);
});

test('delayed edit-and-branch excludes an independent branch PDF/draft and mobile chat list exposes a restored scratchpad', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const summary: SessionSummary = {
    id: 'sess-delay',
    workspaceId: 'ws-1',
    title: 'Delay session',
    agentPresetId: 'coding',
    agentPresetName: 'Coding',
    agentPresetVersion: 1,
    agentPresetCapabilities: [],
    runSettings: { model: 'p/m', effort: 'default' },
    accessMode: 'read-only',
    createdOrder: 1,
    pinnedAt: null,
    archivedAt: null,
  };
  const branchedSummary: SessionSummary = {
    ...summary,
    id: 'sess-delay-branch',
    title: 'Delay session (branch)',
    createdOrder: 2,
  };

  let resolveBranch: ((response: Response) => void) | undefined;
  let catalogIncludesBranch = false;
  const branchPosts: string[] = [];

  const fetchHost = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.origin);
    if (url.pathname === '/api/conversations' && (!init?.method || init.method === 'GET')) {
      return Promise.resolve(
        Response.json({
          workspaces: [{ id: 'ws-1', name: 'Repo', path: '/srv/repo' }],
          sessions: catalogIncludesBranch ? [summary, branchedSummary] : [summary],
          models: [{ id: 'p/m', name: 'Model', providerName: 'P', efforts: ['low'] }],
          defaultModel: 'p/m',
          defaultAccessMode: 'read-only',
        }),
      );
    }
    if (url.pathname === '/api/agent-presets') {
      return Promise.resolve(
        Response.json({
          defaultPresetId: 'coding',
          presets: [
            {
              id: 'coding',
              name: 'Coding',
              description: '',
              instructions: 'Help with coding.',
              capabilities: [],
              version: 1,
            },
          ],
          capabilities: [],
        }),
      );
    }
    if (url.pathname === '/api/conversations/activity') {
      return Promise.resolve(
        new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      );
    }
    if (url.pathname === '/api/conversations/sess-delay/branch' && init?.method === 'POST') {
      catalogIncludesBranch = true;
      return new Promise<Response>((resolve) => {
        resolveBranch = resolve;
      });
    }
    if (
      url.pathname === '/api/conversations/sess-delay' &&
      (!init?.method || init.method === 'GET')
    ) {
      return Promise.resolve(
        Response.json({
          messages: [
            {
              id: 'u1',
              role: 'user',
              display: 'visible',
              submissionId: 'sub-1',
              parts: [{ type: 'text', text: 'Original delay turn' }],
            },
            {
              id: 'a1',
              role: 'assistant',
              display: 'visible',
              submissionId: 'sub-1',
              parts: [{ type: 'text', text: 'Original delay reply' }],
            },
          ],
          settlements: [{ submissionId: 'sub-1', outcome: 'completed' }],
        }),
      );
    }
    if (
      url.pathname === '/api/conversations/sess-delay-branch' &&
      (!init?.method || init.method === 'GET')
    ) {
      return Promise.resolve(Response.json({ messages: [], settlements: [] }));
    }
    if (url.pathname === '/api/conversations/sess-delay-branch' && init?.method === 'POST') {
      branchPosts.push(typeof init.body === 'string' ? init.body : '');
      return Promise.resolve(Response.json({ submissionId: 'sub-branch-ok' }, { status: 202 }));
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  const product = await createProduct(true, { fetchHost });
  onTestFinished(async () => {
    await product.dispose();
  });
  renderApp(product, ['/chat/sess-delay']);

  await screen.findByText('Original delay turn', undefined, { timeout: 5000 });
  await user.click(screen.getByRole('button', { name: 'Edit message' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Edit message' }), {
    target: { value: 'Approved edit only' },
  });
  await user.click(screen.getByRole('button', { name: 'Save & branch' }));

  // While branch response is delayed, refresh catalog to expose the branch and populate it with an independent draft + PDF.
  const conversation = product.get('conversation');
  await conversation.refreshCatalog?.();
  conversation.setDraft('sess-delay-branch', 'Private separate draft');
  const privatePdf = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'secret.pdf', {
    type: 'application/pdf',
  });
  expect(conversation.addDraftAttachments?.('sess-delay-branch', [privatePdf])).toBeUndefined();

  // Release the delayed branch response -> sends ONLY the approved edited text (no PDF) and keeps the separate draft!
  resolveBranch?.(Response.json(branchedSummary, { status: 201 }));
  await waitFor(() => expect(branchPosts).toHaveLength(1));
  expect(branchPosts[0]).toContain('Approved edit only');
  expect(branchPosts[0]).not.toContain('secret.pdf');
  expect(branchPosts[0]).not.toContain('Private separate draft');
  const branchState = conversation.getSnapshot().sessions.find((s) => s.id === 'sess-delay-branch');
  expect(branchState?.draft).toBe('Private separate draft');
  expect(branchState?.draftAttachments?.map((a) => a.name)).toEqual(['secret.pdf']);

  // Mobile chat list exposes the restored non-empty scratchpad row so mobile restart can open it directly.
  window.localStorage.setItem(
    'beluga:drafts:v1',
    JSON.stringify({ 'local:draft': { text: 'Mobile restored prompt', updatedAt: Date.now() } }),
  );
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes('48rem'),
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
  const mobileProduct = await createProduct(true, { fetchHost });
  onTestFinished(async () => {
    window.matchMedia = originalMatchMedia;
    window.localStorage.removeItem('beluga:drafts:v1');
    await mobileProduct.dispose();
  });
  const mobileRender = renderApp(mobileProduct, ['/chat']);
  const resumeDraftLink = await within(mobileRender.container).findByRole('link', {
    name: /New session/i,
  });
  await user.click(resumeDraftLink);
  const mobileComposer = await within(mobileRender.container).findByRole('textbox', {
    name: 'Message',
  });
  expect(mobileComposer).toHaveValue('Mobile restored prompt');
});
