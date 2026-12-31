import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { workspaceSchema } from '@workspace/protocol/host';
import { createRuntime } from '@workspace/runtime';
import { expect, test } from 'vitest';
import { httpHost } from '../src/http/host.js';
import {
  WORKSPACE_FILE_MAX_BYTES,
  readWorkspaceFileContent,
} from '../src/workspace/file-content.js';
import { browseWorkspaceDirectory, createWorkspaceFileSearch } from '../src/workspace/files.js';
import {
  filterDiffSectionsForPair,
  getWorkspaceChanges,
  getWorkspaceFileDiff,
} from '../src/workspace/git-diff.js';
import { createWorkspaceHost } from '../src/workspace/host.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: readonly string[]) {
  await execFileAsync(
    'git',
    [
      '-C',
      cwd,
      '-c',
      'gc.auto=0',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    {
      windowsHide: true,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Beluga Test',
        GIT_AUTHOR_EMAIL: 'test@beluga.example',
        GIT_COMMITTER_NAME: 'Beluga Test',
        GIT_COMMITTER_EMAIL: 'test@beluga.example',
      },
    },
  );
}

test('lists changes and diffs across modified, staged, untracked, deleted, renamed, unicode, and dash-prefixed files', async ({
  onTestFinished,
}) => {
  const repoDir = await mkdtemp(join(tmpdir(), 'beluga-git-diff-'));
  onTestFinished(async () => {
    await rm(repoDir, { recursive: true, force: true });
  });

  await git(repoDir, ['init', '-b', 'main']);
  await writeFile(
    join(repoDir, 'tracked.ts'),
    'export const a = 1;\nexport const b = 2;\n',
    'utf8',
  );
  await writeFile(join(repoDir, 'staged-only.ts'), 'export const s = 1;\n', 'utf8');
  await writeFile(join(repoDir, 'remove-me.txt'), 'bye\n', 'utf8');
  await writeFile(
    join(repoDir, 'old-name.txt'),
    'same content line 1\nsame content line 2\n',
    'utf8',
  );
  await writeFile(join(repoDir, '-dash.txt'), 'dash original\n', 'utf8');
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await writeFile(join(repoDir, 'src', '한글 파일.ts'), 'export const k = 1;\n', 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'Initial commit']);

  // Modify tracked, delete tracked, rename staged, add untracked, modify dash + unicode files
  await writeFile(
    join(repoDir, 'tracked.ts'),
    'export const a = 1;\nexport const b = 42;\nexport const c = 3;\n',
    'utf8',
  );
  await writeFile(join(repoDir, 'staged-only.ts'), 'export const s = 99;\n', 'utf8');
  await git(repoDir, ['add', 'staged-only.ts']);
  await unlink(join(repoDir, 'remove-me.txt'));
  await git(repoDir, ['mv', 'old-name.txt', 'new-name.txt']);
  await writeFile(join(repoDir, 'untracked.md'), '# Hello\nWorld\n', 'utf8');
  await writeFile(join(repoDir, '-dash.txt'), 'dash updated\n', 'utf8');
  await writeFile(join(repoDir, 'src', '한글 파일.ts'), 'export const k = 2;\n', 'utf8');
  await writeFile(join(repoDir, 'image.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

  const changes = await getWorkspaceChanges(repoDir);
  expect(changes.isGitRepo).toBe(true);
  expect(changes.branch).toBe('main');
  expect(changes.truncated).toBe(false);

  const byPath = new Map(changes.files.map((file) => [file.path, file]));
  expect(byPath.get('tracked.ts')).toMatchObject({
    status: 'modified',
    staged: false,
    additions: 2,
    deletions: 1,
    binary: false,
  });
  expect(byPath.get('remove-me.txt')).toMatchObject({ status: 'deleted', deletions: 1 });
  expect(byPath.get('new-name.txt')).toMatchObject({
    status: 'renamed',
    previousPath: 'old-name.txt',
    staged: true,
  });
  expect(byPath.get('untracked.md')).toMatchObject({
    status: 'untracked',
    staged: false,
    additions: 2,
    deletions: 0,
    binary: false,
  });
  expect(byPath.get('-dash.txt')).toMatchObject({ status: 'modified', additions: 1, deletions: 1 });
  expect(byPath.get('src/한글 파일.ts')).toMatchObject({
    status: 'modified',
    additions: 1,
    deletions: 1,
  });
  expect(byPath.get('image.bin')).toMatchObject({ status: 'untracked', binary: true });

  // Verify diffs
  const trackedDiff = await getWorkspaceFileDiff(repoDir, 'tracked.ts');
  expect(trackedDiff.binary).toBe(false);
  expect(trackedDiff.truncated).toBe(false);
  expect(trackedDiff.patch).toContain('-export const b = 2;');
  expect(trackedDiff.patch).toContain('+export const b = 42;');

  const stagedOnlyDiff = await getWorkspaceFileDiff(repoDir, 'staged-only.ts');
  expect(stagedOnlyDiff.status).toBe('modified');
  expect(stagedOnlyDiff.patch).toContain('+export const s = 99;');

  const untrackedDiff = await getWorkspaceFileDiff(repoDir, 'untracked.md');
  expect(untrackedDiff.status).toBe('untracked');
  expect(untrackedDiff.patch).toContain('--- /dev/null');
  expect(untrackedDiff.patch).toContain('+++ b/untracked.md');
  expect(untrackedDiff.patch).toContain('+# Hello');

  const dashDiff = await getWorkspaceFileDiff(repoDir, '-dash.txt');
  expect(dashDiff.patch).toContain('+dash updated');

  const deletedDiff = await getWorkspaceFileDiff(repoDir, 'remove-me.txt');
  expect(deletedDiff.status).toBe('deleted');
  expect(deletedDiff.patch).toContain('-bye');

  const binaryDiff = await getWorkspaceFileDiff(repoDir, 'image.bin');
  expect(binaryDiff.binary).toBe(true);
  expect(binaryDiff.patch).toBeNull();
});

test('handles unborn HEAD and non-Git directories cleanly', async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), 'beluga-non-git-'));
  const unbornDir = await mkdtemp(join(tmpdir(), 'beluga-unborn-git-'));
  onTestFinished(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(unbornDir, { recursive: true, force: true });
  });

  await writeFile(join(dir, 'plain.txt'), 'hello\n', 'utf8');
  const nonGit = await getWorkspaceChanges(dir);
  expect(nonGit).toEqual({ isGitRepo: false, files: [], truncated: false });

  await git(unbornDir, ['init', '-b', 'main']);
  await writeFile(join(unbornDir, 'staged.ts'), 'export const first = true;\n', 'utf8');
  await git(unbornDir, ['add', 'staged.ts']);
  const unborn = await getWorkspaceChanges(unbornDir);
  expect(unborn.isGitRepo).toBe(true);
  expect(unborn.files).toHaveLength(1);
  expect(unborn.files[0]).toMatchObject({
    path: 'staged.ts',
    status: 'added',
    staged: true,
    additions: 1,
  });

  const stagedDiff = await getWorkspaceFileDiff(unbornDir, 'staged.ts');
  expect(stagedDiff.patch).toContain('+export const first = true;');
});

