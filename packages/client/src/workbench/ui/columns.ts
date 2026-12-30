export const SIDEBAR_DEFAULT = 280;
export const SIDEBAR_MIN = 264;
export const SIDEBAR_MAX = 420;
export const SIDEBAR_AUTO_COLLAPSE = 1024;
export const SIDEBAR_DRAWER_BREAKPOINT = 768;

export const PANEL_DEFAULT = 420;
export const PANEL_MIN = 300;
export const PANEL_MAX = 960;
export const PANEL_CONTENT_MIN = 400;
const maximumPanelShare = 0.6;

export function resolveLayout(
  width: number,
  collapsed: boolean,
  requestedSidebar: number,
  panelOpen: boolean,
  requestedPanel = PANEL_DEFAULT,
) {
  const drawer = width < SIDEBAR_DRAWER_BREAKPOINT;
  const sidebar =
    drawer || collapsed ? 0 : Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, requestedSidebar));

  const contentWidth = width - sidebar;
  const panelOverlay = contentWidth < PANEL_CONTENT_MIN + PANEL_MIN;
  const maxPanel = Math.max(
    PANEL_MIN,
    Math.min(PANEL_MAX, Math.floor(width * maximumPanelShare), contentWidth - PANEL_CONTENT_MIN),
  );
  const panel =
    !panelOpen || panelOverlay ? 0 : Math.min(maxPanel, Math.max(PANEL_MIN, requestedPanel));

  return { drawer, sidebar, panel, maxPanel, panelOverlay };
}
