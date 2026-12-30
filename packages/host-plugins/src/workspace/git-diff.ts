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
};

async function runGit(
  root: string,
  args: readonly string[],
  maxBuffer = GIT_STATUS_MAX_BUFFER,
  signal?: AbortSignal,
): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    ['-C', root, '-c', 'core.quotepath=false', ...args],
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

function isNotAGitRepoError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const stderr = 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
  const message = error instanceof Error ? error.message : '';
  const combined = `${stderr}\n${message}`;
  return /not a git repository/i.test(combined);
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
}

interface ParsedStatus {
  branch?: string;
  hasHead: boolean;
  entries: ParsedStatusEntry[];
  truncated: boolean;
}

function parsePorcelainV2(stdout: string): ParsedStatus {
  const tokens = stdout.split('\0');
  let branch: string | undefined;
  let branchOid: string | undefined;
  let hasHead = true;
  const entries: ParsedStatusEntry[] = [];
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

    if (entries.length >= MAX_CHANGED_FILES) {
      truncated = true;
      break;
    }

    if (token.startsWith('? ')) {
      const rawPath = token.slice(2);
      const normalized = normalizeWorkspaceRelativePath(rawPath);
      if (normalized) {
        entries.push({ path: normalized, status: 'untracked', staged: false });
      }
      continue;
    }

    if (token.startsWith('1 ')) {
      const xy = token.slice(2, 4);
      const x = xy.charAt(0) || '.';
      const y = xy.charAt(1) || '.';
      const rawPath = sliceAfterSpaces(token, 8);
      const normalized = rawPath ? normalizeWorkspaceRelativePath(rawPath) : null;
      if (!normalized) {
        continue;
      }
      let status: WorkspaceChangeStatus = 'modified';
      if (x === 'A' && y === 'D') {
        status = 'deleted';
      } else if (x === 'A') {
        status = 'added';
      } else if (x === 'D' || y === 'D') {
        status = 'deleted';
      }
      entries.push({ path: normalized, status, staged: x !== '.' });
      continue;
    }

    if (token.startsWith('2 ')) {
      const xy = token.slice(2, 4);
      const x = xy.charAt(0) || '.';
      const rawPath = sliceAfterSpaces(token, 9);
      const rawPreviousPath = tokens[index + 1];
      index += 1;
      const normalized = rawPath ? normalizeWorkspaceRelativePath(rawPath) : null;
      const normalizedPrevious = rawPreviousPath
        ? normalizeWorkspaceRelativePath(rawPreviousPath)
        : null;
      if (!normalized) {
        continue;
      }
      entries.push({
        path: normalized,
        previousPath: normalizedPrevious ?? undefined,
        status: 'renamed',
        staged: x !== '.',
      });
      continue;
    }

    if (token.startsWith('u ')) {
      const rawPath = sliceAfterSpaces(token, 10);
      const normalized = rawPath ? normalizeWorkspaceRelativePath(rawPath) : null;
      if (normalized) {
        entries.push({ path: normalized, status: 'modified', staged: false });
      }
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

async function runDiffAgainstBase(
  root: string,
  hasHead: boolean,
  flagArgs: readonly string[],
  pathArgs: readonly string[],
  maxBuffer: number,
  signal?: AbortSignal,
): Promise<string> {
  if (hasHead) {
    return runGit(
      root,
      ['diff', '--no-ext-diff', ...flagArgs, 'HEAD', ...pathArgs],
      maxBuffer,
      signal,
    );
  }
  try {
    return await runGit(
      root,
      ['diff', '--no-ext-diff', ...flagArgs, EMPTY_TREE_SHA1, ...pathArgs],
      maxBuffer,
      signal,
    );
  } catch {
    return runGit(
      root,
      ['diff', '--no-ext-diff', ...flagArgs, '--cached', ...pathArgs],
      maxBuffer,
      signal,
    );
  }
}

export async function getWorkspaceChanges(
  root: string,
  signal?: AbortSignal,
): Promise<WorkspaceChanges> {
  let statusStdout: string;
  try {
    statusStdout = await runGit(
      root,
      ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'],
      GIT_STATUS_MAX_BUFFER,
      signal,
    );
  } catch (error) {
    if (isNotAGitRepoError(error)) {
      return { isGitRepo: false, files: [], truncated: false };
    }
    throw new WorkspaceFileError(500, 'Could not inspect Git changes.', error);
  }
  const parsed = parsePorcelainV2(statusStdout);

  let numstat = new Map<string, NumstatEntry>();
  if (parsed.entries.some((entry) => entry.status !== 'untracked')) {
    try {
      const numstatStdout = await runDiffAgainstBase(
        root,
        parsed.hasHead,
        ['--numstat', '-z'],
        [],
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
    if (entry.status === 'untracked') {
      if (untrackedMeasured < MAX_UNTRACKED_LINE_COUNTS) {
        untrackedMeasured += 1;
        try {
          const readResult = await readWorkspaceFileContent(root, entry.path, signal);
          files.push({
            ...entry,
            additions: readResult.content !== null ? countTextLines(readResult.content) : null,
            deletions: 0,
            binary: readResult.binary,
          });
        } catch {
          files.push({ ...entry, additions: null, deletions: 0, binary: false });
        }
      } else {
        files.push({ ...entry, additions: null, deletions: 0, binary: false });
      }
      continue;
    }

    const stat = numstat.get(entry.path);
    files.push({
      ...entry,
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

  let statusStdout: string;
  try {
    statusStdout = await runGit(
      root,
      ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--', normalized],
      GIT_STATUS_MAX_BUFFER,
      signal,
    );
  } catch (error) {
    if (isNotAGitRepoError(error)) {
      throw new WorkspaceFileError(400, 'Workspace is not a Git repository.', error);
    }
    throw new WorkspaceFileError(500, 'Could not inspect file status.', error);
  }
  const parsed = parsePorcelainV2(statusStdout);
  const matched = parsed.entries.find((entry) => entry.path === normalized) ??
    parsed.entries.at(0) ?? {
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
