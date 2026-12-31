import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@workspace/ui/components/theme-provider';
import { TooltipProvider } from '@workspace/ui/components/tooltip';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { App } from './App.tsx';
import { createProduct } from './product.ts';

afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

function createConnectedFetchMock({
  isGitRepo = true,
  patchOverride,
  workspaces = [{ id: 'ws-1', name: 'beluga', path: '/repo/beluga' }],
  sessions = [
    {
      id: 'sess-1',
      title: 'Inspect diff',
      workspaceId: 'ws-1',
      agentPresetId: 'preset-1',
      agentPresetName: 'Standard',
      agentPresetVersion: 1,
      agentPresetCapabilities: ['file.read'],
      runSettings: { model: 'provider/model', effort: 'low' },
      accessMode: 'read-only',
      createdOrder: 1,
    },
  ],
  onListChanges,
  onRootDirRequest,
}: {
  isGitRepo?: boolean;
  patchOverride?: string;
  workspaces?: Array<{ id: string; name: string; path: string }>;
  sessions?: Array<Record<string, unknown>>;
  onListChanges?: () => void;
  onRootDirRequest?: () => Promise<void>;
} = {}) {
  const fetchHost = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
    const path = url.pathname;
    const method = init?.method ?? 'GET';

    if (path === '/api/conversations' && method === 'GET') {
      return Promise.resolve(
        Response.json({
          workspaces,
          sessions,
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
              capabilities: ['file.read'],
              version: 1,
            },
          ],
          capabilities: [
            { id: 'file.read', name: 'Read files', description: 'Read files', access: 'files' },
          ],
          defaultPresetId: 'preset-1',
        }),
      );
    }
    if (path === '/api/providers' && method === 'GET') {
      return Promise.resolve(
        Response.json({
          providers: [],
          defaultModel: 'provider/model',
        }),
      );
    }
    if (path === '/api/mcp-servers' && method === 'GET') {
      return Promise.resolve(Response.json({ servers: [] }));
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
    if (path === '/api/conversations/sess-1/usage') {
      return Promise.resolve(
        Response.json({
          turns: 1,
          steps: 1,
          modelMs: 10,
          toolMs: 0,
          averageFirstOutputMs: 10,
          outputTokensPerSecond: 100,
          tokens: 10,
          input: 5,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
        }),
      );
    }
    if (path === '/api/conversations/sess-1' && url.searchParams.get('view') === 'updates') {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }
    if (path === '/api/conversations/sess-1') {
      return Promise.resolve(
        Response.json(
          {
            conversationId: 'sess-1',
            incarnation: 'inc-1',
            offset: '0_0',
            messages: [],
            settlements: [],
          },
          { headers: { 'Stream-Next-Offset': '0_0' } },
        ),
      );
    }
    if (path === '/api/workspaces/ws-1/changes' && method === 'GET') {
      onListChanges?.();
      return Promise.resolve(
        Response.json(
          isGitRepo
            ? {
                isGitRepo: true,
                branch: 'main',
                truncated: false,
                files: [
                  {
                    path: 'src/app.ts',
                    status: 'modified',
                    staged: false,
                    additions: 3,
                    deletions: 1,
                    binary: false,
                  },
                ],
              }
            : { isGitRepo: false, files: [], truncated: false },
        ),
      );
    }
    if (path === '/api/workspaces/ws-1/diff' && method === 'GET') {
      const patch =
        patchOverride ?? 'diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n';
      return Promise.resolve(
        Response.json({
          path: url.searchParams.get('path') ?? 'src/app.ts',
          status: 'modified',
          patch,
          binary: false,
          truncated: false,
          byteLength: patch.length,
        }),
      );
    }
    if (path === '/api/workspaces/ws-1/files' && method === 'GET') {
      const dir = url.searchParams.get('dir');
      if (dir === 'src') {
        return Promise.resolve(
          Response.json({
            items: [{ path: 'src/app.ts', kind: 'file' }],
            truncated: false,
          }),
        );
      }
      if (dir === '') {
        const respond = () =>
          Response.json({
            items: [
              { path: 'src', kind: 'directory' },
              { path: 'README.md', kind: 'file' },
            ],
            truncated: false,
          });

        return onRootDirRequest ? onRootDirRequest().then(respond) : Promise.resolve(respond());
      }
      return Promise.resolve(
        Response.json({
          items: [
            { path: 'README.md', kind: 'file' },
            { path: 'src', kind: 'directory' },
            { path: 'src/app.ts', kind: 'file' },
          ],
          truncated: false,
        }),
      );
    }
    if (path === '/api/workspaces/ws-1/file' && method === 'GET') {
      return Promise.resolve(
        Response.json({
          path: url.searchParams.get('path') ?? 'README.md',
          content: '# Beluga\nLine 2\nLine 3\nLine 4\n',
          binary: false,
          truncated: false,
          byteLength: 30,
        }),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });
  return fetchHost;
}

