/** Contracts owned by callers while the released workflow owns release execution. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { decideReleaseContinuation, releaseConfigDigest, releaseDigest, verifyReleaseHandoff } from '../node_modules/pm-ops/dist/release-continuation.js';
import type { ContinuationEvidence, ReleaseCandidate } from '../node_modules/pm-ops/dist/release-continuation.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { isScalar, parseDocument } from 'yaml';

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

// The installed planner was matched byte-for-byte to dist/release-continuation.js
// at this workflow commit. Refresh the pair when updating the reviewed workflow pin.
const plannerCommit = '1d9f9daba721f2cb8bec4aef69ca54402b08350e';
const plannerDigest = '138aacbd03d6cb6c91c7e6324f8229eb495934b331ac650d7bbfa69f33bc0730';
const plannerBytes = readFileSync(new URL('../node_modules/pm-ops/dist/release-continuation.js', import.meta.url));

/** Bind the recovery test to independently checked workflow and planner coordinates. */
function verifiedPlanner(uses: string, bytes: Uint8Array) {
  const prefix = 'unbraind/pm-ops/.github/workflows/daily-release.yml@';
  assert.equal(uses, prefix + plannerCommit, 'Release caller and independently verified planner must identify the same commit');
  assert.equal(createHash('sha256').update(bytes).digest('hex'), plannerDigest, 'Installed planner bytes differ from the verified workflow commit');
  return plannerCommit;
}

test('caller provenance rejects an unrelated SHA and changed planner bytes', () => {
  const { uses } = caller.jobs.release;
  assert.equal(verifiedPlanner(uses, plannerBytes), plannerCommit);
  assert.throws(() => verifiedPlanner(uses.replace(/@[a-f0-9]{40}$/u, '@' + 'f'.repeat(40)), plannerBytes), /same commit/);
  assert.throws(() => verifiedPlanner(uses, Buffer.concat([plannerBytes, Buffer.from(' ')])), /Installed planner bytes differ/);
});

test('caller reconciliation holds queued checks and binds failed-release recovery to the archived candidate', () => {
  const { uses, with: inputs, permissions } = caller.jobs.release;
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
    cliVersion: manifest.devDependencies['@unbrained/pm-cli'], opsVersion: manifest.devDependencies['pm-ops'],
    toolsSha: verifiedPlanner(uses, plannerBytes), configDigest: releaseConfigDigest(inputs), runId: 1, runAttempt: 1, npmPublish: true,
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
