import type {
  WorkspaceChangeEntry,
  WorkspaceChangeStatus,
  WorkspaceChanges,
  WorkspaceFileEntry,
} from '@workspace/protocol/host';
import { Badge } from '@workspace/ui/components/badge';
import { Button } from '@workspace/ui/components/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@workspace/ui/components/collapsible';
import { DisclosureButton } from '@workspace/ui/components/disclosure-button';
import { Input } from '@workspace/ui/components/input';
import { PaneTabsList } from '@workspace/ui/components/pane-tabs-list';
import { ShellButton } from '@workspace/ui/components/shell-button';
import { Spinner } from '@workspace/ui/components/spinner';
import { Tabs, TabsContent, TabsTrigger } from '@workspace/ui/components/tabs';
import { toast } from '@workspace/ui/components/toast';
import {
  ArrowLeft,
  AtSign,
  ChevronDown,
  Columns2,
  Copy,
  FileText,
  Folder,
  GitBranch,
  RefreshCw,
  Rows2,
  Search,
  X,
} from 'lucide-react';
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useLocation } from 'react-router';
import type { WorkspaceClient } from '../workspaces/contract.js';
import {
  type ConversationClient,
  resolveActiveConversationSession,
} from '../conversation/contract.js';
import type { WorkspaceFilesClient } from './files-client.js';
import type { SelectedLineRange } from './pierre-viewer.js';
import { type DiffStyle, diffStylePreference } from './diff-style-preference.js';

const LazyPierreDiffViewer = lazy(() =>
  import('./pierre-viewer.js').then((module) => ({ default: module.PierreDiffViewer })),
);
const LazyPierreFileViewer = lazy(() =>
  import('./pierre-viewer.js').then((module) => ({ default: module.PierreFileViewer })),
);

const MAX_SEARCH_FILES = 50;

function useAsyncResource<T>(
  requestKey: string | null,
  scopeKey: string | null,
  load: (signal: AbortSignal) => Promise<T>,
  fallbackError: string,
) {
  const [result, setResult] = useState<{
    key: string;
    scope: string | null;
    data?: T;
    error?: string;
  } | null>(null);

  useEffect(() => {
    if (!requestKey) {
      return;
    }
    const controller = new AbortController();
    void load(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) {
          setResult({ key: requestKey, scope: scopeKey, data });
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setResult({
            key: requestKey,
            scope: scopeKey,
            error: error instanceof Error ? error.message : fallbackError,
          });
        }
      });
    return () => controller.abort();
  }, [requestKey, scopeKey, load, fallbackError]);

  const exact = requestKey && result?.key === requestKey ? result : null;
  const scoped = scopeKey && result?.scope === scopeKey ? result : null;

  return {
    data: exact?.data ?? scoped?.data ?? null,
    error: exact?.error ?? null,
    loading: Boolean(requestKey && !exact),
  };
}

function statusBadgeMeta(status: WorkspaceChangeStatus): {
  letter: string;
  className: string;
  label: string;
} {
  switch (status) {
    case 'added':
      return {
        letter: 'A',
        label: 'Added',
        className: 'text-emerald-700 dark:text-emerald-400',
      };
    case 'untracked':
      return {
        letter: '?',
        label: 'Untracked',
        className: 'text-emerald-700 dark:text-emerald-400',
      };
    case 'deleted':
      return {
        letter: 'D',
        label: 'Deleted',
        className: 'text-destructive',
      };
    case 'renamed':
      return {
        letter: 'R',
        label: 'Renamed',
        className: 'text-primary',
      };
    case 'modified':
      return {
        letter: 'M',
        label: 'Modified',
        className: 'text-amber-700 dark:text-amber-400',
      };
  }
}

export function formatLineReference(filePath: string, range: SelectedLineRange | null): string {
  if (!range) {
    return `@${filePath}`;
  }
  const start = Math.min(range.start, range.end);
  const end = Math.max(range.start, range.end);
  return start === end ? `@${filePath}#L${start}` : `@${filePath}#L${start}-L${end}`;
}

