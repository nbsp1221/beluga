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

type CompiledCondition =
  | { kind: 'literals'; literals: ReadonlySet<string> }
  | { kind: 'patterns'; positive: readonly RegExp[]; negative: readonly RegExp[] };

interface ConfigBlock {
  order: number;
  conditions: readonly CompiledCondition[];
  hostname?: string;
  user?: string;
  port?: number;
}

interface ParseState {
  homeDir: string;
  sshDir: string;
  visited: Set<string>;
  filesRead: number;
  aliases: Set<string>;
  nextOrder: number;
  literalBlocks: Map<string, ConfigBlock[]>;
  wildcardBlocks: ConfigBlock[];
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
    aliases: new Set(),
    nextOrder: 0,
    literalBlocks: new Map(),
    wildcardBlocks: [],
  };

  await parseConfigFile(configPath, state, 0, []);

  const hosts: SshHostEntry[] = [];
  for (const alias of state.aliases) {
    const matched: ConfigBlock[] = [];
    const literalCandidates = state.literalBlocks.get(alias);
    if (literalCandidates) {
      for (const block of literalCandidates) {
        if (matchesAllConditions(alias, block.conditions)) {
          matched.push(block);
        }
      }
    }
    for (const block of state.wildcardBlocks) {
      if (matchesAllConditions(alias, block.conditions)) {
        matched.push(block);
      }
    }
    if (matched.length > 1) {
      matched.sort((left, right) => left.order - right.order);
    }

    let hostname: string | undefined;
    let user: string | undefined;
    let port: number | undefined;
    for (const block of matched) {
      hostname ??= block.hostname;
      user ??= block.user;
      port ??= block.port;
    }
    hosts.push({
      alias,
      ...(hostname ? { hostname } : {}),
      ...(user ? { user } : {}),
      ...(port !== undefined ? { port } : {}),
    });
  }
  return { hosts, configPath };
}

async function parseConfigFile(
  filePath: string,
  state: ParseState,
  depth: number,
  enclosingConditions: readonly CompiledCondition[],
) {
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

  try {
    let text: string;
    try {
      text = await readFile(canonical, 'utf8');
    } catch {
      return;
    }

    let activeConditions: readonly CompiledCondition[] | undefined = enclosingConditions;
    let currentBlock: ConfigBlock | undefined;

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
        if (depth < maxIncludeDepth && activeConditions !== undefined) {
          const included = await resolveIncludePatterns(value, state.homeDir, state.sshDir);
          for (const targetFile of included) {
            if (state.filesRead >= maxIncludeFiles) {
              break;
            }
            await parseConfigFile(targetFile, state, depth + 1, activeConditions);
          }
          // Directives after Include take effect after the included blocks in declaration order.
          currentBlock = undefined;
        }
        continue;
      }

      if (keyword === 'match') {
        const tokens = splitTokens(value);
        activeConditions =
          tokens.length === 1 && tokens[0].toLowerCase() === 'all'
            ? enclosingConditions
            : undefined;
        currentBlock = undefined;
        continue;
      }

      if (keyword === 'host') {
        const patterns = splitTokens(value);
        const condition = compileCondition(patterns);
        activeConditions = [...enclosingConditions, condition];
        currentBlock = undefined;
        for (const pattern of patterns) {
          if (/[*?!]/.test(pattern)) {
            continue;
          }
          const valid = validateSshTarget(pattern);
          if (valid && matchesAllConditions(valid, enclosingConditions)) {
            state.aliases.add(valid);
          }
        }
        continue;
      }

      if (activeConditions === undefined) {
        continue;
      }

      const unquoted = unquote(value);
      if (keyword === 'hostname') {
        currentBlock ??= registerBlock(state, activeConditions);
        currentBlock.hostname ??= unquoted;
      } else if (keyword === 'user') {
        currentBlock ??= registerBlock(state, activeConditions);
        currentBlock.user ??= unquoted;
      } else if (keyword === 'port') {
        const port = Number(unquoted);
        if (Number.isInteger(port) && port >= 1 && port <= 65535) {
          currentBlock ??= registerBlock(state, activeConditions);
          currentBlock.port ??= port;
        }
      }
    }
  } finally {
    state.visited.delete(canonical);
  }
}

function compileCondition(patterns: readonly string[]): CompiledCondition {
  if (patterns.length > 0 && patterns.every((pattern) => !/[*?!]/.test(pattern))) {
    return { kind: 'literals', literals: new Set(patterns) };
  }
  const positive: RegExp[] = [];
  const negative: RegExp[] = [];
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) {
      negative.push(globToRegex(pattern.slice(1)));
    } else {
      positive.push(globToRegex(pattern));
    }
  }
  return { kind: 'patterns', positive, negative };
}

function registerBlock(state: ParseState, conditions: readonly CompiledCondition[]): ConfigBlock {
  const block: ConfigBlock = { order: state.nextOrder++, conditions };
  let smallestLiterals: ReadonlySet<string> | undefined;
  for (const condition of conditions) {
    if (
      condition.kind === 'literals' &&
      (!smallestLiterals || condition.literals.size < smallestLiterals.size)
    ) {
      smallestLiterals = condition.literals;
    }
  }
  if (smallestLiterals) {
    for (const alias of smallestLiterals) {
      let list = state.literalBlocks.get(alias);
      if (!list) {
        list = [];
        state.literalBlocks.set(alias, list);
      }
      list.push(block);
    }
  } else {
    state.wildcardBlocks.push(block);
  }
  return block;
}

function matchesAllConditions(alias: string, conditions: readonly CompiledCondition[]) {
  for (const condition of conditions) {
    if (condition.kind === 'literals') {
      if (!condition.literals.has(alias)) {
        return false;
      }
    } else {
      if (condition.negative.some((regex) => regex.test(alias))) {
        return false;
      }
      if (!condition.positive.some((regex) => regex.test(alias))) {
        return false;
      }
    }
  }
  return true;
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
