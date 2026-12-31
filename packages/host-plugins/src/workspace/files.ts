import { execFile } from 'node:child_process';
import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { WorkspaceFileEntry, WorkspaceFileListing } from '@workspace/protocol/host';
import fuzzysort from 'fuzzysort';
import ignore, { type Ignore } from 'ignore';
import { LRUCache } from 'lru-cache';
import { normalizeWorkspaceRelativePath, resolveContainedWorkspaceDir } from './file-content.js';

const execFileAsync = promisify(execFile);

const MAX_INDEX_ENTRIES = 10_000;
const MAX_BROWSE_ENTRIES = 1_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const GIT_TIMEOUT_MS = 2_500;
const WALK_TIMEOUT_MS = 1_500;
const CACHE_TTL_MS = 5_000;
const MAX_CACHED_WORKSPACES = 16;

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  LC_ALL: 'C',
  LANGUAGE: 'C',
};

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
      env: GIT_ENV,
    };
    const [{ stdout }, { stdout: deletedStdout }] = await Promise.all([
      execFileAsync(
        'git',
        [
          '--literal-pathspecs',
          '-C',
          root,
          '-c',
          'core.quotepath=false',
          'ls-files',
          '--cached',
          '--others',
          '--exclude-standard',
          '-z',
        ],
        gitOpts,
      ),
      execFileAsync(
        'git',
        [
          '--literal-pathspecs',
          '-C',
          root,
          '-c',
          'core.quotepath=false',
          'ls-files',
          '--deleted',
          '-z',
        ],
        gitOpts,
      ),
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

async function loadIgnoreLayersForDir(
  realRoot: string,
  relativeDir: string,
): Promise<readonly IgnoreLayer[]> {
  const layers: IgnoreLayer[] = [];
  const rootIgnore = await readGitignore(realRoot);
  if (rootIgnore) {
    layers.push({ prefix: '', matcher: rootIgnore });
  }
  if (!relativeDir) {
    return layers;
  }
  let currentRel = '';
  for (const segment of relativeDir.split('/')) {
    currentRel = currentRel ? `${currentRel}/${segment}` : segment;
    const matcher = await readGitignore(path.join(realRoot, currentRel));
    if (matcher) {
      layers.push({ prefix: currentRel, matcher });
    }
  }
  return layers;
}

async function resolveBrowseChildKind(
  realRoot: string,
  parentAbsDir: string,
  child: {
    name: string;
    isDirectory: () => boolean;
    isFile: () => boolean;
    isSymbolicLink: () => boolean;
  },
): Promise<'directory' | 'file' | null> {
  if (child.isDirectory()) {
    return 'directory';
  }
  if (child.isFile()) {
    return 'file';
  }
  if (!child.isSymbolicLink()) {
    return null;
  }
  try {
    const realTarget = await realpath(path.join(parentAbsDir, child.name));
    const resolvedRelative = path.relative(realRoot, realTarget);
    if (
      resolvedRelative.startsWith('..') ||
      path.isAbsolute(resolvedRelative) ||
      (resolvedRelative && !normalizeWorkspaceRelativePath(resolvedRelative))
    ) {
      return null;
    }
    const targetInfo = await stat(realTarget);
    if (targetInfo.isDirectory()) {
      return 'directory';
    }
    if (targetInfo.isFile()) {
      return 'file';
    }
    return null;
  } catch {
    return null;
  }
}

async function resolveGitBrowseChildKind(
  realRoot: string,
  absoluteDir: string,
  name: string,
): Promise<'directory' | 'file' | null> {
  try {
    const childPath = path.join(absoluteDir, name);
    const info = await lstat(childPath);
    if (info.isDirectory()) {
      return 'directory';
    }
    if (info.isFile()) {
      return 'file';
    }
    if (!info.isSymbolicLink()) {
      return null;
    }
    const realTarget = await realpath(childPath);
    const resolvedRelative = path.relative(realRoot, realTarget);
    if (
      resolvedRelative.startsWith('..') ||
      path.isAbsolute(resolvedRelative) ||
      (resolvedRelative && !normalizeWorkspaceRelativePath(resolvedRelative))
    ) {
      return null;
    }
    const targetInfo = await stat(realTarget);
    if (targetInfo.isDirectory()) {
      return 'directory';
    }
    if (targetInfo.isFile()) {
      return 'file';
    }
    return null;
  } catch {
    return null;
  }
}

async function browseWithGit(
  realRoot: string,
  absoluteDir: string,
  relativeDir: string,
): Promise<WorkspaceFileListing | null> {
  try {
    const gitOpts = {
      encoding: 'utf8' as const,
      maxBuffer: GIT_MAX_BUFFER,
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      env: GIT_ENV,
    };
    const [{ stdout }, { stdout: deletedStdout }] = await Promise.all([
      execFileAsync(
        'git',
        [
          '--literal-pathspecs',
          '-C',
          absoluteDir,
          '-c',
          'core.quotepath=false',
          'ls-files',
          '--cached',
          '--others',
          '--exclude-standard',
          '-z',
        ],
        gitOpts,
      ),
      execFileAsync(
        'git',
        [
          '--literal-pathspecs',
          '-C',
          absoluteDir,
          '-c',
          'core.quotepath=false',
          'ls-files',
          '--deleted',
          '-z',
        ],
        gitOpts,
      ),
    ]);

    const deleted = new Set(
      deletedStdout
        .split('\0')
        .filter(Boolean)
        .map((entry) => normalizeRelativePath(entry))
        .filter((entry): entry is string => entry !== null),
    );
    const visibleNames = new Set<string>();
    for (const rawPath of stdout.split('\0')) {
      if (!rawPath) {
        continue;
      }
      const normalized = normalizeRelativePath(rawPath);
      if (!normalized || deleted.has(normalized)) {
        continue;
      }
      const slash = normalized.indexOf('/');
      const name = slash > 0 ? normalized.slice(0, slash) : normalized;
      if (name.toLowerCase() === '.git') {
        continue;
      }
      visibleNames.add(name);
    }

    const items: WorkspaceFileEntry[] = [];
    for (const name of visibleNames) {
      const kind = await resolveGitBrowseChildKind(realRoot, absoluteDir, name);
      if (!kind) {
        continue;
      }
      const relPath = relativeDir ? `${relativeDir}/${name}` : name;
      items.push({ path: relPath, kind });
    }

    items.sort(
      (left, right) =>
        (left.kind === right.kind ? 0 : left.kind === 'directory' ? -1 : 1) ||
        left.path.localeCompare(right.path),
    );

    const truncated = items.length > MAX_BROWSE_ENTRIES;
    return {
      items: truncated ? items.slice(0, MAX_BROWSE_ENTRIES) : items,
      truncated,
    };
  } catch {
    return null;
  }
}

export async function browseWorkspaceDirectory(
  root: string,
  rawDir = '',
): Promise<WorkspaceFileListing> {
  const { realRoot, absoluteDir, relativeDir } = await resolveContainedWorkspaceDir(root, rawDir);
  const gitListing = await browseWithGit(realRoot, absoluteDir, relativeDir);
  if (gitListing) {
    return gitListing;
  }

  const layers = await loadIgnoreLayersForDir(realRoot, relativeDir);
  const children = await readdir(absoluteDir, { withFileTypes: true });
  const items: WorkspaceFileEntry[] = [];

  for (const child of children) {
    if (child.name.toLowerCase() === '.git') {
      continue;
    }
    const kind = await resolveBrowseChildKind(realRoot, absoluteDir, child);
    if (!kind) {
      continue;
    }
    const isDir = kind === 'directory';
    if (isDir && FALLBACK_IGNORED_DIRS.has(child.name)) {
      continue;
    }
    const relPath = relativeDir ? `${relativeDir}/${child.name}` : child.name;
    if (isIgnored(relPath, isDir, layers)) {
      continue;
    }
    items.push({ path: relPath, kind });
  }

  items.sort(
    (left, right) =>
      (left.kind === right.kind ? 0 : left.kind === 'directory' ? -1 : 1) ||
      left.path.localeCompare(right.path),
  );

  const truncated = items.length > MAX_BROWSE_ENTRIES;
  return {
    items: truncated ? items.slice(0, MAX_BROWSE_ENTRIES) : items,
    truncated,
  };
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
    browse(root: string, dir = ''): Promise<WorkspaceFileListing> {
      return browseWorkspaceDirectory(root, dir);
    },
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
          truncated: index.truncated || index.defaultOrder.length > clampedLimit,
        };
      }

      const results = fuzzysort.go(normalizedQuery, index.entries, {
        key: 'prepared',
        limit: clampedLimit,
      });

      return {
        items: results.map(({ obj }) => ({ path: obj.path, kind: obj.kind })),
        truncated: index.truncated || results.total > clampedLimit,
      };
    },
    clear() {
      cache.clear();
    },
  };
}
