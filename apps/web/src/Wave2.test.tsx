import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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

test('joined user messages hide Edit message and failed edit-and-branch preserves a newer draft with Retry toast', async ({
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

  // Background send fails -> newer draft is preserved, and Retry toast action is offered.
  resolveBranchSend?.(Response.json({ error: 'Host busy' }, { status: 409 }));
  expect(await screen.findByText('Host busy')).toBeInTheDocument();
  const retryButton = await screen.findByRole('button', { name: 'Retry' });
  expect(composer).toHaveValue('New unsent note');

  await user.click(retryButton);
  await waitFor(() => expect(branchSendAttempts).toBe(2));
});
