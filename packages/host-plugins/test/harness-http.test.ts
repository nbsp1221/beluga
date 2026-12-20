import { mkdir, rename, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  type RunSettings,
  conversationCatalogSchema,
  providerSettingsSchema,
  sessionSummarySchema,
  workspaceFileListingSchema,
} from '@workspace/protocol/host';
import { expect, test } from 'vitest';
import { fileReadCapability } from '../src/agent-capabilities/file/read/host.js';
import { fileWriteCapability } from '../src/agent-capabilities/file/write/host.js';
import { origin, setupHarness } from './fixtures/harness.js';

test('requires authentication before accessing conversations or agent presets', async (context) => {
  const { fetch, post } = await setupHarness(context);
  expect((await post('/api/conversations', {})).status).toBe(401);
  expect((await fetch(origin + '/api/agent-presets')).status).toBe(401);
  expect((await post('/api/agent-presets', {})).status).toBe(401);
});

test('starts with no default model configured', async (context) => {
  const { fetch, login } = await setupHarness(context);
  await login();
  const emptyModels = providerSettingsSchema.parse(
    await (await fetch(origin + '/api/providers')).json(),
  );
  expect(emptyModels.defaultModel).toBe(null);
});

test('persists the selected model and effort for a conversation', async (context) => {
  const { prepareWorkspace, createPreset, fetch, post, turn, restart } =
    await setupHarness(context);
  const workspace = await prepareWorkspace();
  const preset = await createPreset();
  const initialRunSettings = { model: 'test-read/fixture', effort: 'high' };
  const response = await post('/api/conversations', {
    workspaceId: workspace.id,
    agentPresetId: preset.id,
    runSettings: initialRunSettings,
  });
  expect(response.status).toBe(201);
  const plain = sessionSummarySchema.parse(await response.json());
  expect(plain.runSettings).toEqual(initialRunSettings);
  const initialRun = (await turn(plain.id, 'hello'))[0];
  expect(initialRun.model).toBe('fixture');
  expect(initialRun.effort).toBe('high');

  const runSettingsPath = `${origin}/api/conversations/${plain.id}/run-settings`;

  const changeSettings = (settings: RunSettings) =>
    fetch(runSettingsPath, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(settings),
    });

  expect((await changeSettings({ model: 'test-read/alternate', effort: 'high' })).status).toBe(400);

  const nextRunSettings: RunSettings = { model: 'test-read/alternate', effort: 'low' };
  expect((await changeSettings(nextRunSettings)).status).toBe(200);
  const changedRun = (await turn(plain.id, 'hello again'))[0];
  expect(changedRun.model).toBe('alternate');
  expect(changedRun.effort).toBe('low');
  await restart();
  const reopened = conversationCatalogSchema.parse(
    await (await fetch(origin + '/api/conversations')).json(),
  );
  expect(reopened.sessions.find(({ id }) => id === plain.id)?.runSettings).toEqual(nextRunSettings);
});

test('returns a JSON activity snapshot when Accept requests application/json', async (context) => {
  const { fetch, login } = await setupHarness(context);
  await login();
  const response = await fetch(origin + '/api/conversations/activity', {
    headers: { Accept: 'application/json' },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('application/json');
  expect(await response.json()).toEqual({});
});

test('persists default access mode and applies preset-safe fallback when creating conversations', async (context) => {
  const { prepareWorkspace, createPreset, fetch, post, restart } = await setupHarness(context, [
    fileReadCapability,
    fileWriteCapability,
  ]);
  const workspace = await prepareWorkspace();
  const readOnlyPreset = await createPreset(['file.read']);
  const writePreset = await createPreset(['file.read', 'file.write']);

  const update = await fetch(origin + '/api/conversations/default-access-mode', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'workspace-write' }),
  });
  expect(update.status).toBe(200);
  expect(await update.json()).toEqual({ mode: 'workspace-write' });

  await restart();
  const catalog = conversationCatalogSchema.parse(
    await (await fetch(origin + '/api/conversations')).json(),
  );
  expect(catalog.defaultAccessMode).toBe('workspace-write');

  const writeSession = sessionSummarySchema.parse(
    await (
      await post('/api/conversations', {
        workspaceId: workspace.id,
        agentPresetId: writePreset.id,
        runSettings: { model: 'test-read/fixture', effort: 'default' },
      })
    ).json(),
  );
  expect(writeSession.accessMode).toBe('workspace-write');

  const fallbackSession = sessionSummarySchema.parse(
    await (
      await post('/api/conversations', {
        workspaceId: workspace.id,
        agentPresetId: readOnlyPreset.id,
        runSettings: { model: 'test-read/fixture', effort: 'default' },
      })
    ).json(),
  );
  expect(fallbackSession.accessMode).toBe('read-only');
});

test('lists and filters workspace files over authenticated workspace route', async (context) => {
  const { prepareWorkspace, fetch } = await setupHarness(context);
  const workspace = await prepareWorkspace();
  await writeFile(join(workspace.path, 'alpha.ts'), 'export const a = 1;\n');
  await writeFile(join(workspace.path, 'beta.md'), '# Beta\n');

  const res = await fetch(
    `${origin}/api/workspaces/${encodeURIComponent(workspace.id)}/files?q=alpha`,
  );
  expect(res.status).toBe(200);
  const listing = workspaceFileListingSchema.parse(await res.json());
  expect(listing.items.map((item) => item.path)).toContain('alpha.ts');

  const missing = await fetch(`${origin}/api/workspaces/unknown/files`);
  expect(missing.status).toBe(404);
});

test('rejects workspace file lookup with 409 when the registered folder is redirected', async (context) => {
  const { prepareWorkspace, fetch } = await setupHarness(context);
  const workspace = await prepareWorkspace();
  const replacement = join(dirname(workspace.path), 'replacement-dir');
  await mkdir(replacement, { recursive: true });
  await writeFile(join(replacement, 'other-only.md'), '# Other\n');
  await rename(workspace.path, `${workspace.path}-moved`);
  await symlink(replacement, workspace.path, process.platform === 'win32' ? 'junction' : 'dir');

  const res = await fetch(`${origin}/api/workspaces/${encodeURIComponent(workspace.id)}/files`);
  expect(res.status).toBe(409);
});

test('rejects idempotent session creation retry with 409 when accessMode or runSettings differ', async (context) => {
  const { prepareWorkspace, createPreset, post } = await setupHarness(context, [
    fileReadCapability,
    fileWriteCapability,
  ]);
  const workspace = await prepareWorkspace();
  const preset = await createPreset(['file.read', 'file.write']);

  const id = crypto.randomUUID();
  const initialPayload = {
    id,
    workspaceId: workspace.id,
    agentPresetId: preset.id,
    agentPresetVersion: preset.version,
    runSettings: { model: 'test-read/fixture', effort: 'default' as const },
    accessMode: 'workspace-write' as const,
  };

  const created = await post('/api/conversations', initialPayload);
  expect(created.status).toBe(201);

  // Exact same configuration is replayed idempotently with 201.
  const replay = await post('/api/conversations', initialPayload);
  expect(replay.status).toBe(201);

  // Lowered accessMode for the same committed id must be rejected with 409 instead of returning 201.
  const changedAccess = await post('/api/conversations', {
    ...initialPayload,
    accessMode: 'read-only',
  });
  expect(changedAccess.status).toBe(409);

  // Changed runSettings for the same committed id must also be rejected with 409.
  const changedModel = await post('/api/conversations', {
    ...initialPayload,
    runSettings: { model: 'test-read/fixture', effort: 'high' },
  });
  expect(changedModel.status).toBe(409);
});
