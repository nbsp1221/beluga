import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  WorkspaceChangeEntry,
  WorkspaceChangeStatus,
  WorkspaceChanges,
  WorkspaceFileDiff,
} from '@workspace/protocol/host';
import {
  WORKSPACE_FILE_MAX_BYTES,
  WorkspaceFileError,
  normalizeWorkspaceRelativePath,
  readWorkspaceFileContent,
  resolveContainedWorkspacePath,
} from './file-content.js';

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 5_000;
const GIT_STATUS_MAX_BUFFER = 8 * 1024 * 1024;
const GIT_DIFF_MAX_BUFFER = 2 * 1024 * 1024;
const MAX_CHANGED_FILES = 500;
const MAX_UNTRACKED_LINE_COUNTS = 100;
const EMPTY_TREE_SHA1 = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  LC_ALL: 'C',
  LANGUAGE: 'C',
};

async function runGit(
  root: string,
  args: readonly string[],
  maxBuffer = GIT_STATUS_MAX_BUFFER,
  signal?: AbortSignal,
): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    [
      '--literal-pathspecs',
      '-C',
      root,
      '-c',
      'core.quotepath=false',
      '-c',
      'diff.renames=true',
      '-c',
      'status.renames=true',
      ...args,
    ],
    {
      encoding: 'utf8',
      maxBuffer,
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      env: GIT_ENV,
      signal,
    },
  );
  return stdout;
}

function isGitUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const code = 'code' in error ? error.code : undefined;
  if (code === 'ENOENT') {
    return true;
  }
  const stderr = 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
  const message = error instanceof Error ? error.message : '';
  return /not a git repository/i.test(`${stderr}\n${message}`);
}

async function resolveGitPrefix(root: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const raw = await runGit(root, ['rev-parse', '--show-prefix'], GIT_STATUS_MAX_BUFFER, signal);
    return raw.replace(/\r?\n$/, '').replaceAll('\\', '/');
  } catch (error) {
    if (isGitUnavailableError(error)) {
      return null;
    }
    throw new WorkspaceFileError(500, 'Could not inspect Git repository.', error);
  }
}

function stripRepoPrefix(repoRelativePath: string, prefix: string): string | null {
  const normalizedRaw = repoRelativePath.replaceAll('\\', '/');
  if (!prefix) {
    return normalizeWorkspaceRelativePath(normalizedRaw);
  }
  if (!normalizedRaw.startsWith(prefix)) {
    return null;
  }
  return normalizeWorkspaceRelativePath(normalizedRaw.slice(prefix.length));
}

function sliceAfterSpaces(record: string, spaceCount: number): string | null {
  let cursor = 0;
  for (let count = 0; count < spaceCount; count += 1) {
    const next = record.indexOf(' ', cursor);
    if (next < 0) {
      return null;
    }
    cursor = next + 1;
  }
  return record.slice(cursor);
}

interface ParsedStatusEntry {
  path: string;
  previousPath?: string;
  status: WorkspaceChangeStatus;
  staged: boolean;
  replacedAfterDelete?: boolean;
}

interface ParsedStatus {
  branch?: string;
  hasHead: boolean;
  entries: ParsedStatusEntry[];
  truncated: boolean;
}

function pushOrMergeEntry(
  entries: ParsedStatusEntry[],
  byPath: Map<string, ParsedStatusEntry>,
  incoming: ParsedStatusEntry,
  maxEntries: number,
): boolean {
  const existing = byPath.get(incoming.path);
  if (existing) {
    const isDeleteAndUntracked =
      (existing.status === 'deleted' && incoming.status === 'untracked') ||
      (existing.status === 'untracked' && incoming.status === 'deleted');
    if (isDeleteAndUntracked) {
      existing.status = 'modified';
      existing.staged = true;
      existing.replacedAfterDelete = true;
    }
    return false;
  }
  if (entries.length >= maxEntries) {
    return true;
  }
  byPath.set(incoming.path, incoming);
  entries.push(incoming);
  return false;
}

