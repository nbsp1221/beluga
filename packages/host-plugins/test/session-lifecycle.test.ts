import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  conversationActivitySchema,
  conversationCatalogSchema,
  sessionSummarySchema,
  workspaceSchema,
} from '@workspace/protocol/host';
import { expect, test, vi } from 'vitest';
import { fileReadCapability } from '../src/agent-capabilities/file/read/host.js';
import { createWorkspaceCatalog } from '../src/workspace/catalog.js';
import { origin, readTrajectory, setupHarness } from './fixtures/harness.js';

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
    listed.sessions.map(({ id, title, createdOrder, pinnedAt, archivedAt }) => ({
      id,
      title,
      createdOrder,
      pinnedAt,
      archivedAt,
    })),
  ).toEqual([
    { id: 'sess-legacy', title: 'Legacy chat', createdOrder: 1, pinnedAt: null, archivedAt: null },
  ]);

  // Existing v1 and v2 catalog databases migrate cleanly to v3 with cleanup_completed_at.
  using v1Db = new DatabaseSync(':memory:');
  createWorkspaceCatalog(v1Db);
  v1Db.exec('DROP TABLE deleted_sessions; PRAGMA user_version = 1;');
  const migratedFromV1 = createWorkspaceCatalog(v1Db);
  expect(migratedFromV1.isSessionDeleted('never-deleted')).toBe(false);
  expect(v1Db.prepare('PRAGMA user_version').get()?.user_version).toBe(3);

  using v2Db = new DatabaseSync(':memory:');
  createWorkspaceCatalog(v2Db);
  v2Db.exec(`
    DROP TABLE deleted_sessions;
    CREATE TABLE deleted_sessions (id TEXT PRIMARY KEY, deleted_at TEXT NOT NULL);
    INSERT INTO deleted_sessions (id, deleted_at) VALUES ('old-deleted', '2026-12-23T00:00:00.000Z');
    PRAGMA user_version = 2;
  `);
  const migratedFromV2 = createWorkspaceCatalog(v2Db);
  expect(migratedFromV2.isSessionDeleted('old-deleted')).toBe(true);
  expect(migratedFromV2.hasPendingDeletion('old-deleted')).toBe(false);
  expect(v2Db.prepare('PRAGMA user_version').get()?.user_version).toBe(3);
});

test('renames, pins, archives, and restores sessions with stable createdOrder in a single catalog', async (context) => {
  const { prepareWorkspace, createPreset, create, fetch, post, sdk } = await setupHarness(context);
  const workspace = await prepareWorkspace();
  const preset = await createPreset();

  const first = await create(workspace.id, preset.id);
  const second = await create(workspace.id, preset.id);
  expect(second.createdOrder).toBeGreaterThan(first.createdOrder ?? 0);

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

  const unpinnedRes = await patch(first.id, { pinned: false });
  expect(unpinnedRes.status).toBe(200);
  const catalogUnpinned = conversationCatalogSchema.parse(
    await (await fetch(`${origin}/api/conversations`)).json(),
  );
  expect(catalogUnpinned.sessions.map(({ id }) => id)).toEqual([second.id, first.id]);

  const archivedRes = await patch(first.id, { archived: true });
  expect(archivedRes.status).toBe(200);
  const archived = sessionSummarySchema.parse(await archivedRes.json());
  expect(archived.archivedAt).toEqual(expect.any(String));
  expect(archived.pinnedAt).toBeNull();

  // Single catalog includes both active and archived summaries.
  const catalogAfterArchive = conversationCatalogSchema.parse(
    await (await fetch(`${origin}/api/conversations`)).json(),
  );
  expect(
    catalogAfterArchive.sessions.map(({ id, archivedAt }) => ({
      id,
      archived: Boolean(archivedAt),
    })),
  ).toEqual([
    { id: second.id, archived: false },
    { id: first.id, archived: true },
  ]);

  const sendArchived = await post(`/api/conversations/${first.id}`, {
    message: { kind: 'user', body: 'Should be blocked' },
  });
  expect(sendArchived.status).toBe(409);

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
  expect(
    catalog.sessions.map(({ id, archivedAt }) => ({ id, archived: Boolean(archivedAt) })),
  ).toEqual([{ id: session.id, archived: true }]);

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
  expect(restoredCatalog.sessions.map(({ id, archivedAt }) => ({ id, archivedAt }))).toEqual([
    { id: session.id, archivedAt: null },
  ]);

  // Removing again and re-adding the same folder restores the workspace row.
  expect(
    (await fetch(`${origin}/api/workspaces/${workspace.id}`, { method: 'DELETE' })).status,
  ).toBe(204);
  const readded = await post('/api/workspaces', { path: project });
  expect(readded.status).toBe(201);
  expect(workspaceSchema.parse(await readded.json()).id).toBe(workspace.id);
});

