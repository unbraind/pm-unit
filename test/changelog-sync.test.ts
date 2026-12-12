import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { commitImportedItem, emptyImportedDocument } from '@unbrained/pm-cli/sdk/runtime';
import { parse } from 'yaml';
import { gitEnvironment, npmEnvironment } from '../scripts/environment.ts';
import { fixture } from './helpers.ts';
import { testTimeout } from './support/time.ts';

/** Run the real package commands in a disposable tracker, with Git identity confined to the fixture. */
async function changelogFixture(t: TestContext) {
  process.env.PM_TELEMETRY_DISABLED = '1';
  process.env.PM_SENTRY_DISABLED = '1';
  const project = await fixture(t, false);
  const { root, pmRoot } = project;
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'junction');
  symlinkSync(resolve('scripts'), join(root, 'scripts'), 'junction');

  const env = {
    ...npmEnvironment(gitEnvironment(process.env)),
    GIT_CEILING_DIRECTORIES: dirname(root),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    PM_PATH: pmRoot,
    PM_GLOBAL_PATH: join(root, 'global-pm'),
  };
  /** Run a package script in the isolated tracker and assert its exit status. */
  const run = (script: string, expected = 0, ...args: string[]) => {
    const result = spawnSync('npm', ['run', '--silent', script, ...args], {
      cwd: root, env, encoding: 'utf8', timeout: testTimeout(30000),
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return { stdout: result.stdout, stderr: result.stderr };
  };

  /** Run Git in the fixture and return its stdout for resolving the publication source. */
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: root, env, encoding: 'utf8', timeout: testTimeout(30000) });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout.trim();
  };
  return { ...project, run, git, changelog: join(root, 'CHANGELOG.md') };
}

const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as {
  version: string;
  changelogPublication: { version: string; source: string; publishedAt: string };
};
const { changelogPublication: publication, ...unpublishedManifest } = manifest;

const workflow = parse(readFileSync('.github/workflows/pm-github-sync.yml', 'utf8')) as {
  jobs: { 'gated-sync': { with?: { 'post-import-script'?: string } } };
};
const postImport = workflow.jobs['gated-sync'].with?.['post-import-script'];
assert.equal(postImport, 'changelog:full');

test('issue sync preserves the pending release heading and its check is read-only', async t => {
  const { root, pmRoot, run, git, changelog } = await changelogFixture(t);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ ...unpublishedManifest, version: '2026.11.6' }));

  const heading = /^## 2026\.11\.6 - 2026-11-06$/m;
  const existing = '# Changelog\n\n## 2026.11.6 - 2026-11-06\n';
  writeFileSync(changelog, existing);
  assert.match(run('changelog:full', 1).stderr, /--all-release-tags needs a git repository/);
  assert.equal(readFileSync(changelog, 'utf8'), existing);

  git('init', '--quiet');
  git('add', 'package.json', 'CHANGELOG.md');
  git('commit', '--quiet', '-m', 'Fixture baseline');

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
  assert.match(run('changelog:check').stderr, /Drift classification: pending_only/);
  assert.deepEqual(readFileSync(changelog), drift);
  assert.match(run('changelog:full', 1, '--', '--check-pending').stderr, /tracker_changed/);
  assert.deepEqual(readFileSync(changelog), drift);
  assert.deepEqual(readFileSync(itemPath), item);
  assert.deepEqual(readFileSync(historyPath), history);
});

test('package changelog commands keep a tagless npm publication immutable', async t => {
  const { root, native, git, run, changelog } = await changelogFixture(t);
  const heading = '## 2026.11.6 - 2026-11-06';
  const published = `${heading}\n\n### Fixed\n\n- Published wording with a hard break  \n  and continuation.\n`;
  const baseline = `# Changelog\n\n${published}`;
  writeFileSync(changelog, baseline);
  git('init', '--quiet');
  git('add', 'CHANGELOG.md');
  git('commit', '--quiet', '-m', 'Verified publication source');
  const source = git('rev-parse', 'HEAD');
  const receipt = { version: '2026.11.6', source, publishedAt: '2026-11-15T19:45:47.731Z' };
  writeFileSync(join(root, 'package.json'), JSON.stringify({ ...unpublishedManifest, version: receipt.version, changelogPublication: receipt }));

  const { item } = await native.create({ type: 'issue', title: 'Post-publication tracker closeout' });
  await native.close(item.id, 'Delivered after publication');
  git('commit', '--quiet', '--allow-empty', '-m', 'chore(deps-dev): bump a fixture dependency (#76)');
  const damaged = baseline.replace('Published wording', 'Edited published wording');
  writeFileSync(changelog, damaged);

  run('changelog:check', 1);
  assert.equal(readFileSync(changelog, 'utf8'), damaged);
  run(postImport);
  const generated = readFileSync(changelog, 'utf8');
  const index = generated.indexOf(heading);
  assert.equal(generated.slice(index), published);
  assert.match(generated.slice(0, index), /^## Unreleased$/mu);
  assert.match(generated.slice(0, index), /Post-publication tracker closeout/u);
  assert.match(generated.slice(0, index), /Bump a fixture dependency .*\/pull\/76/u);

  run(postImport);
  assert.equal(readFileSync(changelog, 'utf8'), generated);
  run('changelog:check');
  run(postImport, 0, '--', '--check-pending');
  assert.equal(readFileSync(changelog, 'utf8'), generated);
  assert.equal(run('release:notes').stdout, baseline);
  const summary = JSON.parse(run('release:notes', 0, '--', '--json').stdout) as { markdown: string; bytes: number };
  assert.equal(summary.markdown, baseline);
  assert.equal(summary.bytes, Buffer.byteLength(baseline));
  assert.equal(readFileSync(changelog, 'utf8'), generated);

  const { releases } = JSON.parse(run(postImport, 0, '--', '--format', 'json').stdout) as {
    releases: Array<{ heading: string; sections: unknown; dependencies?: Array<{ pr_number: number }> }>;
  };
  assert.equal(releases[0]?.heading, 'Unreleased');
  assert.match(JSON.stringify(releases[0]?.sections), /Post-publication tracker closeout/u);
  assert.deepEqual(releases[0]?.dependencies?.map(dependency => dependency.pr_number), [76]);
  assert.doesNotMatch(JSON.stringify(releases[1]), /Post-publication tracker closeout|"pr_number":76/u);

  writeFileSync(changelog, damaged);
  run('changelog');
  assert.equal(readFileSync(changelog, 'utf8'), generated);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ ...unpublishedManifest, version: '2026.12.13', changelogPublication: receipt }));
  run(postImport);
  const prepared = readFileSync(changelog, 'utf8');
  assert.match(prepared, /^## 2026\.12\.13 - 2026-12-13$/mu);
  assert.equal(prepared.slice(prepared.indexOf(heading)), published);
  assert.match(run('release:notes').stdout, /Post-publication tracker closeout/u);
  assert.equal(git('tag', '--list'), '');
});

test('the configured source matches the npm 2026.11.6 release section digest', () => {
  const result = spawnSync('git', ['show', `${publication.source}:CHANGELOG.md`], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const section = result.stdout.match(/^## 2026\.11\.6 - 2026-11-06\n[\s\S]*?(?=^## \d{4}\.|(?![\s\S]))/mu)?.[0];
  assert.ok(section);
  assert.equal(createHash('sha256').update(section).digest('hex'), '4db5975dcfcc2413a4092a5ff9b414d26dea8c521a910924913bc83288ce3728');
});
