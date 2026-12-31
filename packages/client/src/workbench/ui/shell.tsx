import { Slot, type ViewRegistry } from '@workspace/runtime/react';
import { PaneHeader } from '@workspace/ui/components/pane-header';
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@workspace/ui/components/resizable';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@workspace/ui/components/sheet';
import { ShellButton } from '@workspace/ui/components/shell-button';
import { Toaster } from '@workspace/ui/components/toast';
import { Tooltip, TooltipContent, TooltipTrigger } from '@workspace/ui/components/tooltip';
import { readPreference, writePreference } from '@workspace/ui/lib/browser-storage';
import { sidebarLinkClassName } from '@workspace/ui/lib/sidebar-link';
import { X } from 'lucide-react';
import {
  type ComponentType,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { NavLink, Navigate, Route, Routes, useLocation } from 'react-router';
import type { Destinations } from '../destinations.js';
import { LayoutContext } from '../layout-context.js';
import {
  PANEL_CONTENT_MIN,
  PANEL_DEFAULT,
  PANEL_MAX,
  PANEL_MIN,
  SIDEBAR_AUTO_COLLAPSE,
  SIDEBAR_DEFAULT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  resolveLayout,
} from './columns.js';
import { Settings } from './settings.js';
import { useMobile, useMobileViewportHeight } from './use-mobile.js';

const mobileNavigationButtonClassName =
  'h-auto min-h-12 min-w-0 flex-1 flex-col gap-1 px-1 py-2 text-xs';
const sidebarPanelId = 'destination-sidebar';
const contextPanelId = 'context-panel';
// Layout widths include the divider; the panel library sizes only the content.
const sidebarDividerWidthPx = 1;
const sidebarCollapsedKey = 'beluga:sidebar-collapsed';
const sidebarWidthKey = 'beluga:sidebar-width';
const panelWidthKey = 'beluga:panel-width';

function readStoredPanelWidth(): number {
  const raw = readPreference(panelWidthKey);
  if (!raw || !/^\d{3}$/.test(raw)) {
    return PANEL_DEFAULT;
  }
  const width = Number(raw);
  return width >= PANEL_MIN && width <= PANEL_MAX ? width : PANEL_DEFAULT;
}

function readStoredSidebarWidth(): number {
  const raw = readPreference(sidebarWidthKey);
  if (!raw || !/^\d{3}$/.test(raw)) {
    return SIDEBAR_DEFAULT;
  }
  const width = Number(raw);
  return width >= SIDEBAR_MIN && width <= SIDEBAR_MAX ? width : SIDEBAR_DEFAULT;
}

function readStoredSidebarCollapsed(): boolean | undefined {
  const raw = readPreference(sidebarCollapsedKey);
  if (raw === 'true') {
    return true;
  }
  if (raw === 'false') {
    return false;
  }
  return undefined;
}

function overlayDismissSeq(state: unknown) {
  return state &&
    typeof state === 'object' &&
    'dismissOverlays' in state &&
    typeof state.dismissOverlays === 'number'
    ? state.dismissOverlays
    : undefined;
}

function useWorkbenchShortcuts(
  onToggleSettings: () => void,
  onToggleSidebar: () => void,
  onToggleFilesPanel: () => void,
) {
  const callbacksRef = useRef({ onToggleSettings, onToggleSidebar, onToggleFilesPanel });
  useEffect(() => {
    callbacksRef.current = { onToggleSettings, onToggleSidebar, onToggleFilesPanel };
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.altKey || !(event.ctrlKey || event.metaKey)) {
        return;
      }
      if (event.shiftKey) {
        if (event.key.toLowerCase() === 'e') {
          event.preventDefault();
          callbacksRef.current.onToggleFilesPanel();
        }
        return;
      }
      if (event.key === ',') {
        event.preventDefault();
        callbacksRef.current.onToggleSettings();
      } else if (event.key.toLowerCase() === 'b') {
        event.preventDefault();
        callbacksRef.current.onToggleSidebar();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}

function usePanelWidthPreference() {
  const [initialWidth] = useState(readStoredPanelWidth);
  const [panelWidth, setPanelWidth] = useState(initialWidth);
  const preferredWidthRef = useRef(initialWidth);

  const persistPanelWidth = (rawWidth: number) => {
    const nextWidth = Math.min(PANEL_MAX, Math.max(PANEL_MIN, Math.round(rawWidth)));
    preferredWidthRef.current = nextWidth;
    setPanelWidth(nextWidth);
    writePreference(panelWidthKey, String(nextWidth));
  };

  return {
    initialPanelWidth: initialWidth,
    panelWidth,
    setPanelWidth,
    preferredPanelWidthRef: preferredWidthRef,
    persistPanelWidth,
  };
}

function useSidebarPreferences(defaultSidebarOpen?: boolean) {
  const [initialWidth] = useState(readStoredSidebarWidth);
  const [sidebarWidth, setSidebarWidth] = useState(initialWidth);
  const [collapsedPreference, setCollapsedPreference] = useState<boolean | undefined>(() =>
    defaultSidebarOpen === undefined ? readStoredSidebarCollapsed() : !defaultSidebarOpen,
  );
  const preferredWidthRef = useRef(initialWidth);

  const persistCollapsed = (next: boolean) => {
    setCollapsedPreference(next);
    writePreference(sidebarCollapsedKey, String(next));
  };

  const persistWidth = (rawWidth: number) => {
    const nextWidth = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, Math.round(rawWidth)));
    preferredWidthRef.current = nextWidth;
    writePreference(sidebarWidthKey, String(nextWidth));
  };

  return {
    initialWidth,
    sidebarWidth,
    setSidebarWidth,
    collapsedPreference,
    preferredWidthRef,
    persistCollapsed,
    persistWidth,
  };
}

export function Workbench({
  destinations,
  views,
  defaultSidebarOpen,
}: {
  destinations: Destinations;
  views?: ViewRegistry;
  defaultSidebarOpen?: boolean;
}) {
  const entries = useSyncExternalStore(destinations.subscribe, destinations.getSnapshot);
  const panels = useSyncExternalStore(destinations.subscribe, destinations.getPanels);
  const settings = useSyncExternalStore(destinations.subscribe, destinations.getSettings);

  const location = useLocation();
  const mobile = useMobile();
  const viewportHeight = useMobileViewportHeight(mobile);

  const frameRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const {
    initialWidth: initialSidebarWidth,
    sidebarWidth,
    setSidebarWidth,
    collapsedPreference,
    preferredWidthRef: preferredSidebarWidthRef,
    persistCollapsed,
    persistWidth,
  } = useSidebarPreferences(defaultSidebarOpen);
  const {
    initialPanelWidth,
    panelWidth,
    setPanelWidth,
    preferredPanelWidthRef,
    persistPanelWidth,
  } = usePanelWidthPreference();
  const sidebarPanelRef = useRef<{
    resize: (size: number) => void;
  } | null>(null);
  const contextPanelRef = useRef<{
    resize: (size: number) => void;
  } | null>(null);
  const workspaceContentRef = useRef<HTMLDivElement>(null);
  const sidebarReturnFocusRef = useRef<HTMLElement | null>(null);
  const panelReturnFocusRef = useRef<HTMLElement | null>(null);
  const restoreSidebarFocusRef = useRef(false);

  const [frameWidth, setFrameWidth] = useState(1024);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activePanel, setActivePanel] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsRequest, setSettingsRequest] = useState<
    { id: number; section: string } | undefined
  >(undefined);
  const settingsRequestIdRef = useRef(0);
  const dismissSeq = overlayDismissSeq(location.state);
  const [handledDismissSeq, setHandledDismissSeq] = useState<number | undefined>(dismissSeq);
  if (dismissSeq !== undefined && dismissSeq !== handledDismissSeq) {
    setHandledDismissSeq(dismissSeq);
    if (settingsOpen) {
      setSettingsOpen(false);
    }
    if (drawerOpen) {
      setDrawerOpen(false);
    }
  }

  const openSettings = (sectionId = 'general') => {
    settingsRequestIdRef.current += 1;
    setSettingsRequest({ id: settingsRequestIdRef.current, section: sectionId });
    setSettingsOpen(true);
  };

  const active = entries.find(
    (entry) => location.pathname === entry.path || location.pathname.startsWith(`${entry.path}/`),
  );
  const Sidebar = active?.sidebar?.component;
  const mobileList = mobile && Boolean(Sidebar) && location.pathname === active?.path;
  const mobileDetail = mobile && Boolean(Sidebar) && !mobileList;
  const panel = panels.find((item) => item.id === activePanel && !item.unavailable);
  const collapsed = collapsedPreference ?? frameWidth < SIDEBAR_AUTO_COLLAPSE;
  const layout = resolveLayout(frameWidth, collapsed, sidebarWidth, Boolean(panel), panelWidth);
  const sidebarVisible = Boolean(Sidebar) && !mobile && !collapsed && !layout.drawer;
  const panelVisible = Boolean(panel) && !layout.panelOverlay;

  useLayoutEffect(() => {
    // Responsive collapse must not overwrite the user's chosen desktop width.
    const nextSidebarWidth = sidebarVisible
      ? preferredSidebarWidthRef.current - sidebarDividerWidthPx
      : 0;
    sidebarPanelRef.current?.resize(nextSidebarWidth);
  }, [sidebarVisible, preferredSidebarWidthRef]);

  useLayoutEffect(() => {
    const nextPanelWidth = panelVisible
      ? Math.min(layout.maxPanel, Math.max(PANEL_MIN, preferredPanelWidthRef.current)) -
        sidebarDividerWidthPx
      : 0;
    contextPanelRef.current?.resize(nextPanelWidth);
  }, [panelVisible, layout.maxPanel, preferredPanelWidthRef]);

  const focusedElement = () =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const toggleSidebar = () => {
    if (!drawerOpen) {
      sidebarReturnFocusRef.current = focusedElement();
    }
    if (layout.drawer) {
      setDrawerOpen((value) => !value);
    } else {
      restoreSidebarFocusRef.current = true;
      persistCollapsed(!collapsed);
    }
  };

  const togglePanel = (id: string) => {
    if (activePanel !== id) {
      panelReturnFocusRef.current = focusedElement();
    }
    setActivePanel((current) => (current === id ? null : id));
  };

  useWorkbenchShortcuts(
    () => setSettingsOpen((current) => !current),
    toggleSidebar,
    () => {
      const target = panels.find((item) => !item.unavailable);
      if (target) {
        togglePanel(target.id);
      }
    },
  );

  const closePanel = () => {
    setActivePanel(null);
    // Modal Sheets restore their own focus after closing; desktop panes do not.
    if (!layout.panelOverlay) {
      panelReturnFocusRef.current?.focus();
    }
  };

  useLayoutEffect(() => {
    if (!restoreSidebarFocusRef.current) {
      return;
    }
    restoreSidebarFocusRef.current = false;
    frameRef.current?.querySelector<HTMLButtonElement>('main [data-sidebar-toggle]')?.focus();
  }, [collapsed]);

  useLayoutEffect(() => {
    if (!frameRef.current) {
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries.at(0);
      if (entry) {
        setFrameWidth(entry.contentRect.width);
      }
    });
    observer.observe(frameRef.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    // An embedded Workbench must leave focus on the surrounding page until entered.
    if (window.parent === window || document.hasFocus()) {
      mainRef.current?.focus({ preventScroll: true });
    }
  }, [dismissSeq, location.pathname]);

  const panelBody = panel && (
    <div
      className={`flex h-full min-h-0 flex-col bg-background ${mobile ? 'pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]' : ''}`}
    >
      <PaneHeader className="border-b bg-sidebar">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{panel.label}</span>
        <ShellButton label={`Close ${panel.label}`} onClick={closePanel}>
          <X />
        </ShellButton>
      </PaneHeader>
      <panel.component />
    </div>
  );

  return (
    <Toaster limit={3}>
      <LayoutContext
        value={{
          mobile,
          viewportHeight,
          collapsed: layout.drawer ? false : collapsed,
          drawer: layout.drawer,
          toggleSidebar,
          closeDrawer: () => setDrawerOpen(false),
          panels,
          activePanel: panel?.id ?? null,
          togglePanel,
          openSettings,
        }}
      >
        <a
          href="#main-content"
          className="sr-only fixed top-2 left-2 z-50 rounded-lg bg-popover p-3 focus:not-sr-only"
        >
          Skip to content
        </a>
        <div
          style={{ height: viewportHeight }}
          className="flex h-dvh min-w-0 flex-col overflow-hidden pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)] md:flex-row"
        >
          <WorkbenchNavigation
            entries={entries}
            settings={settings}
            views={views}
            mobile={mobile}
            hidden={mobileDetail}
            settingsOpen={settingsOpen}
            onSettingsOpenChange={setSettingsOpen}
            settingsRequest={settingsRequest}
          />
          <div ref={frameRef} className="min-h-0 min-w-0 flex-1">
            <ResizablePanelGroup
              orientation="horizontal"
              onLayoutChanged={(sizes, { isUserInteraction }) => {
                if (!isUserInteraction || !sidebarVisible || !frameRef.current) {
                  return;
                }
                const sidebarPercent = sizes[sidebarPanelId] ?? 0;
                if (sidebarPercent === 0) {
                  restoreSidebarFocusRef.current = true;
                  persistCollapsed(true);
                } else {
                  const panelAreaWidth = frameRef.current.clientWidth - sidebarDividerWidthPx;
                  persistWidth((sidebarPercent / 100) * panelAreaWidth + sidebarDividerWidthPx);
                }
              }}
            >
              <ResizablePanel
                id={sidebarPanelId}
                panelRef={(panel) => {
                  sidebarPanelRef.current = panel;
                }}
                defaultSize={initialSidebarWidth - sidebarDividerWidthPx}
                collapsible
                minSize={SIDEBAR_MIN - sidebarDividerWidthPx}
                maxSize={SIDEBAR_MAX - sidebarDividerWidthPx}
                groupResizeBehavior="preserve-pixel-size"
                onResize={({ inPixels }) => {
                  if (inPixels > 0) {
                    setSidebarWidth(inPixels + sidebarDividerWidthPx);
                  }
                }}
              >
                <div className="h-full overflow-hidden bg-sidebar">
                  {Sidebar && sidebarVisible && (
                    <aside className="h-full" aria-label={`${active.label} sidebar`}>
                      <Sidebar />
                    </aside>
                  )}
                </div>
              </ResizablePanel>
              {sidebarVisible && <ResizableHandle aria-label="Sidebar width" disableDoubleClick />}
              <ResizablePanel id="workspace-content" minSize={0}>
                <WorkspaceContentPane
                  workspaceContentRef={workspaceContentRef}
                  mainRef={mainRef}
                  entries={entries}
                  Sidebar={Sidebar}
                  mobileList={mobileList}
                  panel={panel}
                  panelVisible={panelVisible}
                  panelBody={panelBody}
                  contextPanelRef={contextPanelRef}
                  initialPanelWidth={initialPanelWidth}
                  maxPanel={layout.maxPanel}
                  onClosePanel={closePanel}
                  onPanelWidthChange={setPanelWidth}
                  onPersistPanelWidth={persistPanelWidth}
                />
              </ResizablePanel>
            </ResizablePanelGroup>
          </div>
        </div>
        {Sidebar && (
          <Sheet open={!mobile && layout.drawer && drawerOpen} onOpenChange={setDrawerOpen}>
            <SheetContent
              side="left"
              showCloseButton={false}
              finalFocus={() => sidebarReturnFocusRef.current}
              className="bg-sidebar data-[side=left]:w-72"
            >
              <SheetTitle className="sr-only">{active.label}</SheetTitle>
              <SheetDescription className="sr-only">{active.sidebar?.description}</SheetDescription>
              <Sidebar />
            </SheetContent>
          </Sheet>
        )}
        <Sheet
          open={Boolean(panel) && layout.panelOverlay}
          onOpenChange={(open) => {
            if (!open) {
              setActivePanel(null);
            }
          }}
        >
          <SheetContent
            showCloseButton={false}
            finalFocus={() => panelReturnFocusRef.current}
            className="data-[side=right]:w-full data-[side=right]:sm:max-w-lg"
          >
            <SheetTitle className="sr-only">{panel?.label ?? 'Context panel'}</SheetTitle>
            <SheetDescription className="sr-only">{panel?.description}</SheetDescription>
            {panelBody}
          </SheetContent>
        </Sheet>
        {views && <Slot views={views} name="workbench-overlay" />}
      </LayoutContext>
    </Toaster>
  );
}

