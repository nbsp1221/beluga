import type { Runtime } from '@workspace/runtime';
import { Login, visitSite } from '@workspace/client/auth';
import { ThemeProvider } from '@workspace/ui/components/theme-provider';
import { TooltipProvider } from '@workspace/ui/components/tooltip';
import { StrictMode, useEffect, useLayoutEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, MemoryRouter, useLocation, useNavigate } from 'react-router';
import { App } from './App.tsx';
import './index.css';

type HotDisposal = { dispose(callback: () => Promise<void>): void };

async function start() {
  const connected =
    document.querySelector('meta[name="beluga-mode"][content="connected"]') !== null;
  const desktop = document.querySelector('meta[name="beluga-desktop"]');
  const desktopModule = desktop ? import('./desktop/desktop-product.tsx') : undefined;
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

  const render = (
    product?: Runtime,
    desktop?: { id: string; path: string; navigationSeq?: number },
  ) => {
    const content = product ? <App views={product.get('views')} /> : <Login />;

    root.render(
      <StrictMode>
        <ThemeProvider>
          <TooltipProvider delay={500}>
            {desktop ? (
              <MemoryRouter key={desktop.id} initialEntries={[desktop.path]}>
                {trackRoute && (
                  <DesktopRoute
                    id={desktop.id}
                    targetPath={desktop.path}
                    navigationSeq={desktop.navigationSeq}
                    track={trackRoute}
                  />
                )}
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
  let disposePreferences: (() => void) | undefined;
  let disposeDrafts: (() => void) | undefined;
  let product:
    | Runtime
    | {
        initial: { id: string; runtime: Runtime; path: string; navigationSeq?: number };
        trackRoute: (id: string, path: string) => void;
        dispose(): Promise<void>;
      }
    | undefined;
  if (desktopModule) {
    const desktopEntry = await desktopModule;
    [disposePreferences, disposeDrafts] = await Promise.all([
      desktopEntry.hydrateDesktopPreferences(),
      desktopEntry.hydrateDesktopDrafts(),
    ]);
    product = await desktopEntry.createDesktopProduct(({ id, runtime, path, navigationSeq }) =>
      render(runtime, { id, path, navigationSeq }),
    );
  } else if (!login) {
    product = await (
      await import('./product.ts')
    ).createProduct(
      connected,
      connected
        ? {
            sessionUrl: (id: string) =>
              new URL(`/chat/${encodeURIComponent(id)}`, window.location.origin).href,
          }
        : undefined,
    );
  }

  if (product && 'initial' in product) {
    trackRoute = product.trackRoute;
    render(product.initial.runtime, {
      id: product.initial.id,
      path: product.initial.path,
      navigationSeq: product.initial.navigationSeq,
    });
  } else {
    render(product);
  }

  // Vite awaits disposal before loading the replacement module.
  const hot: HotDisposal | undefined = import.meta.hot;
  hot?.dispose(async () => {
    removeContextMenuGuard?.();
    disposeDrafts?.();
    disposePreferences?.();
    root.unmount();
    await product?.dispose();
  });
}

function DesktopRoute({
  id,
  targetPath,
  navigationSeq,
  track,
}: {
  id: string;
  targetPath: string;
  navigationSeq?: number;
  track: (id: string, path: string) => void;
}) {
  const { pathname, search, hash } = useLocation();
  const navigate = useNavigate();
  const handledSeqRef = useRef(navigationSeq ?? 0);

  useEffect(() => {
    if (navigationSeq !== undefined && navigationSeq !== handledSeqRef.current) {
      handledSeqRef.current = navigationSeq;
      void navigate(targetPath, {
        replace: pathname + search + hash === targetPath,
        state: { dismissOverlays: navigationSeq },
      });
    }
  }, [hash, navigate, navigationSeq, pathname, search, targetPath]);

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
