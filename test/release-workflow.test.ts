/** Contracts owned by callers while the released workflow owns release execution. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { decideReleaseContinuation, releaseConfigDigest, releaseDigest, verifyReleaseHandoff } from '../node_modules/pm-ops/dist/release-continuation.js';
import type { ContinuationEvidence, ReleaseCandidate } from '../node_modules/pm-ops/dist/release-continuation.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { isScalar, parseDocument } from 'yaml';
import { inspectReleaseCaller } from 'pm-ops/release-caller';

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

const installedPlanner = new URL('../node_modules/pm-ops/dist/release-continuation.js', import.meta.url);

/** Offline receipt for the canonical commit and its dist/release-continuation.js bytes. */
interface PlannerReceipt {
  version: string;
  commit: string;
  digest: string;
}

const plannerReceipts = new Map<string, PlannerReceipt>([
  ['v2026.11.15', { version: '2026.11.15', commit: 'c29fe88470401fb0515563b066a18de821f19029', digest: '7b60d9b5fb538fd3ffa37dacf9080e8d6cf185a36f6b8ade8545aefc685257a5' }],
  ['v2026.11.22', { version: '2026.11.22', commit: '1d9f9daba721f2cb8bec4aef69ca54402b08350e', digest: '138aacbd03d6cb6c91c7e6324f8229eb495934b331ac650d7bbfa69f33bc0730' }],
]);

/** Bind the planner that will execute to the independently verified workflow receipt. */
function verifyPlannerBytes(installed: Uint8Array, receipt: PlannerReceipt) {
  const installedDigest = createHash('sha256').update(installed).digest('hex');
  assert.equal(installedDigest, receipt.digest, 'Installed planner bytes differ from the verified release commit');
}

/** Validate the exact caller and executable without making network requests. */
function verifiedCallerPlanner(source: string, installed: Uint8Array, receipts = plannerReceipts): PlannerReceipt {
  let selected: PlannerReceipt | undefined;
  const resolveTags = (tag: string) => {
    selected = receipts.get(tag);
    return selected === undefined ? {} : { [tag]: selected.commit };
  };
  const evidence = inspectReleaseCaller(source, resolveTags);
  assert.ok(selected, 'No offline planner receipt for the workflow release tag');
  assert.equal(evidence.status, 'verified', evidence.errors.join('\n'));
  verifyPlannerBytes(installed, selected);
  return selected;
}

test('caller provenance rejects unrelated SHA and changed planner bytes while allowing independent workflow bumps', () => {
  const original = parseDocument(text);
  const pin = original.getIn(['jobs', 'release', 'uses'], true);
  assert.ok(isScalar(pin));
  const older = 'a'.repeat(40), newer = 'b'.repeat(40);
  const oldBytes = Buffer.from('prior planner fixture'), newBytes = Buffer.from('changed planner fixture');
  const receipts = new Map([
    ['v2026.11.15', { version: '2026.11.15', commit: older, digest: releaseDigest(oldBytes) }],
    ['v2026.11.22', { version: '2026.11.22', commit: newer, digest: releaseDigest(newBytes) }],
  ]);
  const prefix = 'unbraind/pm-ops/.github/workflows/daily-release.yml@';
  pin.value = prefix + older;
  pin.comment = ' v2026.11.15';
  assert.equal(verifiedCallerPlanner(original.toString(), oldBytes, receipts).commit, older);
  pin.value = prefix + newer;
  pin.comment = ' v2026.11.22';
  assert.throws(() => verifiedCallerPlanner(original.toString(), oldBytes, receipts), /Installed planner bytes differ/);
  assert.equal(verifiedCallerPlanner(original.toString(), newBytes, receipts).commit, newer);
  assert.throws(() => verifiedCallerPlanner(original.toString(), Buffer.concat([newBytes, Buffer.from(' ')]), receipts), /Installed planner bytes differ/);
  pin.value = prefix + 'f'.repeat(40);
  assert.throws(() => verifiedCallerPlanner(original.toString(), newBytes, receipts), /exact canonical pm-ops release tag/);
  pin.comment = ' v2026.12.01';
  assert.throws(() => verifiedCallerPlanner(original.toString(), newBytes, receipts), /No offline planner receipt/);
});

test('caller reconciliation holds queued checks and binds failed-release recovery to the archived candidate offline', t => {
  const previousOffline = process.env.PM_OPS_OFFLINE;
  process.env.PM_OPS_OFFLINE = '1';
  t.after(() => {
    if (previousOffline === undefined) delete process.env.PM_OPS_OFFLINE;
    else process.env.PM_OPS_OFFLINE = previousOffline;
  });
  t.mock.method(globalThis, 'fetch', async () => assert.fail('Release tests require only local inputs'));
  const planner = verifiedCallerPlanner(text, readFileSync(installedPlanner));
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