function WorkspaceContentPane({
  workspaceContentRef,
  mainRef,
  entries,
  Sidebar,
  mobileList,
  panel,
  panelVisible,
  panelBody,
  contextPanelRef,
  initialPanelWidth,
  maxPanel,
  onClosePanel,
  onPanelWidthChange,
  onPersistPanelWidth,
}: {
  workspaceContentRef: RefObject<HTMLDivElement | null>;
  mainRef: RefObject<HTMLElement | null>;
  entries: ReturnType<Destinations['getSnapshot']>;
  Sidebar: ComponentType | undefined;
  mobileList: boolean;
  panel: ReturnType<Destinations['getPanels']>[number] | undefined;
  panelVisible: boolean;
  panelBody: ReactNode;
  contextPanelRef: RefObject<{ resize: (size: number) => void } | null>;
  initialPanelWidth: number;
  maxPanel: number;
  onClosePanel: () => void;
  onPanelWidthChange: (width: number) => void;
  onPersistPanelWidth: (width: number) => void;
}) {
  return (
    <div ref={workspaceContentRef} className="h-full min-w-0">
      <ResizablePanelGroup
        orientation="horizontal"
        onLayoutChanged={(sizes, { isUserInteraction }) => {
          if (!isUserInteraction || !panelVisible || !workspaceContentRef.current) {
            return;
          }
          const panelPercent = sizes[contextPanelId] ?? 0;
          if (panelPercent === 0) {
            onClosePanel();
          } else {
            const areaWidth = workspaceContentRef.current.clientWidth - sidebarDividerWidthPx;
            onPersistPanelWidth((panelPercent / 100) * areaWidth + sidebarDividerWidthPx);
          }
        }}
      >
        <ResizablePanel id="main-content-pane" minSize={panelVisible ? PANEL_CONTENT_MIN : 0}>
          <main
            id="main-content"
            ref={mainRef}
            tabIndex={-1}
            className="h-full min-h-0 min-w-0 overflow-hidden focus-visible:outline-none"
          >
            {mobileList && Sidebar && <Sidebar />}
            <div className="h-full" hidden={mobileList}>
              <Routes>
                {entries.map((entry) => (
                  <Route key={entry.id} path={`${entry.path}/*`} element={<entry.component />} />
                ))}
                <Route
                  path="*"
                  element={
                    entries[0] ? (
                      <Navigate to={entries[0].path} replace />
                    ) : (
                      <p>No views registered.</p>
                    )
                  }
                />
              </Routes>
            </div>
          </main>
        </ResizablePanel>
        {panelVisible && <ResizableHandle aria-label="Context panel width" disableDoubleClick />}
        <ResizablePanel
          id={contextPanelId}
          panelRef={(ref) => {
            contextPanelRef.current = ref;
          }}
          defaultSize={panelVisible ? initialPanelWidth - sidebarDividerWidthPx : 0}
          collapsible
          minSize={PANEL_MIN - sidebarDividerWidthPx}
          maxSize={Math.max(PANEL_MIN, maxPanel) - sidebarDividerWidthPx}
          groupResizeBehavior="preserve-pixel-size"
          onResize={({ inPixels }) => {
            if (inPixels > 0) {
              onPanelWidthChange(inPixels + sidebarDividerWidthPx);
            }
          }}
        >
          <div className="h-full overflow-hidden">
            {panel && panelVisible && (
              <aside className="h-full min-h-0 min-w-0" aria-label={panel.label}>
                {panelBody}
              </aside>
            )}
          </div>
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  );
}

