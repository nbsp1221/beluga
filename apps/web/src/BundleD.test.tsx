import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MANUAL_UNREAD_MARKER, type SessionSummary } from '@workspace/protocol/host';
import { ThemeProvider } from '@workspace/ui/components/theme-provider';
import { TooltipProvider } from '@workspace/ui/components/tooltip';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { App } from './App.tsx';
import { createProduct } from './product.ts';

async function renderApp(initialEntries = ['/chat/sample']) {
  const product = await createProduct();
  const utils = render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={initialEntries}>
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );
  return { product, ...utils };
}

async function openMenu(user: ReturnType<typeof userEvent.setup>, button: HTMLElement) {
  button.focus();
  await user.keyboard('{Enter}');
}

afterEach(() => {
  window.localStorage.clear();
  document.querySelector('meta[name="beluga-desktop"]')?.remove();
  vi.restoreAllMocks();
});

test('Settings General exposes chat display settings, persists them, and renders zero dead placeholders', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const { product } = await renderApp();
  onTestFinished(() => product.dispose());

  const messages = await screen.findByRole('log', { name: 'Messages' }, { timeout: 5000 });
  expect(messages).toHaveAttribute('data-chat-font-size', 'default');

  // Scroll-to-bottom button is mounted in ChatView.
  expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeInTheDocument();

  // Dead left-rail placeholders are removed; real Edit/Branch actions are mounted.
  expect(screen.queryByRole('button', { name: 'Plugins' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Automation' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Edit message' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Branch from here' })).toBeInTheDocument();

  // Open Settings -> General and verify zero Not available yet / Language / Edit shortcuts / Workspaces placeholders.
  await user.click(screen.getByRole('button', { name: 'Settings' }));
  expect(await screen.findByText('Conversation font size')).toBeInTheDocument();
  expect(screen.queryByText('Not available yet')).not.toBeInTheDocument();
  expect(screen.queryByText('Language')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Edit shortcuts' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Workspaces' })).not.toBeInTheDocument();

  await user.click(screen.getByRole('combobox', { name: 'Conversation font size' }));
  await user.click(await screen.findByRole('option', { name: 'Large' }));
  await user.click(screen.getByRole('combobox', { name: 'Work details' }));
  await user.click(await screen.findByRole('option', { name: 'Detailed' }));
  await user.click(screen.getByRole('combobox', { name: 'Collapse work details' }));
  await user.click(await screen.findByRole('option', { name: 'Keep open' }));
  await user.keyboard('{Escape}');

  await waitFor(() => expect(messages).toHaveAttribute('data-chat-font-size', 'large'));
  expect(window.localStorage.getItem('beluga:chat-font-size')).toBe('large');
  expect(window.localStorage.getItem('beluga:work-details')).toBe('detailed');
  expect(window.localStorage.getItem('beluga:work-collapse')).toBe('never');
});

test('demo session row exports latest visible messages and omits Copy chat link', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const { product } = await renderApp(['/chat/sample']);
  onTestFinished(() => product.dispose());

  // Send a follow-up in demo mode and verify Export chat includes the latest visible message.
  await screen.findByRole('log', { name: 'Messages' }, { timeout: 5000 });
  const composer = await screen.findByRole('textbox', { name: 'Message' }, { timeout: 5000 });
  fireEvent.change(composer, { target: { value: 'Third visible question' } });
  await user.click(screen.getByRole('button', { name: 'Send message' }));
  expect(
    await screen.findByText('Third visible question', {}, { timeout: 5000 }),
  ).toBeInTheDocument();

  let exportedMarkdown = '';
  const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj) => {
    if (obj instanceof Blob) {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === 'string') {
          exportedMarkdown = reader.result;
        }
      };
      reader.readAsText(obj);
    }
    return 'blob:exported-demo';
  });
  const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  const anchorClickSpy = vi
    .spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(() => undefined);
  onTestFinished(() => {
    createUrlSpy.mockRestore();
    revokeUrlSpy.mockRestore();
    anchorClickSpy.mockRestore();
  });

  // Open row menu on active demo session: Copy chat link is omitted (only Copy session ID).
  const actionsButton = await screen.findByRole('button', {
    name: 'Actions for Explore the project',
  });
  await openMenu(user, actionsButton);
  expect(screen.queryByText('Move to section')).not.toBeInTheDocument();
  expect(screen.getByRole('menuitem', { name: 'Branch chat' })).toBeInTheDocument();
  expect(screen.queryByText('Open in new tab')).not.toBeInTheDocument();
  expect(screen.queryByRole('menuitem', { name: 'Copy' })).not.toBeInTheDocument();
  expect(screen.getByRole('menuitem', { name: 'Copy session ID' })).toBeInTheDocument();

  await user.click(screen.getByRole('menuitem', { name: 'Export chat' }));
  await waitFor(() => expect(exportedMarkdown).toContain('Third visible question'));
  expect(exportedMarkdown).toContain('Explain how this project is organized.');
});

