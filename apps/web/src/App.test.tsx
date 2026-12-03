import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createSessionSchema } from '@workspace/protocol/host';
import { MessageMarkdown } from '@workspace/ui/components/message-markdown';
import { ThemeProvider } from '@workspace/ui/components/theme-provider';
import { Toaster } from '@workspace/ui/components/toast';
import { TooltipProvider } from '@workspace/ui/components/tooltip';
import { MemoryRouter, useLocation } from 'react-router';
import { expect, test, vi } from 'vitest';
import { App } from './App.tsx';
import { createProduct } from './product.ts';

test('keeps an unsent draft when switching between Chat and Trajectory', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const product = await createProduct();
  onTestFinished(() => product.dispose());

  render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={['/chat/sample']}>
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );

  const chat = screen.getByRole('tab', { name: 'Chat' });
  expect(chat).toHaveAttribute('aria-selected', 'true');

  const composer = screen.getByRole('textbox', { name: 'Message' });
  composer.focus();
  await user.keyboard('Check the project layout');
  expect(composer).toHaveValue('Check the project layout');

  await user.click(screen.getByRole('tab', { name: 'Trajectory' }));
  expect(screen.getByRole('tab', { name: 'Trajectory' })).toHaveAttribute('aria-selected', 'true');

  await user.click(chat);
  expect(chat).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Check the project layout');
});

test('starts a session in the selected folder and gives the same row its first title', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const product = await createProduct();
  onTestFinished(() => product.dispose());
  await product.get('workspaces').addWorkspace('Second project');

  render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={['/chat/sample']}>
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );

  const folder = screen.getByRole('button', { name: 'Second project' });
  await user.click(folder);
  expect(folder).toHaveAttribute('aria-expanded', 'false');
  await user.click(screen.getByRole('button', { name: 'New session in Second project' }));
  expect(folder).toHaveAttribute('aria-expanded', 'true');

  const draft = await screen.findByRole('link', { name: 'New session', current: 'page' });
  expect(document.getElementById(folder.getAttribute('aria-controls') ?? '')).toContainElement(
    draft,
  );
  const composer = screen.getByRole('textbox', { name: 'Message' });
  composer.focus();
  await user.keyboard('Review the second project{Enter}');
  expect(
    await screen.findByRole('link', { name: 'Review the second project', current: 'page' }),
  ).toHaveAttribute('href', draft.getAttribute('href'));
  expect(screen.queryByRole('link', { name: 'New session' })).not.toBeInTheDocument();
});

test('updates highlighted code when a streamed fence grows or is replaced', async () => {
  const fence = (code: string) => ['```js', code, '```'].join('\n');

  const { container, rerender } = render(
    <MessageMarkdown text={fence('/* open\ncontinued')} streaming />,
  );

  const code = () => container.querySelector('[data-slot="code-block-code"]');

  const highlighted = (text: string) =>
    Array.from(code()?.querySelectorAll('[style*="--shiki-"]') ?? []).find(
      (token) => token.textContent.trim() === text,
    );

  await waitFor(() => expect(highlighted('continued')).toBeInTheDocument(), { timeout: 5000 });
  expect(code()).toHaveTextContent('continued');

  rerender(<MessageMarkdown text={fence('/* open\ncontinued\n*/\nconst answer = 42')} streaming />);
  await waitFor(() => expect(highlighted('const')).toBeInTheDocument());
  expect(code()).toHaveTextContent('const answer = 42');

  rerender(<MessageMarkdown text={fence('const replacement = 7')} streaming={false} />);
  await waitFor(() => expect(highlighted('replacement')).toBeInTheDocument());
  expect(code()).toHaveTextContent('const replacement = 7');
  expect(code()).not.toHaveTextContent('continued');
});