test('enforces path normalization, symlink containment, binary detection, size cap, and HTTP routes', async ({
  onTestFinished,
}) => {
  const rootDir = await mkdtemp(join(tmpdir(), 'beluga-ws-security-'));
  const workspaceDir = join(rootDir, 'repo');
  const outsideFile = join(rootDir, 'secret.txt');
  const dataDir = join(rootDir, 'data');
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(outsideFile, 'top-secret', 'utf8');
  await writeFile(join(workspaceDir, 'hello.txt'), 'line 1\nline 2\n', 'utf8');
  await writeFile(
    join(workspaceDir, 'huge.txt'),
    'x'.repeat(WORKSPACE_FILE_MAX_BYTES + 32),
    'utf8',
  );
  await writeFile(join(workspaceDir, 'bin.dat'), Buffer.from([1, 2, 0, 4]));

  onTestFinished(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  // Invalid / traversal / .git paths rejected
  await expect(readWorkspaceFileContent(workspaceDir, '../secret.txt')).rejects.toMatchObject({
    status: 400,
  });
  await expect(readWorkspaceFileContent(workspaceDir, '.git/config')).rejects.toMatchObject({
    status: 400,
  });

  // Symlink escaping workspace rejected (skip symlink creation if Windows privilege disallows it)
  let symlinkCreated: boolean;
  try {
    await symlink(outsideFile, join(workspaceDir, 'escape.txt'));
    symlinkCreated = true;
  } catch {
    symlinkCreated = false;
  }
  const symlinkStatus = symlinkCreated
    ? await readWorkspaceFileContent(workspaceDir, 'escape.txt').then(
        () => 200,
        (error: unknown) =>
          error && typeof error === 'object' && 'status' in error ? error.status : 0,
      )
    : 403;
  expect(symlinkStatus).toBe(403);

  // Binary & size cap
  expect(await readWorkspaceFileContent(workspaceDir, 'bin.dat')).toMatchObject({
    binary: true,
    content: null,
  });
  expect(await readWorkspaceFileContent(workspaceDir, 'huge.txt')).toMatchObject({
    truncated: true,
    content: null,
  });
  expect(await readWorkspaceFileContent(workspaceDir, 'hello.txt')).toMatchObject({
    binary: false,
    truncated: false,
    content: 'line 1\nline 2\n',
  });

  // Full HTTP route integration through workspace host plugin
  const runtime = await createRuntime([
    httpHost,
    {
      id: 'api-routes-passthrough',
      requires: ['httpRoutes'],
      provides: ['apiRoutes'],
      setup(context) {
        context.provide('apiRoutes', context.get('httpRoutes'));
      },
    },
    createWorkspaceHost(join(dataDir, 'catalog.sqlite')),
  ]);
  onTestFinished(async () => {
    await runtime.dispose();
  });

  const http = runtime.get('http');
  const added = await http.fetch(
    new Request('http://localhost/api/workspaces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: workspaceDir }),
    }),
  );
  expect(added.status).toBe(201);
  const workspace = workspaceSchema.parse(await added.json());

  const changesRes = await http.fetch(
    new Request(`http://localhost/api/workspaces/${workspace.id}/changes`),
  );
  expect(changesRes.status).toBe(200);
  expect(await changesRes.json()).toEqual({ isGitRepo: false, files: [], truncated: false });

  const fileRes = await http.fetch(
    new Request(`http://localhost/api/workspaces/${workspace.id}/file?path=hello.txt`),
  );
  expect(fileRes.status).toBe(200);
  expect(await fileRes.json()).toMatchObject({ path: 'hello.txt', content: 'line 1\nline 2\n' });

  const badFileRes = await http.fetch(
    new Request(`http://localhost/api/workspaces/${workspace.id}/file?path=../secret.txt`),
  );
  expect(badFileRes.status).toBe(400);

  // Symlink resolving into .git metadata inside the workspace must be rejected with 403
  await mkdir(join(workspaceDir, '.git'), { recursive: true });
  await writeFile(join(workspaceDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  let gitLinkCreated: boolean;
  try {
    await symlink(join(workspaceDir, '.git', 'HEAD'), join(workspaceDir, 'sneaky-head.txt'));
    gitLinkCreated = true;
  } catch {
    gitLinkCreated = false;
  }
  const gitLinkStatus = gitLinkCreated
    ? await readWorkspaceFileContent(workspaceDir, 'sneaky-head.txt').then(
        () => 200,
        (error: unknown) =>
          error && typeof error === 'object' && 'status' in error ? error.status : 0,
      )
    : 403;
  expect(gitLinkStatus).toBe(403);

  // Directory lazy browse returns all 71 entries without silent 50-entry truncation
  const bigDir = join(workspaceDir, 'many');
  await mkdir(bigDir, { recursive: true });
  await Promise.all(
    Array.from({ length: 71 }, (_, idx) =>
      writeFile(join(bigDir, `file-${String(idx).padStart(2, '0')}.txt`), `n=${idx}\n`, 'utf8'),
    ),
  );
  const browsed = await browseWorkspaceDirectory(workspaceDir, 'many');
  expect(browsed.truncated).toBe(false);
  expect(browsed.items).toHaveLength(71);

  const browseHttpRes = await http.fetch(
    new Request(`http://localhost/api/workspaces/${workspace.id}/files?dir=many`),
  );
  expect(browseHttpRes.status).toBe(200);
  expect(await browseHttpRes.json()).toMatchObject({ truncated: false });

  const search = createWorkspaceFileSearch();
  const capped = await search.search(workspaceDir, '', 50);
  expect(capped.items).toHaveLength(50);
  expect(capped.truncated).toBe(true);
});

test('scopes nested workspaces, preserves rename diffs, treats pathspecs literally, strips ANSI, merges D+?, and avoids index lock writes', async ({
  onTestFinished,
}) => {
  const repoDir = await mkdtemp(join(tmpdir(), 'beluga-git-nested-'));
  onTestFinished(async () => {
    await rm(repoDir, { recursive: true, force: true });
  });

  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'color.ui', 'always']);
  const uiDir = join(repoDir, 'ui');
  const apiDir = join(repoDir, 'api');
  await mkdir(join(uiDir, 'pages', '[id]'), { recursive: true });
  await mkdir(join(uiDir, 'pages', 'i'), { recursive: true });
  await mkdir(apiDir, { recursive: true });

  await writeFile(join(apiDir, 'server.ts'), 'export const api = 1;\n', 'utf8');
  await writeFile(join(uiDir, 'button.ts'), 'export const label = "old";\n', 'utf8');
  await writeFile(join(uiDir, 'rename-src.ts'), 'line 1\nline 2\nline 3\nline 4\nline 5\n', 'utf8');
  await writeFile(join(uiDir, 'pages', '[id]', 'page.ts'), 'export const dyn = 1;\n', 'utf8');
  await writeFile(join(uiDir, 'pages', 'i', 'page.ts'), 'export const lit = 1;\n', 'utf8');
  await writeFile(join(uiDir, 'readded.txt'), 'original line\n', 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'Initial']);

  // Sibling change outside registered ui workspace
  await writeFile(join(apiDir, 'server.ts'), 'export const api = 2;\n', 'utf8');
  // Normal edit inside ui
  await writeFile(join(uiDir, 'button.ts'), 'export const label = "new";\n', 'utf8');
  // Staged rename + 1-line edit inside ui
  await git(repoDir, ['mv', 'ui/rename-src.ts', 'ui/rename-dst.ts']);
  await writeFile(
    join(uiDir, 'rename-dst.ts'),
    'line 1\nline 2 edited\nline 3\nline 4\nline 5\n',
    'utf8',
  );
  // Bracketed path + matching single-char sibling
  await writeFile(join(uiDir, 'pages', '[id]', 'page.ts'), 'export const dyn = 2;\n', 'utf8');
  await writeFile(join(uiDir, 'pages', 'i', 'page.ts'), 'export const lit = 2;\n', 'utf8');
  // Staged deletion + untracked replacement at the same path
  await git(repoDir, ['rm', 'ui/readded.txt']);
  await writeFile(join(uiDir, 'readded.txt'), 'replacement line\n', 'utf8');

  const indexPath = join(repoDir, '.git', 'index');
  const beforeMtime = (await stat(indexPath)).mtimeMs;

  const changes = await getWorkspaceChanges(uiDir);
  const afterMtime = (await stat(indexPath)).mtimeMs;
  expect(afterMtime).toBe(beforeMtime);

  // Sibling api/server.ts must not appear, paths must be ui-relative, no duplicate readded.txt
  const paths = changes.files.map((file) => file.path);
  expect(paths).not.toContain('api/server.ts');
  expect(paths).toContain('button.ts');
  expect(paths).toContain('rename-dst.ts');
  expect(paths.filter((item) => item === 'readded.txt')).toHaveLength(1);

  // Nested file diff works and contains no ANSI escape sequences despite color.ui=always
  const buttonDiff = await getWorkspaceFileDiff(uiDir, 'button.ts');
  expect(buttonDiff.patch).toContain('-export const label = "old";');
  expect(buttonDiff.patch).toContain('+export const label = "new";');
  expect(buttonDiff.patch).not.toContain('\u001b[');

  // Rename diff preserves original path and edits instead of full addition
  const renameDiff = await getWorkspaceFileDiff(uiDir, 'rename-dst.ts');
  expect(renameDiff.status).toBe('renamed');
  expect(renameDiff.previousPath).toBe('rename-src.ts');
  expect(renameDiff.patch).toContain('rename from rename-src.ts');
  expect(renameDiff.patch).toContain('+line 2 edited');

  // Bracketed pathspec matches only pages/[id]/page.ts and not pages/i/page.ts
  const bracketDiff = await getWorkspaceFileDiff(uiDir, 'pages/[id]/page.ts');
  expect(bracketDiff.patch).toContain('pages/[id]/page.ts');
  expect(bracketDiff.patch).not.toContain('pages/i/page.ts');

  // Staged deletion + untracked replacement exposes both deletion and new content
  const readdedDiff = await getWorkspaceFileDiff(uiDir, 'readded.txt');
  expect(readdedDiff.status).toBe('modified');
  expect(readdedDiff.patch).toContain('-original line');
  expect(readdedDiff.patch).toContain('+replacement line');
});

