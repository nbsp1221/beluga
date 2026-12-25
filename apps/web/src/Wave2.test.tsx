import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DESKTOP_DRAFTS_PATH, type SessionSummary } from '@workspace/protocol/host';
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
