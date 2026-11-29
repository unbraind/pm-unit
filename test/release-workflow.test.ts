/** Contracts owned by callers while the released workflow owns release execution. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as installedPlanner from '../node_modules/pm-ops/dist/release-continuation.js';
import type { ContinuationEvidence, ReleaseCandidate } from '../node_modules/pm-ops/dist/release-continuation.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { isScalar, parseDocument, stringify } from 'yaml';
import { parse } from '@babel/parser';
import { inspectReleaseCaller } from 'pm-ops/release-caller';
import { gitEnvironment } from '../scripts/environment.ts';

/** Inputs and permissions the package deliberately passes to the shared transaction. */
interface ReleaseCaller {
  on: { schedule: { cron: string }[]; workflow_dispatch: { inputs: Record<string, { type: string; default: boolean }> } };
  permissions: Record<string, string>;
  jobs: { release: { uses: string; permissions: Record<string, string>; with: Record<string, string | boolean> } };
}

const text = readFileSync(resolve('.github/workflows/release.yml'), 'utf8');
const document = parseDocument(text, { uniqueKeys: true });
const caller = document.toJS() as ReleaseCaller;

test('release YAML is valid and delegates to exactly one canonical SHA-pinned job', () => {
  assert.deepEqual(document.errors, []);
  assert.deepEqual(Object.keys(caller.jobs), ['release']);
  assert.match(caller.jobs.release.uses, /^unbraind\/pm-ops\/\.github\/workflows\/daily-release\.yml@[a-f0-9]{40}$/u);
  assert.doesNotMatch(caller.jobs.release.uses, /@0{40}$/u);
  assert.deepEqual(Object.keys(caller.jobs.release).sort(), ['permissions', 'uses', 'with']);
});

test('Dependabot can replace the workflow SHA and canonical tag comment together', () => {
  const pin = document.getIn(['jobs', 'release', 'uses'], true);
  assert.ok(isScalar(pin));
  assert.match(pin.comment ?? '', /^\s*v\d{4}\.\d{2}\.\d{2}(?:-\d+)?\s*$/u);
  const dependabot = parseDocument(readFileSync('.github/dependabot.yml', 'utf8'), { uniqueKeys: true });
  assert.deepEqual(dependabot.errors, []);
  const config = dependabot.toJS() as { updates: { 'package-ecosystem': string; directory: string }[] };
  assert.ok(config.updates.some(update => update['package-ecosystem'] === 'github-actions' && update.directory === '/'));
});

test('caller grants the shared transaction permissions without workflow-level privileges or secrets', () => {
  assert.deepEqual(caller.permissions, {});
  assert.deepEqual(caller.jobs.release.permissions, { contents: 'write', 'pull-requests': 'write', actions: 'write', checks: 'read', 'id-token': 'write', issues: 'write' });
  assert.doesNotMatch(text, /secrets:|NPM_TOKEN|NODE_AUTH_TOKEN/u);
});

test('daily preparation and hourly reconciliation retain the canonical schedule and retirement opt-in', () => {
  assert.deepEqual(caller.on.schedule ?? [], [{"cron":"37 5 * * *"},{"cron":"41 * * * *"}]);
  assert.deepEqual(caller.on.workflow_dispatch.inputs['retire-unpublished'], { description: 'Retire only owned untouched unpublished intent', type: 'boolean', default: false });
  assert.equal(caller.jobs.release.with['reconcile-only'], "${{ (github.event_name == 'schedule' && github.event.schedule == '41 * * * *') || inputs.retire-unpublished == true }}");
  assert.equal(caller.jobs.release.with['retire-unpublished'], "${{ github.event_name == 'workflow_dispatch' && inputs.retire-unpublished == true }}");
});

test('generation, checking and notes explicitly allow empty release sections before shared persistence ships', () => {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
  for (const name of ['changelog', 'changelog:full', 'changelog:check', 'release:notes'].filter(name => Object.hasOwn(manifest.scripts, name))) {
    assert.ok(manifest.scripts[name]?.split(/\s+/u).includes('--include-empty'), name);
  }
  for (const name of ['changelog:full', 'changelog:check', 'release:notes']) assert.ok(Object.hasOwn(manifest.scripts, name));
});

test('package changelog entry points retain dependency updates', () => {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
  for (const name of ['changelog', 'changelog:full', 'changelog:check', 'release:notes']) {
    assert.ok(manifest.scripts[name]?.split(/\s+/u).includes('--dependency-updates'), name);
  }
});

