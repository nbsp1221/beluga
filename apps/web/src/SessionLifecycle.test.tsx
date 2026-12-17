import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@workspace/ui/components/theme-provider';
import { TooltipProvider } from '@workspace/ui/components/tooltip';
import { MemoryRouter, useLocation } from 'react-router';
import { expect, test } from 'vitest';
import { App } from './App.tsx';
import { createProduct } from './product.ts';

function LocationPath() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

async function renderApp(initialEntries = ['/chat/sample']) {
  const product = await createProduct();
  const utils = render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={initialEntries}>
          <LocationPath />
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

test('renames a session via the row action menu dialog', async ({ onTestFinished }) => {
  const user = userEvent.setup();
  const { product } = await renderApp();
  onTestFinished(() => product.dispose());

  const moreButton = await screen.findByRole('button', { name: /^Actions for /i });
  await openMenu(user, moreButton);
  await user.click(await screen.findByRole('menuitem', { name: 'Rename' }));

  const input = await screen.findByLabelText('Title');
  await user.clear(input);
  await user.type(input, 'Quarterly planning');
  await user.click(screen.getByRole('button', { name: 'Save' }));

  expect(await screen.findByRole('link', { name: 'Quarterly planning' })).toBeVisible();
});

test('pins and unpins sessions and restores creation order after unpinning', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const { product } = await renderApp();
  onTestFinished(() => product.dispose());

  const conversation = product.get('conversation');
  const workspaceId = product.get('workspaces').getSnapshot()[0]?.id ?? null;
  const secondId = await conversation.createSession(workspaceId);
  conversation.setDraft(secondId, 'Second conversation');
  await conversation.send(secondId, { mode: 'code', attachments: [] });

  const sidebar = screen.getByLabelText('Workspaces');
  const initialLinks = within(sidebar).getAllByRole('link');
  expect(initialLinks[0]).toHaveTextContent('Second conversation');

  // Pin the older sample session so it rises above Second conversation.
  const menuButtons = within(sidebar).getAllByRole('button', { name: /^Actions for /i });
  await openMenu(user, menuButtons[1]);
  await user.click(await screen.findByRole('menuitem', { name: 'Pin' }));

  const pinnedLinks = within(sidebar).getAllByRole('link');
  expect(pinnedLinks[0]).not.toHaveTextContent('Second conversation');

  // Unpin restores exact creation order (Second conversation back on top).
  const pinnedButtons = within(sidebar).getAllByRole('button', { name: /^Actions for /i });
  await openMenu(user, pinnedButtons[0]);
  await user.click(await screen.findByRole('menuitem', { name: 'Unpin' }));

  const unpinnedLinks = within(sidebar).getAllByRole('link');
  expect(unpinnedLinks[0]).toHaveTextContent('Second conversation');
});

test('archives a session with undo, views archived sessions, and restores from the read-only bar', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const { product } = await renderApp();
  onTestFinished(() => product.dispose());

  const originalTitle =
    product
      .get('conversation')
      .getSnapshot()
      .sessions.find((item) => item.id === 'sample')?.title ?? '';
  expect(originalTitle).not.toBe('');

  await openMenu(user, screen.getByRole('button', { name: `Actions for ${originalTitle}` }));
  await user.click(await screen.findByRole('menuitem', { name: 'Archive' }));

  expect(await screen.findByText('Conversation archived')).toBeVisible();
  expect(screen.queryByRole('link', { name: originalTitle })).not.toBeInTheDocument();

  // Undo restores immediately.
  await user.click(screen.getByRole('button', { name: 'Undo' }));
  expect(await screen.findByRole('link', { name: originalTitle })).toBeVisible();

  // Archive again, reveal in Show archived, and open archived view.
  await openMenu(user, screen.getByRole('button', { name: `Actions for ${originalTitle}` }));
  await user.click(await screen.findByRole('menuitem', { name: 'Archive' }));
  expect(screen.queryByRole('link', { name: originalTitle })).not.toBeInTheDocument();

  await openMenu(user, screen.getByRole('button', { name: 'View options' }));
  await user.click(await screen.findByRole('menuitem', { name: 'Show archived' }));

  expect(await screen.findByRole('link', { name: originalTitle })).toBeVisible();

  await user.click(screen.getByRole('link', { name: originalTitle }));
  expect(await screen.findByText(/This conversation is archived\./i)).toBeVisible();
  expect(screen.queryByRole('textbox', { name: 'Message' })).not.toBeInTheDocument();

  // Restore directly from the read-only bar brings back the composer.
  await user.click(screen.getByRole('button', { name: 'Restore' }));
  expect(await screen.findByRole('textbox', { name: 'Message' })).toBeVisible();
});

