import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createExtensionTestHarness } from '@unbrained/pm-cli/sdk/testing';
import extension from '../dist/index.js';
import type { UnitResult } from '../dist/index.js';
import { fixture } from './helpers.ts';

/** Write package settings without altering the initialized core settings. */
async function writeUnitSection(pmRoot: string, unit: unknown): Promise<void> {
  const path = join(pmRoot, 'settings.json');
  const settings = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  await writeFile(path, JSON.stringify({ ...settings, unit }));
}

test('directory host reads a stored unit section', async t => {
  const { host, pmRoot } = await fixture(t, false);
  const unit = { output_budget: 2400 };
  await writeUnitSection(pmRoot, unit);
  const settingsPath = join(pmRoot, 'settings.json');
  const before = await readFile(settingsPath, 'utf8');
  assert.deepEqual(await host.settings?.(), unit);
  assert.equal(await readFile(settingsPath, 'utf8'), before);
});

test('directory and command hosts use defaults for missing and empty unit sections', async t => {
  const { host, id, pmRoot } = await fixture(t);
  const ext = await createExtensionTestHarness(extension, { capabilities: ['commands', 'schema', 'renderers'] });
  t.after(() => ext.deactivate());
  for (const section of [undefined, {}]) {
    if (section !== undefined) await writeUnitSection(pmRoot, section);
    assert.deepEqual(await host.settings?.(), { output_budget: 1600 });
    const execution = await ext.runCommand({ command: 'unit packet', args: [id], pmRoot });
    assert.equal((execution.result as UnitResult).ok, true);
  }

  await writeUnitSection(pmRoot, { output_budget: '1' });
  assert.deepEqual(await host.settings?.(), { output_budget: 1 });
  const execution = await ext.runCommand({ command: 'unit packet', args: [id], pmRoot });
  assert.equal((execution.result as UnitResult).refusal?.code, 'output_budget');
});

test('directory and command hosts refuse malformed unit sections with settings guidance', async t => {
  const { host, id, pmRoot } = await fixture(t);
  const ext = await createExtensionTestHarness(extension, { capabilities: ['commands', 'schema', 'renderers'] });
  t.after(() => ext.deactivate());
  for (const section of [null, [], { unsupported: true }, { output_budget: 0 }, { output_budget: 8193 }]) {
    await writeUnitSection(pmRoot, section);
    await assert.rejects(async () => host.settings?.(), { code: 'settings_section_invalid', message: /unit.*settings\.json/ });
    const execution = await ext.runCommand({ command: 'unit packet', args: [id], pmRoot });
    const result = execution.result as UnitResult;
    assert.equal(result.ok, false);
    assert.match(result.refusal?.message ?? '', /unit.*settings\.json/);
  }
});
