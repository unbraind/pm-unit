import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { commitImportedItem, emptyImportedDocument } from '@unbrained/pm-cli/sdk/runtime';
import { parse } from 'yaml';
import { gitEnvironment, npmEnvironment } from '../scripts/environment.ts';
import { fixture } from './helpers.ts';
import { testTimeout } from './support/time.ts';

test('issue sync preserves the pending release heading and its check is read-only', async t => {
  process.env.PM_TELEMETRY_DISABLED = '1';
  process.env.PM_SENTRY_DISABLED = '1';
  const { root, pmRoot } = await fixture(t, false);
  const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
  writeFileSync(join(root, 'package.json'), JSON.stringify({ ...manifest, version: '2026.11.6' }));
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'junction');

  const workflow = parse(readFileSync('.github/workflows/pm-github-sync.yml', 'utf8')) as {
    jobs: { 'gated-sync': { with?: { 'post-import-script'?: string } } };
  };
  const postImport = workflow.jobs['gated-sync'].with?.['post-import-script'];
  assert.equal(postImport, 'changelog:full');

  const env = {
    ...npmEnvironment(gitEnvironment(process.env)),
    GIT_CEILING_DIRECTORIES: dirname(root),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    PM_PATH: pmRoot,
    PM_GLOBAL_PATH: join(root, 'global-pm'),
  };
  /** Run a package script in the isolated tracker and assert its exit status. */
  const run = (script: string, expected = 0, ...args: string[]) => {
    const result = spawnSync('npm', ['run', script, ...args], {
      cwd: root, env, encoding: 'utf8', timeout: testTimeout(30000),
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  };

  const changelog = join(root, 'CHANGELOG.md');
  const heading = /^## 2026\.11\.6 - 2026-11-06$/m;
  const existing = '# Changelog\n\n## 2026.11.6 - 2026-11-06\n';
  writeFileSync(changelog, existing);
  assert.match(run('changelog:full', 1), /--all-release-tags needs a git repository/);
  assert.equal(readFileSync(changelog, 'utf8'), existing);

  /** Create the same untagged Git context as the issue sync checkout. */
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: root, env, encoding: 'utf8', timeout: testTimeout(30000) });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };
  git('init', '--quiet');
  git('add', 'package.json', 'CHANGELOG.md');
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Fixture baseline');

  const id = 'corpus-imported';
  const title = 'Imported completed issue';
  const closedAt = '2026-11-06T12:00:00Z';
  const itemPath = join(pmRoot, 'issues', `${id}.toon`);
  const historyPath = join(pmRoot, 'history', `${id}.jsonl`);
  const document = emptyImportedDocument();
  Object.assign(document.metadata, {
    id, title, description: 'Closed upstream', type: 'Issue', status: 'closed', priority: 2, author: 'fixture',
    created_at: closedAt, updated_at: closedAt, closed_at: closedAt, completed_at: closedAt,
    tags: ['gh:example/fixture#1'],
  });
  const settings = JSON.parse(readFileSync(join(pmRoot, 'settings.json'), 'utf8')) as
    Parameters<typeof commitImportedItem>[0]['settings'];
  const imported = await commitImportedItem({
    pmRoot, id, itemPath, document, settings, author: 'fixture',
    message: 'Import completed issue fixture', conflictWarningPrefix: 'fixture_conflict',
  });
  assert.equal(imported.committed, true);
  const item = readFileSync(itemPath);
  const history = readFileSync(historyPath);

  run(postImport);
  const candidate = readFileSync(changelog);
  assert.match(candidate.toString(), heading);
  assert.doesNotMatch(candidate.toString(), /^## Unreleased$/m);
  assert.match(candidate.toString(), /^### Closed\n\n- Closed: Imported completed issue \(\[corpus-imported\]/m);
  git('add', 'CHANGELOG.md', itemPath, historyPath);
  run('changelog:check');
  assert.deepEqual(readFileSync(changelog), candidate);
  run(postImport);
  assert.deepEqual(readFileSync(changelog), candidate);

  run(postImport, 0, '--', '--no-pending-release');
  const drift = readFileSync(changelog);
  assert.match(drift.toString(), /^## Unreleased$/m);
  assert.match(run('changelog:check'), /Drift classification: pending_only/);
  assert.deepEqual(readFileSync(changelog), drift);
  assert.match(run('changelog:full', 1, '--', '--check-pending'), /tracker_changed/);
  assert.deepEqual(readFileSync(changelog), drift);
  assert.deepEqual(readFileSync(itemPath), item);
  assert.deepEqual(readFileSync(historyPath), history);
});
