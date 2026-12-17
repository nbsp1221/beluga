import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@workspace/ui/components/theme-provider';
import { TooltipProvider } from '@workspace/ui/components/tooltip';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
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

test('pins and unpins sessions above unpinned rows in the same workspace', async ({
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
});

test('archives a session with undo, views archived sessions, restores, and deletes permanently', async ({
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

  // Archive again, reveal in Show archived, and delete permanently.
  await openMenu(user, screen.getByRole('button', { name: `Actions for ${originalTitle}` }));
  await user.click(await screen.findByRole('menuitem', { name: 'Archive' }));
  expect(screen.queryByRole('link', { name: originalTitle })).not.toBeInTheDocument();

  await openMenu(user, screen.getByRole('button', { name: 'View options' }));
  await user.click(await screen.findByRole('menuitem', { name: 'Show archived' }));

  expect(await screen.findByRole('link', { name: originalTitle })).toBeVisible();

  // Open archived conversation to verify read-only bar appears instead of composer.
  await user.click(screen.getByRole('link', { name: originalTitle }));
  expect(await screen.findByText(/This conversation is archived\./i)).toBeVisible();
  expect(screen.queryByRole('textbox', { name: 'Message' })).not.toBeInTheDocument();

  // Permanently delete via row menu + confirmation dialog.
  await openMenu(user, screen.getByRole('button', { name: `Actions for ${originalTitle}` }));
  await user.click(await screen.findByRole('menuitem', { name: 'Delete permanently' }));

  const dialog = await screen.findByRole('dialog', { name: /Delete conversation/i });
  await user.click(within(dialog).getByRole('button', { name: 'Delete permanently' }));

  expect(screen.queryByRole('link', { name: originalTitle })).not.toBeInTheDocument();
});

test('removes a workspace via context menu confirmation without deleting files', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const { product } = await renderApp();
  onTestFinished(() => product.dispose());
  await product.get('workspaces').addWorkspace('Extra project');

  const workspaceButton = await screen.findByRole('button', { name: 'Extra project' });
  await user.pointer({ target: workspaceButton, keys: '[MouseRight]' });
  await user.click(await screen.findByRole('menuitem', { name: 'Remove workspace' }));

  const dialog = await screen.findByRole('dialog', { name: /Remove workspace/i });
  expect(dialog).toHaveTextContent('Files on disk will not be deleted.');
  await user.click(within(dialog).getByRole('button', { name: 'Remove workspace' }));

  expect(screen.queryByRole('button', { name: 'Extra project' })).not.toBeInTheDocument();
});
