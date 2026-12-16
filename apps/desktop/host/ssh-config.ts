import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { SshHostEntry } from '@workspace/protocol/host';

const maxIncludeDepth = 4;
const maxIncludeFiles = 32;
const maxFileBytes = 256 * 1024;
const sshTargetPattern = /^[a-zA-Z0-9_][a-zA-Z0-9._:@+-]{0,254}$/;

export function validateSshTarget(raw: string): string | undefined {
  const target = raw.trim();
  if (!target || !sshTargetPattern.test(target)) {
    return undefined;
  }
  return target;
}

interface MutableHost {
  alias: string;
  hostname?: string;
  user?: string;
  port?: number;
}

interface ParseState {
  homeDir: string;
  sshDir: string;
  visited: Set<string>;
  filesRead: number;
  hosts: Map<string, MutableHost>;
  wildcardDefaults: { user?: string; port?: number };
}

export async function discoverSshHosts(options?: {
  configPath?: string;
  homeDir?: string;
}): Promise<{ hosts: SshHostEntry[]; configPath: string }> {
  const homeDir = options?.homeDir ?? homedir();
  const sshDir = join(homeDir, '.ssh');
  const configPath = options?.configPath ?? join(sshDir, 'config');
  const state: ParseState = {
    homeDir,
    sshDir,
    visited: new Set(),
    filesRead: 0,
    hosts: new Map(),
    wildcardDefaults: {},
  };

  await parseConfigFile(configPath, state, 0);

  const hosts: SshHostEntry[] = [];
  for (const entry of state.hosts.values()) {
    const user = entry.user ?? state.wildcardDefaults.user;
    const port = entry.port ?? state.wildcardDefaults.port;
    hosts.push({
      alias: entry.alias,
      ...(entry.hostname ? { hostname: entry.hostname } : {}),
      ...(user ? { user } : {}),
      ...(port !== undefined ? { port } : {}),
    });
  }
  return { hosts, configPath };
}

async function parseConfigFile(filePath: string, state: ParseState, depth: number) {
  if (depth > maxIncludeDepth || state.filesRead >= maxIncludeFiles) {
    return;
  }

  let canonical: string;
  try {
    canonical = await realpath(filePath);
  } catch {
    return;
  }
  if (state.visited.has(canonical)) {
    return;
  }

  let fileStat;
  try {
    fileStat = await stat(canonical);
  } catch {
    return;
  }
  if (!fileStat.isFile() || fileStat.size > maxFileBytes) {
    return;
  }

  state.visited.add(canonical);
  state.filesRead++;

  let text: string;
  try {
    text = await readFile(canonical, 'utf8');
  } catch {
    return;
  }

  let currentTargets: MutableHost[] = [];
  let inGlobalWildcard = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    if (!line) {
      continue;
    }
    const match = /^([^\s=]+)(?:\s*=\s*|\s+)(.+)$/.exec(line);
    if (!match) {
      continue;
    }
    const keyword = match[1].toLowerCase();
    const value = match[2].trim();

    if (keyword === 'include') {
      if (depth < maxIncludeDepth) {
        const included = await resolveIncludePatterns(value, state.homeDir, state.sshDir);
        for (const targetFile of included) {
          if (state.filesRead >= maxIncludeFiles) {
            break;
          }
          await parseConfigFile(targetFile, state, depth + 1);
        }
      }
      continue;
    }

    if (keyword === 'match') {
      currentTargets = [];
      inGlobalWildcard = false;
      continue;
    }

    if (keyword === 'host') {
      const patterns = splitTokens(value);
      currentTargets = [];
      inGlobalWildcard = patterns.includes('*');
      for (const pattern of patterns) {
        if (/[*?!]/.test(pattern)) {
          continue;
        }
        const valid = validateSshTarget(pattern);
        if (!valid) {
          continue;
        }
        let existing = state.hosts.get(valid);
        if (!existing) {
          existing = { alias: valid };
          state.hosts.set(valid, existing);
        }
        currentTargets.push(existing);
      }
      continue;
    }

    const unquoted = unquote(value);
    if (keyword === 'hostname') {
      for (const target of currentTargets) {
        target.hostname ??= unquoted;
      }
    } else if (keyword === 'user') {
      if (inGlobalWildcard) {
        state.wildcardDefaults.user ??= unquoted;
      }
      for (const target of currentTargets) {
        target.user ??= unquoted;
      }
    } else if (keyword === 'port') {
      const port = Number(unquoted);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        if (inGlobalWildcard) {
          state.wildcardDefaults.port ??= port;
        }
        for (const target of currentTargets) {
          target.port ??= port;
        }
      }
    }
  }
}

function stripComment(line: string) {
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === '#' && !inQuotes) {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitTokens(value: string) {
  const tokens: string[] = [];
  const regex = /"([^"]*)"|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(value)) !== null) {
    const token = (match[1] || match[2] || '').trim();
    if (token) {
      tokens.push(token);
    }
  }
  return tokens;
}

function unquote(value: string) {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

async function resolveIncludePatterns(value: string, homeDir: string, sshDir: string) {
  const results: string[] = [];
  for (const token of splitTokens(value)) {
    const expanded = expandPath(token, homeDir, sshDir);
    if (!/[*?]/.test(expanded)) {
      results.push(expanded);
      continue;
    }
    const dir = dirname(expanded);
    const pattern = expanded.slice(dir.length).replace(/^[/\\]+/, '');
    if (/[*?]/.test(dir)) {
      // Only expand wildcards in the filename segment.
      continue;
    }
    try {
      const matcher = globToRegex(pattern);
      const entries = (await readdir(dir)).sort();
      for (const name of entries) {
        if (matcher.test(name)) {
          results.push(join(dir, name));
        }
      }
    } catch {
      // Ignore unreadable include directories, matching OpenSSH behavior.
    }
  }
  return results;
}

function expandPath(token: string, homeDir: string, sshDir: string) {
  if (token === '~') {
    return homeDir;
  }
  if (token.startsWith('~/') || token.startsWith('~\\')) {
    return join(homeDir, token.slice(2));
  }
  if (isAbsolute(token) || /^[a-zA-Z]:[/\\]/.test(token)) {
    return resolve(token);
  }
  return resolve(sshDir, token);
}

function globToRegex(pattern: string) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('*', '.*')
    .replaceAll('?', '.');
  return new RegExp(`^${escaped}$`);
}
