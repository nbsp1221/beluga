import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { WorkspaceFileContent } from '@workspace/protocol/host';
import { FileReadError, read } from '../filesystem/read.js';

export const WORKSPACE_FILE_MAX_BYTES = 512 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;

export class WorkspaceFileError extends Error {
  readonly status: 400 | 403 | 404 | 500;

  constructor(status: 400 | 403 | 404 | 500, message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'WorkspaceFileError';
    this.status = status;
  }
}

export function normalizeWorkspaceRelativePath(raw: string): string | null {
  if (!raw || raw.length > 2048 || raw.includes('\0')) {
    return null;
  }
  if (raw.startsWith('/') || raw.startsWith('\\') || /^[A-Za-z]:/.test(raw)) {
    return null;
  }
  const normalized = raw.replaceAll('\\', '/').replace(/\/+$/g, '');
  if (!normalized) {
    return null;
  }
  const segments = normalized.split('/');
  if (
    segments.some(
      (segment) =>
        !segment || segment === '.' || segment === '..' || segment.toLowerCase() === '.git',
    )
  ) {
    return null;
  }
  return normalized;
}

export function isBinaryBuffer(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, BINARY_SNIFF_BYTES);
  for (let index = 0; index < limit; index += 1) {
    if (bytes[index] === 0) {
      return true;
    }
  }
  return false;
}

export async function resolveContainedWorkspacePath(
  root: string,
  normalizedRelativePath: string,
): Promise<string> {
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch (error) {
    throw new WorkspaceFileError(404, 'Workspace root is unavailable.', error);
  }

  const candidate = path.resolve(realRoot, normalizedRelativePath);
  const initialRelative = path.relative(realRoot, candidate);
  if (initialRelative.startsWith('..') || path.isAbsolute(initialRelative)) {
    throw new WorkspaceFileError(403, 'Path escapes the workspace.');
  }

  let realTarget: string;
  try {
    realTarget = await realpath(candidate);
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new WorkspaceFileError(404, 'File not found.', error);
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new WorkspaceFileError(403, 'File cannot be read.', error);
    }
    throw new WorkspaceFileError(500, 'Could not inspect the file.', error);
  }

  const resolvedRelative = path.relative(realRoot, realTarget);
  if (resolvedRelative.startsWith('..') || path.isAbsolute(resolvedRelative)) {
    throw new WorkspaceFileError(403, 'Path escapes the workspace.');
  }
  if (resolvedRelative && !normalizeWorkspaceRelativePath(resolvedRelative)) {
    throw new WorkspaceFileError(403, 'Path is not allowed in the workspace.');
  }

  return realTarget;
}

export async function resolveContainedWorkspaceDir(
  root: string,
  rawDir = '',
): Promise<{ realRoot: string; absoluteDir: string; relativeDir: string }> {
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch (error) {
    throw new WorkspaceFileError(404, 'Workspace root is unavailable.', error);
  }

  if (!rawDir) {
    return { realRoot, absoluteDir: realRoot, relativeDir: '' };
  }

  const normalized = normalizeWorkspaceRelativePath(rawDir);
  if (!normalized) {
    throw new WorkspaceFileError(400, 'Invalid workspace directory path.');
  }

  const absoluteDir = await resolveContainedWorkspacePath(realRoot, normalized);
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(absoluteDir);
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new WorkspaceFileError(404, 'Directory not found.', error);
    }
    throw new WorkspaceFileError(500, 'Could not inspect the directory.', error);
  }
  if (!info.isDirectory()) {
    throw new WorkspaceFileError(400, 'Path is not a directory.');
  }

  return { realRoot, absoluteDir, relativeDir: normalized };
}

export async function readWorkspaceFileContent(
  root: string,
  rawPath: string,
  signal?: AbortSignal,
): Promise<WorkspaceFileContent> {
  const normalized = normalizeWorkspaceRelativePath(rawPath);
  if (!normalized) {
    throw new WorkspaceFileError(400, 'Invalid workspace file path.');
  }

  const absolutePath = await resolveContainedWorkspacePath(root, normalized);

  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(absolutePath);
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new WorkspaceFileError(404, 'File not found.', error);
    }
    throw new WorkspaceFileError(500, 'Could not inspect the file.', error);
  }

  if (!info.isFile()) {
    throw new WorkspaceFileError(400, 'Path is not a regular file.');
  }

  if (info.size > WORKSPACE_FILE_MAX_BYTES) {
    return {
      path: normalized,
      content: null,
      binary: false,
      truncated: true,
      byteLength: info.size,
    };
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for await (const chunk of read({ absolutePath }, { signal, end: WORKSPACE_FILE_MAX_BYTES })) {
      total += chunk.byteLength;
      if (total > WORKSPACE_FILE_MAX_BYTES) {
        return {
          path: normalized,
          content: null,
          binary: false,
          truncated: true,
          byteLength: total,
        };
      }
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof FileReadError) {
      if (error.code === 'NOT_FOUND') {
        throw new WorkspaceFileError(404, 'File not found.', error);
      }
      if (error.code === 'NOT_A_FILE') {
        throw new WorkspaceFileError(400, 'Path is not a regular file.', error);
      }
      if (error.code === 'ACCESS_DENIED') {
        throw new WorkspaceFileError(403, 'File cannot be read.', error);
      }
    }
    throw new WorkspaceFileError(500, 'Could not read the file.', error);
  }

  const buffer = Buffer.concat(chunks, total);
  if (isBinaryBuffer(buffer)) {
    return {
      path: normalized,
      content: null,
      binary: true,
      truncated: false,
      byteLength: total,
    };
  }

  return {
    path: normalized,
    content: buffer.toString('utf8'),
    binary: false,
    truncated: false,
    byteLength: total,
  };
}
