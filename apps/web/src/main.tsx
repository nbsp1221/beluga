import type { Runtime } from '@workspace/runtime';
import { Login, visitSite } from '@workspace/client/auth';
import { ThemeProvider } from '@workspace/ui/components/theme-provider';
import { TooltipProvider } from '@workspace/ui/components/tooltip';
import { StrictMode, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, MemoryRouter, useLocation } from 'react-router';
import { App } from './App.tsx';
import './index.css';

type HotDisposal = { dispose(callback: () => Promise<void>): void };

async function start() {
  const connected =
    document.querySelector('meta[name="beluga-mode"][content="connected"]') !== null;
  const desktop = document.querySelector('meta[name="beluga-desktop"]');
  const desktopModule = desktop ? import('./desktop-product.tsx') : undefined;
  const login = connected && !desktop && window.location.pathname === '/login';
  if (connected && !desktop && !login && !(await visitSite())) {
    return;
  }
  const removeContextMenuGuard = desktop ? installDesktopContextMenuGuard() : undefined;
  const container = document.getElementById('root');
  if (!container) {
    throw new Error('The Beluga root element is missing.');
  }
  const root = createRoot(container);

  const render = (product?: Runtime, desktop?: { id: string; path: string }) => {
    const content = product ? <App views={product.get('views')} /> : <Login />;

    root.render(
      <StrictMode>
        <ThemeProvider>
          <TooltipProvider delay={500}>
            {desktop ? (
              <MemoryRouter key={desktop.id} initialEntries={[desktop.path]}>
                {trackRoute && <DesktopRoute id={desktop.id} track={trackRoute} />}
                {content}
              </MemoryRouter>
            ) : (
              <BrowserRouter>{content}</BrowserRouter>
            )}
          </TooltipProvider>
        </ThemeProvider>
      </StrictMode>,
    );
  };

  let trackRoute: ((id: string, path: string) => void) | undefined;
  const product = desktopModule
    ? await (
        await desktopModule
      ).createDesktopProduct(({ id, runtime, path }) => render(runtime, { id, path }))
    : login
      ? undefined
      : await (await import('./product.ts')).createProduct(connected);

  if (product && 'initial' in product) {
    trackRoute = product.trackRoute;
    render(product.initial.runtime, { id: product.initial.id, path: product.initial.path });
  } else {
    render(product);
  }

  // Vite awaits disposal before loading the replacement module.
  const hot: HotDisposal | undefined = import.meta.hot;
  hot?.dispose(async () => {
    removeContextMenuGuard?.();
    root.unmount();
    await product?.dispose();
  });
}

function DesktopRoute({ id, track }: { id: string; track: (id: string, path: string) => void }) {
  const { pathname, search, hash } = useLocation();
  useLayoutEffect(() => track(id, pathname + search + hash), [id, pathname, search, hash, track]);
  return null;
}

function installDesktopContextMenuGuard() {
  const onContextMenu = (event: MouseEvent) => {
    if (event.defaultPrevented) {
      return;
    }
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      target.closest('input, textarea, [contenteditable="true"], [contenteditable=""]')
    ) {
      return;
    }
    if (window.getSelection()?.toString().trim()) {
      return;
    }
    event.preventDefault();
  };

  window.addEventListener('contextmenu', onContextMenu);
  return () => window.removeEventListener('contextmenu', onContextMenu);
}

void start().catch((error: unknown) => {
  console.error(error);
  const container = document.getElementById('root');
  if (container) {
    container.textContent = 'Unable to start Beluga.';
  }
});