test('archived session can be permanently deleted via confirmation dialog', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const { product } = await renderApp(['/chat/welcome']);
  onTestFinished(() => product.dispose());

  // Archive then permanently delete via confirmation dialog.
  await openMenu(
    user,
    await screen.findByRole('button', { name: 'Actions for Explore the project' }),
  );
  await user.click(await screen.findByRole('menuitem', { name: 'Archive' }));
  expect(await screen.findByText('Conversation archived')).toBeVisible();
  await openMenu(user, screen.getByRole('button', { name: 'View options' }));
  await user.click(await screen.findByRole('menuitem', { name: 'Show archived' }));

  const archivedMenu = await screen.findByRole('button', {
    name: 'Actions for Explore the project',
  });
  await openMenu(user, archivedMenu);
  await user.click(await screen.findByRole('menuitem', { name: 'Delete permanently' }));
  expect(await screen.findByText('Delete conversation permanently?')).toBeInTheDocument();
  expect(screen.getByText(/in-memory demo session/i)).toBeInTheDocument();
  expect(screen.queryByText(/Flue/i)).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Delete permanently' }));
  await waitFor(() =>
    expect(
      screen.queryByRole('button', { name: 'Actions for Explore the project' }),
    ).not.toBeInTheDocument(),
  );
});

