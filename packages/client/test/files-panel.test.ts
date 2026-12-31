import { describe, expect, test } from 'vitest';
import {
  appendReferenceToDraft,
  formatLineReference,
} from '../src/features/files/connected-panel.js';
import { PANEL_DEFAULT, PANEL_MIN, resolveLayout } from '../src/workbench/ui/columns.js';

describe('files panel helpers and layout bounds', () => {
  test('formats single-line, multi-line, reversed, and whole-file references', () => {
    expect(formatLineReference('src/app.ts', null)).toBe('@src/app.ts');
    expect(formatLineReference('src/app.ts', { start: 10, end: 10 })).toBe('@src/app.ts#L10');
    expect(formatLineReference('src/app.ts', { start: 20, end: 8 })).toBe('@src/app.ts#L8-L20');
  });

  test('appends file references to composer drafts with clean spacing', () => {
    expect(appendReferenceToDraft('', '@a.ts')).toBe('@a.ts ');
    expect(appendReferenceToDraft('check', '@a.ts')).toBe('check @a.ts ');
    expect(appendReferenceToDraft('check ', '@a.ts')).toBe('check @a.ts ');
  });

  test('clamps right panel width and switches to Sheet overlay when space is tight', () => {
    const wide = resolveLayout(1440, false, 280, true, 600);
    expect(wide.panelOverlay).toBe(false);
    expect(wide.panel).toBe(600);

    const clamped = resolveLayout(1000, false, 280, true, 600);
    expect(clamped.panelOverlay).toBe(false);
    expect(clamped.panel).toBe(320);

    const narrow = resolveLayout(900, false, 280, true, PANEL_DEFAULT);
    expect(narrow.panelOverlay).toBe(true);
    expect(narrow.panel).toBe(0);
    expect(PANEL_MIN).toBe(300);
  });
});