export function appendReferenceToDraft(draft: string, reference: string): string {
  if (!draft) {
    return `${reference} `;
  }
  return /\s$/.test(draft) ? `${draft}${reference} ` : `${draft} ${reference} `;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function splitFilePath(filePath: string): { name: string; directory: string } {
  const slash = filePath.lastIndexOf('/');
  if (slash < 0) {
    return { name: filePath, directory: '' };
  }
  return {
    name: filePath.slice(slash + 1),
    directory: filePath.slice(0, slash),
  };
}

function chatRouteSessionId(pathname: string): string | undefined {
  if (!pathname.startsWith('/chat/')) {
    return undefined;
  }
  const raw = pathname.slice('/chat/'.length);
  if (!raw) {
    return undefined;
  }
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function ViewerFallback() {
  return (
    <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
      <Spinner className="size-3.5" />
      <span>Loading viewer…</span>
    </div>
  );
}

function DirectoryBranch({
  workspaceId,
  dir,
  depth,
  active,
  refreshToken,
  filesClient,
  expanded,
  onToggleDir,
  onSelectFile,
  registerButton,
}: {
  workspaceId: string;
  dir: string;
  depth: number;
  active: boolean;
  refreshToken: string;
  filesClient: WorkspaceFilesClient;
  expanded: ReadonlySet<string>;
  onToggleDir: (path: string) => void;
  onSelectFile: (path: string) => void;
  registerButton: (path: string, node: HTMLButtonElement | null) => void;
}) {
  const loadDir = useCallback(
    (signal: AbortSignal) => filesClient.browseDirectory(workspaceId, dir, signal),
    [filesClient, workspaceId, dir],
  );
  const { data, error, loading } = useAsyncResource(
    active ? `${workspaceId}:dir:${dir}:${refreshToken}` : null,
    active ? `${workspaceId}:dir:${dir}` : null,
    loadDir,
    'Could not list workspace files.',
  );

  const items = data?.items ?? [];

  if (loading && items.length === 0) {
    return depth === 0 ? (
      <ViewerFallback />
    ) : (
      <div
        style={{ paddingLeft: `${26 + depth * 14}px` }}
        className="flex items-center gap-1.5 py-1 text-xs text-muted-foreground"
      >
        <Spinner className="size-3" />
        <span>Loading…</span>
      </div>
    );
  }

  if (error) {
    return (
      <p
        role="alert"
        style={depth > 0 ? { paddingLeft: `${26 + depth * 14}px` } : undefined}
        className="p-2 text-xs text-destructive"
      >
        {error}
      </p>
    );
  }

  if (items.length === 0) {
    return (
      <p
        style={depth > 0 ? { paddingLeft: `${26 + depth * 14}px` } : undefined}
        className="p-2 text-xs text-muted-foreground"
      >
        {depth === 0 ? 'No files found in this workspace.' : 'Empty folder.'}
      </p>
    );
  }

  return (
    <>
      {items.map((entry: WorkspaceFileEntry) => {
        const { name } = splitFilePath(entry.path);
        if (entry.kind === 'directory') {
          const isOpen = expanded.has(entry.path);
          return (
            <Collapsible
              key={entry.path}
              open={isOpen}
              onOpenChange={() => onToggleDir(entry.path)}
            >
              <CollapsibleTrigger
                render={<DisclosureButton style={{ paddingLeft: `${8 + depth * 14}px` }} />}
              >
                <ChevronDown
                  className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${isOpen ? '' : '-rotate-90'}`}
                />
                <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate text-left text-xs">{name}</span>
              </CollapsibleTrigger>
              <CollapsibleContent className="flex flex-col">
                {isOpen && (
                  <DirectoryBranch
                    workspaceId={workspaceId}
                    dir={entry.path}
                    depth={depth + 1}
                    active={active}
                    refreshToken={refreshToken}
                    filesClient={filesClient}
                    expanded={expanded}
                    onToggleDir={onToggleDir}
                    onSelectFile={onSelectFile}
                    registerButton={registerButton}
                  />
                )}
              </CollapsibleContent>
            </Collapsible>
          );
        }
        return (
          <Button
            key={entry.path}
            ref={(button) => registerButton(entry.path, button)}
            variant="ghost"
            size="sm"
            style={{ paddingLeft: `${26 + depth * 14}px` }}
            className="h-7 touch-target justify-start gap-1.5 px-2 text-xs font-normal"
            onClick={() => onSelectFile(entry.path)}
          >
            <FileText className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 truncate">{name}</span>
          </Button>
        );
      })}
      {data?.truncated && (
        <p
          style={depth > 0 ? { paddingLeft: `${26 + depth * 14}px` } : undefined}
          className="px-2 pt-2 text-[0.6875rem] text-muted-foreground"
        >
          Showing partial folder contents. Refine with search.
        </p>
      )}
    </>
  );
}

function FileActionToolbar({
  path,
  backLabel,
  onBack,
  selectedLines,
  onClearSelection,
  canInsert,
  onInsertReference,
  diffStyle,
  onDiffStyleChange,
}: {
  path: string;
  backLabel: string;
  onBack: () => void;
  selectedLines: SelectedLineRange | null;
  onClearSelection: () => void;
  canInsert: boolean;
  onInsertReference: (reference: string) => void;
  diffStyle?: DiffStyle;
  onDiffStyleChange?: (style: DiffStyle) => void;
}) {
  const reference = formatLineReference(path, selectedLines);

  async function copyPath() {
    const text = selectedLines ? reference.slice(1) : path;
    try {
      await navigator.clipboard.writeText(text);
      toast.add({ title: `Copied ${text}` });
    } catch {
      toast.add({ type: 'error', title: 'Could not copy path.' });
    }
  }

  return (
    <div className="flex shrink-0 flex-col gap-1.5 border-b bg-muted/20 px-2 py-1.5">
      <div className="flex min-w-0 items-center gap-1">
        <ShellButton label={backLabel} onClick={onBack}>
          <ArrowLeft />
        </ShellButton>
        <span className="min-w-0 flex-1 truncate font-mono text-xs" title={path}>
          {path}
        </span>
        {diffStyle && onDiffStyleChange && (
          <div className="flex shrink-0 items-center gap-0.5" role="group" aria-label="Diff layout">
            <Button
              type="button"
              size="icon-sm"
              variant={diffStyle === 'unified' ? 'secondary' : 'ghost'}
              aria-label="Unified diff"
              aria-pressed={diffStyle === 'unified'}
              onClick={() => onDiffStyleChange('unified')}
            >
              <Rows2 className="size-3.5" />
            </Button>
            <Button
              type="button"
              size="icon-sm"
              variant={diffStyle === 'split' ? 'secondary' : 'ghost'}
              aria-label="Split diff"
              aria-pressed={diffStyle === 'split'}
              onClick={() => onDiffStyleChange('split')}
            >
              <Columns2 className="size-3.5" />
            </Button>
          </div>
        )}
        <ShellButton label="Copy path" onClick={() => void copyPath()}>
          <Copy />
        </ShellButton>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 pl-1">
        <Button
          type="button"
          size="xs"
          variant={selectedLines ? 'default' : 'outline'}
          disabled={!canInsert}
          className="max-w-full font-mono text-xs"
          onClick={() => onInsertReference(reference)}
        >
          <AtSign className="size-3 shrink-0" />
          <span className="truncate">{selectedLines ? `Add ${reference}` : 'Add @file'}</span>
        </Button>
        {selectedLines && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label="Clear line selection"
            onClick={onClearSelection}
          >
            <X className="size-3" />
            Clear
          </Button>
        )}
      </div>
    </div>
  );
}

function ChangesTabView({
  workspaceId,
  filesClient,
  refreshToken,
  changes,
  changesLoading,
  changesError,
  canInsert,
  onInsertReference,
  onBrowseFiles,
}: {
  workspaceId: string;
  filesClient: WorkspaceFilesClient;
  refreshToken: string;
  changes: WorkspaceChanges | null;
  changesLoading: boolean;
  changesError: string | null;
  canInsert: boolean;
  onInsertReference: (reference: string) => void;
  onBrowseFiles: () => void;
}) {
  const diffStyle = diffStylePreference.useValue();
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [selection, setSelection] = useState<SelectedLineRange | null>(null);
  const buttonsRef = useRef(new Map<string, HTMLButtonElement>());
  const returnFocusRef = useRef<string | null>(null);

  const loadDiff = useCallback(
    (signal: AbortSignal) => filesClient.readDiff(workspaceId, selectedPath ?? '', signal),
    [filesClient, workspaceId, selectedPath],
  );
  const {
    data: fileDiff,
    error: diffError,
    loading: diffLoading,
  } = useAsyncResource(
    selectedPath ? `${workspaceId}:${selectedPath}:${refreshToken}` : null,
    selectedPath ? `${workspaceId}:${selectedPath}` : null,
    loadDiff,
    'Could not load file diff.',
  );

  useEffect(() => {
    if (!selectedPath && returnFocusRef.current) {
      buttonsRef.current.get(returnFocusRef.current)?.focus({ preventScroll: true });
      returnFocusRef.current = null;
    }
  }, [selectedPath]);

  const registerButton = useCallback((path: string, node: HTMLButtonElement | null) => {
    if (node) {
      buttonsRef.current.set(path, node);
    } else {
      buttonsRef.current.delete(path);
    }
  }, []);

  if (selectedPath) {
    return (
      <>
        <FileActionToolbar
          path={selectedPath}
          backLabel="Back to changes"
          onBack={() => {
            returnFocusRef.current = selectedPath;
            setSelectedPath(null);
            setSelection(null);
          }}
          selectedLines={selection}
          onClearSelection={() => setSelection(null)}
          canInsert={canInsert}
          onInsertReference={(ref) => {
            onInsertReference(ref);
            setSelection(null);
          }}
          diffStyle={diffStyle}
          onDiffStyleChange={(style) => diffStylePreference.set(style)}
        />
        <div className="min-h-0 flex-1 overflow-auto overscroll-contain">
          {diffLoading && !fileDiff ? (
            <ViewerFallback />
          ) : diffError ? (
            <p role="alert" className="p-4 text-xs text-destructive">
              {diffError}
            </p>
          ) : fileDiff?.binary ? (
            <p className="p-4 text-xs text-muted-foreground">
              Binary file changed ({formatByteSize(fileDiff.byteLength)}). Text diff preview is
              unavailable.
            </p>
          ) : fileDiff?.truncated ? (
            <p className="p-4 text-xs text-muted-foreground">
              Diff exceeds the 512 KB preview limit ({formatByteSize(fileDiff.byteLength)}).
            </p>
          ) : fileDiff?.patch ? (
            <Suspense fallback={<ViewerFallback />}>
              <LazyPierreDiffViewer
                patch={fileDiff.patch}
                diffStyle={diffStyle}
                selectedLines={selection}
                onLineSelected={setSelection}
              />
            </Suspense>
          ) : (
            <p className="p-4 text-xs text-muted-foreground">
              No textual diff available for this file.
            </p>
          )}
        </div>
      </>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
      {changes?.isGitRepo && changes.branch && (
        <div className="mb-1.5 flex items-center gap-1.5 px-2 text-xs text-muted-foreground">
          <GitBranch className="size-3.5 shrink-0" />
          <span className="truncate font-mono">{changes.branch}</span>
        </div>
      )}
      {changesLoading && !changes ? (
        <ViewerFallback />
      ) : changesError ? (
        <p role="alert" className="p-2 text-xs text-destructive">
          {changesError}
        </p>
      ) : changes && !changes.isGitRepo ? (
        <div className="flex flex-col items-start gap-2 p-2 text-xs text-muted-foreground">
          <p>This workspace is not a Git repository.</p>
          <Button type="button" size="xs" variant="outline" onClick={onBrowseFiles}>
            Browse files
          </Button>
        </div>
      ) : changes && changes.files.length === 0 ? (
        <p className="p-2 text-xs text-muted-foreground">
          Working tree is clean. Changes against HEAD will appear here.
        </p>
      ) : (
        <nav aria-label="Changed files" className="flex flex-col gap-0.5">
          {changes?.files.map((entry: WorkspaceChangeEntry) => {
            const meta = statusBadgeMeta(entry.status);
            const { name, directory } = splitFilePath(entry.path);
            return (
              <Button
                key={entry.path}
                ref={(node) => registerButton(entry.path, node)}
                variant="ghost"
                size="sm"
                className="h-auto touch-target min-h-8 w-full justify-start gap-2 px-2 py-1.5 text-left font-normal"
                onClick={() => {
                  setSelection(null);
                  setSelectedPath(entry.path);
                }}
              >
                <span
                  aria-label={meta.label}
                  title={meta.label}
                  className={`w-3.5 shrink-0 text-center font-mono text-xs font-semibold ${meta.className}`}
                >
                  {meta.letter}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-medium">{name}</span>
                  {directory && (
                    <span className="block truncate text-[0.6875rem] text-muted-foreground">
                      {directory}
                    </span>
                  )}
                </span>
                <span className="flex shrink-0 items-center gap-1 font-mono text-[0.6875rem]">
                  {entry.binary ? (
                    <span className="text-muted-foreground">BIN</span>
                  ) : (
                    <>
                      {entry.additions !== null && entry.additions > 0 && (
                        <span className="text-emerald-700 dark:text-emerald-400">
                          +{entry.additions}
                        </span>
                      )}
                      {entry.deletions !== null && entry.deletions > 0 && (
                        <span className="text-destructive">-{entry.deletions}</span>
                      )}
                    </>
                  )}
                </span>
              </Button>
            );
          })}
          {changes?.truncated && (
            <p className="px-2 pt-2 text-[0.6875rem] text-muted-foreground">
              Showing the first {changes.files.length} changed files.
            </p>
          )}
        </nav>
      )}
    </div>
  );
}

function isFocusUnclaimed(element: Element | null): boolean {
  return (
    !element ||
    element === document.body ||
    element === document.documentElement ||
    element.getAttribute('role') === 'dialog'
  );
}

function FilesTabView({
  workspaceId,
  workspaceName,
  active,
  filesClient,
  refreshToken,
  canInsert,
  onInsertReference,
}: {
  workspaceId: string;
  workspaceName: string;
  active: boolean;
  filesClient: WorkspaceFilesClient;
  refreshToken: string;
  canInsert: boolean;
  onInsertReference: (reference: string) => void;
}) {
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [expandedDirs, setExpandedDirs] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [selection, setSelection] = useState<SelectedLineRange | null>(null);
  const buttonsRef = useRef(new Map<string, HTMLButtonElement>());
  const returnFocusRef = useRef<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(searchQuery.trim()), 150);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  const loadSearch = useCallback(
    (signal: AbortSignal) =>
      filesClient.listFiles(workspaceId, debouncedQuery, MAX_SEARCH_FILES, signal),
    [filesClient, workspaceId, debouncedQuery],
  );
  const {
    data: listing,
    error: listError,
    loading,
  } = useAsyncResource(
    active && debouncedQuery ? `${workspaceId}:search:${debouncedQuery}:${refreshToken}` : null,
    active && debouncedQuery ? `${workspaceId}:search:${debouncedQuery}` : null,
    loadSearch,
    'Could not list workspace files.',
  );

  const loadFile = useCallback(
    (signal: AbortSignal) => filesClient.readFile(workspaceId, selectedPath ?? '', signal),
    [filesClient, workspaceId, selectedPath],
  );
  const {
    data: fileContent,
    error: fileError,
    loading: fileLoading,
  } = useAsyncResource(
    selectedPath ? `${workspaceId}:${selectedPath}:${refreshToken}` : null,
    selectedPath ? `${workspaceId}:${selectedPath}` : null,
    loadFile,
    'Could not read file.',
  );

  const fileEntries = useMemo(() => listing?.items ?? [], [listing]);
  const truncated = listing?.truncated ?? false;

  const handleToggleDir = useCallback((dirPath: string) => {
    setExpandedDirs((current) => {
      const next = new Set(current);
      if (next.has(dirPath)) {
        next.delete(dirPath);
      } else {
        next.add(dirPath);
      }
      return next;
    });
  }, []);

  useEffect(() => {
    if (selectedPath) {
      return;
    }

    const onFocusIn = (event: FocusEvent) => {
      if (
        returnFocusRef.current &&
        event.target instanceof Element &&
        !isFocusUnclaimed(event.target)
      ) {
        returnFocusRef.current = null;
      }
    };

    window.addEventListener('focusin', onFocusIn, true);
    return () => window.removeEventListener('focusin', onFocusIn, true);
  }, [selectedPath]);

  const registerButton = useCallback((path: string, node: HTMLButtonElement | null) => {
    if (node) {
      buttonsRef.current.set(path, node);
      if (returnFocusRef.current === path) {
        returnFocusRef.current = null;
        if (isFocusUnclaimed(document.activeElement)) {
          node.focus({ preventScroll: true });
        }
      }
    } else {
      buttonsRef.current.delete(path);
    }
  }, []);

  if (selectedPath) {
    return (
      <>
        <FileActionToolbar
          path={selectedPath}
          backLabel="Back to files"
          onBack={() => {
            returnFocusRef.current = selectedPath;
            setSelectedPath(null);
            setSelection(null);
          }}
          selectedLines={selection}
          onClearSelection={() => setSelection(null)}
          canInsert={canInsert}
          onInsertReference={(ref) => {
            onInsertReference(ref);
            setSelection(null);
          }}
        />
        <div className="min-h-0 flex-1 overflow-auto overscroll-contain">
          {fileLoading && !fileContent ? (
            <ViewerFallback />
          ) : fileError ? (
            <p role="alert" className="p-4 text-xs text-destructive">
              {fileError}
            </p>
          ) : fileContent?.binary ? (
            <p className="p-4 text-xs text-muted-foreground">
              Binary file ({formatByteSize(fileContent.byteLength)}). Text preview is unavailable.
            </p>
          ) : fileContent?.truncated ? (
            <p className="p-4 text-xs text-muted-foreground">
              File exceeds the 512 KB preview limit ({formatByteSize(fileContent.byteLength)}).
            </p>
          ) : fileContent?.content !== null && fileContent?.content !== undefined ? (
            <Suspense fallback={<ViewerFallback />}>
              <LazyPierreFileViewer
                path={fileContent.path}
                content={fileContent.content}
                selectedLines={selection}
                onLineSelected={setSelection}
              />
            </Suspense>
          ) : null}
        </div>
      </>
    );
  }

  return (
    <>
      <div className="shrink-0 border-b p-2">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={searchQuery}
            onChange={(event) => {
              returnFocusRef.current = null;
              setSearchQuery(event.target.value);
            }}
            placeholder={`Search ${workspaceName}…`}
            aria-label="Search workspace files"
            className="h-8 pl-8 text-xs"
          />
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
        {debouncedQuery ? (
          loading && fileEntries.length === 0 ? (
            <ViewerFallback />
          ) : listError ? (
            <p role="alert" className="p-2 text-xs text-destructive">
              {listError}
            </p>
          ) : fileEntries.length === 0 ? (
            <p className="p-2 text-xs text-muted-foreground">No matching files.</p>
          ) : (
            <>
              <nav aria-label="Matching files" className="flex flex-col gap-0.5">
                {fileEntries
                  .filter((entry) => entry.kind === 'file')
                  .map((entry) => {
                    const { name, directory } = splitFilePath(entry.path);
                    return (
                      <Button
                        key={entry.path}
                        ref={(node) => registerButton(entry.path, node)}
                        variant="ghost"
                        size="sm"
                        className="h-auto touch-target min-h-8 w-full justify-start gap-2 px-2 py-1 text-left font-normal"
                        onClick={() => {
                          setSelection(null);
                          setSelectedPath(entry.path);
                        }}
                      >
                        <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-xs font-medium">{name}</span>
                          {directory && (
                            <span className="block truncate text-[0.6875rem] text-muted-foreground">
                              {directory}
                            </span>
                          )}
                        </span>
                      </Button>
                    );
                  })}
              </nav>
              {truncated && (
                <p className="px-2 pt-2 text-[0.6875rem] text-muted-foreground">
                  Showing top search matches. Refine your query for more files.
                </p>
              )}
            </>
          )
        ) : (
          <nav aria-label="Workspace files" className="flex flex-col">
            <DirectoryBranch
              workspaceId={workspaceId}
              dir=""
              depth={0}
              active={active}
              refreshToken={refreshToken}
              filesClient={filesClient}
              expanded={expandedDirs}
              onToggleDir={handleToggleDir}
              onSelectFile={(path) => {
                setSelection(null);
                setSelectedPath(path);
              }}
              registerButton={registerButton}
            />
          </nav>
        )}
      </div>
    </>
  );
}

function ConnectedFilesPanelView({
  conversations,
  workspaces,
  filesClient,
}: {
  conversations: ConversationClient;
  workspaces: WorkspaceClient;
  filesClient: WorkspaceFilesClient;
}) {
  const location = useLocation();
  const conversationSnapshot = useSyncExternalStore(
    conversations.subscribe,
    conversations.getSnapshot,
  );
  const workspaceList = useSyncExternalStore(workspaces.subscribe, workspaces.getSnapshot);

  const routeId = chatRouteSessionId(location.pathname);
  const activeSession = resolveActiveConversationSession(
    conversationSnapshot.sessions,
    routeId,
    conversations.initialSessionId,
  );
  const workspaceId = activeSession ? activeSession.workspaceId : (workspaceList.at(0)?.id ?? null);
  const activeWorkspace = workspaceList.find((item) => item.id === workspaceId);
  const canInsert = Boolean(
    activeSession &&
    !activeSession.archivedAt &&
    workspaceId &&
    activeSession.workspaceId === workspaceId,
  );

  const [tab, setTab] = useState<'changes' | 'files'>('changes');
  const [refreshSeq, setRefreshSeq] = useState(0);
  const refreshToken = `${refreshSeq}:${activeSession?.id ?? ''}:${activeSession?.completedSubmissionId ?? ''}`;

  const loadChanges = useCallback(
    (signal: AbortSignal) => filesClient.listChanges(workspaceId ?? '', signal),
    [filesClient, workspaceId],
  );
  const {
    data: changes,
    error: changesError,
    loading: changesLoading,
  } = useAsyncResource(
    workspaceId ? `${workspaceId}:${refreshToken}` : null,
    workspaceId,
    loadChanges,
    'Could not load workspace changes.',
  );

  const handleInsertReference = useCallback(
    (reference: string) => {
      if (!activeSession || activeSession.archivedAt) {
        return;
      }
      const latestSession = conversations
        .getSnapshot()
        .sessions.find((session) => session.id === activeSession.id);
      const currentDraft = latestSession?.draft ?? activeSession.draft;
      conversations.setDraft(activeSession.id, appendReferenceToDraft(currentDraft, reference));
      toast.add({ title: `Added ${reference} to composer` });
    },
    [activeSession, conversations],
  );

  if (!workspaceId || !activeWorkspace) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-4 text-center text-sm text-muted-foreground">
        Select or add a workspace to inspect files and Git changes.
      </div>
    );
  }

  const changeCount = changes?.files.length ?? 0;

  return (
    <Tabs
      value={tab}
      onValueChange={(value: unknown) => {
        if (value === 'changes' || value === 'files') {
          setTab(value);
        }
      }}
      className="flex min-h-0 flex-1 flex-col gap-0"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b px-3">
        <PaneTabsList aria-label="Workspace panel views" className="gap-4">
          <TabsTrigger value="changes" className="touch-target gap-1.5 text-xs">
            <span>Changes</span>
            {changeCount > 0 && (
              <Badge variant="secondary" className="h-4 px-1.5 text-[0.6875rem]">
                {changeCount}
              </Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="files" className="touch-target text-xs">
            Files
          </TabsTrigger>
        </PaneTabsList>
        <ShellButton label="Refresh workspace" onClick={() => setRefreshSeq((value) => value + 1)}>
          <RefreshCw className={changesLoading ? 'animate-spin' : ''} />
        </ShellButton>
      </div>

      <TabsContent value="changes" className="flex min-h-0 flex-1 flex-col">
        <ChangesTabView
          key={workspaceId}
          workspaceId={workspaceId}
          filesClient={filesClient}
          refreshToken={refreshToken}
          changes={changes}
          changesLoading={changesLoading}
          changesError={changesError}
          canInsert={canInsert}
          onInsertReference={handleInsertReference}
          onBrowseFiles={() => setTab('files')}
        />
      </TabsContent>

      <TabsContent value="files" className="flex min-h-0 flex-1 flex-col">
        <FilesTabView
          key={workspaceId}
          workspaceId={workspaceId}
          workspaceName={activeWorkspace.name}
          active={tab === 'files'}
          filesClient={filesClient}
          refreshToken={refreshToken}
          canInsert={canInsert}
          onInsertReference={handleInsertReference}
        />
      </TabsContent>
    </Tabs>
  );
}

export function createConnectedFilesPanel(deps: {
  conversations: ConversationClient;
  workspaces: WorkspaceClient;
  filesClient: WorkspaceFilesClient;
}) {
  return function ConnectedFilesPanel() {
    return <ConnectedFilesPanelView {...deps} />;
  };
}