test('announces when copying code is denied and clears the previous success', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const writeText = vi.spyOn(navigator.clipboard, 'writeText');
  onTestFinished(() => writeText.mockRestore());

  render(
    <Toaster limit={1}>
      <MessageMarkdown text={'```js\nconst answer = 42\n```'} streaming={false} />
    </Toaster>,
  );

  await user.click(screen.getByRole('button', { name: 'Copy' }));
  expect(writeText).toHaveBeenCalledWith('const answer = 42\n');
  expect(screen.queryByText('Could not copy code.')).not.toBeInTheDocument();

  writeText.mockRejectedValueOnce(new DOMException('Permission denied', 'NotAllowedError'));
  await user.click(screen.getByRole('button', { name: 'Copied' }));
  expect(await screen.findByText('Could not copy code.')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Copy' })).toBeVisible();
});

function LocationPath() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

test('replaces /chat with the persisted session URL before the first submission finishes', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  let resolveFirstSend!: (response: Response) => void;
  const firstSend = new Promise<Response>((resolve) => {
    resolveFirstSend = resolve;
  });
  let createdId = '';
  let sendCount = 0;
  const historyCalls: string[] = [];
  const usageCalls: string[] = [];

  const fetchHost: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
    const method = init?.method ?? 'GET';
    if (url.pathname === '/api/conversations' && method === 'GET') {
      return Promise.resolve(
        Response.json({
          workspaces: [{ id: 'workspace', name: 'Workspace', path: '/workspace' }],
          sessions: [],
          models: [{ id: 'fixture/model', name: 'Model', providerName: 'Fixture', efforts: [] }],
          defaultModel: 'fixture/model',
        }),
      );
    }
    if (url.pathname === '/api/agent-presets') {
      return Promise.resolve(
        Response.json({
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
      );
    }
    if (url.pathname === '/api/conversations' && method === 'POST') {
      const body = createSessionSchema.parse(
        JSON.parse(typeof init?.body === 'string' ? init.body : '{}'),
      );
      createdId = body.id ?? 'missing-id';
      return Promise.resolve(
        Response.json(
          {
            id: createdId,
            title: null,
            workspaceId: body.workspaceId,
            agentPresetId: body.agentPresetId ?? 'preset',
            agentPresetName: 'Standard',
            agentPresetVersion: body.agentPresetVersion ?? 1,
            agentPresetCapabilities: [],
            runSettings: { model: 'fixture/model', effort: 'default' },
            accessMode: 'read-only',
          },
          { status: 201 },
        ),
      );
    }
    if (createdId && url.pathname === `/api/conversations/${createdId}`) {
      if (method === 'POST') {
        sendCount += 1;
        return firstSend;
      }
      if (url.searchParams.get('view') === 'history') {
        historyCalls.push(url.href);
        return Promise.resolve(Response.json({ messages: [], settlements: [], offset: '-1' }));
      }
      if (url.searchParams.get('view') === 'updates') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
    }
    if (createdId && url.pathname === `/api/conversations/${createdId}/usage`) {
      usageCalls.push(url.href);
      return Promise.resolve(
        Response.json({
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
        }),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  };

  const product = await createProduct(true, { fetchHost });
  onTestFinished(() => product.dispose());

  render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={['/chat']}>
          <LocationPath />
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );

  expect(screen.getByTestId('location')).toHaveTextContent('/chat');
  const composer = screen.getByRole('textbox', { name: 'Message' });
  composer.focus();
  await user.keyboard('First message{Enter}');

  await waitFor(() => expect(sendCount).toBe(1));
  await waitFor(() =>
    expect(screen.getByTestId('location')).toHaveTextContent(`/chat/${createdId}`),
  );
  expect(historyCalls).toEqual([]);
  expect(usageCalls).toEqual([]);

  resolveFirstSend(
    Response.json(
      {
        submissionId: 'sub-1',
        streamUrl: `http://localhost/api/conversations/${createdId}`,
        offset: '-1',
      },
      { status: 202 },
    ),
  );

  await waitFor(() => expect(historyCalls.length).toBeGreaterThanOrEqual(1));
});