test('rejects archiving or removing workspaces while a session turn is running', async (context) => {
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

test('blocks message dispatch when a session is archived after initial validation', async (context) => {
  const { prepareWorkspace, createPreset, create, fetch, observed, getRuntime } =
    await setupHarness(context);
  const workspace = await prepareWorkspace();
  const preset = await createPreset();
  const session = await create(workspace.id, preset.id);

  // Pause inside providers.supportsRunSettings (after the first archivedAt check,
  // before parseUserSubmission / presetRouter.fetch) so this test only passes with
  // the post-parse synchronous recheck.
  const providers = getRuntime().get('hostModelProviders');
  let reachedCheck!: () => void;
  const checkStarted = new Promise<void>((resolve) => {
    reachedCheck = resolve;
  });
  let releaseCheck!: () => void;
  const checkGate = new Promise<void>((resolve) => {
    releaseCheck = resolve;
  });

  const spy = vi.spyOn(providers, 'supportsRunSettings').mockImplementationOnce(async () => {
    reachedCheck();
    await checkGate;
    return true;
  });
  context.onTestFinished(() => spy.mockRestore());

  const body = JSON.stringify({
    kind: 'user',
    body: JSON.stringify({ path: 'README.md' }),
  });

  const sendPromise = fetch(`${origin}/api/conversations/${session.id}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': crypto.randomUUID(),
    },
    body,
  });

  await checkStarted;

  const archiveRes = await fetch(`${origin}/api/conversations/${session.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ archived: true }),
  });
  expect(archiveRes.status).toBe(200);

  releaseCheck();
  const sendRes = await sendPromise;
  expect(sendRes.status).toBe(409);
  expect(observed).toHaveLength(0);
});

test('rejects session creation when the workspace is removed during async folder validation', async (context) => {
  const { prepareWorkspace, createPreset, fetch, post, getRuntime } = await setupHarness(context);
  const workspace = await prepareWorkspace();
  const preset = await createPreset();

  const catalog = getRuntime().get('workspaceCatalog');
  let enteredValidation!: () => void;
  const validationStarted = new Promise<void>((resolve) => {
    enteredValidation = resolve;
  });
  let releaseValidation!: () => void;
  const validationGate = new Promise<void>((resolve) => {
    releaseValidation = resolve;
  });

  const spy = vi.spyOn(catalog, 'canStartSession').mockImplementationOnce(async () => {
    enteredValidation();
    await validationGate;
    return true;
  });
  context.onTestFinished(() => spy.mockRestore());

  const createPromise = post('/api/conversations', {
    workspaceId: workspace.id,
    agentPresetId: preset.id,
  });

  await validationStarted;
  expect(
    (await fetch(`${origin}/api/workspaces/${workspace.id}`, { method: 'DELETE' })).status,
  ).toBe(204);
  releaseValidation();

  expect((await createPromise).status).toBe(404);
  const listed = conversationCatalogSchema.parse(
    await (await fetch(`${origin}/api/conversations`)).json(),
  );
  expect(listed.workspaces).toEqual([]);
  expect(listed.sessions).toEqual([]);
});

