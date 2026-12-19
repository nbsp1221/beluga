import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { createWorkspaceCatalog } from '../src/workspace/catalog.js';
import { createWorkspaceFileSearch } from '../src/workspace/files.js';
import { browseFolders, resolveFolder } from '../src/workspace/folders.js';

const definition = {
  name: 'Test assistant',
  description: '',
  instructions: 'Help with the test request.',
  capabilities: [],
};

test('creates sessions only from a saved preset revision', () => {
  using db = new DatabaseSync(':memory:');
  const catalog = createWorkspaceCatalog(db);
  const workspace = catalog.add(process.cwd()).workspace;
  const preset = catalog.presets.create(definition);
  const settings = { model: 'provider/model', effort: 'default' } as const;

  expect(catalog.presets.revise('missing', 1, definition)).toBeUndefined();
  expect(catalog.presets.revise(preset.id, 5, definition)).toBeUndefined();
  expect(catalog.presets.revise(preset.id, 1, definition)?.version).toBe(2);
  expect(catalog.presets.revise(preset.id, 1, definition)).toBeUndefined();
  expect(() =>
    catalog.createSession(workspace.id, { ...preset, version: 5 }, 'invalid', settings),
  ).toThrow();
  expect(catalog.list().sessions).toEqual([]);

  const session = catalog.createSession(workspace.id, preset, 'session', settings);
  expect(createWorkspaceCatalog(db).findSession(session.id)?.agentPresetVersion).toBe(1);
});

test('assigns a session title only once, even when it matches the UI placeholder', () => {
  using db = new DatabaseSync(':memory:');
  const catalog = createWorkspaceCatalog(db);
  const workspace = catalog.add(process.cwd()).workspace;
  const preset = catalog.presets.create(definition);
  const session = catalog.createSession(workspace.id, preset, 'session', {
    model: 'provider/model',
    effort: 'default',
  });
  expect(session.title).toBeNull();
  catalog.setFirstTitle(session.id, 'New session');
  catalog.setFirstTitle(session.id, 'Second message');
  expect(createWorkspaceCatalog(db).findSession(session.id)?.title).toBe('New session');
});

test('keeps saved conversation settings when the default model changes', async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'beluga-workspace-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));

  const catalogPath = join(root, 'chat.sqlite.catalog');
  const db = new DatabaseSync(catalogPath);
  try {
    const catalog = createWorkspaceCatalog(db);
    const workspace = catalog.add(root).workspace;
    const preset = catalog.presets.create(definition);
    const settings = { model: 'provider/selected', effort: 'default' } as const;
    const session = catalog.createSession(workspace.id, preset, crypto.randomUUID(), settings);

    catalog.saveDefaultModel('provider/new');

    const reopened = createWorkspaceCatalog(db);
    expect(reopened.defaultModel()).toBe('provider/new');
    expect(reopened.findSession(session.id)?.runSettings).toEqual(settings);
  } finally {
    db.close();
  }
});

test('limits idle activity independently of unread and running work and preserves recency on read', () => {
  using db = new DatabaseSync(':memory:');
  const catalog = createWorkspaceCatalog(db);
  const workspace = catalog.add(process.cwd()).workspace;
  const preset = catalog.presets.create(definition);
  const settings = { model: 'provider/model', effort: 'default' } as const;

  for (const id of ['unread', 'older', 'recent', 'running', 'untouched']) {
    catalog.createSession(workspace.id, preset, id, settings);
  }

  const stamp = (hour: number) => new Date(Date.UTC(2026, 0, 1, hour)).toISOString();

  catalog.recordActivity('unread', stamp(0), 'answer');
  catalog.recordActivity('older', stamp(1));
  catalog.recordActivity('recent', stamp(2));
  catalog.recordActivity('running', stamp(3));

  const activity = () => createWorkspaceCatalog(db).listActivity(['running'], 1);

  expect(activity()).toEqual([
    { sessionId: 'unread', lastActivityAt: stamp(0), unreadCompletion: 'answer' },
    { sessionId: 'recent', lastActivityAt: stamp(2), unreadCompletion: undefined },
  ]);

  catalog.acknowledgeCompletion('unread', 'stale-answer');
  expect(activity()).toHaveLength(2);
  catalog.acknowledgeCompletion('unread', 'answer');
  catalog.findSession('older');
  expect(activity().map(({ sessionId }) => sessionId)).toEqual(['recent']);

  catalog.recordActivity('older', stamp(4));
  expect(activity().map(({ sessionId }) => sessionId)).toEqual(['older']);
});