function parsePorcelainV2(
  stdout: string,
  prefix: string,
  maxEntries = MAX_CHANGED_FILES,
): ParsedStatus {
  const tokens = stdout.split('\0');
  let branch: string | undefined;
  let branchOid: string | undefined;
  let hasHead = true;
  const entries: ParsedStatusEntry[] = [];
  const byPath = new Map<string, ParsedStatusEntry>();
  let truncated = false;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) {
      continue;
    }

    if (token.startsWith('# ')) {
      if (token.startsWith('# branch.head ')) {
        const value = token.slice('# branch.head '.length).trim();
        if (value && value !== '(detached)') {
          branch = value;
        }
      } else if (token.startsWith('# branch.oid ')) {
        const value = token.slice('# branch.oid '.length).trim();
        if (value === '(initial)') {
          hasHead = false;
        } else if (value) {
          branchOid = value.slice(0, 7);
        }
      }
      continue;
    }

    let nextEntry: ParsedStatusEntry | null = null;
    if (token.startsWith('? ')) {
      const normalized = stripRepoPrefix(token.slice(2), prefix);
      if (normalized) {
        nextEntry = { path: normalized, status: 'untracked', staged: false };
      }
    } else if (token.startsWith('1 ')) {
      const xy = token.slice(2, 4);
      const x = xy.charAt(0) || '.';
      const y = xy.charAt(1) || '.';
      const rawPath = sliceAfterSpaces(token, 8);
      const normalized = rawPath ? stripRepoPrefix(rawPath, prefix) : null;
      if (normalized) {
        let status: WorkspaceChangeStatus = 'modified';
        if (x === 'A' && y === 'D') {
          status = 'deleted';
        } else if (x === 'A') {
          status = 'added';
        } else if (x === 'D' || y === 'D') {
          status = 'deleted';
        }
        nextEntry = { path: normalized, status, staged: x !== '.' };
      }
    } else if (token.startsWith('2 ')) {
      const xy = token.slice(2, 4);
      const x = xy.charAt(0) || '.';
      const rawPath = sliceAfterSpaces(token, 9);
      const rawPreviousPath = tokens[index + 1];
      index += 1;
      const normalized = rawPath ? stripRepoPrefix(rawPath, prefix) : null;
      const normalizedPrevious = rawPreviousPath ? stripRepoPrefix(rawPreviousPath, prefix) : null;
      if (normalized) {
        nextEntry = {
          path: normalized,
          previousPath: normalizedPrevious ?? undefined,
          status: 'renamed',
          staged: x !== '.',
        };
      }
    } else if (token.startsWith('u ')) {
      const rawPath = sliceAfterSpaces(token, 10);
      const normalized = rawPath ? stripRepoPrefix(rawPath, prefix) : null;
      if (normalized) {
        nextEntry = { path: normalized, status: 'modified', staged: false };
      }
    }

    if (nextEntry && pushOrMergeEntry(entries, byPath, nextEntry, maxEntries)) {
      truncated = true;
      continue;
    }
  }

  return {
    branch: branch ?? branchOid,
    hasHead,
    entries,
    truncated,
  };
}

interface NumstatEntry {
  additions: number | null;
  deletions: number | null;
  binary: boolean;
}

function parseNumstatZ(stdout: string): Map<string, NumstatEntry> {
  const result = new Map<string, NumstatEntry>();
  const tokens = stdout.split('\0');

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) {
      continue;
    }
    const firstTab = token.indexOf('\t');
    if (firstTab < 0) {
      continue;
    }
    const secondTab = token.indexOf('\t', firstTab + 1);
    if (secondTab < 0) {
      continue;
    }

    const rawAdd = token.slice(0, firstTab);
    const rawDel = token.slice(firstTab + 1, secondTab);
    const inlinePath = token.slice(secondTab + 1);

    let targetPath: string | null;
    if (inlinePath) {
      targetPath = normalizeWorkspaceRelativePath(inlinePath);
    } else {
      // Rename entry under -z: "<add>\t<del>\t\0<origPath>\0<newPath>\0"
      const renamedNewPath = tokens[index + 2];
      index += 2;
      targetPath = renamedNewPath ? normalizeWorkspaceRelativePath(renamedNewPath) : null;
    }
    if (!targetPath) {
      continue;
    }

    if (rawAdd === '-' || rawDel === '-') {
      result.set(targetPath, { additions: null, deletions: null, binary: true });
    } else {
      const additions = Number(rawAdd);
      const deletions = Number(rawDel);
      result.set(targetPath, {
        additions: Number.isFinite(additions) ? additions : null,
        deletions: Number.isFinite(deletions) ? deletions : null,
        binary: false,
      });
    }
  }

  return result;
}