test('removing the last workspace preserves unsent drafts, shows WorkspaceStart, and keeps archived sessions restorable', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const { product } = await renderApp(['/chat']);
  onTestFinished(() => product.dispose());

  // Type an unsent draft before removing the only workspace.
  const composer = screen.getByRole('textbox', { name: 'Message' });
  composer.focus();
  await user.keyboard('Keep this unsent draft');
  expect(composer).toHaveValue('Keep this unsent draft');

  const workspaceButton = await screen.findByRole('button', { name: 'Example project' });
  await user.pointer({ target: workspaceButton, keys: '[MouseRight]' });
  await user.click(await screen.findByRole('menuitem', { name: 'Remove workspace' }));

  const dialog = await screen.findByRole('dialog', { name: /Remove workspace/i });
  expect(dialog).toHaveTextContent('Files on disk will not be deleted.');
  await user.click(within(dialog).getByRole('button', { name: 'Remove workspace' }));

  // Unsent draft text is preserved (detached from removed workspace, not destroyed).
  expect(
    product
      .get('conversation')
      .getSnapshot()
      .sessions.some((s) => s.draft === 'Keep this unsent draft'),
  ).toBe(true);

  // Main area shows Add workspace (not unavailable session) and sidebar still exposes Archived.
  expect(await screen.findByRole('button', { name: 'Add workspace' })).toBeVisible();
  const archivedLink = await screen.findByRole('link', { name: 'Explore the project' });
  expect(archivedLink).toBeVisible();

  // Opening the archived conversation with 0 active workspaces still renders the read-only Restore bar and Chat/Trajectory tabs.
  await user.click(archivedLink);
  expect(await screen.findByText(/This conversation is archived\./i)).toBeVisible();
  expect(screen.getByRole('tab', { name: 'Chat' })).toBeVisible();
  expect(screen.getByRole('tab', { name: 'Trajectory' })).toBeVisible();

  // Restoring brings back the parent demo workspace too.
  await user.click(screen.getByRole('button', { name: 'Restore' }));
  expect(await screen.findByRole('button', { name: 'Example project' })).toBeVisible();
  expect(await screen.findByRole('textbox', { name: 'Message' })).toBeVisible();
});

test('connected mode resolves direct archived URLs and navigates to a fresh draft when archiving the initial persisted session', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const archivedId = 'archived-session-1';
  const persistedInitialId = 'persisted-initial-1';
  let initialArchivedAt: string | null = null;

  const fetchHost: typeof fetch = (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      'http://localhost',
    );
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.pathname === '/api/conversations' && method === 'GET') {
      return Promise.resolve(
        Response.json({
          workspaces: [{ id: 'ws-1', name: 'project', path: '/srv/project' }],
          sessions: [
            {
              id: persistedInitialId,
              title: 'Initial persisted',
              workspaceId: 'ws-1',
              agentPresetId: 'standard',
              agentPresetName: 'Standard',
              agentPresetVersion: 1,
              agentPresetCapabilities: [],
              runSettings: { model: 'demo/m', effort: 'default' },
              accessMode: 'read-only',
              createdOrder: 2,
              pinnedAt: null,
              archivedAt: initialArchivedAt,
            },
            {
              id: archivedId,
              title: 'Archived thread',
              workspaceId: 'ws-1',
              agentPresetId: 'standard',
              agentPresetName: 'Standard',
              agentPresetVersion: 1,
              agentPresetCapabilities: [],
              runSettings: { model: 'demo/m', effort: 'default' },
              accessMode: 'read-only',
              createdOrder: 1,
              pinnedAt: null,
              archivedAt: '2026-12-16T00:00:00.000Z',
            },
          ],
          models: [{ id: 'demo/m', name: 'Demo', providerName: 'Demo', efforts: ['default'] }],
          defaultModel: 'demo/m',
        }),
      );
    }
    if (url.pathname === `/api/conversations/${persistedInitialId}` && method === 'PATCH') {
      initialArchivedAt = '2026-12-17T00:00:00.000Z';
      return Promise.resolve(
        Response.json({
          id: persistedInitialId,
          title: 'Initial persisted',
          workspaceId: 'ws-1',
          agentPresetId: 'standard',
          agentPresetName: 'Standard',
          agentPresetVersion: 1,
          agentPresetCapabilities: [],
          runSettings: { model: 'demo/m', effort: 'default' },
          accessMode: 'read-only',
          createdOrder: 2,
          pinnedAt: null,
          archivedAt: initialArchivedAt,
        }),
      );
    }
    if (url.pathname === '/api/agent-presets' && method === 'GET') {
      return Promise.resolve(
        Response.json({
          presets: [
            {
              id: 'standard',
              version: 1,
              name: 'Standard',
              description: '',
              instructions: 'Help with the test request.',
              capabilities: [],
            },
          ],
          capabilities: [],
          defaultPresetId: 'standard',
        }),
      );
    }
    if (url.pathname === '/api/providers' && method === 'GET') {
      return Promise.resolve(Response.json({ providers: [], defaultModel: 'demo/m' }));
    }
    if (url.pathname === '/api/conversations/activity') {
      return Promise.resolve(
        new Response('', { headers: { 'Content-Type': 'text/event-stream' } }),
      );
    }
    if (url.pathname.endsWith('/usage')) {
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
    return Promise.resolve(new Response(null, { status: 404 }));
  };

  const product = await createProduct(true, { fetchHost });
  onTestFinished(() => product.dispose());

  render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={[`/chat/${archivedId}`]}>
          <LocationPath />
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );

  // Direct URL to an archived session resolves immediately to its read-only bar.
  expect(await screen.findByText(/This conversation is archived\./i)).toBeVisible();
  expect(screen.queryByText(/no longer available/i)).not.toBeInTheDocument();

  // Navigate to the active session and archive it -> moves cleanly to a non-archived draft.
  await user.click(await screen.findByRole('link', { name: 'Initial persisted' }));
  await openMenu(
    user,
    await screen.findByRole('button', { name: 'Actions for Initial persisted' }),
  );
  await user.click(await screen.findByRole('menuitem', { name: 'Archive' }));

  expect(await screen.findByRole('textbox', { name: 'Message' })).toBeVisible();
  expect(screen.getByTestId('location')).not.toHaveTextContent(persistedInitialId);
});

