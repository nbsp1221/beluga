import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { WorkspaceFileEntry, WorkspaceFileListing } from '@workspace/protocol/host';
import fuzzysort from 'fuzzysort';
import ignore, { type Ignore } from 'ignore';
import { LRUCache } from 'lru-cache';

const execFileAsync = promisify(execFile);

const MAX_INDEX_ENTRIES = 10_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const GIT_TIMEOUT_MS = 2_500;
const WALK_TIMEOUT_MS = 1_500;
const CACHE_TTL_MS = 5_000;
const MAX_CACHED_WORKSPACES = 16;

const FALLBACK_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'dist',
  'build',
  'target',
  'coverage',
]);

interface IndexedEntry extends WorkspaceFileEntry {
  depth: number;
  prepared: ReturnType<typeof fuzzysort.prepare>;
}

interface WorkspaceFileIndex {
  entries: readonly IndexedEntry[];
  defaultOrder: readonly WorkspaceFileEntry[];
  truncated: boolean;
}

function normalizeRelativePath(value: string): string | null {
  const normalized = value.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  if (!normalized || normalized.includes('\0')) {
    return null;
  }
  const segments = normalized.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    return null;
  }
  return normalized;
}

function buildIndex(
  rawEntries: readonly WorkspaceFileEntry[],
  truncated: boolean,
): WorkspaceFileIndex {
  const deduped = new Map<string, WorkspaceFileEntry>();
  for (const entry of rawEntries) {
    const normalized = normalizeRelativePath(entry.path);
    if (!normalized) {
      continue;
    }
    if (!deduped.has(normalized) || entry.kind === 'directory') {
      deduped.set(normalized, { path: normalized, kind: entry.kind });
    }
  }

  const entries: IndexedEntry[] = [...deduped.values()].map((entry) => ({
    ...entry,
    depth: entry.path.split('/').length,
    prepared: fuzzysort.prepare(entry.path),
  }));

  const defaultOrder = [...entries]
    .sort(
      (left, right) =>
        left.depth - right.depth ||
        (left.kind === right.kind ? 0 : left.kind === 'directory' ? -1 : 1) ||
        left.path.localeCompare(right.path),
    )
    .map(({ path: entryPath, kind }) => ({ path: entryPath, kind }));

  return { entries, defaultOrder, truncated };
}

async function indexWithGit(root: string): Promise<WorkspaceFileIndex | null> {
  try {
    const gitOpts = {
      encoding: 'utf8' as const,
      maxBuffer: GIT_MAX_BUFFER,
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
    };
    const [{ stdout }, { stdout: deletedStdout }] = await Promise.all([
      execFileAsync(
        'git',
        ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
        gitOpts,
      ),
      execFileAsync('git', ['-C', root, 'ls-files', '--deleted', '-z'], gitOpts),
    ]);

    const deleted = new Set(
      deletedStdout
        .split('\0')
        .filter(Boolean)
        .map((entry) => normalizeRelativePath(entry))
        .filter((entry): entry is string => entry !== null),
    );
    const rawPaths = stdout.split('\0').filter(Boolean);
    let truncated = false;
    const files: WorkspaceFileEntry[] = [];
    const directories = new Set<string>();

    for (const rawPath of rawPaths) {
      const normalized = normalizeRelativePath(rawPath);
      if (!normalized || deleted.has(normalized)) {
        continue;
      }
      if (files.length + directories.size >= MAX_INDEX_ENTRIES) {
        truncated = true;
        break;
      }
      files.push({ path: normalized, kind: 'file' });
      let slash = normalized.lastIndexOf('/');
      while (slash > 0) {
        const dir = normalized.slice(0, slash);
        if (directories.has(dir)) {
          break;
        }
        directories.add(dir);
        slash = dir.lastIndexOf('/');
      }
    }

    const dirEntries: WorkspaceFileEntry[] = [...directories].map((dir) => ({
      path: dir,
      kind: 'directory',
    }));
    return buildIndex([...dirEntries, ...files], truncated);
  } catch {
    return null;
  }
}

interface IgnoreLayer {
  prefix: string;
  matcher: Ignore;
}