function countTextLines(content: string): number {
  if (!content) {
    return 0;
  }
  let lines = 1;
  for (let index = 0; index < content.length; index += 1) {
    if (content.charCodeAt(index) === 10 && index + 1 < content.length) {
      lines += 1;
    }
  }
  return lines;
}

function buildUntrackedUnifiedPatch(filePath: string, content: string): string {
  const header = [
    `diff --git a/${filePath} b/${filePath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${filePath}`,
  ];
  if (!content) {
    return `${header.join('\n')}\n`;
  }
  const hasTrailingNewline = content.endsWith('\n');
  const rawLines = content.split('\n');
  if (hasTrailingNewline) {
    rawLines.pop();
  }
  const body = rawLines.map((line) => `+${line}`);
  if (!hasTrailingNewline) {
    body.push('\\ No newline at end of file');
  }
  return `${header.join('\n')}\n@@ -0,0 +1,${rawLines.length} @@\n${body.join('\n')}\n`;
}

function splitGitDiffSections(diffStdout: string): string[] {
  const sections: string[] = [];
  let cursor = 0;
  while (cursor < diffStdout.length) {
    const start =
      cursor === 0 && diffStdout.startsWith('diff --git ')
        ? 0
        : diffStdout.indexOf('\ndiff --git ', cursor);
    if (start < 0) {
      break;
    }
    const sectionStart = start === 0 ? 0 : start + 1;
    const next = diffStdout.indexOf('\ndiff --git ', sectionStart + 1);
    if (next < 0) {
      sections.push(diffStdout.slice(sectionStart));
      break;
    }
    sections.push(diffStdout.slice(sectionStart, next + 1));
    cursor = next;
  }
  return sections;
}

