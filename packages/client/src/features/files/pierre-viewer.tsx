import { File, PatchDiff, type SelectedLineRange } from '@pierre/diffs/react';
import { useMemo, useSyncExternalStore } from 'react';
import type { DiffStyle } from './diff-style-preference.js';

export type { SelectedLineRange };

function readDocumentTheme(): 'light' | 'dark' {
  if (typeof document === 'undefined') {
    return 'light';
  }
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
}

function subscribeDocumentTheme(listener: () => void) {
  if (typeof document === 'undefined') {
    return () => undefined;
  }
  const observer = new MutationObserver(listener);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  return () => observer.disconnect();
}

function useDocumentTheme(): 'light' | 'dark' {
  return useSyncExternalStore(subscribeDocumentTheme, readDocumentTheme, () => 'light');
}

const sharedThemes = {
  light: 'github-light',
  dark: 'github-dark',
} as const;

export function PierreDiffViewer({
  patch,
  diffStyle,
  selectedLines,
  onLineSelected,
}: {
  patch: string;
  diffStyle: DiffStyle;
  selectedLines: SelectedLineRange | null;
  onLineSelected: (range: SelectedLineRange | null) => void;
}) {
  const themeType = useDocumentTheme();
  const options = useMemo(
    () => ({
      diffStyle,
      theme: sharedThemes,
      themeType,
      disableFileHeader: true,
      overflow: 'scroll' as const,
      preferredHighlighter: 'shiki-js' as const,
      enableLineSelection: true,
      onLineSelected,
    }),
    [diffStyle, themeType, onLineSelected],
  );

  return (
    <PatchDiff
      patch={patch}
      selectedLines={selectedLines}
      options={options}
      disableWorkerPool
      className="block min-w-0 text-xs"
    />
  );
}

export function PierreFileViewer({
  path,
  content,
  selectedLines,
  onLineSelected,
}: {
  path: string;
  content: string;
  selectedLines: SelectedLineRange | null;
  onLineSelected: (range: SelectedLineRange | null) => void;
}) {
  const themeType = useDocumentTheme();
  const file = useMemo(() => ({ name: path, contents: content }), [path, content]);
  const options = useMemo(
    () => ({
      theme: sharedThemes,
      themeType,
      disableFileHeader: true,
      overflow: 'scroll' as const,
      preferredHighlighter: 'shiki-js' as const,
      enableLineSelection: true,
      onLineSelected,
    }),
    [themeType, onLineSelected],
  );

  return (
    <File
      file={file}
      selectedLines={selectedLines}
      options={options}
      disableWorkerPool
      className="block min-w-0 text-xs"
    />
  );
}