async function readGitignore(dir: string): Promise<Ignore | null> {
  try {
    const content = await readFile(path.join(dir, '.gitignore'), 'utf8');
    return ignore().add(content);
  } catch {
    return null;
  }
}

function isIgnored(relativePath: string, isDir: boolean, layers: readonly IgnoreLayer[]): boolean {
  const candidate = isDir ? `${relativePath}/` : relativePath;
  for (const layer of layers) {
    if (!layer.prefix) {
      if (layer.matcher.ignores(candidate)) {
        return true;
      }
      continue;
    }
    if (relativePath.startsWith(`${layer.prefix}/`)) {
      const subPath = candidate.slice(layer.prefix.length + 1);
      if (subPath && layer.matcher.ignores(subPath)) {
        return true;
      }
    }
  }
  return false;
}

async function indexByWalking(root: string): Promise<WorkspaceFileIndex> {
  const deadline = Date.now() + WALK_TIMEOUT_MS;
  const entries: WorkspaceFileEntry[] = [];
  let truncated = false;

  const rootIgnore = await readGitignore(root);
  const initialLayers: IgnoreLayer[] = rootIgnore ? [{ prefix: '', matcher: rootIgnore }] : [];
  const queue: Array<{ absDir: string; relDir: string; layers: readonly IgnoreLayer[] }> = [
    { absDir: root, relDir: '', layers: initialLayers },
  ];

  while (queue.length > 0) {
    if (Date.now() > deadline || entries.length >= MAX_INDEX_ENTRIES) {
      truncated = true;
      break;
    }
    const current = queue.shift();
    if (!current) {
      break;
    }
    let children;
    try {
      children = await readdir(current.absDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const child of children) {
      if (entries.length >= MAX_INDEX_ENTRIES) {
        truncated = true;
        break;
      }
      if (child.isSymbolicLink()) {
        continue;
      }
      const isDir = child.isDirectory();
      const isFile = child.isFile();
      if (!isDir && !isFile) {
        continue;
      }
      if (isDir && FALLBACK_IGNORED_DIRS.has(child.name)) {
        continue;
      }
      const relPath = current.relDir ? `${current.relDir}/${child.name}` : child.name;
      if (isIgnored(relPath, isDir, current.layers)) {
        continue;
      }
      entries.push({ path: relPath, kind: isDir ? 'directory' : 'file' });
      if (isDir) {
        const absDir = path.join(current.absDir, child.name);
        const childIgnore = await readGitignore(absDir);
        const layers = childIgnore
          ? [...current.layers, { prefix: relPath, matcher: childIgnore }]
          : current.layers;
        queue.push({ absDir, relDir: relPath, layers });
      }
    }
  }

  return buildIndex(entries, truncated);
}

export function createWorkspaceFileSearch() {
  const cache = new LRUCache<string, WorkspaceFileIndex>({
    max: MAX_CACHED_WORKSPACES,
    ttl: CACHE_TTL_MS,
  });

  async function loadIndex(root: string): Promise<WorkspaceFileIndex> {
    const cached = cache.get(root);
    if (cached) {
      return cached;
    }
    const index = (await indexWithGit(root)) ?? (await indexByWalking(root));
    cache.set(root, index);
    return index;
  }

  return {
    async search(root: string, query: string, limit = 30): Promise<WorkspaceFileListing> {
      const clampedLimit = Math.max(1, Math.min(50, Math.floor(limit) || 30));
      const index = await loadIndex(root);
      const normalizedQuery = query
        .trim()
        .replaceAll('\\', '/')
        .replace(/^\.\/+|^\/+/, '');

      if (!normalizedQuery) {
        return {
          items: index.defaultOrder.slice(0, clampedLimit),
          truncated: index.truncated,
        };
      }

      const results = fuzzysort.go(normalizedQuery, index.entries, {
        key: 'prepared',
        limit: clampedLimit,
      });

      return {
        items: results.map(({ obj }) => ({ path: obj.path, kind: obj.kind })),
        truncated: index.truncated,
      };
    },
    clear() {
      cache.clear();
    },
  };
}