test('package-owned approval and preparation inputs are preserved', () => {
  assert.deepEqual(caller.jobs.release.with, {
  "reconcile-only": "${{ (github.event_name == 'schedule' && github.event.schedule == '41 * * * *') || inputs.retire-unpublished == true }}",
  "retire-unpublished": "${{ github.event_name == 'workflow_dispatch' && inputs.retire-unpublished == true }}",
  "release-enabled": "${{ github.ref == 'refs/heads/main' && vars.PM_RELEASE_APPROVED == 'true' }}",
  "node-version": "22.19.0"
});
});

/** Objects supplied by a preloaded canonical Git repository or by a fixture. */
interface ReleaseTools {
  tagCommit: (tag: string) => string;
  readBlob: (commit: string, path: string) => { oid: string; content: string };
}

/** Plans are exercised through the same exports for either source or packaged contract tests. */
type Planner = typeof installedPlanner;
const reusablePath = '.github/workflows/daily-release.yml';
const adapterPath = 'scripts/release-continuation.ts';
const plannerPath = 'release-continuation.ts';
const relocateTools = 'mv "$GITHUB_WORKSPACE/.pm-ops-release-tools" "$RUNNER_TEMP/pm-ops-release-tools"';
const typescriptPath = /^(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.ts$/u;

/** Reconciliation steps whose declarative fields identify the continuation probe. */
interface ReleaseStep {
  id?: string;
  if?: string;
  uses?: string;
  with?: { path?: string; repository?: string; ref?: string };
  env?: Record<string, string>;
  run?: string;
}

/** Compute the Git blob ID independently of the path lookup. */
function blobId(content: string): string {
  return createHash('sha1').update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest('hex');
}

/** Verify the bytes read from a tree entry before interpreting or loading them. */
function pinnedBlob(tools: ReleaseTools, commit: string, path: string): string {
  const { oid, content } = tools.readBlob(commit, path);
  assert.equal(blobId(content), oid, `Release source blob differs at ${path}`);
  return content;
}

/** Trace the exact environment assignment consumed by the reconciliation probe. */
function workflowAdapterPath(steps: ReleaseStep[]): string {
  const checkout = steps.findIndex(step => step.uses?.startsWith('actions/checkout@')
    && !step.if && step.with?.repository === 'unbraind/pm-ops'
    && step.with.ref === '${{ job.workflow_sha }}' && step.with.path === '.pm-ops-release-tools');
  assert.ok(checkout >= 0, 'Reconciliation must check out its own tools commit');
  const probe = steps.findIndex(step => step.id === 'probe');
  assert.ok(probe >= 0 && steps[probe].run?.trim() === 'node "$CONTINUATION_SCRIPT" probe'
    && !steps[probe].if && !Object.hasOwn(steps[probe].env ?? {}, 'CONTINUATION_SCRIPT'), 'Reconciliation must run the selected adapter');
  const setups = steps.slice(0, probe).flatMap((step, index) => {
    const lines = step.run?.split(/\r?\n/u).map(line => line.trim()) ?? [];
    return lines.flatMap((line, offset) => /\bCONTINUATION_SCRIPT\s*=/u.test(line) ? [{ step, lines, index, offset, line }] : []);
  });
  assert.equal(setups.length, 1, 'The workflow must select exactly one continuation adapter for the probe');
  const [{ step, lines, index, offset, line }] = setups;
  const setupPrefix = lines.slice(0, offset).filter(Boolean);
  const path = /^printf 'CONTINUATION_SCRIPT=%s\/pm-ops-release-tools\/([^']+)\\n' "\$RUNNER_TEMP" >> "\$GITHUB_ENV"$/u.exec(line)?.[1];
  if (setupPrefix[0] === 'set -euo pipefail') setupPrefix.shift();
  assert.ok(index > checkout && !step.if && setupPrefix.length === 1 && setupPrefix[0] === relocateTools
    && path && path.startsWith('scripts/') && typescriptPath.test(path), 'The workflow must select the exact TypeScript continuation adapter');
  return path;
}