test('reassigns detached demo drafts to a surviving workspace and opens a fresh draft when archiving the last demo conversation', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const { product } = await renderApp(['/chat']);
  onTestFinished(() => product.dispose());

  const workspaces = product.get('workspaces');
  const secondWorkspaceId = await workspaces.addWorkspace('Backup project');

  // Draft in Example project, then remove Example project and reassign to Backup project.
  const composer = screen.getByRole('textbox', { name: 'Message' });
  composer.focus();
  await user.keyboard('Draft kept across removal');

  const exampleButton = await screen.findByRole('button', { name: 'Example project' });
  await user.pointer({ target: exampleButton, keys: '[MouseRight]' });
  await user.click(await screen.findByRole('menuitem', { name: 'Remove workspace' }));
  const dialog = await screen.findByRole('dialog', { name: /Remove workspace/i });
  await user.click(within(dialog).getByRole('button', { name: 'Remove workspace' }));

  const conversation = product.get('conversation');
  const detachedDraft = conversation.getSnapshot().sessions.find((s) => s.isDraft);
  expect(detachedDraft?.workspaceId).toBeNull();
  expect(detachedDraft?.draft).toBe('Draft kept across removal');

  if (!detachedDraft) {
    throw new Error('Expected detached draft.');
  }
  conversation.setDraftConfiguration?.(detachedDraft.id, secondWorkspaceId);
  expect(
    conversation.getSnapshot().sessions.find((s) => s.id === detachedDraft.id)?.workspaceId,
  ).toBe(secondWorkspaceId);

  // Send the draft so no drafts remain, then archive that final active conversation.
  await conversation.send(detachedDraft.id, { mode: 'code', attachments: [] });
  await openMenu(
    user,
    await screen.findByRole('button', { name: 'Actions for Draft kept across removal' }),
  );
  await user.click(await screen.findByRole('menuitem', { name: 'Archive' }));

  // A fresh editable draft is created cleanly under the surviving workspace without rejection.
  expect(await screen.findByRole('textbox', { name: 'Message' })).toBeVisible();
});