test('handles Git-aware directory browse, >500-file diff lookup, file-to-dir rename isolation, diff.renames=false, and trailing whitespace', async ({
  onTestFinished,
}) => {
  const repoDir = await mkdtemp(join(tmpdir(), 'beluga-git-r2-'));
  onTestFinished(async () => {
    await rm(repoDir, { recursive: true, force: true });
  });

  await git(repoDir, ['init', '-b', 'main']);
  await mkdir(join(repoDir, 'build'), { recursive: true });
  await writeFile(join(repoDir, 'build', 'tool.py'), 'print(1)\n', 'utf8');
  await writeFile(join(repoDir, 'schema.json'), '{"ok":true}\n', 'utf8');
  await writeFile(join(repoDir, 'tools'), 'line1\nline2\nline3\nline4\n', 'utf8');
  await writeFile(join(repoDir, 'trailing.md'), 'original   \n', 'utf8');
  await writeFile(join(repoDir, 'moved.txt'), 'move me\n', 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'Initial']);

  // 1. Git-aware directory browsing keeps tracked build/tool.py & schema.json and omits .git/info/exclude local.tmp
  await writeFile(join(repoDir, '.gitignore'), '*.json\n', 'utf8');
  await writeFile(join(repoDir, '.git', 'info', 'exclude'), 'local.tmp\n', 'utf8');
  await writeFile(join(repoDir, 'local.tmp'), 'ignored locally\n', 'utf8');
  await writeFile(join(repoDir, 'ignored.json'), '{}', 'utf8');

  const rootBrowse = await browseWorkspaceDirectory(repoDir, '');
  const rootPaths = rootBrowse.items.map((item) => item.path);
  expect(rootPaths).toContain('build');
  expect(rootPaths).toContain('schema.json');
  expect(rootPaths).not.toContain('local.tmp');
  expect(rootPaths).not.toContain('ignored.json');

  const buildBrowse = await browseWorkspaceDirectory(repoDir, 'build');
  expect(buildBrowse.items.map((item) => item.path)).toEqual(['build/tool.py']);

  // 2. File-to-directory rename tools -> tools/run excludes unrelated tools/helper
  await git(repoDir, ['rm', 'tools']);
  await mkdir(join(repoDir, 'tools'), { recursive: true });
  await writeFile(join(repoDir, 'tools', 'run'), 'line1\nline2 edited\nline3\nline4\n', 'utf8');
  await writeFile(join(repoDir, 'tools', 'helper'), 'unrelated helper\n', 'utf8');
  await git(repoDir, ['add', 'tools/run', 'tools/helper']);

  const renameDirDiff = await getWorkspaceFileDiff(repoDir, 'tools/run');
  expect(renameDirDiff.status).toBe('renamed');
  expect(renameDirDiff.patch).toContain('rename from tools');
  expect(renameDirDiff.patch).not.toContain('tools/helper');

  // 3. Staged delete + untracked replacement preserves trailing spaces on final deleted line
  await git(repoDir, ['rm', 'trailing.md']);
  await writeFile(join(repoDir, 'trailing.md'), 'replaced\n', 'utf8');
  const trailingDiff = await getWorkspaceFileDiff(repoDir, 'trailing.md');
  expect(trailingDiff.patch).toContain('-original   \n');
  expect(trailingDiff.patch).toContain('+replaced\n');

  // 4. Configured diff.noprefix, diff.mnemonicPrefix, status.renames=false, diff.renames=false, and quoted headers
  const renamesConfigDir = await mkdtemp(join(tmpdir(), 'beluga-renames-cfg-'));
  onTestFinished(async () => {
    await rm(renamesConfigDir, { recursive: true, force: true });
  });
  await git(renamesConfigDir, ['init', '-b', 'main']);
  await git(renamesConfigDir, ['config', 'diff.noprefix', 'true']);
  await git(renamesConfigDir, ['config', 'diff.mnemonicPrefix', 'true']);
  await git(renamesConfigDir, ['config', 'status.renames', 'false']);
  await git(renamesConfigDir, ['config', 'diff.renames', 'false']);
  await writeFile(join(renamesConfigDir, 'a.txt'), 'line 1\nline 2\nline 3\nline 4\n', 'utf8');
  await git(renamesConfigDir, ['add', 'a.txt']);
  await git(renamesConfigDir, ['commit', '-m', 'init']);
  await git(renamesConfigDir, ['mv', 'a.txt', 'b.txt']);
  await writeFile(
    join(renamesConfigDir, 'b.txt'),
    'line 1\nline 2 edited\nline 3\nline 4\n',
    'utf8',
  );
  const cfgChanges = await getWorkspaceChanges(renamesConfigDir);
  expect(cfgChanges.files).toHaveLength(1);
  expect(cfgChanges.files[0]).toMatchObject({
    path: 'b.txt',
    previousPath: 'a.txt',
    status: 'renamed',
    additions: 1,
    deletions: 1,
  });
  const cfgDiff = await getWorkspaceFileDiff(renamesConfigDir, 'b.txt');
  expect(cfgDiff.patch).toContain('rename from a.txt');
  expect(cfgDiff.patch).toContain('+line 2 edited');

  // Quoted filename headers in filterDiffSectionsForPair keep the target pair and drop siblings
  const quotedPatch = [
    'diff --git a/tools/helper b/tools/helper',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/tools/helper',
    '@@ -0,0 +1 @@',
    '+ignore',
    'diff --git a/old.ts "b/new\\"file.ts"',
    'similarity index 80%',
    'rename from old.ts',
    'rename to "new\\"file.ts"',
    '@@ -1 +1 @@',
    '-old',
    '+new',
    '',
  ].join('\n');
  const filteredQuoted = filterDiffSectionsForPair(quotedPatch, 'old.ts', 'new"file.ts');
  expect(filteredQuoted).toContain('rename to "new\\"file.ts"');
  expect(filteredQuoted).not.toContain('tools/helper');

  // 5. Populated Git submodule (gitlink) and internal directory symlink stay expandable directories
  const submodDir = join(repoDir, 'submod');
  await mkdir(submodDir, { recursive: true });
  await git(submodDir, ['init', '-b', 'main']);
  await writeFile(join(submodDir, 'mod.ts'), 'export const m = 1;\n', 'utf8');
  await git(submodDir, ['add', 'mod.ts']);
  await git(submodDir, ['commit', '-m', 'sub']);
  await git(repoDir, ['add', 'submod']);

  let dirSymlinkCreated: boolean;
  try {
    await symlink(join(repoDir, 'build'), join(repoDir, 'build-link'), 'dir');
    await git(repoDir, ['add', 'build-link']);
    dirSymlinkCreated = true;
  } catch {
    dirSymlinkCreated = false;
  }
  const gitRootBrowse = await browseWorkspaceDirectory(repoDir, '');
  const gitRootKinds = new Map(gitRootBrowse.items.map((item) => [item.path, item.kind]));
  expect(gitRootKinds.get('submod')).toBe('directory');
  const submodBrowse = await browseWorkspaceDirectory(repoDir, 'submod');
  expect(submodBrowse.items.map((item) => item.path)).toEqual(['submod/mod.ts']);
  expect(dirSymlinkCreated ? gitRootKinds.get('build-link') : 'directory').toBe('directory');

  // 6. Changes list stays bounded to 500 entries with truncated=true while targeted diff lookup finds >500th file
  await mkdir(join(repoDir, 'bulk'), { recursive: true });
  await Promise.all(
    Array.from({ length: 505 }, (_, idx) =>
      writeFile(join(repoDir, 'bulk', `f-${String(idx).padStart(3, '0')}.txt`), 'x\n', 'utf8'),
    ),
  );
  await writeFile(join(repoDir, 'z-after-cap.txt'), 'still visible\n', 'utf8');
  const cappedChanges = await getWorkspaceChanges(repoDir);
  expect(cappedChanges.files).toHaveLength(500);
  expect(cappedChanges.truncated).toBe(true);

  const afterCapDiff = await getWorkspaceFileDiff(repoDir, 'z-after-cap.txt');
  expect(afterCapDiff.status).toBe('untracked');
  expect(afterCapDiff.patch).toContain('+still visible');
});
