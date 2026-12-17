import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  conversationCatalogSchema,
  sessionSummarySchema,
  workspaceSchema,
} from '@workspace/protocol/host';
import { expect, test } from 'vitest';
import { fileReadCapability } from '../src/agent-capabilities/file/read/host.js';
import { createWorkspaceCatalog } from '../src/workspace/catalog.js';
import { origin, setupHarness } from './fixtures/harness.js';

const presetDefinition = {
  name: 'Lifecycle assistant',
  description: '',
  instructions: 'Help with lifecycle tests.',
  capabilities: [],
};

test('migrates legacy workspace and session tables to add pin and archive columns', () => {
  using db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, title TEXT,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      preset_id TEXT NOT NULL, preset_version INTEGER NOT NULL,
      model_id TEXT NOT NULL, effort TEXT NOT NULL, access_mode TEXT NOT NULL,
      model_revision INTEGER NOT NULL DEFAULT 0
    );
  `);
  db.prepare('INSERT INTO workspaces (id, name, path) VALUES (?, ?, ?)').run(
    'ws-legacy',
    'project',
    '/srv/project',
  );

  const catalog = createWorkspaceCatalog(db);
  const preset = catalog.presets.create(presetDefinition);
  db.prepare(
    `INSERT INTO sessions (id, title, workspace_id, preset_id, preset_version, model_id, effort, access_mode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'sess-legacy',
    'Legacy chat',
    'ws-legacy',
    preset.id,
    preset.version,
    'p/m',
    'default',
    'read-only',
  );

  const listed = catalog.list();
  expect(listed.workspaces).toEqual([{ id: 'ws-legacy', name: 'project', path: '/srv/project' }]);
  expect(
    listed.sessions.map(({ id, title, pinnedAt, archivedAt }) => ({
      id,
      title,
      pinnedAt,
      archivedAt,
    })),
  ).toEqual([{ id: 'sess-legacy', title: 'Legacy chat', pinnedAt: null, archivedAt: null }]);
});

test('renames, pins, archives, and restores sessions via PATCH /api/conversations/:id', async (context) => {
  const { prepareWorkspace, createPreset, create, fetch, post, sdk } = await setupHarness(context);
  const workspace = await prepareWorkspace();
  const preset = await createPreset();

  const first = await create(workspace.id, preset.id);
  const second = await create(workspace.id, preset.id);

  const patch = (id: string, body: unknown) =>
    fetch(`${origin}/api/conversations/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  expect((await patch(first.id, {})).status).toBe(400);
  expect((await patch(first.id, { title: '   ' })).status).toBe(400);
  expect((await patch('missing', { title: 'Nope' })).status).toBe(404);

  const renamedRes = await patch(first.id, { title: '  Release notes  ' });
  expect(renamedRes.status).toBe(200);
  expect(sessionSummarySchema.parse(await renamedRes.json()).title).toBe('Release notes');

  const pinnedRes = await patch(first.id, { pinned: true });
  expect(pinnedRes.status).toBe(200);
  const pinned = sessionSummarySchema.parse(await pinnedRes.json());
  expect(pinned.pinnedAt).toEqual(expect.any(String));

  const catalogPinned = conversationCatalogSchema.parse(
    await (await fetch(`${origin}/api/conversations`)).json(),
  );
  expect(catalogPinned.sessions.map(({ id }) => id)).toEqual([first.id, second.id]);

  const archivedRes = await patch(first.id, { archived: true });
  expect(archivedRes.status).toBe(200);
  const archived = sessionSummarySchema.parse(await archivedRes.json());
  expect(archived.archivedAt).toEqual(expect.any(String));
  expect(archived.pinnedAt).toBeNull();

  const activeCatalog = conversationCatalogSchema.parse(
    await (await fetch(`${origin}/api/conversations`)).json(),
  );
  expect(activeCatalog.sessions.map(({ id }) => id)).toEqual([second.id]);

  const allCatalog = conversationCatalogSchema.parse(
    await (await fetch(`${origin}/api/conversations?includeArchived=1`)).json(),
  );
  expect(allCatalog.sessions.map(({ id }) => id)).toContain(first.id);

  const sendArchived = await post(`/api/conversations/${first.id}`, {
    message: { kind: 'user', body: 'Should be blocked' },
  });
  expect(sendArchived.status).toBe(409);

  // Also ensure Flue SDK cannot submit into an archived conversation.
  await expect(
    sdk(first.id).send({
      message: { kind: 'user', body: 'Still blocked' },
      idempotencyKey: crypto.randomUUID(),
    }),
  ).rejects.toThrow();

  const restoredRes = await patch(first.id, { archived: false });
  expect(restoredRes.status).toBe(200);
  const restored = sessionSummarySchema.parse(await restoredRes.json());
  expect(restored.archivedAt).toBeNull();

  const restoredCatalog = conversationCatalogSchema.parse(
    await (await fetch(`${origin}/api/conversations`)).json(),
  );
  expect(restoredCatalog.sessions.map(({ id }) => id)).toContain(first.id);
});

test('permanently deletes only archived sessions and removes their trajectory records', async (context) => {
  const { prepareWorkspace, createPreset, create, fetch, turn } = await setupHarness(context);
  const workspace = await prepareWorkspace();
  const preset = await createPreset();
  const session = await create(workspace.id, preset.id);

  await turn(session.id, 'README.md');
  expect((await fetch(`${origin}/api/conversations/${session.id}/trajectory`)).status).toBe(200);

  expect(
    (await fetch(`${origin}/api/conversations/${session.id}`, { method: 'DELETE' })).status,
  ).toBe(409);

  expect(
    (
      await fetch(`${origin}/api/conversations/${session.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ archived: true }),
      })
    ).status,
  ).toBe(200);

  expect(
    (await fetch(`${origin}/api/conversations/${session.id}`, { method: 'DELETE' })).status,
  ).toBe(204);
  expect(
    (await fetch(`${origin}/api/conversations/${session.id}`, { method: 'DELETE' })).status,
  ).toBe(404);
  expect((await fetch(`${origin}/api/conversations/${session.id}/trajectory`)).status).toBe(404);

  const allCatalog = conversationCatalogSchema.parse(
    await (await fetch(`${origin}/api/conversations?includeArchived=1`)).json(),
  );
  expect(allCatalog.sessions.find(({ id }) => id === session.id)).toBeUndefined();
});