test('registers canonical folders and rejects new sessions when a folder disappears', async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'beluga-workspace-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));

  const db = new DatabaseSync(':memory:');
  try {
    const catalog = createWorkspaceCatalog(db);
    const first = join(root, 'first', 'Example');
    const second = join(root, 'second', 'Example');
    const alias = join(root, 'alias');
    const file = join(root, 'private.txt');
    await mkdir(first, { recursive: true });
    await mkdir(second, { recursive: true });
    await symlink(first, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await writeFile(file, 'not part of the folder listing');

    expect((await browseFolders(root)).folders.map(({ name }) => name)).toEqual([
      'first',
      'second',
    ]);
    await assert.rejects(resolveFolder('relative'), { status: 400 });
    await assert.rejects(resolveFolder(file), { status: 400 });
    await assert.rejects(resolveFolder(join(root, 'missing')), { status: 404 });

    const entry = catalog.add(await resolveFolder(first)).workspace;
    const repeated = catalog.add(await resolveFolder(alias));
    expect(repeated.created).toBe(false);
    expect(repeated.workspace.id).toBe(entry.id);
    expect(catalog.add(await resolveFolder(second)).workspace.id).not.toBe(entry.id);

    const preset = catalog.presets.create(definition);
    const session = catalog.createSession(entry.id, preset, crypto.randomUUID(), {
      model: 'provider/model',
      effort: 'default',
    });
    expect(session.workspaceId).toBe(entry.id);
    expect(await catalog.canStartSession(entry)).toBe(true);

    await rename(first, `${first}-moved`);
    expect(await catalog.canStartSession(entry)).toBe(false);
    expect(catalog.findSession(session.id)?.agentPresetId).toBe(preset.id);
  } finally {
    db.close();
  }
});

test('persists defaultAccessMode independently of defaultModel', () => {
  using db = new DatabaseSync(':memory:');
  const catalog = createWorkspaceCatalog(db);

  expect(catalog.defaultAccessMode()).toBe('read-only');
  expect(catalog.defaultModel()).toBeNull();

  catalog.saveDefaultModel('provider/model-a');
  catalog.saveDefaultAccessMode('workspace-write');

  const reopened = createWorkspaceCatalog(db);
  expect(reopened.defaultModel()).toBe('provider/model-a');
  expect(reopened.defaultAccessMode()).toBe('workspace-write');

  reopened.saveDefaultModel(null);
  expect(reopened.defaultModel()).toBeNull();
  expect(reopened.defaultAccessMode()).toBe('workspace-write');
});

test('indexes workspace files and folders while honoring .gitignore and fuzzy matching', async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'beluga-files-'));
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  await mkdir(join(root, 'src', 'components'), { recursive: true });
  await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true });
  await mkdir(join(root, 'ignored-dir'), { recursive: true });
  await writeFile(join(root, '.gitignore'), 'ignored-dir/\n*.log\n');
  await writeFile(join(root, 'README.md'), '# Sample\n');
  await writeFile(join(root, 'debug.log'), 'skip me\n');
  await writeFile(join(root, 'ignored-dir', 'secret.txt'), 'skip me\n');
  await writeFile(join(root, 'node_modules', 'pkg', 'index.js'), 'skip me\n');
  await writeFile(join(root, 'src', 'app.ts'), 'export {};\n');
  await writeFile(join(root, 'src', 'components', 'composer.tsx'), 'export {};\n');

  const search = createWorkspaceFileSearch();
  const initial = await search.search(root, '', 20);
  const paths = initial.items.map((item) => item.path);

  expect(paths).toContain('README.md');
  expect(paths).toContain('src');
  expect(paths).toContain('src/components/composer.tsx');
  expect(paths).not.toContain('debug.log');
  expect(paths).not.toContain('ignored-dir/secret.txt');
  expect(paths).not.toContain('node_modules/pkg/index.js');

  const matched = await search.search(root, 'composer', 10);
  expect(matched.items[0]?.path).toBe('src/components/composer.tsx');
  const dirMatched = await search.search(root, 'comp', 10);
  expect(
    dirMatched.items.some((item) => item.path === 'src/components' && item.kind === 'directory'),
  ).toBe(true);
});

test('excludes unstaged deleted and renamed paths from Git workspace file suggestions', async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'beluga-git-files-'));
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  await writeFile(join(root, 'README.md'), '# Original\n');
  execFileSync('git', ['add', 'README.md'], { cwd: root });
  execFileSync('git', ['commit', '-q', '-m', 'Initial'], { cwd: root });

  await rename(join(root, 'README.md'), join(root, 'README-new.md'));

  const search = createWorkspaceFileSearch();
  const result = await search.search(root, 'README', 10);
  const paths = result.items.map((item) => item.path);

  expect(paths).toContain('README-new.md');
  expect(paths).not.toContain('README.md');
});