test('opens connected Files panel via Ctrl+Shift+E, views Git diff, toggles split style, and inserts line range into composer', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const fetchHost = createConnectedFetchMock();
  const product = await createProduct(true, { fetchHost });
  onTestFinished(() => product.dispose());

  render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={['/chat/sess-1']}>
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );

  const composer = await screen.findByRole('textbox', { name: 'Message' }, { timeout: 5000 });
  fireEvent.change(composer, { target: { value: 'Check' } });

  // Open Files panel with Ctrl+Shift+E
  fireEvent.keyDown(window, { key: 'E', ctrlKey: true, shiftKey: true });

  expect(await screen.findByText('app.ts')).toBeInTheDocument();
  expect(screen.getByText('main')).toBeInTheDocument();
  expect(screen.getByText('+3')).toBeInTheDocument();
  expect(screen.getByText('-1')).toBeInTheDocument();

  // Open diff view and switch to Split
  await user.click(screen.getByText('app.ts'));
  const unifiedBtn = await screen.findByRole('button', { name: 'Unified diff' });
  const splitBtn = screen.getByRole('button', { name: 'Split diff' });
  expect(unifiedBtn).toHaveAttribute('aria-pressed', 'true');
  expect(splitBtn).toHaveAttribute('aria-pressed', 'false');

  await waitFor(() => expect(document.querySelector('diffs-container')).not.toBeNull(), {
    timeout: 5000,
  });

  await user.click(splitBtn);
  expect(splitBtn).toHaveAttribute('aria-pressed', 'true');
  expect(window.localStorage.getItem('beluga:diff-style')).toBe('split');

  // Insert @src/app.ts reference into composer
  await user.click(screen.getByRole('button', { name: /Add @file/ }));
  await waitFor(() => expect(composer).toHaveValue('Check @src/app.ts '));
});

test('handles non-Git workspace and browses Files tab with file reference insertion', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const fetchHost = createConnectedFetchMock({ isGitRepo: false });
  const product = await createProduct(true, { fetchHost, draftHostScope: 'non-git-test' });
  onTestFinished(() => product.dispose());

  render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={['/chat/sess-1']}>
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );

  const composer = await screen.findByRole('textbox', { name: 'Message' }, { timeout: 5000 });
  await user.click(await screen.findByRole('button', { name: 'Open Files' }));

  expect(await screen.findByText(/not a Git repository/i)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Browse files' }));

  expect(await screen.findByText('README.md')).toBeInTheDocument();
  // Expanding a folder lazily loads its directory entries via ?dir=src
  await user.click(screen.getByRole('button', { name: 'src' }));
  expect(await screen.findByText('app.ts')).toBeInTheDocument();

  await user.click(screen.getByText('README.md'));
  await waitFor(() => expect(document.querySelector('diffs-container')).not.toBeNull(), {
    timeout: 5000,
  });

  await user.click(screen.getByRole('button', { name: /Add @file/ }));
  await waitFor(() => expect(composer).toHaveValue('@README.md '));

  // Returning to Files via keyboard restores focus to the previewed file button after tree mounts
  const backButton = screen.getByRole('button', { name: 'Back to files' });
  backButton.focus();
  await user.keyboard('{Enter}');
  await waitFor(() => {
    expect(screen.getByRole('button', { name: 'README.md' })).toHaveFocus();
  });
});

test('shows explicit rename summary for 0-hunk pure renames and isolates synchronous viewer errors', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const pureRenamePatch = [
    'diff --git a/src/old.ts b/src/app.ts',
    'similarity index 100%',
    'rename from src/old.ts',
    'rename to src/app.ts',
    '',
  ].join('\n');
  const fetchHost = createConnectedFetchMock({ patchOverride: pureRenamePatch });
  const product = await createProduct(true, { fetchHost, draftHostScope: 'pure-rename-test' });
  onTestFinished(() => product.dispose());

  render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={['/chat/sess-1']}>
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );

  await user.click(await screen.findByRole('button', { name: 'Open Files' }));
  await user.click(await screen.findByText('app.ts'));
  expect(
    await screen.findByText(/Renamed from src\/old\.ts to src\/app\.ts with no content changes/i),
  ).toBeInTheDocument();

  // Synchronous throw inside FileDiff must be contained by ViewerErrorBoundary without losing the composer
  const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const originalCreateElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(
    (tagName: string, options?: ElementCreationOptions) => {
      if (tagName.toLowerCase() === 'diffs-container') {
        throw new Error('Simulated viewer crash');
      }
      return originalCreateElement(tagName, options);
    },
  );

  const crashFetchHost = createConnectedFetchMock();
  const crashProduct = await createProduct(true, {
    fetchHost: crashFetchHost,
    draftHostScope: 'viewer-boundary-test',
  });
  onTestFinished(() => crashProduct.dispose());

  const { unmount } = render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={['/chat/sess-1']}>
          <App views={crashProduct.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );

  const composers = await screen.findAllByRole('textbox', { name: 'Message' }, { timeout: 5000 });
  const crashComposer = composers.at(-1);
  expect(crashComposer).toBeInTheDocument();
  const openButton = (await screen.findAllByRole('button', { name: 'Open Files' })).at(-1);
  if (!openButton) {
    throw new Error('Expected Open Files button.');
  }
  await user.click(openButton);
  const appButton = (await screen.findAllByText('app.ts')).at(-1);
  if (!appButton) {
    throw new Error('Expected app.ts change entry.');
  }
  await user.click(appButton);

  expect(
    await screen.findByText(/formatted diff rendering encountered an error/i),
  ).toBeInTheDocument();
  expect(screen.getByText(/diff --git a\/src\/app\.ts b\/src\/app\.ts/)).toBeInTheDocument();
  expect(crashComposer).toBeInTheDocument();
  unmount();
  consoleSpy.mockRestore();
});

