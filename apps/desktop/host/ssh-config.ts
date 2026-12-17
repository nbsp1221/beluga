import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { SshHostEntry } from '@workspace/protocol/host';
import SSHConfig, { type Directive, type Line, LineType, type Section, glob } from 'ssh-config';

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

type HostCondition =
  | { kind: 'literals'; literals: ReadonlySet<string> }
  | { kind: 'patterns'; patterns: readonly string[] };

interface ConfigBlock {
  order: number;
  conditions: readonly HostCondition[];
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
    for (const block of state.literalBlocks.get(alias) ?? []) {
      if (matchesAllConditions(alias, block.conditions)) {
        matched.push(block);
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
  enclosingConditions: readonly HostCondition[],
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

    const parsed = SSHConfig.parse(text);
    await walkLines(parsed, state, depth, enclosingConditions);
  } finally {
    state.visited.delete(canonical);
  }
}

async function walkLines(
  lines: readonly Line[],
  state: ParseState,
  depth: number,
  conditions: readonly HostCondition[],
) {
  let currentBlock: ConfigBlock | undefined;

  for (const line of lines) {
    if (line.type !== LineType.DIRECTIVE) {
      continue;
    }

    const keyword = line.param.toLowerCase();
    if (keyword === 'include') {
      if (depth < maxIncludeDepth) {
        const included = await resolveIncludePatterns(
          directiveTokens(line),
          state.homeDir,
          state.sshDir,
        );
        for (const targetFile of included) {
          if (state.filesRead >= maxIncludeFiles) {
            break;
          }
          await parseConfigFile(targetFile, state, depth + 1, conditions);
        }
        // Directives after Include take effect after the included blocks in declaration order.
        currentBlock = undefined;
      }
      continue;
    }

    if (isSection(line)) {
      currentBlock = undefined;
      if (keyword === 'host') {
        const patterns = directiveTokens(line);
        const nextConditions = [...conditions, compileCondition(patterns)];
        for (const pattern of patterns) {
          if (/[*?!]/.test(pattern)) {
            continue;
          }
          const valid = validateSshTarget(pattern);
          if (valid && matchesAllConditions(valid, conditions)) {
            state.aliases.add(valid);
          }
        }
        await walkLines(line.config, state, depth, nextConditions);
      } else if (keyword === 'match' && isMatchAll(line)) {
        await walkLines(line.config, state, depth, conditions);
      }
      continue;
    }

    const value = directiveString(line);
    if (!value) {
      continue;
    }
    if (keyword === 'hostname') {
      currentBlock ??= registerBlock(state, conditions);
      currentBlock.hostname ??= value;
    } else if (keyword === 'user') {
      currentBlock ??= registerBlock(state, conditions);
      currentBlock.user ??= value;
    } else if (keyword === 'port') {
      const port = Number(value);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        currentBlock ??= registerBlock(state, conditions);
        currentBlock.port ??= port;
      }
    }
  }
}

function isSection(line: Directive): line is Section {
  return 'config' in line && Array.isArray(line.config);
}

function isMatchAll(line: Section): boolean {
  if ('criteria' in line && line.criteria && typeof line.criteria === 'object') {
    const keys = Object.keys(line.criteria).map((key) => key.toLowerCase());
    return keys.length === 1 && keys[0] === 'all';
  }
  const tokens = directiveTokens(line);
  return tokens.length === 1 && tokens[0].toLowerCase() === 'all';
}

function directiveTokens(line: Directive): string[] {
  if (typeof line.value === 'string') {
    const trimmed = line.value.trim();
    return trimmed ? [trimmed] : [];
  }
  return line.value.map(({ val }) => val.trim()).filter(Boolean);
}

function directiveString(line: Directive): string {
  if (typeof line.value === 'string') {
    return line.value.trim();
  }
  return line.value
    .map(({ val }) => val.trim())
    .filter(Boolean)
    .join(' ');
}

function compileCondition(patterns: readonly string[]): HostCondition {
  if (patterns.length > 0 && patterns.every((pattern) => !/[*?!]/.test(pattern))) {
    return { kind: 'literals', literals: new Set(patterns) };
  }
  return { kind: 'patterns', patterns };
}

function registerBlock(state: ParseState, conditions: readonly HostCondition[]): ConfigBlock {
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

function matchesAllConditions(alias: string, conditions: readonly HostCondition[]) {
  for (const condition of conditions) {
    if (condition.kind === 'literals') {
      if (!condition.literals.has(alias)) {
        return false;
      }
    } else if (!glob([...condition.patterns], alias)) {
      return false;
    }
  }
  return true;
}

async function resolveIncludePatterns(tokens: readonly string[], homeDir: string, sshDir: string) {
  const results: string[] = [];
  for (const token of tokens) {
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
      const entries = (await readdir(dir)).sort();
      for (const name of entries) {
        if (glob(pattern, name)) {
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