test('archiving and restoring a previously failed session clears its stale failure activity', async (context) => {
  const { prepareWorkspace, createPreset, create, fetch, sdk } = await setupHarness(
    context,
    [fileReadCapability],
    () => Promise.reject(new Error('Simulated failure')),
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
  await client.wait(receipt, { signal: context.signal }).catch(() => undefined);

  const readActivity = async () => {
    const res = await fetch(`${origin}/api/conversations/activity`, {
      headers: { Accept: 'application/json' },
    });
    expect(res.status).toBe(200);
    return conversationActivitySchema.parse(await res.json());
  };

  expect((await readActivity())[session.id]?.lastFailure).toBeTruthy();

  expect(
    (
      await fetch(`${origin}/api/conversations/${session.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ archived: true }),
      })
    ).status,
  ).toBe(200);
  expect((await readActivity())[session.id]).toBeUndefined();

  expect(
    (
      await fetch(`${origin}/api/conversations/${session.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ archived: false }),
      })
    ).status,
  ).toBe(200);
  expect((await readActivity())[session.id]?.lastFailure).toBeUndefined();
});

test('marks active sessions manually unread and permanently deletes archived sessions', async (context) => {
  const { prepareWorkspace, createPreset, create, fetch } = await setupHarness(context);
  const workspace = await prepareWorkspace();
  const preset = await createPreset();
  const session = await create(workspace.id, preset.id);

  const readActivity = async () => {
    const res = await fetch(`${origin}/api/conversations/activity`, {
      headers: { Accept: 'application/json' },
    });
    expect(res.status).toBe(200);
    return conversationActivitySchema.parse(await res.json());
  };

  // Mark active session unread -> appears in activity stream with manual marker.
  expect(
    (await fetch(`${origin}/api/conversations/${session.id}/unread`, { method: 'PUT' })).status,
  ).toBe(204);
  expect((await readActivity())[session.id]?.unreadCompletion).toBe('manual');

  // Acknowledge clears manual unread.
  expect(
    (
      await fetch(`${origin}/api/conversations/${session.id}/read`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ submissionId: 'manual' }),
      })
    ).status,
  ).toBe(204);
  expect((await readActivity())[session.id]?.unreadCompletion).toBeUndefined();

  // Deleting an active session is rejected with 409.
  expect(
    (await fetch(`${origin}/api/conversations/${session.id}`, { method: 'DELETE' })).status,
  ).toBe(409);

  // Archive first: marking archived unread is 409, permanent delete succeeds with 204.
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
    (await fetch(`${origin}/api/conversations/${session.id}/unread`, { method: 'PUT' })).status,
  ).toBe(409);

  expect(
    (await fetch(`${origin}/api/conversations/${session.id}`, { method: 'DELETE' })).status,
  ).toBe(204);
  expect(
    (await fetch(`${origin}/api/conversations/${session.id}`, { method: 'DELETE' })).status,
  ).toBe(404);

  const catalog = conversationCatalogSchema.parse(
    await (await fetch(`${origin}/api/conversations`)).json(),
  );
  expect(catalog.sessions.find(({ id }) => id === session.id)).toBeUndefined();
});