test('connected product gates Retry on pending permissions, isolates Retry per session, offers web-only Copy chat link, and acknowledges manual unread on command-palette navigation', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const focusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  onTestFinished(() => focusSpy.mockRestore());

  const makeSummary = (id: string, title: string): SessionSummary => ({
    id,
    title,
    workspaceId: 'ws-1',
    agentPresetId: 'preset-1',
    agentPresetName: 'Standard',
    agentPresetVersion: 1,
    agentPresetCapabilities: ['file.read', 'file.write', 'shell.exec'],
    runSettings: { model: 'provider/model', effort: 'low' },
    accessMode: 'full-access',
  });

  const sessions = [makeSummary('sess-a', 'Failed Alpha'), makeSummary('sess-b', 'Failed Beta')];
  const acknowledged: { id: string; submissionId: string }[] = [];
  let resolveAccess!: (response: Response) => void;
  const deferredAccess = new Promise<Response>((resolve) => {
    resolveAccess = resolve;
  });
  let resolveRetryA!: () => void;
  const deferredRetryA = new Promise<void>((resolve) => {
    resolveRetryA = resolve;
  });
  let sendCount = 0;

  let activityController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const encoder = new TextEncoder();

  const pushActivity = (payload: Record<string, unknown>) => {
    activityController?.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
  };

  const failedHistory = (label: string) => ({
    messages: [
      {
        id: `${label}-u`,
        role: 'user',
        display: 'visible',
        submissionId: `${label}-sub`,
        parts: [{ type: 'text', text: `Run ${label}` }],
      },
      {
        id: `${label}-a`,
        role: 'assistant',
        display: 'visible',
        submissionId: `${label}-sub`,
        parts: [],
      },
    ],
    settlements: [
      {
        submissionId: `${label}-sub`,
        outcome: 'failed',
        error: { name: 'Error', message: `Failed ${label}` },
      },
    ],
  });

  const fetchHost = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
    const path = url.pathname;
    const method = init?.method ?? 'GET';

    if (path === '/api/conversations' && method === 'GET') {
      return Promise.resolve(
        Response.json({
          workspaces: [{ id: 'ws-1', name: 'Repo', path: '/repo' }],
          sessions,
          models: [
            { id: 'provider/model', name: 'Model', providerName: 'Provider', efforts: ['low'] },
          ],
          defaultModel: 'provider/model',
          defaultAccessMode: 'full-access',
        }),
      );
    }
    if (path === '/api/agent-presets' && method === 'GET') {
      return Promise.resolve(
        Response.json({
          presets: [
            {
              id: 'preset-1',
              name: 'Standard',
              description: '',
              instructions: 'Help.',
              capabilities: ['file.read', 'file.write', 'shell.exec'],
              version: 1,
            },
          ],
          capabilities: [
            { id: 'file.read', name: 'Read', description: 'Read files' },
            {
              id: 'file.write',
              name: 'Write',
              description: 'Write files',
              access: 'file-write',
            },
            {
              id: 'shell.exec',
              name: 'Shell',
              description: 'Run commands',
              access: 'shell',
            },
          ],
          defaultPresetId: 'preset-1',
        }),
      );
    }
    if (path === '/api/conversations/activity') {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          activityController = controller;
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                'sess-b': {
                  running: false,
                  lastActivityAt: '2026-12-23T00:00:00.000Z',
                  unreadCompletion: MANUAL_UNREAD_MARKER,
                },
              })}\n\n`,
            ),
          );
        },
      });
      return Promise.resolve(
        new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
      );
    }
    if (path === '/api/conversations/sess-a/access-mode' && method === 'PUT') {
      return deferredAccess;
    }
    if (path.endsWith('/read') && method === 'PUT') {
      const id = path.split('/').at(-2) ?? '';
      const parsed: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
      if (
        parsed &&
        typeof parsed === 'object' &&
        'submissionId' in parsed &&
        typeof parsed.submissionId === 'string'
      ) {
        acknowledged.push({ id, submissionId: parsed.submissionId });
      }
      pushActivity({});
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    if (path.endsWith('/usage')) {
      return Promise.resolve(
        Response.json({
          turns: 1,
          steps: 1,
          modelMs: 10,
          toolMs: 0,
          tokens: 10,
          input: 5,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
        }),
      );
    }
    if (
      (path === '/api/conversations/sess-a' || path === '/api/conversations/sess-b') &&
      method === 'POST'
    ) {
      sendCount += 1;
      const id = path.split('/').at(-1) ?? '';
      return Promise.resolve(
        Response.json(
          {
            submissionId: `retry-${id}`,
            streamUrl: `http://localhost/api/conversations/${id}`,
            offset: '-1',
          },
          { status: 202 },
        ),
      );
    }
    if (url.searchParams.get('view') === 'updates') {
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
        if (path === '/api/conversations/sess-a') {
          void deferredRetryA.then(() => {
            resolve(
              new Response(
                `event: data\ndata: ${JSON.stringify({
                  type: 'submission-settled',
                  submissionId: 'retry-sess-a',
                  outcome: 'completed',
                })}\n\n`,
                {
                  status: 200,
                  headers: { 'content-type': 'text/event-stream', 'Stream-Next-Offset': '2' },
                },
              ),
            );
          });
        }
      });
    }
    if (path === '/api/conversations/sess-a') {
      return Promise.resolve(
        Response.json(failedHistory('Alpha'), { headers: { 'Stream-Next-Offset': '1' } }),
      );
    }
    if (path === '/api/conversations/sess-b') {
      return Promise.resolve(
        Response.json(failedHistory('Beta'), { headers: { 'Stream-Next-Offset': '1' } }),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  const product = await createProduct(true, {
    fetchHost,
    sessionUrl: (id) => `http://localhost/chat/${id}`,
  });
  onTestFinished(async () => {
    resolveRetryA();
    await product.dispose();
  });

  render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={['/chat/sess-a']}>
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );

  // Connected web exposes Copy submenu (with Chat link).
  const actionsA = await screen.findByRole(
    'button',
    { name: 'Actions for Failed Alpha' },
    { timeout: 5000 },
  );
  await openMenu(user, actionsA);
  expect(screen.getByRole('menuitem', { name: 'Copy' })).toBeInTheDocument();
  await user.keyboard('{Escape}');

  // Wait for failed turn Retry button to render in sess-a.
  const retryButtonA = await screen.findByRole('button', { name: 'Retry' }, { timeout: 5000 });
  expect(retryButtonA).toBeEnabled();

  // Start deferred permission downgrade: Retry must become disabled immediately and not dispatch.
  const accessSelect = await screen.findByRole('combobox', { name: 'Access mode' });
  await openMenu(user, accessSelect);
  await user.click(await screen.findByRole('option', { name: /Read only/i }));
  await waitFor(() => expect(retryButtonA).toBeDisabled());
  await user.click(retryButtonA);
  expect(sendCount).toBe(0);

  // Resolve permission downgrade -> Retry re-enables.
  resolveAccess(Response.json({ mode: 'read-only' }));
  await waitFor(() => expect(retryButtonA).toBeEnabled());

  // Click Retry in sess-a (stays pending), then navigate to manually unread sess-b via Command Palette.
  await user.click(retryButtonA);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Retrying…' })).toBeDisabled());

  await user.keyboard('{Control>}k{/Control}');
  const paletteItem = await screen.findByRole('option', { name: /Failed Beta/i });
  await user.click(paletteItem);

  // sess-b must acknowledge its manual unread marker AND its Retry button must stay enabled (no leak from sess-a).
  await waitFor(() =>
    expect(acknowledged).toContainEqual({ id: 'sess-b', submissionId: MANUAL_UNREAD_MARKER }),
  );
  const retryButtonB = await screen.findByRole('button', { name: 'Retry' }, { timeout: 5000 });
  expect(retryButtonB).toBeEnabled();

  // Marking the ALREADY-OPEN sess-b manually unread must NOT be auto-acknowledged.
  const ackCountBefore = acknowledged.length;
  pushActivity({
    'sess-b': {
      running: false,
      lastActivityAt: '2026-12-23T00:01:00.000Z',
      unreadCompletion: MANUAL_UNREAD_MARKER,
    },
  });
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 60);
  });
  expect(acknowledged).toHaveLength(ackCountBefore);
});