test('renders multi-section Git patches without crashing the workbench and preserves the composer', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const multiSectionPatch = [
    'diff --git a/src/app.ts b/src/app.ts',
    'deleted file mode 100644',
    '--- a/src/app.ts',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-old file content',
    'diff --git a/src/app.ts b/src/app.ts',
    'new file mode 120000',
    '--- /dev/null',
    '+++ b/src/app.ts',
    '@@ -0,0 +1 @@',
    '+target.ts',
    '',
  ].join('\n');
  const fetchHost = createConnectedFetchMock({ patchOverride: multiSectionPatch });
  const product = await createProduct(true, { fetchHost, draftHostScope: 'multi-section-test' });
  onTestFinished(() => product.dispose());

  render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={['/chat/sess-1']}>
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );

  const composer = await screen.findByRole('textbox', { name: 'Message' }, { timeout: 5000 });
  await user.click(await screen.findByRole('button', { name: 'Open Files' }));
  await user.click(await screen.findByText('app.ts'));

  await waitFor(() => expect(document.querySelectorAll('diffs-container').length).toBe(2), {
    timeout: 5000,
  });
  expect(composer).toBeInTheDocument();
});

test('targets the displayed initialSessionId draft on /chat and refuses workspace substitution for detached drafts', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const fetchHost = createConnectedFetchMock({
    workspaces: [
      { id: 'ws-1', name: 'beluga', path: '/repo/beluga' },
      { id: 'ws-2', name: 'other', path: '/repo/other' },
    ],
    sessions: [],
  });
  const product = await createProduct(true, { fetchHost, draftHostScope: 'multi-draft-test' });
  onTestFinished(() => product.dispose());

  const conversations = product.get('conversation');
  // Configure the initialSessionId draft with ws-1, then prepend a second draft on ws-2
  const initialDraftId = conversations.initialSessionId;
  if (!initialDraftId) {
    throw new Error('Expected initialSessionId to be defined.');
  }
  conversations.setDraftConfiguration?.(initialDraftId, 'ws-1');
  const draft2 = await conversations.createSession('ws-2');
  expect(initialDraftId).not.toBe(draft2);

  render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={['/chat']}>
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );

  const composer = await screen.findByRole('textbox', { name: 'Message' }, { timeout: 5000 });
  await user.click(await screen.findByRole('button', { name: 'Open Files' }));
  await user.click(await screen.findByText('app.ts'));
  await user.click(await screen.findByRole('button', { name: /Add @file/ }));

  // The visible composer on /chat (initialSessionId draft) must receive the reference
  await waitFor(() => expect(composer).toHaveValue('@src/app.ts '));
  const afterInsert = conversations.getSnapshot().sessions;
  expect(afterInsert.find((item) => item.id === draft2)?.draft ?? '').toBe('');

  // Pruning ws-1 detaches the active draft; panel must not silently switch to ws-2
  conversations.pruneWorkspaceSessions?.('ws-1');
  expect(
    await screen.findByText(/Select or add a workspace to inspect files and Git changes/i),
  ).toBeInTheDocument();
});

test('does not steal composer focus when a delayed Files tree reload finishes after Back to files', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  let rootLoads = 0;
  let releaseSecondLoad: (() => void) | undefined;
  const fetchHost = createConnectedFetchMock({
    isGitRepo: false,
    onRootDirRequest: () => {
      rootLoads += 1;
      if (rootLoads === 2) {
        return new Promise<void>((resolve) => {
          releaseSecondLoad = resolve;
        });
      }
      return Promise.resolve();
    },
  });
  const product = await createProduct(true, { fetchHost, draftHostScope: 'delayed-focus-test' });
  onTestFinished(() => product.dispose());

  render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={['/chat/sess-1']}>
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );

  const composer = await screen.findByRole('textbox', { name: 'Message' }, { timeout: 5000 });
  await user.click(await screen.findByRole('button', { name: 'Open Files' }));
  await user.click(await screen.findByRole('button', { name: 'Browse files' }));
  await user.click(await screen.findByText('README.md'));
  const backButton = await screen.findByRole('button', { name: 'Back to files' });
  backButton.focus();
  await user.keyboard('{Enter}');

  // User moves focus to the composer and starts typing before the directory response arrives
  composer.focus();
  await user.keyboard('a');
  releaseSecondLoad?.();
  expect(await screen.findByRole('button', { name: 'README.md' })).toBeInTheDocument();
  await user.keyboard('b');

  expect(composer).toHaveFocus();
  expect(composer).toHaveValue('ab');
});
