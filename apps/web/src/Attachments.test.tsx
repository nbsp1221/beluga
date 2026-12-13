import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@workspace/ui/components/theme-provider';
import { TooltipProvider } from '@workspace/ui/components/tooltip';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import { App } from './App.tsx';
import { createProduct } from './product.ts';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function renderApp(views: Parameters<typeof App>[0]['views']) {
  return render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={['/chat/sample']}>
          <App views={views} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );
}

test('attaches images via file picker, keeps them across tab switches, sends without text, and opens image dialog', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const product = await createProduct();
  onTestFinished(() => product.dispose());

  renderApp(product.get('views'));

  const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
  if (!fileInput) {
    throw new Error('Expected hidden file input in Composer.');
  }

  const png = new File([PNG_BYTES], 'screenshot.png', { type: 'image/png' });
  await user.upload(fileInput, png);
  expect(screen.getByText('screenshot.png')).toBeInTheDocument();

  // Draft attachments survive Chat <-> Trajectory tab switches.
  await user.click(screen.getByRole('tab', { name: 'Trajectory' }));
  await user.click(screen.getByRole('tab', { name: 'Chat' }));
  expect(screen.getByText('screenshot.png')).toBeInTheDocument();

  // Send an attachment-only message (empty text).
  await user.click(screen.getByRole('button', { name: 'Send message' }));
  await waitFor(() => {
    expect(screen.getByRole('button', { name: 'View image: screenshot.png' })).toBeInTheDocument();
  });

  // Clicking the image thumbnail opens the full-size preview dialog with a desktop-safe download link, and Escape closes it.
  await user.click(screen.getByRole('button', { name: 'View image: screenshot.png' }));
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toBeInTheDocument();
  const downloadLink = screen.getByRole('link', { name: /Download/i });
  expect(downloadLink).toHaveAttribute('download', 'screenshot.png');
  expect(downloadLink).not.toHaveAttribute('target', '_blank');
  await user.keyboard('{Escape}');
  await waitFor(() => {
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

test('accepts clipboard image paste and surfaces validation errors for unsupported file types', async ({
  onTestFinished,
}) => {
  const product = await createProduct();
  onTestFinished(() => product.dispose());

  renderApp(product.get('views'));

  const composer = screen.getByRole('textbox', { name: 'Message' });
  const pastedPng = new File([PNG_BYTES], 'clip.png', { type: 'image/png' });
  fireEvent.paste(composer, {
    clipboardData: {
      items: [{ kind: 'file', getAsFile: () => pastedPng }],
      files: [pastedPng],
      getData: () => '',
    },
  });
  expect(screen.getByText('clip.png')).toBeInTheDocument();

  const badSvg = new File(['<svg/>'], 'bad.svg', { type: 'image/svg+xml' });
  fireEvent.paste(composer, {
    clipboardData: {
      items: [{ kind: 'file', getAsFile: () => badSvg }],
      files: [badSvg],
      getData: () => '',
    },
  });
  expect(screen.getByText(/Unsupported file "bad\.svg"/i)).toBeInTheDocument();
});