test('marking an already-open session unread before initial activity hydration preserves the manual marker', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const focusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  onTestFinished(() => focusSpy.mockRestore());

  const summary: SessionSummary = {
    id: 'sess-hydrate',
    title: 'Hydration chat',
    workspaceId: 'ws-1',
    agentPresetId: 'preset-1',
    agentPresetName: 'Standard',
    agentPresetVersion: 1,
    agentPresetCapabilities: [],
    runSettings: { model: 'provider/model', effort: 'low' },
    accessMode: 'read-only',
  };

  let activityController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const encoder = new TextEncoder();
  const acknowledged: string[] = [];
  const markedUnread: string[] = [];

  const fetchHost = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
    const path = url.pathname;
    const method = init?.method ?? 'GET';

    if (path === '/api/conversations' && method === 'GET') {
      return Promise.resolve(
        Response.json({
          workspaces: [{ id: 'ws-1', name: 'Repo', path: '/repo' }],
          sessions: [summary],
          models: [
            { id: 'provider/model', name: 'Model', providerName: 'Provider', efforts: ['low'] },
          ],
          defaultModel: 'provider/model',
          defaultAccessMode: 'read-only',
        }),
      );
    }
    if (path === '/api/agent-presets' && method === 'GET') {
      return Promise.resolve(
        Response.json({
          presets: [
            {
              id: 'preset-1',
              name: 'Standard',
              description: '',
              instructions: 'Help.',
              capabilities: [],
              version: 1,
            },
          ],
          capabilities: [],
          defaultPresetId: 'preset-1',
        }),
      );
    }
    if (path === '/api/conversations/activity') {
      // Hold initial activity snapshot until after the user marks the open session unread.
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          activityController = controller;
        },
      });
      return Promise.resolve(
        new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
      );
    }
    if (path === '/api/conversations/sess-hydrate/unread' && method === 'PUT') {
      markedUnread.push('sess-hydrate');
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    if (path === '/api/conversations/sess-hydrate/read' && method === 'PUT') {
      acknowledged.push('sess-hydrate');
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    if (path.endsWith('/usage')) {
      return Promise.resolve(
        Response.json({
          turns: 0,
          steps: 0,
          modelMs: 0,
          toolMs: 0,
          tokens: 0,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        }),
      );
    }
    if (url.searchParams.get('view') === 'updates') {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }
    if (path === '/api/conversations/sess-hydrate') {
      return Promise.resolve(
        Response.json(
          {
            messages: [
              {
                id: 'u-1',
                role: 'user',
                display: 'visible',
                parts: [{ type: 'text', text: 'Hello' }],
              },
            ],
            settlements: [],
          },
          { headers: { 'Stream-Next-Offset': '1' } },
        ),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  const product = await createProduct(true, { fetchHost });
  onTestFinished(() => product.dispose());

  render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={['/chat/sess-hydrate']}>
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );

  // Mark the already-open session unread BEFORE the initial activity SSE snapshot arrives.
  const actions = await screen.findByRole(
    'button',
    { name: 'Actions for Hydration chat' },
    { timeout: 5000 },
  );
  await openMenu(user, actions);
  await user.click(await screen.findByRole('menuitem', { name: 'Mark as unread' }));
  await waitFor(() => expect(markedUnread).toEqual(['sess-hydrate']));

  // Deliver the delayed initial activity snapshot carrying the user's manual unread marker.
  activityController?.enqueue(
    encoder.encode(
      `data: ${JSON.stringify({
        'sess-hydrate': {
          running: false,
          lastActivityAt: '2026-12-23T00:00:00.000Z',
          unreadCompletion: MANUAL_UNREAD_MARKER,
        },
      })}\n\n`,
    ),
  );
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 60);
  });
  expect(acknowledged).toEqual([]);
});