/** Resolve the adapter's static planner import to a TypeScript file in the same Git tree. */
function importedPlannerPath(adapter: string, path: string): string {
  const source = parse(adapter, { sourceType: 'module', plugins: ['typescript'] });
  const imports = source.program.body.flatMap(statement => statement.type === 'ImportDeclaration'
    && statement.importKind !== 'type' && statement.specifiers.some(specifier => specifier.type === 'ImportSpecifier'
      && specifier.importKind !== 'type' && specifier.imported.type === 'Identifier'
      && specifier.imported.name === 'decideReleaseContinuation')
    ? [statement.source.value] : []);
  assert.equal(imports.length, 1, 'The workflow adapter must import the TypeScript planner exactly once');
  const [specifier] = imports;
  assert.match(specifier, /^\.\.?\//u, 'The workflow adapter must import the TypeScript planner from a relative path');
  const imported = posix.normalize(posix.join(posix.dirname(path), specifier));
  assert.match(imported, typescriptPath, 'The workflow adapter must import the TypeScript planner within the pinned tree');
  return imported;
}

/** Resolve the caller's canonical tag and trace the executable selected by that workflow. */
function selectWorkflowPlanner(source: string, tools: ReleaseTools) {
  let tag = '', commit = '';
  const resolveTags = (name: string) => {
    tag = name;
    commit = tools.tagCommit(name);
    return { [name]: commit };
  };
  const evidence = inspectReleaseCaller(source, resolveTags);
  assert.equal(evidence.status, 'verified', evidence.errors.join('\n'));
  const exactWorkflow = parseDocument(pinnedBlob(tools, commit, reusablePath), { uniqueKeys: true });
  assert.deepEqual(exactWorkflow.errors, []);
  const upstream = exactWorkflow.toJS() as { jobs?: { reconcile?: { steps?: ReleaseStep[] } } };
  const steps = upstream.jobs?.reconcile?.steps ?? [];
  const path = workflowAdapterPath(steps);
  const planner = importedPlannerPath(pinnedBlob(tools, commit, path), path);
  return { commit, version: tag.slice(1), source: pinnedBlob(tools, commit, planner) };
}

/** Read immutable Git objects with lazy fetching and replacement objects disabled. */
function localReleaseTools(directory: string): ReleaseTools {
  const env = { ...gitEnvironment(process.env), GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' };
  /** Git reads only the preloaded canonical repository. */
  const git = (...args: string[]) => execFileSync('git', ['--git-dir', directory, ...args], { env, encoding: 'utf8', timeout: 10000 });
  assert.equal(git('remote', 'get-url', 'origin').trim(), 'https://github.com/unbraind/pm-ops.git');
  return {
    tagCommit: tag => git('rev-parse', '--verify', `refs/tags/${tag}^{commit}`).trim(),
    readBlob: (commit, path) => {
      const object = `${commit}:${path}`;
      return { oid: git('rev-parse', '--verify', object).trim(), content: git('show', object) };
    },
  };
}

/** Execute the exact dependency-free TypeScript planner in an isolated module directory. */
function loadSourcePlanner(t: TestContext, source: string): Planner {
  const directory = mkdtempSync(join(tmpdir(), 'unit-planner-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
  const file = join(directory, plannerPath);
  writeFileSync(file, source);
  return createRequire(import.meta.url)(file) as Planner;
}

/** Disable remote lookup and fetch for the duration of a release contract. */
function offline(t: TestContext): void {
  const previous = process.env.PM_OPS_OFFLINE;
  process.env.PM_OPS_OFFLINE = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.PM_OPS_OFFLINE;
    else process.env.PM_OPS_OFFLINE = previous;
  });
  t.mock.method(globalThis, 'fetch', async () => assert.fail('Release tests require only local inputs'));
}

/** Build the same checkout, environment and probe wiring used in the reusable workflow. */
function workflowFixture(path: string, additionalSteps: ReleaseStep[] = []): string {
  return stringify({ jobs: { reconcile: { steps: [
    { uses: 'actions/checkout@fixture', with: { repository: 'unbraind/pm-ops', ref: '${{ job.workflow_sha }}', path: '.pm-ops-release-tools' } },
    { run: [relocateTools, "printf 'CONTINUATION_SCRIPT=%s/pm-ops-release-tools/" + path + "\\n' \"$RUNNER_TEMP\" >> \"$GITHUB_ENV\""].join('\n') },
    ...additionalSteps,
    { id: 'probe', run: 'node "$CONTINUATION_SCRIPT" probe' },
  ] } } });
}

test('caller provenance rejects unrelated SHA and changed source bytes while allowing independent workflow bumps', t => {
  offline(t);
  const changed = parseDocument(text);
  const pin = changed.getIn(['jobs', 'release', 'uses'], true);
  assert.ok(isScalar(pin));
  const older = 'a'.repeat(40), newer = 'b'.repeat(40);
  const tags = new Map([['v2026.11.22', older], ['v2026.11.27', newer]]);
  const module = 'export function releaseDigest(value: string): string { return "source:" + value; }';
  const objects = new Map([
    [reusablePath, workflowFixture(adapterPath)],
    [adapterPath, 'import { decideReleaseContinuation } from "../release-continuation.ts";'],
    [plannerPath, module],
  ]);
  const tools: ReleaseTools = {
    tagCommit: tag => tags.get(tag) ?? '',
    readBlob: (commit, path) => {
      assert.ok(commit === older || commit === newer);
      const content = objects.get(path)!;
      return { oid: blobId(content), content };
    },
  };
  const prefix = 'unbraind/pm-ops/.github/workflows/daily-release.yml@';
  pin.value = prefix + older;
  pin.comment = ' v2026.11.22';
  assert.equal(selectWorkflowPlanner(changed.toString(), tools).commit, older);
  pin.value = prefix + newer;
  pin.comment = ' v2026.11.27';
  const selected = selectWorkflowPlanner(changed.toString(), tools);
  assert.equal(selected.commit, newer);
  assert.equal(loadSourcePlanner(t, selected.source).releaseDigest('fixture'), 'source:fixture');
  const changedModule = module.replace('source:', 'updated:');
  const changedTools: ReleaseTools = { ...tools, readBlob: (commit, path) => {
    if (commit === newer && path === plannerPath) return { oid: blobId(changedModule), content: changedModule };
    return tools.readBlob(commit, path);
  } };
  const updated = selectWorkflowPlanner(changed.toString(), changedTools);
  assert.equal(loadSourcePlanner(t, updated.source).releaseDigest('fixture'), 'updated:fixture');
  assert.throws(() => selectWorkflowPlanner(changed.toString(), { ...tools, readBlob: (commit, path) => {
    const blob = tools.readBlob(commit, path);
    return path === plannerPath ? { ...blob, content: 'stale source' } : blob;
  } }), /Release source blob differs/);
  objects.set(adapterPath, 'import { decideReleaseContinuation } from "../dist/release-continuation.js";');
  assert.throws(() => selectWorkflowPlanner(changed.toString(), tools), /must import the TypeScript planner/);
  pin.value = prefix + 'f'.repeat(40);
  assert.throws(() => selectWorkflowPlanner(changed.toString(), tools), /exact canonical pm-ops release tag/);
  pin.comment = ' v2026.12.01';
  assert.throws(() => selectWorkflowPlanner(changed.toString(), tools), /exact canonical pm-ops release tag/);
});

test('workflow source selection follows the exact active adapter and its imported module', t => {
  offline(t);
  const commit = caller.jobs.release.uses.split('@')[1];
  const objects = new Map([
    [adapterPath, 'import { decideReleaseContinuation } from "../release-continuation.ts";'],
    [plannerPath, 'export const releaseDigest = () => "old planner";'],
  ]);
  const tools: ReleaseTools = {
    tagCommit: () => commit,
    readBlob: (pin, path) => {
      assert.equal(pin, commit);
      const content = objects.get(path);
      assert.ok(content, 'The selected tree must contain ' + path);
      return { oid: blobId(content), content };
    },
  };
  for (const suffix of ['.disabled', '.bak']) {
    objects.set(reusablePath, workflowFixture(adapterPath + suffix));
    assert.throws(() => selectWorkflowPlanner(text, tools), /must select the exact TypeScript continuation adapter/);
  }
  objects.set(reusablePath, workflowFixture(adapterPath + '/fallback.ts'));
  assert.throws(() => selectWorkflowPlanner(text, tools), /The selected tree must contain scripts\/release-continuation\.ts\/fallback\.ts/);
  objects.set(reusablePath, workflowFixture(adapterPath, [{ run: 'echo "CONTINUATION_SCRIPT=somewhere-else" >> "$GITHUB_ENV"' }]));
  assert.throws(() => selectWorkflowPlanner(text, tools), /must select exactly one continuation adapter/);
  objects.set(reusablePath, workflowFixture(adapterPath).replace(relocateTools, 'if false; then\n          ' + relocateTools));
  assert.throws(() => selectWorkflowPlanner(text, tools), /must select the exact TypeScript continuation adapter/);

  const variantAdapter = 'scripts/reconciliation/adapter.ts';
  const variantPlanner = 'shared/current.planner.ts';
  objects.set(reusablePath, workflowFixture(variantAdapter));
  objects.set(variantPlanner, 'export const releaseDigest = () => "selected planner";');
  objects.set(variantAdapter, '// import { decideReleaseContinuation } from "../release-continuation.ts";\n'
    + 'import { decideReleaseContinuation as decide } from "../../shared/current.planner.ts";');
  const selected = selectWorkflowPlanner(text, tools);
  assert.equal(loadSourcePlanner(t, selected.source).releaseDigest('fixture'), 'selected planner');
  for (const importPath of ['../../../shared/current.planner.ts', '../../shared/current.planner.ts.disabled', 'release-tools']) {
    objects.set(variantAdapter, 'import { decideReleaseContinuation } from "' + importPath + '";');
    assert.throws(() => selectWorkflowPlanner(text, tools), /must import the TypeScript planner/);
  }
  objects.set(variantAdapter, 'import type { decideReleaseContinuation } from "../../shared/current.planner.ts";');
  assert.throws(() => selectWorkflowPlanner(text, tools), /must import the TypeScript planner/);
});

test('caller reconciliation holds queued checks and binds failed-release recovery to the archived candidate offline', t => {
  offline(t);
  const { with: inputs, permissions } = caller.jobs.release;
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  const toolsDirectory = process.env.PM_UNIT_RELEASE_TOOLS;
  const selected = toolsDirectory ? selectWorkflowPlanner(text, localReleaseTools(toolsDirectory)) : undefined;
  const { decideReleaseContinuation, releaseConfigDigest, releaseDigest, verifyReleaseHandoff } =
    selected ? loadSourcePlanner(t, selected.source) : installedPlanner;
  if (selected) t.diagnostic(`Executed workflow TypeScript planner for ${selected.commit}`);
  assert.equal(permissions['id-token'], 'write');
  assert.ok(inputs['reconcile-only'].toString().includes(caller.on.schedule[1].cron));
  const repository = 'unbraind/pm-unit', workflow = '.github/workflows/release.yml';
  const baseSha = 'a'.repeat(40), headSha = 'b'.repeat(40), merged = 'c'.repeat(40);
  const notes = Buffer.from('Dependency update'), bytes = Buffer.from('verified package fixture');
  const candidate: ReleaseCandidate = {
    schema: 1, repository, defaultBranch: 'main', baseSha, headSha, tree: 'd'.repeat(40),
    workflow, version: '2026.11.29', tag: 'v2026.11.29', packageName: manifest.name,
    notesSha256: releaseDigest(notes), packageSha256: releaseDigest(bytes),
    packageIntegrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
    cliVersion: manifest.devDependencies['@unbrained/pm-cli'], opsVersion: selected?.version ?? manifest.devDependencies['pm-ops'],
    toolsSha: selected?.commit ?? 'd'.repeat(40), configDigest: releaseConfigDigest(inputs), runId: 1, runAttempt: 1, npmPublish: true,
  };
  const evidence: ContinuationEvidence = {
    repository, defaultBranch: 'main', workflow, configDigest: candidate.configDigest,
    mainSha: baseSha, triggerSha: baseSha, mergedTree: candidate.tree, mergedParents: [baseSha],
    pr: { number: 1, author: 'github-actions[bot]', repository, headRepository: repository, base: 'main',
      branch: 'release/' + candidate.version, head: headSha, state: 'open', merged: false, mergedSha: null },
    run: { repository, branch: 'main', sha: baseSha, workflow, event: 'schedule', conclusion: 'success', attempt: 1 },
    artifactAvailable: true, requiredChecks: ['QUEUED'], reviewDecision: '', version: candidate.version,
    tagSha: null, releaseSha: null, registry: 'absent', attempted: false, publishedToday: false,
  };
  assert.equal(decideReleaseContinuation(candidate, evidence), 'pending');
  const protectedMerge = { ...evidence, mainSha: merged, triggerSha: merged,
    pr: { ...evidence.pr, merged: true, state: 'closed', mergedSha: merged } };
  assert.throws(() => decideReleaseContinuation(candidate, protectedMerge), /protection proof/);
  const green = { ...protectedMerge, requiredChecks: ['SUCCESS'] };
  assert.equal(decideReleaseContinuation(candidate, green), 'publish');
  assert.throws(() => decideReleaseContinuation(candidate, { ...green, attempted: true }), /ambiguous/);
  assert.throws(() => decideReleaseContinuation(candidate, { ...green, artifactAvailable: false }), /artifact/);
  assert.throws(() => decideReleaseContinuation(candidate, { ...green, run: { ...green.run, conclusion: 'failure' } }), /artifact/);
  assert.equal(decideReleaseContinuation(candidate, { ...green, attempted: true, registry: 'verified' }), 'recover');
  verifyReleaseHandoff(candidate, JSON.stringify(candidate), notes, bytes);
  assert.throws(() => verifyReleaseHandoff(candidate, JSON.stringify(candidate), notes, Buffer.from('changed')), /Stale package artifact/);
});
