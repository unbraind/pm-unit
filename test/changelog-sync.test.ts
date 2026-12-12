import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { commitImportedItem, emptyImportedDocument } from '@unbrained/pm-cli/sdk/runtime';
import { parse } from 'yaml';
import { gitEnvironment, npmEnvironment } from '../scripts/environment.ts';
import { fixture } from './helpers.ts';
import { testTimeout } from './support/time.ts';

/** Prepare a real tracker and package scripts that cannot see the caller's Git history. */
async function changelogFixture(t: TestContext) {
  process.env.PM_TELEMETRY_DISABLED = '1';
  process.env.PM_SENTRY_DISABLED = '1';
  const { root, pmRoot } = await fixture(t, false);
  const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
  writeFileSync(join(root, 'package.json'), JSON.stringify({ ...manifest, version: '2026.11.6' }));
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'junction');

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

  /** Run Git in the fixture, using an explicit committer date for release boundaries. */
  const git = (args: string[], date?: string) => {
    const result = spawnSync('git', args, {
      cwd: root,
      env: {
        ...env,
        GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_DATE: date,
      },
      encoding: 'utf8', timeout: testTimeout(30000),
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };

  /** Import an upstream closeout and return the paths of its tracker records. */
  const importClosedIssue = async (id: string, title: string, closedAt: string, issueNumber: number) => {
    const itemPath = join(pmRoot, 'issues', `${id}.toon`);
    const historyPath = join(pmRoot, 'history', `${id}.jsonl`);
    const document = emptyImportedDocument();
    Object.assign(document.metadata, {
      id, title, description: 'Closed upstream', type: 'Issue', status: 'closed', priority: 2, author: 'fixture',
      created_at: closedAt, updated_at: closedAt, closed_at: closedAt, completed_at: closedAt,
      tags: [`gh:example/fixture#${issueNumber}`],
    });
    const settings = JSON.parse(readFileSync(join(pmRoot, 'settings.json'), 'utf8')) as
      Parameters<typeof commitImportedItem>[0]['settings'];
    const imported = await commitImportedItem({
      pmRoot, id, itemPath, document, settings, author: 'fixture',
      message: 'Import completed issue fixture', conflictWarningPrefix: 'fixture_conflict',
    });
    assert.equal(imported.committed, true);
    return { itemPath, historyPath };
  };

  return { changelog: join(root, 'CHANGELOG.md'), git, run, importClosedIssue };
}

/** Read a level-two section through the next level-two heading or EOF. */
function sectionBytes(content: Buffer, heading: string): Buffer {
  const start = content.indexOf(`\n## ${heading}\n`) + 1;
  assert.ok(start > 0, `Missing changelog heading: ${heading}`);
  const end = content.indexOf('\n## ', start);
  return content.subarray(start, end === -1 ? undefined : end + 1);
}

test('issue sync preserves the pending release heading and its check is read-only', async t => {
  const { changelog, git, run, importClosedIssue } = await changelogFixture(t);
  const workflow = parse(readFileSync('.github/workflows/pm-github-sync.yml', 'utf8')) as {
    jobs: { 'gated-sync': { with?: { 'post-import-script'?: string } } };
  };
  const postImport = workflow.jobs['gated-sync'].with?.['post-import-script'];
  assert.equal(postImport, 'changelog:full');

  const heading = /^## 2026\.11\.6 - 2026-11-06$/m;
  const existing = '# Changelog\n\n## 2026.11.6 - 2026-11-06\n';
  writeFileSync(changelog, existing);
  assert.match(run('changelog:full', 1), /--all-release-tags needs a git repository/);
  assert.equal(readFileSync(changelog, 'utf8'), existing);

  git(['init', '--quiet']);
  git(['add', 'package.json', 'CHANGELOG.md']);
  git(['commit', '--quiet', '-m', 'Fixture baseline']);

  const { itemPath, historyPath } = await importClosedIssue(
    'corpus-imported', 'Imported completed issue', '2026-11-06T12:00:00Z', 1,
  );
  const item = readFileSync(itemPath);
  const history = readFileSync(historyPath);

  run(postImport);
  const candidate = readFileSync(changelog);
  assert.match(candidate.toString(), heading);
  assert.doesNotMatch(candidate.toString(), /^## Unreleased$/m);
  assert.match(candidate.toString(), /^### Closed\n\n- Closed: Imported completed issue \(\[corpus-imported\]/m);
  git(['add', 'CHANGELOG.md', itemPath, historyPath]);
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

test('changelog regeneration preserves tagged release bytes and keeps new closeouts and dependency PRs Unreleased', async t => {
  const { changelog, git, run, importClosedIssue } = await changelogFixture(t);
  const heading = '2026.11.6 - 2026-11-06';
  const publishedTitle = 'Published tracker issue';

  git(['init', '--quiet']);
  const publishedIssue = await importClosedIssue('corpus-published', publishedTitle, '2026-11-06T12:00:00Z', 1);
  run('changelog:full');
  git(['add', 'package.json', 'CHANGELOG.md', publishedIssue.itemPath, publishedIssue.historyPath]);
  git(['commit', '--quiet', '-m', 'Publish fixture release'], '2026-11-06T13:00:00Z');
  git(['tag', 'v2026.11.06']);
  const published = sectionBytes(readFileSync(changelog), heading);
  assert.match(published.toString(), /- Closed: Published tracker issue \(\[corpus-published\]/);

  const currentIssue = await importClosedIssue('corpus-current', 'Current tracker closeout', '2026-12-01T12:00:00Z', 2);
  // Simulate post-release source drift so regeneration must recover the version at the tag.
  writeFileSync(changelog, readFileSync(changelog, 'utf8').replace(publishedTitle, 'Edited published tracker issue'));
  git(['add', 'CHANGELOG.md', currentIssue.itemPath, currentIssue.historyPath]);
  git(['commit', '--quiet', '-m', 'Record current tracker closeout'], '2026-12-01T13:00:00Z');
  // pm-changelog reads non-merge Dependabot squash subjects and extracts a trailing (#NNN).
  git(['commit', '--quiet', '--allow-empty', '-m', 'build(deps-dev): bump fixture-dependency from 1.0.0 to 1.0.1 (#42)'],
    '2026-12-02T12:00:00Z');

  run('changelog:full');
  const candidate = readFileSync(changelog);
  assert.deepEqual(sectionBytes(candidate, heading), published, 'The published section must match the release tag byte for byte');
  const unreleased = sectionBytes(candidate, 'Unreleased').toString();
  assert.match(unreleased, /- Closed: Current tracker closeout \(\[corpus-current\]/);
  assert.ok(unreleased.includes(
    '### Dependencies\n\n- Bump fixture-dependency from 1.0.0 to 1.0.1 ([#42](https://github.com/unbraind/pm-unit/pull/42))\n',
  ));
  run('changelog:check');
  assert.deepEqual(readFileSync(changelog), candidate);
  run('changelog:full');
  assert.deepEqual(readFileSync(changelog), candidate);
});