test('sidebar collapsed state persists across Workbench remounts', async ({ onTestFinished }) => {
  const user = userEvent.setup();
  const first = await renderApp();
  onTestFinished(() => first.product.dispose());

  await user.click(await screen.findByRole('button', { name: 'Collapse sidebar' }));
  expect(window.localStorage.getItem('beluga:sidebar-collapsed')).toBe('true');
  first.unmount();

  const second = await renderApp();
  onTestFinished(() => second.product.dispose());
  expect(await screen.findByRole('button', { name: 'Open sidebar' })).toBeInTheDocument();
});

test('remotely deleted full-access conversation falls back cleanly to read-only default on Return to Chats', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  let sessions: SessionSummary[] = [
    {
      id: 'sess-full',
      title: 'Full Access Chat',
      workspaceId: 'ws-1',
      agentPresetId: 'preset-1',
      agentPresetName: 'Standard',
      agentPresetVersion: 1,
      agentPresetCapabilities: ['file.read', 'file.write', 'shell.exec'],
      runSettings: { model: 'provider/model', effort: 'low' },
      accessMode: 'full-access',
    },
  ];
  const createdPayloads: unknown[] = [];

  const fetchHost = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
    const path = url.pathname;
    const method = init?.method ?? 'GET';

    if (path === '/api/conversations' && method === 'GET') {
      return Promise.resolve(
        Response.json({
          workspaces: [{ id: 'ws-1', name: 'Repo', path: '/repo' }],
          sessions,
          models: [
            { id: 'provider/model', name: 'Model', providerName: 'Provider', efforts: ['low'] },
          ],
          defaultModel: 'provider/model',
          defaultAccessMode: 'read-only',
        }),
      );
    }
    if (path === '/api/conversations' && method === 'POST') {
      const body: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
      createdPayloads.push(body);
      return Promise.resolve(new Response(null, { status: 500 }));
    }
    if (path === '/api/agent-presets' && method === 'GET') {
      return Promise.resolve(
        Response.json({
          presets: [
            {
              id: 'preset-1',
              name: 'Standard',
              description: '',
              instructions: 'Help.',
              capabilities: ['file.read', 'file.write', 'shell.exec'],
              version: 1,
            },
          ],
          capabilities: [
            { id: 'file.read', name: 'Read', description: 'Read files' },
            { id: 'file.write', name: 'Write', description: 'Write files', access: 'file-write' },
            { id: 'shell.exec', name: 'Shell', description: 'Run commands', access: 'shell' },
          ],
          defaultPresetId: 'preset-1',
        }),
      );
    }
    if (path === '/api/conversations/activity') {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {}\n\n'));
        },
      });
      return Promise.resolve(
        new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
      );
    }
    if (path.endsWith('/usage')) {
      return Promise.resolve(
        Response.json({
          turns: 1,
          steps: 1,
          modelMs: 10,
          toolMs: 0,
          tokens: 10,
          input: 5,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
        }),
      );
    }
    if (url.searchParams.get('view') === 'updates') {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }
    if (path === '/api/conversations/sess-full') {
      return Promise.resolve(
        Response.json(
          {
            messages: [
              {
                id: 'u-1',
                role: 'user',
                display: 'visible',
                parts: [{ type: 'text', text: 'Existing turn' }],
              },
            ],
            settlements: [],
          },
          { headers: { 'Stream-Next-Offset': '1' } },
        ),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  const product = await createProduct(true, { fetchHost });
  onTestFinished(() => product.dispose());

  render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={['/chat/sess-full']}>
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );

  const composer = await screen.findByRole('textbox', { name: 'Message' }, { timeout: 5000 });
  fireEvent.change(composer, { target: { value: 'Unsent reply on deleted full-access chat' } });

  // Another client deletes the session: catalog refresh removes it cleanly without resurrecting a full-access draft.
  sessions = [];
  await product.get('conversation').refreshCatalog?.();

  expect(await screen.findByText(/This session is no longer available/i)).toBeInTheDocument();
  await user.click(screen.getByRole('link', { name: 'Return to Chats' }));

  const fallbackComposer = await screen.findByRole('textbox', { name: 'Message' });
  expect(fallbackComposer).toHaveValue('');
  expect(
    product
      .get('conversation')
      .getSnapshot()
      .sessions.some((item) => item.accessMode === 'full-access'),
  ).toBe(false);
  expect(createdPayloads).toEqual([]);
});

test('CommandPalette subscribes to conversation updates only while open', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const product = await createProduct(false);
  onTestFinished(() => product.dispose());

  const conversation = product.get('conversation');
  let activeSubscriptions = 0;
  const originalSubscribe = conversation.subscribe;
  conversation.subscribe = (listener) => {
    activeSubscriptions += 1;
    const unsubscribe = originalSubscribe(listener);
    return () => {
      activeSubscriptions -= 1;
      unsubscribe();
    };
  };

  render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={['/chat']}>
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );

  await screen.findByRole('textbox', { name: 'Message' }, { timeout: 5000 });
  const baselineSubscriptions = activeSubscriptions;

  // Opening Command Palette adds its store subscription; closing releases it.
  await user.keyboard('{Control>}k{/Control}');
  await screen.findByPlaceholderText(/Search sessions, workspaces, or commands/i);
  expect(activeSubscriptions).toBe(baselineSubscriptions + 1);

  await user.keyboard('{Escape}');
  await waitFor(() =>
    expect(screen.queryByPlaceholderText(/Search sessions, workspaces, or commands/i)).toBeNull(),
  );
  await waitFor(() => expect(activeSubscriptions).toBe(baselineSubscriptions));
});