test('removes a workspace softly without touching disk files and restores it when re-added or when a session is restored', async (context) => {
  const { prepareWorkspace, createPreset, create, fetch, post, project } =
    await setupHarness(context);
  const workspace = await prepareWorkspace();
  const preset = await createPreset();
  const session = await create(workspace.id, preset.id);

  const removeRes = await fetch(`${origin}/api/workspaces/${workspace.id}`, { method: 'DELETE' });
  expect(removeRes.status).toBe(204);
  expect(
    (await fetch(`${origin}/api/workspaces/${workspace.id}`, { method: 'DELETE' })).status,
  ).toBe(404);

  // Files on disk are untouched.
  expect(await readFile(join(project, 'README.md'), 'utf8')).toContain('project README');

  const catalog = conversationCatalogSchema.parse(
    await (await fetch(`${origin}/api/conversations`)).json(),
  );
  expect(catalog.workspaces).toEqual([]);
  expect(catalog.sessions).toEqual([]);

  // Restoring a session from a removed workspace restores its parent workspace so it is never orphaned.
  const restoreRes = await fetch(`${origin}/api/conversations/${session.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ archived: false }),
  });
  expect(restoreRes.status).toBe(200);

  const restoredCatalog = conversationCatalogSchema.parse(
    await (await fetch(`${origin}/api/conversations`)).json(),
  );
  expect(restoredCatalog.workspaces.map(({ id }) => id)).toEqual([workspace.id]);
  expect(restoredCatalog.sessions.map(({ id }) => id)).toEqual([session.id]);

  // Removing again and re-adding the same folder restores the workspace row.
  expect(
    (await fetch(`${origin}/api/workspaces/${workspace.id}`, { method: 'DELETE' })).status,
  ).toBe(204);
  const readded = await post('/api/workspaces', { path: project });
  expect(readded.status).toBe(201);
  expect(workspaceSchema.parse(await readded.json()).id).toBe(workspace.id);
});

test('rejects archiving, deleting, or removing workspaces while a session turn is running', async (context) => {
  let enteredTool!: () => void;
  const toolStarted = new Promise<void>((resolve) => {
    enteredTool = resolve;
  });
  let releaseTool!: () => void;
  const toolGate = new Promise<void>((resolve) => {
    releaseTool = resolve;
  });

  const { prepareWorkspace, createPreset, create, fetch, sdk } = await setupHarness(
    context,
    [fileReadCapability],
    async () => {
      enteredTool();
      await toolGate;
    },
  );
  const workspace = await prepareWorkspace();
  const preset = await createPreset(['file.read']);
  const session = await create(workspace.id, preset.id);

  const client = sdk(session.id);
  const receipt = await client.send({
    message: { kind: 'user', body: JSON.stringify({ path: 'README.md' }) },
    idempotencyKey: crypto.randomUUID(),
    signal: context.signal,
  });

  await toolStarted;

  try {
    expect(
      (
        await fetch(`${origin}/api/conversations/${session.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ archived: true }),
        })
      ).status,
    ).toBe(409);

    expect(
      (await fetch(`${origin}/api/conversations/${session.id}`, { method: 'DELETE' })).status,
    ).toBe(409);

    expect(
      (await fetch(`${origin}/api/workspaces/${workspace.id}`, { method: 'DELETE' })).status,
    ).toBe(409);
  } finally {
    releaseTool();
  }

  await client.wait(receipt, { signal: context.signal });

  expect(
    (
      await fetch(`${origin}/api/conversations/${session.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ archived: true }),
      })
    ).status,
  ).toBe(200);
});