test('Show archived refreshes catalog to discover conversations archived by another window', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  let peerArchivedAt: string | null = null;
  let catalogRequests = 0;

  const fetchHost: typeof fetch = (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      'http://localhost',
    );
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.pathname === '/api/conversations' && method === 'GET') {
      catalogRequests += 1;
      return Promise.resolve(
        Response.json({
          workspaces: [{ id: 'ws-1', name: 'project', path: '/srv/project' }],
          sessions: [
            {
              id: 'peer-session',
              title: 'Peer archived chat',
              workspaceId: 'ws-1',
              agentPresetId: 'standard',
              agentPresetName: 'Standard',
              agentPresetVersion: 1,
              agentPresetCapabilities: [],
              runSettings: { model: 'demo/m', effort: 'default' },
              accessMode: 'read-only',
              createdOrder: 1,
              pinnedAt: null,
              archivedAt: peerArchivedAt,
            },
          ],
          models: [{ id: 'demo/m', name: 'Demo', providerName: 'Demo', efforts: ['default'] }],
          defaultModel: 'demo/m',
        }),
      );
    }
    if (url.pathname === '/api/agent-presets') {
      return Promise.resolve(
        Response.json({
          presets: [
            {
              id: 'standard',
              version: 1,
              name: 'Standard',
              description: '',
              instructions: 'Help.',
              capabilities: [],
            },
          ],
          capabilities: [],
          defaultPresetId: 'standard',
        }),
      );
    }
    if (url.pathname === '/api/providers') {
      return Promise.resolve(Response.json({ providers: [], defaultModel: 'demo/m' }));
    }
    if (url.pathname === '/api/conversations/activity') {
      return Promise.resolve(
        new Response('', { headers: { 'Content-Type': 'text/event-stream' } }),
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
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );

  expect(await screen.findByRole('link', { name: 'Peer archived chat' })).toBeVisible();
  expect(catalogRequests).toBe(1);

  // Another window archives the conversation on the Host.
  peerArchivedAt = '2026-12-17T00:00:00.000Z';

  await openMenu(user, screen.getByRole('button', { name: 'View options' }));
  await user.click(await screen.findByRole('menuitem', { name: 'Show archived' }));

  const archivedRegion = await screen.findByRole('region', { name: 'Archived' });
  expect(
    await within(archivedRegion).findByRole('link', { name: 'Peer archived chat' }),
  ).toBeVisible();
  expect(catalogRequests).toBe(2);
});

test('peer archive and peer workspace removal keep /chat and Return to Chats off the unavailable-session screen', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  let workspacesPayload = [{ id: 'ws-1', name: 'project', path: '/srv/project' }];
  let peerArchivedAt: string | null = null;
  let persistedId: string | null = null;

  const fetchHost: typeof fetch = (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      'http://localhost',
    );
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.pathname === '/api/conversations' && method === 'GET') {
      return Promise.resolve(
        Response.json({
          workspaces: workspacesPayload,
          sessions: persistedId
            ? [
                {
                  id: persistedId,
                  title: 'Only persisted chat',
                  workspaceId: 'ws-1',
                  agentPresetId: 'standard',
                  agentPresetName: 'Standard',
                  agentPresetVersion: 1,
                  agentPresetCapabilities: [],
                  runSettings: { model: 'demo/m', effort: 'default' },
                  accessMode: 'read-only',
                  createdOrder: 1,
                  pinnedAt: null,
                  archivedAt: peerArchivedAt,
                },
              ]
            : [],
          models: [{ id: 'demo/m', name: 'Demo', providerName: 'Demo', efforts: ['default'] }],
          defaultModel: 'demo/m',
        }),
      );
    }
    if (url.pathname === '/api/agent-presets') {
      return Promise.resolve(
        Response.json({
          presets: [
            {
              id: 'standard',
              version: 1,
              name: 'Standard',
              description: '',
              instructions: 'Help.',
              capabilities: [],
            },
          ],
          capabilities: [],
          defaultPresetId: 'standard',
        }),
      );
    }
    if (url.pathname === '/api/providers') {
      return Promise.resolve(Response.json({ providers: [], defaultModel: 'demo/m' }));
    }
    if (url.pathname === '/api/conversations/activity') {
      return Promise.resolve(
        new Response('', { headers: { 'Content-Type': 'text/event-stream' } }),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  };

  const product = await createProduct(true, { fetchHost });
  onTestFinished(() => product.dispose());

  // Promote the initial draft into the only persisted session, then simulate peer archiving it
  // so zero drafts and zero active sessions remain in client state.
  const conversation = product.get('conversation');
  persistedId = conversation.initialSessionId ?? null;
  peerArchivedAt = '2026-12-17T03:00:00.000Z';
  await conversation.refreshCatalog?.();
  expect(
    conversation
      .getSnapshot()
      .sessions.every((session) => !session.isDraft && Boolean(session.archivedAt)),
  ).toBe(true);

  render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={['/chat/missing-session']}>
          <LocationPath />
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );

  // Scenario 1: Peer archived the only session while workspace remains -> Return to Chats creates a fresh editable draft on an explicit route.
  await user.click(await screen.findByRole('link', { name: 'Return to Chats' }));
  expect(await screen.findByRole('textbox', { name: 'Message' })).toBeVisible();
  expect(screen.getByTestId('location')).toHaveTextContent(/^\/chat\/.+/);
  expect(screen.queryByText(/This session is no longer available/i)).not.toBeInTheDocument();

  // Scenario 2: Peer removes the last workspace -> workspaces sync to empty and /chat shows Add workspace.
  workspacesPayload = [];
  await conversation.refreshCatalog?.();
  expect(await screen.findByRole('button', { name: 'Add workspace' })).toBeVisible();
  expect(screen.queryByText(/This session is no longer available/i)).not.toBeInTheDocument();
});