function formatGitHeaderPath(prefix: 'a/' | 'b/', filePath: string): string {
  const full = `${prefix}${filePath}`;
  if (!/["\\\t\r\n]/.test(full)) {
    return full;
  }
  const escaped = full
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\t', '\\t')
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n');
  return `"${escaped}"`;
}

export function filterDiffSectionsForPair(
  diffStdout: string,
  previousPath: string,
  targetPath: string,
): string {
  const allowedHeaders = new Set([
    `diff --git ${formatGitHeaderPath('a/', previousPath)} ${formatGitHeaderPath('b/', targetPath)}`,
    `diff --git ${formatGitHeaderPath('a/', previousPath)} ${formatGitHeaderPath('b/', previousPath)}`,
    `diff --git ${formatGitHeaderPath('a/', targetPath)} ${formatGitHeaderPath('b/', targetPath)}`,
  ]);
  const kept = splitGitDiffSections(diffStdout).filter((section) => {
    const lineEnd = section.indexOf('\n');
    const firstLine = (lineEnd >= 0 ? section.slice(0, lineEnd) : section).replace(/\r$/, '');
    return allowedHeaders.has(firstLine);
  });
  return kept.join('');
}

async function runDiffAgainstBase(
  root: string,
  hasHead: boolean,
  flagArgs: readonly string[],
  pathArgs: readonly string[],
  maxBuffer: number,
  signal?: AbortSignal,
): Promise<string> {
  const baseFlags = [
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--relative',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    ...flagArgs,
  ];
  if (hasHead) {
    return runGit(root, [...baseFlags, 'HEAD', ...pathArgs], maxBuffer, signal);
  }
  try {
    return await runGit(root, [...baseFlags, EMPTY_TREE_SHA1, ...pathArgs], maxBuffer, signal);
  } catch {
    return runGit(root, [...baseFlags, '--cached', ...pathArgs], maxBuffer, signal);
  }
}

export async function getWorkspaceChanges(
  root: string,
  signal?: AbortSignal,
): Promise<WorkspaceChanges> {
  const prefix = await resolveGitPrefix(root, signal);
  if (prefix === null) {
    return { isGitRepo: false, files: [], truncated: false };
  }

  let statusStdout: string;
  try {
    statusStdout = await runGit(
      root,
      ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--', '.'],
      GIT_STATUS_MAX_BUFFER,
      signal,
    );
  } catch (error) {
    if (isGitUnavailableError(error)) {
      return { isGitRepo: false, files: [], truncated: false };
    }
    throw new WorkspaceFileError(500, 'Could not inspect Git changes.', error);
  }
  const parsed = parsePorcelainV2(statusStdout, prefix, MAX_CHANGED_FILES);

  let numstat = new Map<string, NumstatEntry>();
  if (parsed.entries.some((entry) => entry.status !== 'untracked')) {
    try {
      const numstatStdout = await runDiffAgainstBase(
        root,
        parsed.hasHead,
        ['--numstat', '-z'],
        ['--', '.'],
        GIT_STATUS_MAX_BUFFER,
        signal,
      );
      numstat = parseNumstatZ(numstatStdout);
    } catch {
      numstat = new Map();
    }
  }

  let untrackedMeasured = 0;
  const files: WorkspaceChangeEntry[] = [];
  for (const entry of parsed.entries) {
    if (entry.status === 'untracked' || entry.replacedAfterDelete) {
      const stat = entry.replacedAfterDelete ? numstat.get(entry.path) : undefined;
      if (untrackedMeasured < MAX_UNTRACKED_LINE_COUNTS) {
        untrackedMeasured += 1;
        try {
          const readResult = await readWorkspaceFileContent(root, entry.path, signal);
          files.push({
            path: entry.path,
            previousPath: entry.previousPath,
            status: entry.status,
            staged: entry.staged,
            additions: readResult.content !== null ? countTextLines(readResult.content) : null,
            deletions: stat?.deletions ?? 0,
            binary: readResult.binary || Boolean(stat?.binary),
          });
        } catch {
          files.push({
            path: entry.path,
            previousPath: entry.previousPath,
            status: entry.status,
            staged: entry.staged,
            additions: null,
            deletions: stat?.deletions ?? 0,
            binary: Boolean(stat?.binary),
          });
        }
      } else {
        files.push({
          path: entry.path,
          previousPath: entry.previousPath,
          status: entry.status,
          staged: entry.staged,
          additions: null,
          deletions: stat?.deletions ?? 0,
          binary: Boolean(stat?.binary),
        });
      }
      continue;
    }

    const stat = numstat.get(entry.path);
    files.push({
      path: entry.path,
      previousPath: entry.previousPath,
      status: entry.status,
      staged: entry.staged,
      additions: stat?.additions ?? null,
      deletions: stat?.deletions ?? null,
      binary: stat?.binary ?? false,
    });
  }

  files.sort((left, right) => left.path.localeCompare(right.path));

  return {
    isGitRepo: true,
    branch: parsed.branch,
    files,
    truncated: parsed.truncated,
  };
}

export async function getWorkspaceFileDiff(
  root: string,
  rawPath: string,
  signal?: AbortSignal,
): Promise<WorkspaceFileDiff> {
  const normalized = normalizeWorkspaceRelativePath(rawPath);
  if (!normalized) {
    throw new WorkspaceFileError(400, 'Invalid workspace file path.');
  }

  const prefix = await resolveGitPrefix(root, signal);
  if (prefix === null) {
    throw new WorkspaceFileError(400, 'Workspace is not a Git repository.');
  }

  let statusStdout: string;
  try {
    statusStdout = await runGit(
      root,
      ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--', '.'],
      GIT_STATUS_MAX_BUFFER,
      signal,
    );
  } catch (error) {
    if (isGitUnavailableError(error)) {
      throw new WorkspaceFileError(400, 'Workspace is not a Git repository.', error);
    }
    throw new WorkspaceFileError(500, 'Could not inspect file status.', error);
  }
  const parsed = parsePorcelainV2(statusStdout, prefix, Number.POSITIVE_INFINITY);
  const matched = parsed.entries.find((entry) => entry.path === normalized) ?? {
    path: normalized,
    status: 'modified' as const,
    staged: false,
  };

  if (matched.status === 'untracked') {
    const file = await readWorkspaceFileContent(root, normalized, signal);
    if (file.binary || file.truncated || file.content === null) {
      return {
        path: normalized,
        status: 'untracked',
        patch: null,
        binary: file.binary,
        truncated: file.truncated,
        byteLength: file.byteLength,
      };
    }
    const patch = buildUntrackedUnifiedPatch(normalized, file.content);
    const byteLength = Buffer.byteLength(patch, 'utf8');
    if (byteLength > WORKSPACE_FILE_MAX_BYTES) {
      return {
        path: normalized,
        status: 'untracked',
        patch: null,
        binary: false,
        truncated: true,
        byteLength,
      };
    }
    return {
      path: normalized,
      status: 'untracked',
      patch,
      binary: false,
      truncated: false,
      byteLength,
    };
  }

  if (matched.status !== 'deleted') {
    try {
      await resolveContainedWorkspacePath(root, normalized);
    } catch (error) {
      if (error instanceof WorkspaceFileError && error.status === 403) {
        throw error;
      }
    }
  }

  const pathArgs = matched.previousPath
    ? ['--', matched.previousPath, normalized]
    : ['--', normalized];

  let diffStdout: string;
  try {
    diffStdout = await runDiffAgainstBase(
      root,
      parsed.hasHead,
      ['--unified=3'],
      pathArgs,
      GIT_DIFF_MAX_BUFFER,
      signal,
    );
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      return {
        path: normalized,
        previousPath: matched.previousPath,
        status: matched.status,
        patch: null,
        binary: false,
        truncated: true,
        byteLength: GIT_DIFF_MAX_BUFFER,
      };
    }
    throw new WorkspaceFileError(500, 'Could not generate file diff.', error);
  }

  if (matched.previousPath && diffStdout) {
    diffStdout = filterDiffSectionsForPair(diffStdout, matched.previousPath, normalized);
  }

  if (matched.replacedAfterDelete) {
    const replacement = await readWorkspaceFileContent(root, normalized, signal);
    if (replacement.binary || replacement.truncated || replacement.content === null) {
      return {
        path: normalized,
        status: matched.status,
        patch: null,
        binary: replacement.binary,
        truncated: replacement.truncated,
        byteLength: replacement.byteLength,
      };
    }
    const replacementPatch = buildUntrackedUnifiedPatch(normalized, replacement.content);
    diffStdout = diffStdout
      ? `${diffStdout.endsWith('\n') ? diffStdout : `${diffStdout}\n`}${replacementPatch}`
      : replacementPatch;
  }

  const byteLength = Buffer.byteLength(diffStdout, 'utf8');
  const isBinary =
    /^Binary files .+ differ$/m.test(diffStdout) || diffStdout.includes('GIT binary patch');
  if (isBinary) {
    return {
      path: normalized,
      previousPath: matched.previousPath,
      status: matched.status,
      patch: null,
      binary: true,
      truncated: false,
      byteLength,
    };
  }

  if (byteLength > WORKSPACE_FILE_MAX_BYTES) {
    return {
      path: normalized,
      previousPath: matched.previousPath,
      status: matched.status,
      patch: null,
      binary: false,
      truncated: true,
      byteLength,
    };
  }

  return {
    path: normalized,
    previousPath: matched.previousPath,
    status: matched.status,
    patch: diffStdout,
    binary: false,
    truncated: false,
    byteLength,
  };
}
