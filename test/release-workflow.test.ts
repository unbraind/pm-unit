/** Contracts owned by callers while the released workflow owns release execution. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { decideReleaseContinuation, releaseConfigDigest, releaseDigest, verifyReleaseHandoff } from '../node_modules/pm-ops/dist/release-continuation.js';
import type { ContinuationEvidence, ReleaseCandidate } from '../node_modules/pm-ops/dist/release-continuation.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { isScalar, parseDocument } from 'yaml';
import { defaultCanonicalTagResolver, inspectReleaseCaller } from 'pm-ops/release-caller';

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

const installedPackage = new URL('../node_modules/pm-ops/package.json', import.meta.url);
const installedPlanner = new URL('../node_modules/pm-ops/dist/release-continuation.js', import.meta.url);

/** Require canonical caller provenance and preserve the diagnostics on refusal. */
function verifyCaller(source: string, resolveTags = defaultCanonicalTagResolver) {
  const evidence = inspectReleaseCaller(source, resolveTags);
  assert.equal(evidence.status, 'verified', evidence.errors.join('\n'));
}

/** Bind the tested planner to the bytes from its own installed release commit. */
function verifyPlannerBytes(installed: Uint8Array, published: Uint8Array) {
  const installedDigest = createHash('sha256').update(installed).digest('hex');
  const publishedDigest = createHash('sha256').update(published).digest('hex');
  assert.equal(installedDigest, publishedDigest, 'Installed planner bytes differ from the verified release commit');
}

/** Resolve the installed planner release independently of the workflow caller pin. */
async function verifiedInstalledPlanner() {
  const { version } = JSON.parse(readFileSync(installedPackage, 'utf8')) as { version: string };
  assert.match(version, /^\d{4}\.\d{1,2}\.\d{1,2}(?:-\d+)?$/u);
  const [date, suffix] = version.split('-');
  const tag = 'v' + date.split('.').map(part => part.padStart(2, '0')).join('.') + (suffix === undefined ? '' : '-' + suffix);
  const commit = defaultCanonicalTagResolver(tag)[tag];
  assert.match(commit, /^[a-f0-9]{40}$/u, 'Installed planner must resolve to a canonical release commit');
  const source = await fetch(`https://raw.githubusercontent.com/unbraind/pm-ops/${commit}/dist/release-continuation.js`,
    { redirect: 'error', signal: AbortSignal.timeout(20_000) });
  assert.ok(source.ok, `Cannot read the canonical planner at ${tag}: HTTP ${source.status}`);
  verifyPlannerBytes(readFileSync(installedPlanner), new Uint8Array(await source.arrayBuffer()));
  return { version, commit };
}

test('caller provenance rejects unrelated SHA and changed planner bytes while allowing independent workflow bumps', () => {
  const original = parseDocument(text);
  const pin = original.getIn(['jobs', 'release', 'uses'], true);
  assert.ok(isScalar(pin));
  const older = 'a'.repeat(40), newer = 'b'.repeat(40);
  const tags = { 'v2026.11.15': older, 'v2026.11.22': newer };
  const prefix = 'unbraind/pm-ops/.github/workflows/daily-release.yml@';
  pin.value = prefix + older;
  pin.comment = ' v2026.11.15';
  verifyCaller(original.toString(), () => tags);
  pin.value = prefix + newer;
  pin.comment = ' v2026.11.22';
  verifyCaller(original.toString(), () => tags);
  pin.value = prefix + 'f'.repeat(40);
  assert.throws(() => verifyCaller(original.toString(), () => tags), /exact canonical pm-ops release tag/);
  const planner = Buffer.from('verified planner fixture');
  verifyPlannerBytes(planner, Buffer.from(planner));
  assert.throws(() => verifyPlannerBytes(Buffer.concat([planner, Buffer.from(' ')]), planner), /Installed planner bytes differ/);
});

test('caller reconciliation holds queued checks and binds failed-release recovery to the archived candidate', async () => {
  verifyCaller(text);
  const planner = await verifiedInstalledPlanner();
  const { with: inputs, permissions } = caller.jobs.release;
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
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
    cliVersion: manifest.devDependencies['@unbrained/pm-cli'], opsVersion: planner.version,
    toolsSha: planner.commit, configDigest: releaseConfigDigest(inputs), runId: 1, runAttempt: 1, npmPublish: true,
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
