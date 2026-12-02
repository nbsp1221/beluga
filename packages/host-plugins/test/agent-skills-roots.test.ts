import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  AGENT_SKILLS_PATH,
  agentSkillsCapabilityId,
  productRoutes,
  skillListingSchema,
  trajectoryModelInputResponseSchema,
} from '@workspace/protocol/host';
import { expect, test, vi } from 'vitest';
import { linkDirectory, origin, readTrajectory, setupHarness } from './fixtures/harness.js';

async function writeSkill(root: string, name: string, marker: string, flags = '') {
  const folder = join(root, name);
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, 'SKILL.md'),
    `---\nname: "${name}"\ndescription: Find ${name}\n${flags}---\n\n${marker}\n`,
  );
  return folder;
}

async function submit(harness: Awaited<ReturnType<typeof setupHarness>>, id: string, body: string) {
  const client = harness.sdk(id);
  const start = harness.observed.length;
  const receipt = await client.send({ message: { kind: 'user', body } });
  await client.wait(receipt, { signal: AbortSignal.timeout(10_000) });
  return harness.observed.slice(start);
}

test('prefers the Git root skill when working in a nested folder', async (context) => {
  const warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  context.onTestFinished(() => {
    warnings.mockRestore();
  });
  const harness = await setupHarness(context);
  const global = dirname(harness.databasePath);
  const shared = join(global, 'home', '.agents', 'skills');
  const host = join(global, 'skills');
  const project = join(harness.project, '.agents', 'skills');
  const nested = join(harness.project, 'docs', '.agents', 'skills');
  await writeFile(join(harness.project, '.git'), 'gitdir: /test/worktree');
  const hostReview = await writeSkill(host, 'review', 'HOST_BODY');
  await writeSkill(shared, 'review', 'SHARED_BODY');
  const projectReview = await writeSkill(project, 'review', 'PROJECT_BODY');
  await writeSkill(nested, 'review', 'NESTED_BODY');
  const outside = await writeSkill(join(harness.other, 'other-skills'), 'linked', 'OUTSIDE_BODY');
  const linked = join(project, 'linked');
  await linkDirectory(outside, linked);

  await harness.prepareWorkspace();
  const workspace = await harness.registerWorkspace(join(harness.project, 'docs'));
  const preset = await harness.createPreset([agentSkillsCapabilityId]);
  const session = await harness.create(workspace.id, preset.id);
  const automatic = await submit(
    harness,
    session.id,
    JSON.stringify({ tool: 'skill', name: 'review' }),
  );
  expect(automatic[0].instructions).toContain('- review: Find review');
  expect(automatic[0].instructions).not.toContain('linked');
  expect(automatic[0].skillInstructions).toBe('');
  expect(automatic[0].toolNames.sort()).toEqual(['skill', 'task']);
  expect(JSON.stringify(automatic.at(-1)?.result?.content)).toContain('PROJECT_BODY');
  expect(JSON.stringify(automatic.at(-1)?.result?.content)).not.toMatch(
    /HOST_BODY|SHARED_BODY|NESTED_BODY/,
  );
  expect(warnings).toHaveBeenCalledWith(
    expect.stringContaining(
      `uses ${join(projectReview, 'SKILL.md')}; shadowed ${join(hostReview, 'SKILL.md')}`,
    ),
  );
  expect(warnings).toHaveBeenCalledWith(
    expect.stringContaining(`${linked}: outside the project boundary.`),
  );
  const [turn] = await readTrajectory(
    harness.fetch(`${origin}/api/conversations/${session.id}/trajectory`),
  );
  const applied = turn.records.findLast(
    (record) => record.kind === 'assistant' && record.purpose === 'agent',
  );
  if (!applied) {
    throw new Error('Expected a model request for the loaded skill.');
  }
  const inputPath = productRoutes.modelInput.path
    .replace(':id', session.id)
    .replace(':submissionId', turn.id)
    .replace(':modelId', applied.id);
  const inputResponse = await harness.fetch(origin + inputPath);
  expect(inputResponse.ok).toBe(true);
  const input = trajectoryModelInputResponseSchema.parse(await inputResponse.json());
  expect(JSON.stringify(input.messages)).toContain('PROJECT_BODY');
  const repeated = await submit(
    harness,
    session.id,
    JSON.stringify({ tool: 'skill', name: 'review' }),
  );
  expect(JSON.stringify(repeated.at(-1)?.result?.content)).toContain('PROJECT_BODY');
  await writeSkill(project, 'review', 'EDITED_BODY');
  const edited = (await submit(harness, session.id, '/review check changes'))[0];
  expect(edited.skillInstructions.match(/EDITED_BODY/g)).toHaveLength(1);
  await rm(projectReview, { recursive: true });
  const [fallback] = await submit(harness, session.id, '/review now use the Host');
  expect(fallback.skillInstructions.match(/HOST_BODY/g)).toHaveLength(1);
});

test('reuses a complete discovery for the slash words in a submission', async (context) => {
  const warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  context.onTestFinished(() => warnings.mockRestore());
  const harness = await setupHarness(context);
  const root = join(harness.project, '.agents', 'skills');
  await mkdir(dirname(root), { recursive: true });
  await linkDirectory(harness.other, root);
  await writeSkill(join(dirname(harness.databasePath), 'skills'), 'review', 'REVIEW_BODY');
  const workspace = await harness.prepareWorkspace();
  const preset = await harness.createPreset([agentSkillsCapabilityId]);
  const { id } = await harness.create(workspace.id, preset.id);
  const response = await harness.fetch(`${origin}${AGENT_SKILLS_PATH}?sessionId=${id}`);
  expect(skillListingSchema.parse(await response.json())).toMatchObject({ incomplete: false });
  warnings.mockClear();

  const words = Array.from({ length: 50 }, (_, index) => `/unknown-${index}`).join(' ');
  const [request] = await submit(harness, id, `Use /review for ${words}`);
  expect(request.skillInstructions).toContain('REVIEW_BODY');
  const rootChecks = warnings.mock.calls.filter(([message]) =>
    String(message).includes('outside the project boundary'),
  );
  expect(rootChecks).toHaveLength(2);
});

test('reports mismatched metadata and keeps discovery inside the approved roots', async (context) => {
  const warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  context.onTestFinished(() => warnings.mockRestore());
  const harness = await setupHarness(context);
  const catalog = join(harness.project, '.agents', 'skills');
  const invalid = await writeSkill(catalog, 'mismatched', 'INVALID_BODY');
  await writeFile(
    join(invalid, 'SKILL.md'),
    '---\nname: different\ndescription: Mismatch\n---\n\nINVALID_BODY',
  );
  await writeSkill(catalog, 'dot.name', 'NONSTANDARD_NAME');
  const other = await writeSkill(join(harness.other, 'skills'), 'linked', 'BOUNDARY_BODY');
  await linkDirectory(other, join(catalog, 'linked'));
  const workspace = await harness.prepareWorkspace();
  const { id } = await harness.create(
    workspace.id,
    (await harness.createPreset([agentSkillsCapabilityId])).id,
  );
  const response = await harness.fetch(`${origin}${AGENT_SKILLS_PATH}?sessionId=${id}`);
  expect(skillListingSchema.parse(await response.json())).toEqual({ items: [], incomplete: true });
  for (const name of ['mismatched', 'different', 'dot.name', 'linked']) {
    expect((await submit(harness, id, `/${name}`))[0].skillInstructions).toBe('');
  }
});
