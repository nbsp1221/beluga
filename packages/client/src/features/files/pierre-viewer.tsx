import { parsePatchFiles } from '@pierre/diffs';
import { File, FileDiff, type FileDiffMetadata, type SelectedLineRange } from '@pierre/diffs/react';
import { Component, type ReactNode, useMemo, useSyncExternalStore } from 'react';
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

function PlainTextFallback({ message, text }: { message: string; text: string }) {
  return (
    <div className="flex flex-col gap-2 p-3">
      <p role="status" className="text-xs text-muted-foreground">
        {message}
      </p>
      <pre className="overflow-x-auto rounded-md border bg-muted/40 p-2 font-mono text-xs whitespace-pre">
        {text}
      </pre>
    </div>
  );
}

class ViewerErrorBoundary extends Component<
  { resetKey: string; fallbackText: string; fallbackMessage: string; children: ReactNode },
  { hasError: boolean; failedKey: string | null }
> {
  override state: { hasError: boolean; failedKey: string | null } = {
    hasError: false,
    failedKey: null,
  };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  override componentDidCatch() {
    this.setState({ failedKey: this.props.resetKey });
  }

  override render() {
    if (this.state.hasError && this.state.failedKey === this.props.resetKey) {
      return (
        <PlainTextFallback message={this.props.fallbackMessage} text={this.props.fallbackText} />
      );
    }
    return this.props.children;
  }
}

interface KeyedFileDiff {
  key: string;
  fileDiff: FileDiffMetadata;
}

function parseFileDiffs(patch: string): readonly KeyedFileDiff[] | null {
  try {
    const parsed = parsePatchFiles(patch);
    const files = parsed.flatMap((entry) => entry.files);
    if (files.length === 0) {
      return null;
    }
    const counts = new Map<string, number>();
    return files.map((fileDiff) => {
      const base = `${fileDiff.type}:${fileDiff.name}:${fileDiff.prevName ?? ''}`;
      const seen = counts.get(base) ?? 0;
      counts.set(base, seen + 1);
      return { key: seen === 0 ? base : `${base}#${seen}`, fileDiff };
    });
  } catch {
    return null;
  }
}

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
  const fileDiffs = useMemo(() => parseFileDiffs(patch), [patch]);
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

  if (!fileDiffs) {
    return (
      <PlainTextFallback
        message="Showing raw patch because formatted diff rendering is unavailable for this change."
        text={patch}
      />
    );
  }

  return (
    <ViewerErrorBoundary
      resetKey={`${diffStyle}:${patch}`}
      fallbackMessage="Showing raw patch because formatted diff rendering encountered an error."
      fallbackText={patch}
    >
      <div className="flex flex-col divide-y">
        {fileDiffs.map(({ key, fileDiff }) => (
          <FileDiff
            key={key}
            fileDiff={fileDiff}
            selectedLines={fileDiffs.length === 1 ? selectedLines : null}
            options={options}
            disableWorkerPool
            className="block min-w-0 text-xs"
          />
        ))}
      </div>
    </ViewerErrorBoundary>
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
    <ViewerErrorBoundary
      resetKey={`${path}:${content.length}`}
      fallbackMessage="Showing plain text because syntax highlighting encountered an error."
      fallbackText={content}
    >
      <File
        file={file}
        selectedLines={selectedLines}
        options={options}
        disableWorkerPool
        className="block min-w-0 text-xs"
      />
    </ViewerErrorBoundary>
  );
}