test('permanent deletion protects Trajectory on catalog failure, recovers Trajectory cleanup on retry/restart, GCs orphan inputs, and rejects concurrent UUID reuse with 409', async (context) => {
  const {
    databasePath,
    prepareWorkspace,
    createPreset,
    create,
    post,
    fetch,
    turn,
    restart,
    getRuntime,
  } = await setupHarness(context);
  const workspace = await prepareWorkspace();
  const preset = await createPreset(['file.read']);
  const first = await create(workspace.id, preset.id);
  const second = await create(workspace.id, preset.id);
  const third = await create(workspace.id, preset.id);

  // Run distinct turns so each session has unique model input content while sharing tools.
  await turn(first.id, 'README.md');
  await turn(second.id, 'docs/notes.txt');
  await turn(third.id, 'README.md');

  const archive = (id: string) =>
    fetch(`${origin}/api/conversations/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ archived: true }),
    });

  expect((await archive(first.id)).status).toBe(200);
  expect((await archive(third.id)).status).toBe(200);

  const catalogPath = `${databasePath}.catalog`;
  const trajectoryPath = `${databasePath}.trajectory`;

  const readInputValues = () => {
    using db = new DatabaseSync(trajectoryPath);
    return db
      .prepare('SELECT value FROM trajectory_input_content')
      .all()
      .map((row) => String(row.value));
  };

  // 1. A failed catalog DELETE must return 500 and leave Trajectory completely intact for restoration.
  {
    using db = new DatabaseSync(catalogPath);
    db.exec(`
      CREATE TRIGGER block_session_delete BEFORE DELETE ON sessions
      BEGIN
        SELECT RAISE(ABORT, 'simulated catalog failure');
      END;
    `);
  }
  expect(
    (await fetch(`${origin}/api/conversations/${first.id}`, { method: 'DELETE' })).status,
  ).toBe(500);
  {
    using db = new DatabaseSync(catalogPath);
    db.exec('DROP TRIGGER block_session_delete;');
  }
  expect(
    await readTrajectory(fetch(`${origin}/api/conversations/${first.id}/trajectory`)),
  ).toHaveLength(1);

  // 2. A failed Trajectory DELETE after catalog commit returns 500, tombstones the ID, and recovers on retry DELETE -> 204.
  {
    using db = new DatabaseSync(trajectoryPath);
    db.exec(`
      CREATE TRIGGER block_turn_delete BEFORE DELETE ON trajectory_turn
      BEGIN
        SELECT RAISE(ABORT, 'simulated trajectory failure');
      END;
    `);
  }
  const failedFirstDelete = await fetch(`${origin}/api/conversations/${first.id}`, {
    method: 'DELETE',
  });
  expect(failedFirstDelete.status).toBe(500);
  expect(await failedFirstDelete.json()).toEqual({
    error:
      'Conversation was removed, but execution history cleanup did not finish. Retry deletion or restart the Host to finish cleanup.',
  });
  expect(
    (await fetch(`${origin}/api/conversations/${third.id}`, { method: 'DELETE' })).status,
  ).toBe(500);

  // Drop failure trigger: retry DELETE on first finishes cleanly (204), then repeats return 404.
  {
    using db = new DatabaseSync(trajectoryPath);
    db.exec('DROP TRIGGER block_turn_delete;');
  }
  expect(
    (await fetch(`${origin}/api/conversations/${first.id}`, { method: 'DELETE' })).status,
  ).toBe(204);
  expect(
    (await fetch(`${origin}/api/conversations/${first.id}`, { method: 'DELETE' })).status,
  ).toBe(404);

  // 3. Restart automatically sweeps pending Trajectory cleanup for third, GCing README.md while preserving docs/notes.txt.
  await restart();
  const remainingInputs = readInputValues();
  expect(remainingInputs.some((value) => value.includes('README.md'))).toBe(false);
  expect(remainingInputs.some((value) => value.includes('docs/notes.txt'))).toBe(true);
  expect(
    (await fetch(`${origin}/api/conversations/${third.id}`, { method: 'DELETE' })).status,
  ).toBe(404);

  // 4. Reusing a deleted UUID returns 409 immediately and even when overlapping a concurrent deletion during async validation.
  expect(
    (
      await post('/api/conversations', {
        id: first.id,
        workspaceId: workspace.id,
        agentPresetId: preset.id,
      })
    ).status,
  ).toBe(409);

  const raceId = crypto.randomUUID();
  const catalog = getRuntime().get('workspaceCatalog');
  let releaseValidation!: () => void;
  const validationGate = new Promise<void>((resolve) => {
    releaseValidation = resolve;
  });
  let pausedOnce = false;
  const originalCanStart = catalog.canStartSession;
  vi.spyOn(catalog, 'canStartSession').mockImplementation(async (ws) => {
    if (!pausedOnce) {
      pausedOnce = true;
      await validationGate;
    }
    return originalCanStart(ws);
  });

  const pausedCreate = post('/api/conversations', {
    id: raceId,
    workspaceId: workspace.id,
    agentPresetId: preset.id,
  });
  await vi.waitFor(() => expect(pausedOnce).toBe(true));
  expect(
    (
      await post('/api/conversations', {
        id: raceId,
        workspaceId: workspace.id,
        agentPresetId: preset.id,
      })
    ).status,
  ).toBe(201);
  expect((await archive(raceId)).status).toBe(200);
  expect((await fetch(`${origin}/api/conversations/${raceId}`, { method: 'DELETE' })).status).toBe(
    204,
  );

  releaseValidation();
  expect((await pausedCreate).status).toBe(409);
});

test('startup recovery commits Trajectory backfill once across multiple failing tombstones and stops early if backfill itself fails', async (context) => {
  const { databasePath, prepareWorkspace, createPreset, create, fetch, turn, restart } =
    await setupHarness(context);
  const workspace = await prepareWorkspace();
  const preset = await createPreset(['file.read']);
  const first = await create(workspace.id, preset.id);
  const second = await create(workspace.id, preset.id);
  const third = await create(workspace.id, preset.id);

  await turn(first.id, 'README.md');
  await turn(second.id, 'README.md');
  await turn(third.id, 'docs/notes.txt');

  const archive = (id: string) =>
    fetch(`${origin}/api/conversations/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ archived: true }),
    });

  expect((await archive(first.id)).status).toBe(200);
  expect((await archive(second.id)).status).toBe(200);

  const trajectoryPath = `${databasePath}.trajectory`;
  const catalogPath = `${databasePath}.catalog`;

  // Fail both deletions so two pending tombstones remain in deleted_sessions.
  {
    using db = new DatabaseSync(trajectoryPath);
    db.exec(`
      CREATE TRIGGER block_turn_delete BEFORE DELETE ON trajectory_turn
      BEGIN
        SELECT RAISE(ABORT, 'simulated turn delete failure');
      END;
    `);
  }
  expect(
    (await fetch(`${origin}/api/conversations/${first.id}`, { method: 'DELETE' })).status,
  ).toBe(500);
  expect(
    (await fetch(`${origin}/api/conversations/${second.id}`, { method: 'DELETE' })).status,
  ).toBe(500);

  // 1. Reset to un-backfilled v3 and block backfill itself: startup must abort after 1 attempt, not retry per tombstone.
  {
    using db = new DatabaseSync(trajectoryPath);
    db.exec(`
      DELETE FROM trajectory_input_ref;
      UPDATE trajectory_meta SET value = '0' WHERE key = 'input_ref_backfilled';
      CREATE TRIGGER block_backfill BEFORE INSERT ON trajectory_input_ref
      BEGIN
        SELECT RAISE(ABORT, 'simulated backfill failure');
      END;
    `);
  }
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  context.onTestFinished(() => errorSpy.mockRestore());
  await restart();
  const backfillLogs = errorSpy.mock.calls.filter(
    (call) =>
      call[0] === 'Could not finish pending Trajectory cleanup' &&
      call[1] === 'TrajectoryBackfillError',
  );
  expect(backfillLogs).toHaveLength(1);
  {
    using db = new DatabaseSync(trajectoryPath);
    expect(
      db.prepare("SELECT value FROM trajectory_meta WHERE key = 'input_ref_backfilled'").get()
        ?.value,
    ).toBe('0');
    db.exec('DROP TRIGGER block_backfill;');
  }

  // 2. With backfill allowed while turn deletion still fails for both tombstones,
  //    backfill commits once on the first tombstone and stays '1' instead of repeating.
  errorSpy.mockClear();
  await restart();
  {
    using db = new DatabaseSync(trajectoryPath);
    expect(
      db.prepare("SELECT value FROM trajectory_meta WHERE key = 'input_ref_backfilled'").get()
        ?.value,
    ).toBe('1');
    expect(
      Number(db.prepare('SELECT count(*) AS count FROM trajectory_input_ref').get()?.count ?? 0),
    ).toBeGreaterThan(0);
    db.exec('DROP TRIGGER block_turn_delete;');
  }
  {
    using db = new DatabaseSync(catalogPath);
    expect(
      db
        .prepare('SELECT id FROM deleted_sessions WHERE cleanup_completed_at IS NULL')
        .all()
        .map((row) => String(row.id)),
    ).toHaveLength(2);
  }

  // 3. Once the turn-delete failure clears, restart finishes both pending cleanups cleanly.
  await restart();
  {
    using db = new DatabaseSync(catalogPath);
    expect(
      db.prepare('SELECT id FROM deleted_sessions WHERE cleanup_completed_at IS NULL').all(),
    ).toHaveLength(0);
  }
  {
    using db = new DatabaseSync(trajectoryPath);
    const values = db
      .prepare('SELECT value FROM trajectory_input_content')
      .all()
      .map((row) => String(row.value));
    expect(values.some((value) => value.includes('README.md'))).toBe(false);
    expect(values.some((value) => value.includes('docs/notes.txt'))).toBe(true);
  }
});