function WorkbenchNavigation({
  entries,
  settings,
  views,
  mobile,
  hidden,
  settingsOpen,
  onSettingsOpenChange,
  settingsRequest,
}: {
  entries: ReturnType<Destinations['getSnapshot']>;
  settings: ReturnType<Destinations['getSettings']>;
  views?: ViewRegistry;
  mobile: boolean;
  hidden: boolean;
  settingsOpen: boolean;
  onSettingsOpenChange: (open: boolean) => void;
  settingsRequest?: { id: number; section: string };
}) {
  return (
    <nav
      hidden={hidden}
      className={
        mobile
          ? 'order-last flex shrink-0 items-stretch justify-around gap-1 border-t bg-sidebar px-2 pt-1 pb-[max(0.25rem,env(safe-area-inset-bottom))]'
          : 'flex w-13 shrink-0 flex-col items-center gap-2 overflow-x-hidden overflow-y-auto bg-sidebar p-2 shadow-[inset_-1px_0_0_var(--border)]'
      }
      aria-label="Global navigation"
    >
      {entries.map((entry) => (
        <Tooltip key={entry.id}>
          <TooltipTrigger
            render={
              <NavLink
                to={entry.path}
                aria-label={entry.label}
                className={sidebarLinkClassName(
                  mobile
                    ? 'flex min-h-12 min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-lg px-1 py-2 text-xs'
                    : 'flex size-9 shrink-0 items-center justify-center rounded-lg',
                )}
              />
            }
          >
            <entry.icon className="size-5" />
            {mobile && <span>{entry.label}</span>}
          </TooltipTrigger>
          {!mobile && <TooltipContent side="right">{entry.label}</TooltipContent>}
        </Tooltip>
      ))}
      {!mobile && <div className="flex-1" />}
      <Settings
        sections={settings}
        views={views}
        mobile={mobile}
        triggerClassName={mobile ? mobileNavigationButtonClassName : undefined}
        open={settingsOpen}
        onOpenChange={onSettingsOpenChange}
        requestedSection={settingsRequest}
      />
    </nav>
  );
}
