/** Contracts owned by callers while the released workflow owns release execution. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as installedPlanner from '../node_modules/pm-ops/dist/release-continuation.js';
import type { ContinuationEvidence, ReleaseCandidate } from '../node_modules/pm-ops/dist/release-continuation.js';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import type { ExecFileSyncOptionsWithStringEncoding } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { devNull, tmpdir } from 'node:os';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { mock, test } from 'node:test';
import type { TestContext } from 'node:test';
import { isScalar, isSeq, parseDocument, stringify } from 'yaml';
import { parse } from '@babel/parser';
import { inspectReleaseCaller } from 'pm-ops/release-caller';

/** Inputs and permissions the package deliberately passes to the shared transaction. */
interface ReleaseCaller {
  on: { schedule: { cron: string }[]; workflow_dispatch: { inputs: Record<string, { type: string; required?: boolean; default?: boolean }> } };
  permissions: Record<string, string>;
  jobs: { release: { uses: string; permissions: Record<string, string>; with: Record<string, string | boolean> } };
}

const text = readFileSync(resolve('.github/workflows/release.yml'), 'utf8');
const document = parseDocument(text, { uniqueKeys: true });
const caller = document.toJS() as ReleaseCaller;
const { scripts } = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };

/** Resolve the check through the same complete generation policy used by the sync caller. */
function changelogArguments(name: string): string[] {
  if (name === 'changelog:check') {
    assert.equal(scripts[name], 'npm run changelog:full -- --check');
    return [...changelogArguments('changelog:full'), '--check'];
  }
  assert.ok(Object.hasOwn(scripts, name));
  return scripts[name].split(/\s+/u);
}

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

test('publication dispatch accepts only an optional string input without a default', () => {
  const publicationCommit = caller.on.workflow_dispatch.inputs['publication-commit'];
  assert.equal(publicationCommit.type, 'string');
  assert.equal(publicationCommit.required, false);
  assert.ok(!Object.hasOwn(publicationCommit, 'default'));
  assert.ok(!Object.hasOwn(caller.jobs.release.with, 'publication-commit'), 'The shared workflow reads the event input');
});

test('generation, checking and notes explicitly allow empty release sections before shared persistence ships', () => {
  for (const name of ['changelog', 'changelog:full', 'changelog:check', 'release:notes']) {
    assert.ok(changelogArguments(name).includes('--include-empty'), name);
  }
});

test('package changelog entry points retain dependency updates', () => {
  for (const name of ['changelog', 'changelog:full', 'changelog:check', 'release:notes']) {
    assert.ok(changelogArguments(name).includes('--dependency-updates'), name);
  }
});

test('package-owned approval and preparation inputs are preserved', () => {
  assert.deepEqual(caller.jobs.release.with, {
  "reconcile-only": "${{ (github.event_name == 'schedule' && github.event.schedule == '41 * * * *') || inputs.retire-unpublished == true }}",
  "retire-unpublished": "${{ github.event_name == 'workflow_dispatch' && inputs.retire-unpublished == true }}",
  "release-enabled": "${{ (github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v')) && vars.PM_RELEASE_APPROVED == 'true' }}",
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
const releaseToolsRemote = 'https://github.com/unbraind/pm-ops.git';
const adapterPath = 'scripts/release-continuation.ts';
const plannerPath = 'release-continuation.ts';
const relocateTools = 'mv "$GITHUB_WORKSPACE/.pm-ops-release-tools" "$RUNNER_TEMP/pm-ops-release-tools"';
const exportProvenance = 'printf \'PROVENANCE_SCRIPT=%s/pm-ops-release-tools/scripts/verify-registry-provenance.ts\\n\' "$RUNNER_TEMP" >> "$GITHUB_ENV"';
const exportSigner = 'printf \'PUBLISHING_WORKFLOW_REF=%s\\nPROVENANCE_SIGNER_WORKFLOW=%s\\n\' "$PUBLISHING_WORKFLOW_REF" "$PUBLISHING_WORKFLOW_REF" >> "$GITHUB_ENV"';
const runtimeEntry = 'dist/continuation-runtime.js';
const runtimeFloor = 'node "${CONTINUATION_SCRIPT%/scripts/*}/' + runtimeEntry + '"';
const installRecordedTools = 'node "$CONTINUATION_SCRIPT" tools';
const locateRecordedTools = 'set -euo pipefail\nmv "$GITHUB_WORKSPACE/.pm-ops-recorded-tools" "$RUNNER_TEMP/pm-ops-recorded-tools"\n'
  + 'printf \'RELEASE_TOOLS_ROOT=%s/pm-ops-recorded-tools\\n\' "$RUNNER_TEMP" >> "$GITHUB_ENV"';
const approvedMain = "inputs.release-enabled && github.ref == 'refs/heads/main'";
const botTagDispatch = "(github.event_name == 'workflow_dispatch' && github.actor == 'github-actions[bot]' && !inputs.retire-unpublished && startsWith(github.ref, 'refs/tags/v'))";
const actionableRelease = ' && contains(fromJSON(\'["publish","recover","complete"]\'), needs.reconcile.outputs.action)';
const canRelease = approvedMain + actionableRelease;
const tagDispatchPin = '9d0be8d622209aa8416cddfa8cf2dac319da5f01';
const canPrepare = approvedMain + " && !inputs.reconcile-only && needs.reconcile.outputs.pending == 'false'";
const canPublish = "(steps.continue.outputs.action == 'publish' || steps.continue.outputs.action == 'recover') && inputs.npm-publish";
const legacyPublisherPin = 'e5c9fd92c1877e70a66f8c61eee467f825cce475';
const legacyPublisherGate = "steps.continue.outputs.action != 'complete' && inputs.npm-publish";
const projectDirectory = '${{ env.NPM_PROJECT_PATH }}';
const publicationContract = parseDocument(readFileSync('test/fixtures/release-publication.yml', 'utf8')).toJS() as ReleaseStep[];
const releasePreflight = publicationContract.slice(0, -1);
const publisherCommand = publicationContract.at(-1)!.run;
const tagPublicationContract = parseDocument(readFileSync('test/fixtures/release-publication-tag-dispatch.yml', 'utf8')).toJS() as ReleaseStep[];
const tagPublicationPreflight = tagPublicationContract.slice(0, -1);
const tagPublisherCommand = tagPublicationContract.at(-1)!.run;
const probeCommand = 'node "$CONTINUATION_SCRIPT" probe';
const probeWithFailureDiagnostic = [probeCommand + ' || {',
  '  echo "::error::Inspect the release PR receipt, preparation artifact and publication evidence. Correct the reported failure and retry reconciliation on main."',
  '  exit 1', '}'].join('\n');
const verifyReleaseCommand = 'node "$CONTINUATION_SCRIPT" verify';
const mergedCheckoutCommand = 'git checkout --detach "$MERGED_SHA"';
const mergedTreeGuard = '[[ "$(git rev-parse \'HEAD^{tree}\')" == "$VERIFIED_TREE" ]]';
const mergedCheckoutScript = ['set -euo pipefail', 'git fetch origin main --force', mergedCheckoutCommand, mergedTreeGuard];
const candidateOutputs = ['opsVersion', 'tree', 'version', 'tag', 'headSha', 'packageName', 'cliVersion'] as const;
const handoffOutputs = ['receipt', 'artifact_id', 'runId', 'action', 'merged_sha', 'pending', 'pr_number', 'tools_sha', ...candidateOutputs] as const;
const signerBinding = '${{ job.workflow_ref }}';
const archivedVersionBinding = '${{ needs.reconcile.outputs.opsVersion }}';
const verifiedSignerBinding = '${{ steps.continue.outputs.signer_workflow }}';
const reconcileBindings = {
  GH_TOKEN: 'github.token', RELEASE_CONFIG: 'toJSON(inputs)', CALLER_WORKFLOW: 'github.workflow_ref', TRIGGER_SHA: 'github.sha',
  RELEASE_TIMEZONE: 'inputs.release-timezone', NPM_PROJECT_DIR: 'inputs.npm-project-dir',
  RETIRE_UNPUBLISHED: 'inputs.retire-unpublished', IS_RUST: 'inputs.rust',
} as const;
type ReconcileBinding = typeof reconcileBindings[keyof typeof reconcileBindings];
const typescriptPath = /^(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.ts$/u;
const ubuntuRunner = /^ubuntu-(?:latest|\d{2}\.\d{2})(?:-arm)?$/u;

/** Reconciliation steps whose declarative fields identify the continuation probe. */
interface ReleaseStep {
  name?: string;
  id?: string;
  if?: string | boolean;
  'continue-on-error'?: boolean;
  'working-directory'?: string;
  shell?: string;
  uses?: string;
  with?: {
    path?: string; repository?: string; ref?: string; 'node-version'?: string; 'artifact-ids'?: string;
    'run-id'?: string; 'github-token'?: string; 'skip-decompress'?: boolean | string;
  };
  env?: Record<string, string>;
  run?: string;
}

type WorkflowInput = boolean | number | string;
type WorkflowInputs = Record<string, WorkflowInput>;
const inputTypeDefaults = new Map<string, WorkflowInput>([['boolean', false], ['number', 0], ['string', '']]);
type RunDefaults = { run?: { shell?: string; 'working-directory'?: string } };

interface WorkflowJob {
  if?: string | boolean;
  needs?: string | string[];
  env?: Record<string, string>;
  steps?: ReleaseStep[];
  'runs-on'?: string;
  defaults?: RunDefaults;
  outputs?: Record<string, string>;
}

/** Reconciliation workflow fields needed to exercise its Linux execution and inputs. */
interface ReusableWorkflow {
  defaults?: RunDefaults;
  on?: { workflow_call?: { inputs?: Record<string, { type: string; default?: WorkflowInput }> } };
  jobs?: { reconcile?: WorkflowJob; prepare?: WorkflowJob; release?: WorkflowJob };
}

/** Normalize optional Actions expression delimiters and YAML folding. */
function workflowCondition(condition: string | boolean | undefined): string | undefined {
  return typeof condition === 'string' ? condition.trim().replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/u, '$1').replace(/\s+/gu, ' ') : undefined;
}

/** Require approved hourly reconciliation and the exact bot-tag admission on the dispatch pin. */
function assertReconciliationGuard(condition: WorkflowJob['if'], tagDispatch: boolean): void {
  const expected = tagDispatch ? `((${approvedMain}) || ${botTagDispatch})` : approvedMain;
  assert.equal(workflowCondition(condition), expected, 'Reconciliation must run on approved main even in hourly mode and admit only the pinned tag dispatch');
}

/** An explicit step shell takes precedence over the job and workflow defaults. */
function jobShell(workflow: ReusableWorkflow, job: WorkflowJob | undefined): string | undefined {
  return job?.defaults?.run?.shell ?? workflow.defaults?.run?.shell ?? (ubuntuRunner.test(job?.['runs-on'] ?? '') ? 'bash' : undefined);
}

/** Resolve the job default before falling back to the workflow default. */
function jobDirectory(workflow: ReusableWorkflow, job: WorkflowJob | undefined): string | undefined {
  return job?.defaults?.run?.['working-directory'] ?? workflow.defaults?.run?.['working-directory'];
}

/** Continuation must use the caller's runtime before any adapter setup or command. */
function assertNodeSetup(steps: ReleaseStep[], before: number): void {
  const installs = steps.flatMap((step, index) => step.uses?.startsWith('actions/setup-node@') ? [{ step, index }] : []);
  const first = installs[0];
  assert.ok(installs.length === 1 && first.index < before && first.step.if === undefined && !first.step['continue-on-error']
    && first.step.with?.['node-version'] === '${{ inputs.node-version }}', 'Job must set up Node from inputs.node-version before continuation');
}

/** Daily preparation waits on the reconciler and checks its empty-candidate result. */
function assertPreparationHandoff(prepare: WorkflowJob | undefined): void {
  assert.deepEqual([prepare?.needs].flat(), ['reconcile'], 'Prepare must depend only on reconciliation');
  assert.equal(workflowCondition(prepare?.if), canPrepare, 'Prepare must wait for a daily run with no pending candidate');
}

/** Verify the job outputs and their consumers in the pinned release handoff. */
function assertReleaseHandoff(workflow: ReusableWorkflow, probePath: string, commit: string) {
  const { reconcile, prepare, release } = workflow.jobs ?? {};
  for (const output of handoffOutputs) {
    assert.equal(reconcile?.outputs?.[output], '${{ steps.probe.outputs.' + output + ' }}', 'Reconciliation must expose the probe output ' + output);
  }
  assertPreparationHandoff(prepare);
  assert.deepEqual([release?.needs].flat(), ['reconcile'], 'Release must depend only on reconciliation');
  const releaseGuard = commit === tagDispatchPin
    ? `inputs.release-enabled && (github.ref == 'refs/heads/main' || ${botTagDispatch})${actionableRelease}` : canRelease;
  assert.equal(workflowCondition(release?.if), releaseGuard, 'Release must admit publish, recover and complete on approved main and the pinned tag dispatch');
  assert.equal(release?.env?.CANDIDATE_RECEIPT, '${{ needs.reconcile.outputs.receipt }}', 'Release must bind CANDIDATE_RECEIPT to the reconciled receipt');
  const steps = release?.steps ?? [];
  const verify = steps.findIndex(step => step.run?.trim() === verifyReleaseCommand);
  assert.ok(steps[verify]?.id === 'continue' && steps.filter(step => step.id === 'continue').length === 1,
    'Verify must keep the continue step ID consumed by publication');
  const download = steps.findIndex(step => step.uses?.startsWith('actions/download-artifact@'));
  assert.ok(verify >= 0 && steps[verify].if === undefined && !steps[verify]['continue-on-error'] && !Object.hasOwn(steps[verify].env ?? {}, 'CANDIDATE_RECEIPT'),
    'Verify must inherit the reconciled receipt');
  assertNodeSetup(steps, steps.findIndex(step => step.run !== undefined));
  assertWorkflowShell(steps[verify], jobShell(workflow, release));
  assertInheritedAdapter(steps[verify]);
  const defaultDirectory = jobDirectory(workflow, release);
  assertWorkspaceStep(steps[verify], defaultDirectory, 'Verify');
  const merged = assertReconciledCheckout(steps, verify, jobShell(workflow, release), release?.outputs?.commit, defaultDirectory);
  assertPublisherInputs(steps, merged, jobShell(workflow, release), commit, defaultDirectory);
  assert.ok(download >= 0 && download < verify && steps[download].if === undefined, 'Release must download the reconciled artifact before verify');
  assert.ok(!Object.keys(steps[download].with ?? {}).some(key => key.toLowerCase() === 'name'),
    'Release must not specify a name when downloading by artifact ID');
  assert.equal(steps[download].with?.['artifact-ids'], '${{ needs.reconcile.outputs.artifact_id }}', 'Release must download by the reconciled artifact ID');
  assert.equal(steps[download].with?.['run-id'], '${{ needs.reconcile.outputs.runId }}', 'Release must download from the reconciled run');
  assert.equal(steps[download].with?.['github-token'], '${{ github.token }}', 'Release must authenticate the cross-run download with the workflow token');
  assert.equal(steps[download].with?.path, '${{ runner.temp }}/release-artifact', 'Release must download into the verify handoff directory');
  const extraction = Object.entries(steps[download].with ?? {}).filter(([key]) => key.toLowerCase() === 'skip-decompress');
  assert.ok(extraction.every(([, value]) => value === false || (typeof value === 'string' && ['false', 'False', 'FALSE'].includes(value.trim()))),
    'Release must extract the reconciled artifact before verify');
  const runtime = assertReleaseAdapter(steps, { verify, download, probePath, shell: jobShell(workflow, release), defaultDirectory, version: release?.env?.PM_OPS_VERSION });
  return { step: steps[verify], runtime };
}

/** Locate the checkout of the archived tools independently of the active workflow checkout. */
function isArchivedToolsCheckout(step: ReleaseStep): boolean {
  return Boolean(step.uses?.startsWith('actions/checkout@') && step.if === undefined && !step['continue-on-error']
    && step.with?.repository === 'unbraind/pm-ops' && step.with.ref === '${{ needs.reconcile.outputs.tools_sha }}'
    && step.with.path === '.pm-ops-recorded-tools');
}

/** Follow the release adapter export through the intervening trusted preflight and download steps. */
function assertReleaseAdapter(steps: ReleaseStep[], { verify, download, probePath, shell, defaultDirectory, version }: {
  verify: number; download: number; probePath: string; shell: string | undefined; defaultDirectory?: string; version: string | undefined;
}): string | undefined {
  const { path, index } = workflowAdapterSetup(steps, download, shell, 'Release verification');
  assertWorkspaceStep(steps[index], defaultDirectory, 'Release adapter setup');
  assert.equal(path, probePath, 'Release verification must use the same pinned adapter as reconciliation');
  assert.ok(steps.slice(0, index).every(step => ![runtimeFloor, installRecordedTools].includes(step.run?.trim() ?? '')),
    'Release runtime and tools commands must follow the adapter export');
  const beforeVerify = steps.slice(index + 1, verify);
  for (const step of beforeVerify) {
    assertInheritedAdapter(step);
    if (step.run !== undefined) {
      assertWorkspaceStep(step, defaultDirectory, 'Release tools preflight');
      assert.ok([runtimeFloor, locateRecordedTools, installRecordedTools].includes(step.run.trim()) && step.if === undefined && !step['continue-on-error'],
        'Unexpected command between release adapter setup and verify');
      assertWorkflowShell(step, shell);
    } else {
      assert.ok(step === steps[download] || isArchivedToolsCheckout(step), 'Unexpected action between release adapter setup and verify');
    }
  }
  const recorded = beforeVerify.findIndex(isArchivedToolsCheckout);
  const located = beforeVerify.findIndex(step => step.run?.trim() === locateRecordedTools);
  const installers = beforeVerify.flatMap((step, position) => step.run?.trim() === installRecordedTools ? [position] : []);
  const [installed] = installers;
  assert.ok(installers.length === 1 && recorded >= 0 && recorded < located && located < installed && index + 1 + installed < download,
    'Archived tools checkout and export must precede installation and download');
  const overrides = beforeVerify[installed].env ?? {};
  assert.ok(version === archivedVersionBinding && !Object.hasOwn(overrides, 'PM_OPS_VERSION'),
    'Installer must inherit the reconciled PM_OPS_VERSION');
  assert.ok(!Object.hasOwn(overrides, 'RELEASE_TOOLS_ROOT'), 'Installer must inherit the exported archived tools directory');
  return beforeVerify.some(step => step.run?.trim() === runtimeFloor) ? continuationRuntimePath(path) : undefined;
}

/** Keep the release commands and checkout in the same caller worktree. */
function workspaceRoot(path: string | undefined): boolean {
  return path === undefined || ['', '.', './', '${{ github.workspace }}'].includes(path);
}

/** A required workspace command must use the directory Actions actually selects. */
function assertWorkspaceStep(step: ReleaseStep, defaultDirectory: string | undefined, label: string): void {
  assert.ok(workspaceRoot(step['working-directory'] ?? defaultDirectory), label + ' must work in the caller workspace');
}

/** Check the merged commit and candidate tree at checkout and propagate the merge to later jobs. */
function assertReconciledCheckout(steps: ReleaseStep[], verify: number, shell: string | undefined, commit: string | undefined, defaultDirectory?: string): number {
  const index = steps.findIndex(step => step.run?.split(/\r?\n/u).some(line => line.trim() === mergedCheckoutCommand));
  assert.ok(index > verify && steps[index].if === undefined && !steps[index]['continue-on-error'], 'Release must check out the merged commit after verifying the receipt');
  const checkout = steps.slice(0, index).findLast(step => step.uses?.startsWith('actions/checkout@') && workspaceRoot(step.with?.path));
  assert.ok(checkout && checkout.if === undefined && !checkout['continue-on-error']
    && (checkout.with?.repository === undefined || checkout.with.repository === '${{ github.repository }}')
    && ['main', 'refs/heads/main'].includes(checkout.with?.ref ?? ''), 'Release must check out the caller main in the workspace');
  assertWorkspaceStep(steps[index], defaultDirectory, 'Merged checkout');
  assertWorkflowShell(steps[index], shell);
  assert.deepEqual(steps[index].run?.split(/\r?\n/u).map(line => line.trim()).filter(Boolean), mergedCheckoutScript,
    'Checkout must enforce the reconciled tree after detaching the merge');
  assert.equal(steps[index].env?.MERGED_SHA, '${{ needs.reconcile.outputs.merged_sha }}', 'Checkout must use the reconciled merge SHA');
  assert.equal(steps[index].env?.VERIFIED_TREE, '${{ needs.reconcile.outputs.tree }}', 'Checkout must use the verified candidate tree');
  assert.equal(commit, '${{ needs.reconcile.outputs.merged_sha }}', 'Release must expose the checked-out merge SHA');
  return index;
}

/** Ignore only the display label when comparing the executable preflight structure. */
function releaseStepContract({ name: _name, ...step }: ReleaseStep): Omit<ReleaseStep, 'name'> {
  return step;
}

/** Preserve the verified checkout and execute the handoff that supplies publication inputs. */
function assertPublisherInputs(steps: ReleaseStep[], merged: number, shell: string | undefined, commit: string, defaultDirectory?: string): void {
  const publish = steps.findIndex(step => step.id === 'publish');
  assert.ok(publish >= 0, 'Release must include a publisher');
  const publisher = steps[publish];
  const tagDispatch = commit === tagDispatchPin;
  const preflight = tagDispatch ? tagPublicationPreflight : releasePreflight;
  // Match the reviewed sequence and execution fields, not a blacklist of Git commands.
  assert.deepEqual(steps.slice(merged + 1, publish).map(releaseStepContract), preflight.map(releaseStepContract),
    publish > merged ? 'Only the reviewed package-input and OIDC preflight may run between verified checkout and publisher'
      : 'Publisher must follow the verified merged checkout');
  assertWorkspaceStep(preflight[0], defaultDirectory, 'Package-input preflight');
  assertWorkflowShell(publisher, shell);
  assert.equal(publisher['working-directory'], projectDirectory, 'Publisher must run in the validated npm project directory');
  assert.equal(publisher.run, tagDispatch ? tagPublisherCommand : publisherCommand, 'Publisher must publish the verified archive or verify its existing provenance');
  assert.ok(!publisher['continue-on-error'] && publisher.uses === undefined, 'Publisher must execute its shell contract and propagate failure');
  const condition = workflowCondition(publisher.if);
  // The current upstream pin permits an empty verify action. Require the allowlist on replacement pins.
  assert.ok(condition === canPublish || (commit === legacyPublisherPin && condition === legacyPublisherGate),
    'Publisher must admit publish and recovery only when npm is enabled');
  assert.equal(publisher.env?.PROVENANCE_SIGNER_WORKFLOW, verifiedSignerBinding, 'Publisher must consume the verified signer');
  assert.equal(publisher.env?.NPM_VERSION, '${{ needs.reconcile.outputs.version }}', 'Publisher must consume the reconciled package version');
  if (tagDispatch) assert.equal(publisher.env?.EXPECTED_TAG, '${{ needs.reconcile.outputs.tag }}', 'Publisher must consume the reconciled release tag');
}

/** A continuation command must receive the adapter path exported by setup. */
function assertInheritedAdapter(step: ReleaseStep): void {
  assert.ok(!['CONTINUATION_SCRIPT', 'PUBLISHING_WORKFLOW_REF'].some(name => Object.hasOwn(step.env ?? {}, name)),
    'Continuation commands must inherit the selected adapter and signer');
}

/** Require a shell that executes the pinned commands, applying step, job and workflow precedence. */
function assertWorkflowShell(step: ReleaseStep, defaultShell: string | undefined): void {
  assert.equal(step.shell ?? defaultShell, 'bash', 'Release handoff commands require an executing Bash shell');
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

/** Locate the trusted Git checkout and the adapter it exports to subsequent commands. */
function workflowAdapterSetup(steps: ReleaseStep[], before: number, defaultShell: string | undefined, consumer: 'Reconciliation' | 'Release verification') {
  const checkout = steps.findIndex(step => step.uses?.startsWith('actions/checkout@')
    && step.if === undefined && step.with?.repository === 'unbraind/pm-ops'
    && step.with.ref === '${{ job.workflow_sha }}' && step.with.path === '.pm-ops-release-tools');
  assert.ok(checkout >= 0, consumer + ' must check out its own tools commit');
  const setups = steps.slice(0, before).flatMap((step, index) => {
    const lines = step.run?.split(/\r?\n/u).map(line => line.trim()) ?? [];
    return lines.flatMap((line, offset) => /\bCONTINUATION_SCRIPT\s*=/u.test(line) ? [{ step, lines, index, offset, line }] : []);
  });
  assert.equal(setups.length, 1, 'The workflow must select exactly one continuation adapter for ' + (consumer === 'Reconciliation' ? 'the probe' : 'release verification'));
  const [{ step, lines, index, offset, line }] = setups;
  const setupPrefix = lines.slice(0, offset).filter(Boolean);
  const path = /^printf 'CONTINUATION_SCRIPT=%s\/pm-ops-release-tools\/([^']+)\\n' "\$RUNNER_TEMP" >> "\$GITHUB_ENV"$/u.exec(line)?.[1];
  if (setupPrefix[0] === 'set -euo pipefail') setupPrefix.shift();
  assert.ok(index > checkout && step.if === undefined && !step['continue-on-error'] && setupPrefix.length === 1 && setupPrefix[0] === relocateTools
    && path && path.startsWith('scripts/') && typescriptPath.test(path), 'The workflow must select the exact TypeScript continuation adapter');
  assert.deepEqual(lines.slice(offset + 1).filter(Boolean), [exportProvenance, exportSigner],
    'The setup suffix must preserve the adapter export and set its signer');
  assert.equal(step.env?.PUBLISHING_WORKFLOW_REF, signerBinding, 'The setup must take its signer from the reusable workflow ref');
  assertWorkflowShell(step, defaultShell);
  return { path, index };
}

/** Match Bash's shortest /scripts/* suffix, including for a nested adapter. */
function continuationRuntimePath(path: string): string {
  return posix.join(path.slice(0, Math.max(0, path.lastIndexOf('/scripts/'))), runtimeEntry);
}

/** Trace the exact environment assignment consumed by the reconciliation probe. */
function workflowAdapterPath(steps: ReleaseStep[], defaultShell: string | undefined, defaultDirectory?: string, tagDispatch = false) {
  const probe = steps.findIndex(step => step.id === 'probe');
  assert.ok(probe >= 0 && steps.filter(step => step.id === 'probe').length === 1
    && steps[probe].run?.trim() === (tagDispatch ? probeWithFailureDiagnostic : probeCommand)
    && steps[probe].if === undefined && !steps[probe]['continue-on-error'],
  'Reconciliation must run the selected adapter');
  assertWorkspaceStep(steps[probe], defaultDirectory, 'Probe');
  const { path, index } = workflowAdapterSetup(steps, probe, defaultShell, 'Reconciliation');
  assertNodeSetup(steps, index);
  assert.ok(steps.slice(index + 1, probe).every(next => next.run?.trim() === runtimeFloor && next.if === undefined),
    'Unexpected step between the adapter setup and probe');
  for (const runStep of steps.slice(index + 1, probe + 1)) assertWorkflowShell(runStep, defaultShell);
  for (const runStep of steps.slice(index + 1, probe + 1)) assertInheritedAdapter(runStep);
  for (const runStep of steps.slice(index, probe)) assertWorkspaceStep(runStep, defaultDirectory, 'Reconciliation preflight');
  const runtime = probe > index + 1 ? continuationRuntimePath(path) : undefined;
  return { path, step: steps[probe], runtime };
}

/** Read the pinned job's declared environment before supplying any synthetic context values. */
function workflowAdapterBindings(workflow: ReturnType<typeof parseDocument>, job: 'reconcile' | 'release', step: ReleaseStep) {
  const label = job === 'reconcile' ? 'reconciliation' : 'release';
  return Object.entries(reconcileBindings).flatMap(([name, expected]): [string, ReconcileBinding][] => {
    const value = workflow.getIn(['jobs', job, 'env', name], true);
    assert.ok(!Object.hasOwn(step.env ?? {}, name), (job === 'reconcile' ? 'Probe' : 'Verify') + ' must inherit the pinned job binding for ' + name);
    if (job === 'release' && name === 'RETIRE_UNPUBLISHED' && value === undefined) return [];
    assert.ok(isScalar(value) && typeof value.value === 'string', 'Pinned ' + label + ' job must declare ' + name);
    const binding = /^\$\{\{\s*(.*?)\s*\}\}$/u.exec(value.value.trim())?.[1];
    assert.equal(binding, expected, 'Pinned ' + label + ' job must bind ' + name + ' to ' + expected);
    return [[name, binding]];
  });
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
  return resolveSourceImport(path, imports[0]);
}

/** Resolve a relative source import within the verified TypeScript tree. */
function resolveSourceImport(path: string, specifier: string): string {
  assert.match(specifier, /^\.\.?\//u, 'The workflow adapter must import the TypeScript planner from a relative path');
  const imported = posix.normalize(posix.join(posix.dirname(path), specifier));
  assert.match(imported, typescriptPath, 'The workflow adapter must import the TypeScript planner within the pinned tree');
  return imported;
}

/** Supply pm-ops with the tag and callee from the same local source. */
function inspectLocalCaller(source: string, tools: ReleaseTools) {
  let tag = '', commit = '';
  let workflowSource: string | undefined;
  const resolveTags = (name: string) => {
    tag = name;
    commit = tools.tagCommit(name);
    return { [name]: commit };
  };
  const execute = childProcess.execFileSync;
  // pm-ops 2026.12.15 reads the callee separately when its snapshot lacks the SHA.
  const transport = mock.method(childProcess, 'execFileSync', ((file: string, args: readonly string[], options: ExecFileSyncOptionsWithStringEncoding) => {
    if (file !== 'gh' && file !== 'curl') return execute(file, args, options);
    assert.equal(file, 'gh', 'Local caller inspection must never use curl');
    assert.match(commit, /^[a-f0-9]{40}$/u, 'Resolve the canonical tag before reading its workflow');
    assert.deepEqual(args, ['api', '--hostname', 'github.com', `repos/unbraind/pm-ops/contents/${reusablePath}?ref=${commit}`, '--jq', '.content']);
    workflowSource = pinnedBlob(tools, commit, reusablePath);
    return Buffer.from(workflowSource).toString('base64');
  }) as typeof execute);
  syncBuiltinESMExports();
  try {
    const evidence = inspectReleaseCaller(source, resolveTags);
    assert.equal(evidence.status, 'verified', evidence.errors.join('\n'));
  } finally {
    transport.mock.restore();
    syncBuiltinESMExports();
  }
  return { tag, commit, workflowSource: workflowSource ?? pinnedBlob(tools, commit, reusablePath) };
}

/** Resolve the caller's canonical tag and trace the executable selected by that workflow. */
function selectWorkflowPlanner(source: string, tools: ReleaseTools) {
  const { tag, commit, workflowSource } = inspectLocalCaller(source, tools);
  const exactWorkflow = parseDocument(workflowSource, { uniqueKeys: true });
  assert.deepEqual(exactWorkflow.errors, []);
  const upstream = exactWorkflow.toJS() as ReusableWorkflow;
  const job = upstream.jobs?.reconcile;
  const tagDispatch = commit === tagDispatchPin;
  assert.match(job?.['runs-on'] ?? '', ubuntuRunner, 'Probe output parsing requires an Ubuntu reconciliation runner');
  assertReconciliationGuard(job?.if, tagDispatch);
  const { path, step, runtime } = workflowAdapterPath(job?.steps ?? [], jobShell(upstream, job), jobDirectory(upstream, job), tagDispatch);
  if (runtime) pinnedBlob(tools, commit, runtime);
  const bindings = workflowAdapterBindings(exactWorkflow, 'reconcile', step);
  const verification = assertReleaseHandoff(upstream, path, commit);
  if (verification.runtime) pinnedBlob(tools, commit, verification.runtime);
  const verifyBindings = workflowAdapterBindings(exactWorkflow, 'release', verification.step);
  const planner = importedPlannerPath(pinnedBlob(tools, commit, path), path);
  const defaults = Object.fromEntries(Object.entries(upstream.on?.workflow_call?.inputs ?? {}).map(([name, input]) => {
    const fallback = inputTypeDefaults.get(input.type);
    assert.ok(fallback !== undefined, 'Unsupported reusable workflow input type for ' + name);
    return [name, input.default ?? fallback];
  }));
  return { commit, version: tag.slice(1), adapter: path, bindings, verifyBindings, planner, defaults, source: pinnedBlob(tools, commit, planner) };
}

/** Manage a scratch Git store without repository overrides, credentials or implicit fetches. */
function releaseGit(directory: string, args: string[]): string {
  const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: devNull, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0' };
  return execFileSync('git', ['--git-dir', directory, ...args], { env, encoding: 'utf8', timeout: 40000 });
}

/** Read immutable Git objects with lazy fetching and replacement objects disabled. */
function localReleaseTools(directory: string): ReleaseTools {
  const git = (args: string[]) => releaseGit(directory, args);
  assert.equal(git(['remote', 'get-url', 'origin']).trim(), releaseToolsRemote);
  return {
    tagCommit: tag => git(['rev-parse', '--verify', `refs/tags/${tag}^{commit}`]).trim(),
    readBlob: (commit, path) => {
      const object = `${commit}:${path}`;
      const oid = /^100(?:644|755) blob ([a-f0-9]{40})\t/u.exec(git(['ls-tree', '-z', commit, '--', path]))?.[1];
      assert.ok(oid, 'Missing regular file in the pinned workflow tree: ' + path);
      return { oid, content: git(['show', object]) };
    },
  };
}

/** Initialize a disposable store with the canonical public Git remote. */
function emptyReleaseToolsStore(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'unit-release-git-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  releaseGit(directory, ['init', '--bare', '--quiet', directory]);
  releaseGit(directory, ['remote', 'add', 'origin', releaseToolsRemote]);
  return directory;
}

/** Acquire only the selected public release tag in GitHub Actions. */
function preloadReleaseTools(t: TestContext): ReleaseTools {
  const directory = emptyReleaseToolsStore(t);
  const local = localReleaseTools(directory);
  return { ...local, tagCommit: tag => {
    assert.match(tag, /^v\d{4}\.\d{2}\.\d{2}(?:-\d+)?$/u);
    const ref = 'refs/tags/' + tag;
    releaseGit(directory, ['fetch', '--quiet', '--no-tags', '--depth=1', 'origin', ref + ':' + ref]);
    return local.tagCommit(tag);
  } };
}

/** Require source verification in Actions and allow preloaded Git for offline runs. */
function releaseToolsForRun(t: TestContext, env = process.env, preload = preloadReleaseTools): ReleaseTools | undefined {
  if (env.PM_UNIT_RELEASE_TOOLS) return localReleaseTools(env.PM_UNIT_RELEASE_TOOLS);
  if (env.GITHUB_ACTIONS !== 'true') return undefined;
  assert.ok(!['1', 'true'].includes(env.PM_OPS_OFFLINE ?? ''), 'Offline GitHub Actions requires preloaded workflow Git objects');
  return preload(t);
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

/** Materialize the adapter and its runtime imports from verified objects in the same tree. */
function stageProbeSource(directory: string, tools: ReleaseTools, selected: ReturnType<typeof selectWorkflowPlanner>): void {
  const visited = new Set<string>();
  const pending = [selected.adapter];
  for (const path of pending) {
    if (visited.has(path)) continue;
    visited.add(path);
    const source = pinnedBlob(tools, selected.commit, path);
    if (path === selected.planner) assert.equal(source, selected.source);
    const file = join(directory, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
    for (const node of parse(source, { sourceType: 'module', plugins: ['typescript'] }).program.body) {
      if ((node.type === 'ImportDeclaration' && node.importKind !== 'type') || node.type === 'ExportAllDeclaration'
        || (node.type === 'ExportNamedDeclaration' && node.exportKind !== 'type' && node.source)) {
        const specifier = node.source?.value;
        if (specifier && !specifier.startsWith('node:')) pending.push(resolveSourceImport(path, specifier));
      }
    }
  }
  assert.ok(visited.has(selected.planner), 'The probe must stage the same planner as the source assertions');
}

/** The adapter sees only explicit read-only responses and may write its workflow output file. */
interface ProbeEvidence {
  configuration: WorkflowInputs;
  receipt: { candidate: ReleaseCandidate; artifactId: number };
  mergeSha: string;
  prNumber: number;
  repository: string;
  workflow: string;
  head: string;
  http: Record<string, unknown>;
  cli: Record<string, unknown>;
}

type ReleaseArchive = Record<'candidate.json' | 'RELEASE_NOTES.md' | 'package.tgz', Buffer>;

/** Use the executing workflow commit as the signer, independently of archived tools. */
function publishingJobRef(commit: string): string {
  return 'unbraind/pm-ops/' + reusablePath + '@' + commit;
}

/** Provide synthetic HTTP and gh reads before Node starts the exact adapter entry point. */
const probePreload = `
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { readFileSync } from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
const { http, cli } = JSON.parse(readFileSync(new URL('./evidence.json', import.meta.url), 'utf8'));
globalThis.fetch = async (url, options) => {
  assert.equal(options?.method ?? 'GET', 'GET', 'Probe must make read-only requests');
  assert.ok(Object.hasOwn(http, String(url)), 'Unexpected probe request: ' + url);
  const data = http[String(url)];
  return data === null ? new Response(null, { status: 404 }) : Response.json(data);
};
childProcess.execFileSync = (program, args) => {
  assert.ok(program === 'gh' && args[0] === 'api' && Object.hasOwn(cli, args[1]), 'Unexpected probe subprocess');
  return JSON.stringify(cli[args[1]]);
};
syncBuiltinESMExports();
const builtins = new Set(['node:assert/strict', 'node:child_process', 'node:crypto', 'node:fs', 'node:module', 'node:os', 'node:path', 'node:url']);
const tree = new URL('../source/', import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  const result = next(specifier, context);
  assert.ok(builtins.has(result.url) || result.url.startsWith(tree), 'Unexpected probe module: ' + result.url);
  return result;
} });
`;

/** Launch the pinned probe or verify command with only synthetic inputs and files. */
function pinnedProbe(t: TestContext, tools: ReleaseTools, selected: ReturnType<typeof selectWorkflowPlanner>, witness?: 'throw' | 'recover' | 'complete') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'unit-release-probe-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  stageProbeSource(source, tools, selected);
  if (witness) replacePlannerDecision(join(source, selected.planner), witness);
  writeFileSync(join(source, 'package.json'), '{"type":"module"}');
  return (evidence: ProbeEvidence, archive?: ReleaseArchive) => {
    const directory = mkdtempSync(join(root, 'case-'));
    const output = join(directory, 'output');
    const preload = join(directory, 'preload.mjs');
    writeFileSync(output, '');
    writeFileSync(preload, probePreload);
    writeFileSync(join(directory, 'evidence.json'), JSON.stringify({ http: evidence.http, cli: evidence.cli }));
    if (archive) {
      const handoff = join(directory, 'release-artifact');
      mkdirSync(handoff);
      for (const [name, data] of Object.entries(archive)) writeFileSync(join(handoff, name), data);
    }
    const context: Record<ReconcileBinding, string> = {
      'github.token': 'fixture', 'toJSON(inputs)': JSON.stringify(evidence.configuration),
      'github.workflow_ref': evidence.repository + '/' + evidence.workflow + '@refs/heads/main', 'github.sha': evidence.head,
      'inputs.release-timezone': String(evidence.configuration['release-timezone'] ?? 'UTC'),
      'inputs.npm-project-dir': String(evidence.configuration['npm-project-dir'] ?? '.'),
      'inputs.retire-unpublished': String(evidence.configuration['retire-unpublished'] ?? false),
      'inputs.rust': String(evidence.configuration.rust ?? false),
    };
    const bindings = archive ? selected.verifyBindings : selected.bindings;
    const env = { PM_OPS_OFFLINE: '1', GITHUB_REPOSITORY: evidence.repository, GITHUB_OUTPUT: output, RUNNER_TEMP: directory,
      PUBLISHING_WORKFLOW_REF: publishingJobRef(selected.commit),
      ...Object.fromEntries(bindings.map(([name, binding]) => [name, context[binding]])),
      ...(archive ? { CANDIDATE_RECEIPT: JSON.stringify(evidence.receipt) } : {}) };
    const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=' + root, '--allow-fs-write=' + output,
      '--import', preload, join(source, selected.adapter), archive ? 'verify' : 'probe'], { cwd: directory, env, encoding: 'utf8', timeout: 20000 });
    assert.ifError(result.error);
    return { status: result.status, stderr: result.stderr, output: readFileSync(output, 'utf8') };
  };
}

/** Replace only the planner decision in a separate execution to prove the adapter observes it. */
function replacePlannerDecision(path: string, witness: 'throw' | 'recover' | 'complete'): void {
  const original = path + '.witness-original.ts';
  renameSync(path, original);
  const decision = witness === 'throw' ? 'throw new Error("Selected planner invocation witness");' : 'return ' + JSON.stringify(witness) + ';';
  writeFileSync(path, 'export * from ' + JSON.stringify('./' + basename(original)) + ';\n'
    + 'export function decideReleaseContinuation() { ' + decision + ' }\n');
}

/** Decode Ubuntu runner records with case-insensitive names and verbatim last values. */
function probeOutputs(output: string): Map<string, string> {
  const lines = output.split('\n');
  const records = new Map<string, string>();
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (line === '') continue;
    const equals = line.indexOf('=');
    const delimiter = line.indexOf('<<');
    const inline = equals >= 0 && (delimiter < 0 || equals < delimiter);
    const separator = inline ? equals : delimiter;
    assert.ok(separator > 0, 'Malformed probe output record');
    const name = line.slice(0, separator).toLowerCase();
    const value = line.slice(separator + (inline ? 1 : 2));
    if (inline) {
      records.set(name, value);
    } else {
      const end = lines.indexOf(value, index + 1);
      assert.ok(value && end >= 0, 'Unterminated probe output record');
      records.set(name, lines.slice(index + 1, end).join('\n'));
      index = end;
    }
  }
  return records;
}

/** Verify the receipt consumed by the publication handoff belongs to the exact candidate and artifact. */
function assertProbeReceipt(outputs: Map<string, string>, expected: ProbeEvidence['receipt']): void {
  const receipt = outputs.get('receipt');
  assert.ok(receipt, 'Probe must emit the archived receipt');
  assert.deepEqual(JSON.parse(receipt), expected, 'Probe receipt must match the archived candidate and artifact ID');
  assert.equal(outputs.get('artifact_id'), String(expected.artifactId), 'Probe must emit the archived artifact ID separately');
  assert.equal(outputs.get('runid'), String(expected.candidate.runId), 'Probe must emit the archived run ID separately');
}

/** Check the standalone job inputs separately from the archived candidate receipt. */
function assertProbeHandoffValues(outputs: Map<string, string>, evidence: ProbeEvidence): void {
  const { candidate } = evidence.receipt;
  assert.equal(outputs.get('merged_sha'), evidence.mergeSha, 'Probe must emit the PR merge SHA separately');
  assert.equal(outputs.get('pending'), 'true', 'A reconciled candidate must block fresh preparation');
  assert.equal(outputs.get('pr_number'), String(evidence.prNumber), 'Probe must identify the reconciled PR');
  assert.equal(outputs.get('tools_sha'), candidate.toolsSha, 'Probe must identify the archived tools commit');
  for (const key of candidateOutputs) {
    assert.equal(outputs.get(key.toLowerCase()), String(candidate[key]), 'Probe must expose the archived ' + key);
  }
}

/** An empty candidate discovery must emit the value consumed by daily preparation. */
function assertNoCandidateProbe(probe: ReturnType<typeof pinnedProbe>, evidence: ProbeEvidence): void {
  const result = probe(evidence);
  assert.equal(result.status, 0, 'Empty reconciliation must succeed: ' + result.stderr);
  const outputs = probeOutputs(result.output);
  assert.equal(outputs.get('pending'), 'false', 'Empty reconciliation must emit pending=false');
  assert.ok(!outputs.has('action'), 'Empty reconciliation must not emit a release action');
}

/** Inspect the result of perturbing the selected decision while keeping the adapter unchanged. */
function assertPlannerInvocation(probe: ReturnType<typeof pinnedProbe>, green: ProbeEvidence): void {
  const result = probe(green);
  assert.equal(result.status, 1, 'Probe must observe the selected planner invocation witness: ' + result.stderr);
  assert.match(result.stderr, /Selected planner invocation witness/);
  assert.notEqual(probeOutputs(result.output).get('action'), 'publish');
}

/** Prove a valid replacement decision changes the actual workflow output on identical evidence. */
function assertPlannerDecision(probe: ReturnType<typeof pinnedProbe>, green: ProbeEvidence, action: 'recover' | 'complete' = 'recover'): void {
  const observed = probe(green);
  assert.equal(observed.status, 0, 'Probe must complete with the alternate planner decision: ' + observed.stderr);
  const outputs = probeOutputs(observed.output);
  assert.equal(outputs.get('action'), action, 'Probe must emit the selected planner return value');
  assertProbeReceipt(outputs, green.receipt);
  assertProbeHandoffValues(outputs, green);
}

/** Require refusal with incomplete protection and a publish decision when the same evidence is green. */
function assertProbeDecisions(probe: ReturnType<typeof pinnedProbe>, blocked: ProbeEvidence[], green: ProbeEvidence): void {
  for (const witness of blocked) {
    const denied = probe(witness);
    assert.equal(denied.status, 1, 'Reconciliation probe must refuse incomplete protection: ' + denied.stderr);
    assert.match(denied.stderr, /Required protection proof/);
    assert.notEqual(probeOutputs(denied.output).get('action'), 'publish');
  }
  const admitted = probe(green);
  assert.equal(admitted.status, 0, 'Reconciliation probe must start and use the selected planner: ' + admitted.stderr);
  const outputs = probeOutputs(admitted.output);
  assert.equal(outputs.get('action'), 'publish', 'Probe must emit the publish action as an output record');
  assertProbeReceipt(outputs, green.receipt);
  assertProbeHandoffValues(outputs, green);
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

const releaseFixtureSteps = {
  caller: 1, tools: 2, setup: 3, recorded: 4, locate: 5, install: 6, download: 7, verify: 8, merged: 9, publish: 12,
} as const;

/** Build the same checkout, environment and probe wiring used in the reusable workflow. */
function workflowFixture(path: string, additionalSteps: ReleaseStep[] = []): string {
  const env = Object.fromEntries(Object.entries(reconcileBindings).map(([key, expression]) => [key, '${{ ' + expression + ' }}']));
  const outputs = Object.fromEntries(handoffOutputs.map(output => [output, '${{ steps.probe.outputs.' + output + ' }}']));
  /** Give each job its own setup action without YAML aliases. */
  const setupNode = () => ({ uses: 'actions/setup-node@fixture', with: { 'node-version': '${{ inputs.node-version }}' } });
  /** Model the trusted checkout and export independently in each job. */
  const trustedTools = () => [
    { uses: 'actions/checkout@fixture', with: { repository: 'unbraind/pm-ops', ref: '${{ job.workflow_sha }}', path: '.pm-ops-release-tools' } },
    { shell: 'bash', env: { PUBLISHING_WORKFLOW_REF: signerBinding }, run: [
      relocateTools, "printf 'CONTINUATION_SCRIPT=%s/pm-ops-release-tools/" + path + "\\n' \"$RUNNER_TEMP\" >> \"$GITHUB_ENV\"",
      exportProvenance, exportSigner,
    ].join('\n') },
  ];
  return stringify({ on: { workflow_call: {} }, jobs: { reconcile: { if: approvedMain, 'runs-on': 'ubuntu-latest', env, outputs, steps: [
    setupNode(),
    ...trustedTools(),
    ...additionalSteps,
    { id: 'probe', shell: 'bash', run: 'node "$CONTINUATION_SCRIPT" probe' },
  ] }, prepare: { if: canPrepare, needs: 'reconcile' }, release: {
    'runs-on': 'ubuntu-latest',
    if: canRelease, needs: 'reconcile', env: { ...env, CANDIDATE_RECEIPT: '${{ needs.reconcile.outputs.receipt }}', PM_OPS_VERSION: archivedVersionBinding },
    outputs: { commit: '${{ needs.reconcile.outputs.merged_sha }}' },
    steps: [
      setupNode(),
      { uses: 'actions/checkout@fixture', with: { ref: 'main' } },
      ...trustedTools(),
      { uses: 'actions/checkout@fixture', with: { repository: 'unbraind/pm-ops', ref: '${{ needs.reconcile.outputs.tools_sha }}', path: '.pm-ops-recorded-tools' } },
      { shell: 'bash', run: locateRecordedTools },
      { shell: 'bash', run: installRecordedTools },
      { uses: 'actions/download-artifact@fixture', with: {
        'artifact-ids': '${{ needs.reconcile.outputs.artifact_id }}', 'run-id': '${{ needs.reconcile.outputs.runId }}',
        'github-token': '${{ github.token }}', path: '${{ runner.temp }}/release-artifact',
      } },
      { id: 'continue', shell: 'bash', run: verifyReleaseCommand },
      { shell: 'bash', run: mergedCheckoutScript.join('\n'), env: { MERGED_SHA: '${{ needs.reconcile.outputs.merged_sha }}', VERIFIED_TREE: '${{ needs.reconcile.outputs.tree }}' } },
      ...releasePreflight,
      { id: 'publish', if: canPublish, shell: 'bash', run: publisherCommand, 'working-directory': projectDirectory,
        env: { NPM_VERSION: '${{ needs.reconcile.outputs.version }}', PROVENANCE_SIGNER_WORKFLOW: verifiedSignerBinding } },
    ],
  } } });
}

test('caller provenance rejects unrelated SHA and changed source bytes while allowing independent workflow bumps', t => {
  offline(t);
  const changed = parseDocument(text);
  const pin = changed.getIn(['jobs', 'release', 'uses'], true);
  assert.ok(isScalar(pin));
  const older = 'a'.repeat(40), newer = 'b'.repeat(40);
  const tags = new Map([['v2026.11.22', older], ['v2026.11.27', newer], ['v2026.12.01', older]]);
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
  pin.comment = ' v2026.12.01';
  assert.throws(() => selectWorkflowPlanner(changed.toString(), tools), /exact canonical pm-ops release tag/,
    'Tag disagreement alone must refuse a valid workflow SHA');
  pin.comment = ' v2026.11.27';
  assert.throws(() => selectWorkflowPlanner(changed.toString(), { ...tools, readBlob: (commit, path) => {
    const blob = tools.readBlob(commit, path);
    return path === plannerPath ? { ...blob, content: 'stale source' } : blob;
  } }), /Release source blob differs/);
  objects.set(adapterPath, 'import { decideReleaseContinuation } from "../dist/release-continuation.js";');
  assert.throws(() => selectWorkflowPlanner(changed.toString(), tools), /must import the TypeScript planner/);
  pin.value = prefix + 'f'.repeat(40);
  assert.throws(() => selectWorkflowPlanner(changed.toString(), tools), /exact canonical pm-ops release tag/);
});

test('workflow source selection follows the exact active adapter and its imported module', t => {
  offline(t);
  const commit = legacyPublisherPin;
  const fixtureCaller = fixtureCallerAt(commit);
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
    assert.throws(() => selectWorkflowPlanner(fixtureCaller, tools), /must select the exact TypeScript continuation adapter/);
  }
  objects.set(reusablePath, workflowFixture(adapterPath + '/fallback.ts'));
  assert.throws(() => selectWorkflowPlanner(fixtureCaller, tools), /The selected tree must contain scripts\/release-continuation\.ts\/fallback\.ts/);
  objects.set(reusablePath, workflowFixture(adapterPath, [{ run: 'echo "CONTINUATION_SCRIPT=somewhere-else" >> "$GITHUB_ENV"' }]));
  assert.throws(() => selectWorkflowPlanner(fixtureCaller, tools), /must select exactly one continuation adapter/);
  objects.set(reusablePath, workflowFixture(adapterPath).replace(relocateTools, 'if false; then\n          ' + relocateTools));
  assert.throws(() => selectWorkflowPlanner(fixtureCaller, tools), /must select the exact TypeScript continuation adapter/);

  const variantAdapter = 'scripts/reconciliation/adapter.ts';
  const variantPlanner = 'shared/current.planner.ts';
  objects.set(reusablePath, workflowFixture(variantAdapter));
  objects.set(variantPlanner, 'export const releaseDigest = () => "selected planner";');
  objects.set(variantAdapter, '// import { decideReleaseContinuation } from "../release-continuation.ts";\n'
    + 'import { decideReleaseContinuation as decide } from "../../shared/current.planner.ts";');
  const selected = selectWorkflowPlanner(fixtureCaller, tools);
  assert.equal(loadSourcePlanner(t, selected.source).releaseDigest('fixture'), 'selected planner');
  for (const importPath of ['../../../shared/current.planner.ts', '../../shared/current.planner.ts.disabled', 'release-tools']) {
    objects.set(variantAdapter, 'import { decideReleaseContinuation } from "' + importPath + '";');
    assert.throws(() => selectWorkflowPlanner(fixtureCaller, tools), /must import the TypeScript planner/);
  }
  objects.set(variantAdapter, 'import type { decideReleaseContinuation } from "../../shared/current.planner.ts";');
  assert.throws(() => selectWorkflowPlanner(fixtureCaller, tools), /must import the TypeScript planner/);
});

/** Model approved schedule inputs after Actions evaluates the caller's expressions. */
function evaluatedScheduledInputs(reconcileOnly: boolean, defaults: WorkflowInputs = {}): WorkflowInputs {
  return { ...defaults, ...caller.jobs.release.with, 'release-enabled': true, 'retire-unpublished': false, 'reconcile-only': reconcileOnly };
}

/** Build the same recovery witness for the installed planner and the workflow-selected planner. */
function assertReconciliation(planner: Planner, selected?: ReturnType<typeof selectWorkflowPlanner>) {
  const preparationInputs = evaluatedScheduledInputs(false, selected?.defaults);
  const reconciliationInputs = evaluatedScheduledInputs(true, selected?.defaults);
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  const { decideReleaseContinuation, releaseConfigDigest, releaseDigest, verifyReleaseHandoff } = planner;
  const repository = 'unbraind/pm-unit', workflow = '.github/workflows/release.yml';
  const baseSha = 'a'.repeat(40), headSha = 'b'.repeat(40), merged = 'c'.repeat(40);
  const notes = Buffer.from('Dependency update'), bytes = Buffer.from('verified package fixture');
  const candidate: ReleaseCandidate = {
    schema: 1, repository, defaultBranch: 'main', baseSha, headSha, tree: 'd'.repeat(40),
    workflow, version: '2026.11.29', tag: 'v2026.11.29', packageName: manifest.name,
    notesSha256: releaseDigest(notes), packageSha256: releaseDigest(bytes),
    packageIntegrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
    cliVersion: manifest.devDependencies['@unbrained/pm-cli'], opsVersion: selected?.version ?? manifest.devDependencies['pm-ops'],
    toolsSha: 'f'.repeat(40), configDigest: releaseConfigDigest(preparationInputs), runId: 1, runAttempt: 1, npmPublish: true,
  };
  const evidence: ContinuationEvidence = {
    repository, defaultBranch: 'main', workflow, configDigest: releaseConfigDigest(reconciliationInputs),
    mainSha: baseSha, triggerSha: baseSha, mergedTree: candidate.tree, mergedParents: [baseSha],
    pr: { number: 1, author: 'github-actions[bot]', repository, headRepository: repository, base: 'main',
      branch: 'release/' + candidate.version, head: headSha, state: 'open', merged: false, mergedSha: null },
    run: { repository, branch: 'main', sha: baseSha, workflow, event: 'schedule', conclusion: 'success', attempt: 1 },
    artifactAvailable: true, requiredChecks: ['QUEUED'], reviewDecision: '', version: candidate.version,
    tagSha: null, releaseSha: null, registry: 'absent', attempted: false, publishedToday: false,
  };
  assert.equal(decideReleaseContinuation(candidate, evidence), 'pending', 'Hourly inputs must reconcile the daily preparation receipt');
  const protectedMerge = { ...evidence, mainSha: merged, triggerSha: merged,
    pr: { ...evidence.pr, merged: true, state: 'closed', mergedSha: merged } };
  assert.throws(() => decideReleaseContinuation(candidate, protectedMerge), /protection proof/);
  for (const requiredChecks of [[], ['IN_PROGRESS'], ['PENDING'], ['MISSING'], ['FAILURE'], ['SUCCESS', 'QUEUED']]) {
    assert.throws(() => decideReleaseContinuation(candidate, { ...protectedMerge, requiredChecks }), /protection proof/);
  }
  const green = { ...protectedMerge, requiredChecks: ['SUCCESS'] };
  assert.throws(() => decideReleaseContinuation(candidate, { ...green, reviewDecision: 'CHANGES_REQUESTED' }), /protection proof/);
  assert.equal(decideReleaseContinuation(candidate, green), 'publish');
  assert.notEqual(decideReleaseContinuation(candidate, { ...green, triggerSha: baseSha }), 'publish',
    'Publish requires the trigger SHA to match the merged PR');
  assert.throws(() => decideReleaseContinuation(candidate, { ...green, attempted: true }), /ambiguous/);
  assert.throws(() => decideReleaseContinuation(candidate, { ...green, artifactAvailable: false }), /artifact/);
  assert.throws(() => decideReleaseContinuation(candidate, { ...green, run: { ...green.run, conclusion: 'failure' } }), /artifact/);
  assert.equal(decideReleaseContinuation(candidate, { ...green, attempted: true, registry: 'verified' }), 'recover');
  verifyReleaseHandoff(candidate, JSON.stringify(candidate), notes, bytes);
  assert.throws(() => verifyReleaseHandoff(candidate, JSON.stringify(candidate), notes, Buffer.from('changed')), /Stale package artifact/);
  const archive: ReleaseArchive = { 'candidate.json': Buffer.from(JSON.stringify(candidate)), 'RELEASE_NOTES.md': notes, 'package.tgz': bytes };
  return { candidate, merged, reconciliationInputs, archive };
}

/** Locate the live default-branch observation independently of the workflow trigger. */
function mainRefUrl(repository: string): string {
  return 'https://api.github.com/repos/' + repository + '/git/ref/heads/main';
}

/** Return the first page used for candidate discovery by the pinned adapter. */
function discoveryUrl(repository: string): string {
  return 'https://api.github.com/repos/' + repository
    + '/issues?state=all&creator=github-actions%5Bbot%5D&sort=created&direction=asc&per_page=100&page=1';
}

/** Model a merged candidate and the exact-head check responses seen by the actual probe CLI. */
function mergedProbeEvidence({ candidate, merged, reconciliationInputs }: ReturnType<typeof assertReconciliation>,
  check: 'QUEUED' | 'IN_PROGRESS' | 'FAILURE' | 'SUCCESS'): ProbeEvidence {
  const { repository, workflow, baseSha, headSha, toolsSha, version, runId, runAttempt, tag, packageName } = candidate;
  const repo = 'repos/' + repository;
  const api = 'https://api.github.com/' + repo;
  const prepare = api + '/actions/runs/' + runId + '/attempts/' + runAttempt;
  const receipt = { candidate, artifactId: 17 };
  const body = '<!-- pm-ops-candidate-v1\n' + JSON.stringify(receipt) + '\n-->';
  const pr = { number: 1, user: { login: 'github-actions[bot]' }, body, state: 'closed', merged: true,
    merged_at: '2026-11-29T05:45:00Z', merge_commit_sha: merged,
    head: { sha: headSha, ref: 'release/' + version, repo: { full_name: repository } },
    base: { ref: 'main', repo: { full_name: repository } } };
  const status = check === 'QUEUED' || check === 'IN_PROGRESS' ? check : 'COMPLETED';
  const contexts = { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{
    __typename: 'CheckRun', name: 'CI', status, conclusion: status === 'COMPLETED' ? check : null, isRequired: true,
  }] };
  const encode = (data: unknown) => ({ content: Buffer.from(JSON.stringify(data)).toString('base64') });
  return { configuration: reconciliationInputs, receipt, repository, workflow, head: merged, mergeSha: merged, prNumber: pr.number, http: {
    [discoveryUrl(repository)]: [{ number: 1, body, pull_request: {} }],
    [api + '/pulls/1']: pr,
    [api]: { default_branch: 'main' },
    [mainRefUrl(repository)]: { object: { sha: merged } },
    [prepare]: { repository: { full_name: repository }, head_branch: 'main', head_sha: baseSha, path: workflow,
      event: 'schedule', run_attempt: runAttempt, referenced_workflows: [{ path: 'unbraind/pm-ops/' + reusablePath + '@' + toolsSha, sha: toolsSha }] },
    ['https://api.github.com/repos/unbraind/pm-ops/contents/package.json?ref=' + toolsSha]: encode({ name: 'pm-ops', version: candidate.opsVersion }),
    [prepare + '/jobs?per_page=100&page=1']: { total_count: 1, jobs: [{ name: 'prepare', status: 'completed', conclusion: 'success', run_id: runId, head_sha: baseSha }] },
    [api + '/actions/artifacts/' + receipt.artifactId]: { expired: false, workflow_run: { id: runId }, name: 'verified-daily-release-' + headSha },
    [api + '/git/commits/' + merged]: { tree: { sha: candidate.tree }, parents: [{ sha: baseSha }] },
    [api + '/contents/package.json?ref=' + merged]: encode({ version, name: packageName }),
    [api + '/git/ref/tags/' + tag]: null,
    [api + '/git/ref/tags/' + version]: null,
    [api + '/releases/tags/' + tag]: null,
    [api + '/issues/1/comments?per_page=100&page=1']: [],
    [api + '/releases?per_page=100&page=1']: [],
    ['https://registry.npmjs.org/' + encodeURIComponent(packageName) + '/' + version]: null,
    ['https://registry.npmjs.org/' + encodeURIComponent(packageName)]: null,
  }, cli: {
    [repo + '/branches/main']: { name: 'main', protected: true, protection: { enabled: true, required_status_checks: {
      enforcement_level: 'everyone', contexts: ['CI'], checks: [{ context: 'CI', app_id: null }],
    } } },
    [repo + '/rules/branches/main']: [],
    graphql: { data: { repository: { pullRequest: {
      headRefOid: headSha, baseRefName: 'main', reviewDecision: null, commits: { nodes: [{ commit: { oid: headSha, statusCheckRollup: { contexts } } }] },
    } } } },
  } };
}

/** Bind a run to the workflow source before executing the offline assertions. */
function selectedReleaseForRun(t: TestContext, env = process.env, preload = preloadReleaseTools, callerSource = text) {
  const tools = releaseToolsForRun(t, env, preload);
  return tools && { tools, selected: selectWorkflowPlanner(callerSource, tools) };
}

/** Keep a discovered open release PR on its original base with a queued required check. */
function openQueuedProbeEvidence(prepared: ReturnType<typeof assertReconciliation>, configuration: WorkflowInputs): ProbeEvidence {
  const evidence = mergedProbeEvidence(prepared, 'QUEUED');
  const api = 'https://api.github.com/repos/' + evidence.repository;
  const prUrl = api + '/pulls/' + evidence.prNumber;
  const { baseSha, headSha } = evidence.receipt.candidate;
  const { merged_at: _mergedAt, ...pr } = evidence.http[prUrl] as Record<string, unknown>;
  return { ...evidence, configuration, head: baseSha, mergeSha: '', http: {
    ...evidence.http,
    [prUrl]: { ...pr, state: 'open', merged: false, merge_commit_sha: null, mergeable_state: 'blocked' },
    [mainRefUrl(evidence.repository)]: { object: { sha: baseSha } },
    [api + '/actions/runs?head_sha=' + headSha + '&per_page=100&page=1']: { workflow_runs: [] },
  } };
}

/** A pending candidate must keep both daily preparation and publication closed. */
function assertOpenCandidateProbe(probe: ReturnType<typeof pinnedProbe>, evidence: ProbeEvidence): void {
  const result = probe(evidence);
  assert.equal(result.status, 0, 'Open queued reconciliation must succeed: ' + result.stderr);
  const outputs = probeOutputs(result.output);
  assert.equal(outputs.get('action'), 'pending', 'An open queued candidate must emit action=pending');
  assert.equal(outputs.get('pending'), 'true', 'An open queued candidate must emit pending=true');
}

/** A matching tag and GitHub release complete a GitHub-only candidate without synthetic registry trust. */
function completedHandoff(planner: Planner, prepared: ReturnType<typeof assertReconciliation>, defaults: WorkflowInputs) {
  const configuration = { ...evaluatedScheduledInputs(false, defaults), 'npm-publish': false };
  const candidate = { ...prepared.candidate, npmPublish: false, configDigest: planner.releaseConfigDigest(configuration) };
  const evidence = mergedProbeEvidence({ ...prepared, candidate, reconciliationInputs: configuration }, 'SUCCESS');
  const api = 'https://api.github.com/repos/' + candidate.repository;
  evidence.http[api + '/git/ref/tags/' + candidate.tag] = { object: { type: 'commit', sha: evidence.mergeSha } };
  evidence.http[api + '/releases/tags/' + candidate.tag] = { tag_name: candidate.tag, draft: false };
  return { evidence, archive: { ...prepared.archive, 'candidate.json': Buffer.from(JSON.stringify(candidate)) } };
}

type VerifyAdapter = (evidence: ProbeEvidence, archive: ReleaseArchive) => ReturnType<ReturnType<typeof pinnedProbe>>;

/** Require failure without a publish decision and verify the actual refusal reason. */
function assertVerificationRefused(result: ReturnType<VerifyAdapter>, reason: RegExp, message: string): void {
  assert.equal(result.status, 1, message);
  assert.match(result.stderr, reason);
  assert.equal(probeOutputs(result.output).get('action'), undefined, message);
}

/** Revalidate each archive member and observe main again after the successful probe. */
function assertVerifyDecisions(verify: VerifyAdapter, green: ProbeEvidence, archive: ReleaseArchive, tagDispatch = false) {
  const accepted = verify(green, archive);
  assert.equal(accepted.status, 0, 'Verify must admit the unchanged archive at current main: ' + accepted.stderr);
  const outputs = probeOutputs(accepted.output);
  assert.equal(outputs.get('action'), 'publish', 'Verify must emit the fresh publish decision');
  for (const [file, reason] of new Map<keyof ReleaseArchive, RegExp>([
    ['package.tgz', /Stale package artifact/], ['candidate.json', /Stale candidate artifact/], ['RELEASE_NOTES.md', /Stale release notes/],
  ])) {
    const damaged = Buffer.concat([archive[file], Buffer.from('\n')]);
    assertVerificationRefused(verify(green, { ...archive, [file]: damaged }), reason, 'Verify must refuse changed ' + file);
  }
  const currentMain = mainRefUrl(green.repository);
  const changedMain = 'e'.repeat(40);
  const comparison = `https://api.github.com/repos/${green.repository}/compare/${green.mergeSha}...${changedMain}?per_page=1`;
  const advanced = { ...green, http: { ...green.http, [currentMain]: { object: { sha: changedMain } },
    [comparison]: { status: 'diverged', merge_base_commit: { sha: green.receipt.candidate.baseSha } } } };
  const ancestryDiagnostic = tagDispatch ? /Cannot prove the protected release merge is on current main/ : /Publication requires admitted current-source identity/;
  assertVerificationRefused(verify(advanced, archive), ancestryDiagnostic, 'Verify must refuse when main no longer contains the release merge');
  const staleTrigger = { ...green, head: green.receipt.candidate.baseSha };
  assertVerificationRefused(verify(staleTrigger, archive), /Publication requires admitted current-source identity/, 'Verify must refuse an unrelated trigger SHA at current main');
  return outputs;
}

/** Verify must explicitly report completion even when the archive and completed transaction are valid. */
function assertCompletedVerification(verify: VerifyAdapter, { evidence, archive }: ReturnType<typeof completedHandoff>): void {
  const result = verify(evidence, archive);
  assert.equal(result.status, 0, 'Verify must admit a completed release: ' + result.stderr);
  const outputs = probeOutputs(result.output);
  assert.equal(outputs.get('action'), 'complete', 'Verify must emit action=complete');
  assertProbeReceipt(outputs, evidence.receipt);
}

/** Match the actual verify output to the pinned publishing workflow ref. */
function assertVerifiedSigner(outputs: Map<string, string>, commit: string): void {
  assert.equal(outputs.get('signer_workflow'), publishingJobRef(commit), 'Verify must emit the executing workflow as the signer');
}

/** Exercise both the exact planner and the production entry point with the selected bytes. */
function assertPinnedReconciliation(t: TestContext, source: NonNullable<ReturnType<typeof selectedReleaseForRun>>): void {
  const { tools, selected } = source;
  const directory = mkdtempSync(join(tmpdir(), 'unit-pinned-planner-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  stageProbeSource(directory, tools, selected);
  writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
  const planner = createRequire(import.meta.url)(join(directory, selected.planner)) as Planner;
  const prepared = assertReconciliation(planner, selected);
  const probe = pinnedProbe(t, tools, selected);
  const blocked = (['QUEUED', 'IN_PROGRESS', 'FAILURE'] as const).map(check => mergedProbeEvidence(prepared, check));
  const green = mergedProbeEvidence(prepared, 'SUCCESS');
  assertNoCandidateProbe(probe, { ...green, configuration: evaluatedScheduledInputs(false, selected.defaults),
    http: { [discoveryUrl(green.repository)]: [] }, cli: {} });
  assertOpenCandidateProbe(probe, openQueuedProbeEvidence(prepared, evaluatedScheduledInputs(false, selected.defaults)));
  assertProbeDecisions(probe, blocked, green);
  const verified = assertVerifyDecisions(probe, green, prepared.archive, selected.commit === tagDispatchPin);
  assertProbeReceipt(verified, green.receipt);
  assertProbeHandoffValues(verified, green);
  assertVerifiedSigner(verified, selected.commit);
  assertCompletedVerification(probe, completedHandoff(planner, prepared, selected.defaults));
  assertPlannerInvocation(pinnedProbe(t, tools, selected, 'throw'), green);
  assertPlannerDecision(pinnedProbe(t, tools, selected, 'recover'), green);
  // Use daily inputs so pending=true is what keeps preparation closed.
  assertPlannerDecision(pinnedProbe(t, tools, selected, 'complete'),
    { ...green, configuration: evaluatedScheduledInputs(false, selected.defaults) }, 'complete');
}

test('caller reconciliation holds queued checks and binds failed-release recovery to the archived candidate offline', t => {
  const source = selectedReleaseForRun(t);
  offline(t);
  const { with: inputs, permissions } = caller.jobs.release;
  assert.equal(permissions['id-token'], 'write');
  assert.ok(inputs['reconcile-only'].toString().includes(caller.on.schedule[1].cron));
  assertReconciliation(installedPlanner);
  if (!source) return;
  assertPinnedReconciliation(t, source);
  t.diagnostic(`Executed workflow TypeScript planner and adapter probe and verify for ${source.selected.commit}`);
});

test('adapter assertions reject a missing verify completion and an open queued candidate that can release or prepare', () => {
  const prepared = assertReconciliation(installedPlanner);
  const completed = completedHandoff(installedPlanner, prepared, {});
  const goodVerify = 'action=complete\nreceipt=' + JSON.stringify(completed.evidence.receipt) + '\nartifact_id=17\nrunId=1\n';
  assertCompletedVerification(() => ({ status: 0, stderr: '', output: goodVerify }), completed);
  assert.throws(() => assertCompletedVerification(() => ({ status: 0, stderr: '', output: goodVerify.replace('action=complete\n', '') }), completed),
    /Verify must emit action=complete/);
  const open = openQueuedProbeEvidence(prepared, evaluatedScheduledInputs(false));
  assertOpenCandidateProbe(() => ({ status: 0, stderr: '', output: 'action=pending\npending=true\n' }), open);
  for (const [output, reason] of [['action=publish\npending=true\n', /must emit action=pending/], ['action=pending\npending=false\n', /must emit pending=true/]] as const) {
    assert.throws(() => assertOpenCandidateProbe(() => ({ status: 0, stderr: '', output }), open), reason);
  }
});

test('verify assertions reject skipping archive validation or reusing the probe main SHA', t => {
  offline(t);
  const prepared = assertReconciliation(installedPlanner);
  const green = mergedProbeEvidence(prepared, 'SUCCESS');
  const accepted = { status: 0, stderr: '', output: 'action=publish\n' };
  const stale = { status: 1, stderr: 'Publication requires admitted current-source identity', output: '' };
  const currentMain = mainRefUrl(green.repository);
  const skipsArchive: VerifyAdapter = evidence => evidence.head === green.head && evidence.http[currentMain] === green.http[currentMain]
    ? accepted : stale;
  const skipsMain: VerifyAdapter = (evidence, archive) => {
    try {
      installedPlanner.verifyReleaseHandoff(evidence.receipt.candidate, archive['candidate.json'].toString(), archive['RELEASE_NOTES.md'], archive['package.tgz']);
      return evidence.head === green.head ? accepted : stale;
    } catch (error) {
      return { status: 1, stderr: String(error), output: '' };
    }
  };
  assert.throws(() => assertVerifyDecisions(skipsArchive, green, prepared.archive), /must refuse changed package\.tgz/);
  assert.throws(() => assertVerifyDecisions(skipsMain, green, prepared.archive), /must refuse when main no longer contains the release merge/);
  const skipsTrigger: VerifyAdapter = (evidence, archive) => evidence.http[currentMain] === green.http[currentMain]
    ? skipsMain({ ...evidence, head: green.head }, archive) : stale;
  assert.throws(() => assertVerifyDecisions(skipsTrigger, green, prepared.archive), /must refuse an unrelated trigger SHA/);
});

test('planner assertions reject publication without the matching trigger SHA', t => {
  offline(t);
  const planner: Planner = { ...installedPlanner, decideReleaseContinuation: (candidate, evidence) =>
    installedPlanner.decideReleaseContinuation(candidate, { ...evidence, triggerSha: evidence.mainSha }) };
  assert.throws(() => assertReconciliation(planner), /Publish requires the trigger SHA/);
});

test('verified signer output refuses omission or substitution with the archived tools ref', () => {
  const active = 'a'.repeat(40);
  const outputs = new Map([['action', 'publish'], ['signer_workflow', publishingJobRef(active)]]);
  assertVerifiedSigner(outputs, active);
  outputs.delete('signer_workflow');
  assert.throws(() => assertVerifiedSigner(outputs, active), /must emit the executing workflow as the signer/);
  outputs.set('signer_workflow', publishingJobRef('f'.repeat(40)));
  assert.throws(() => assertVerifiedSigner(outputs, active), /must emit the executing workflow as the signer/);
});

/** Supply immutable source objects for mutation proofs without network or a pinned tag fixture. */
function probeTools(adapter: string, planner: string, workflow = workflowFixture(adapterPath), hasRuntime = true,
  commit = legacyPublisherPin): ReleaseTools {
  const objects = new Map([[reusablePath, workflow], [adapterPath, adapter], [plannerPath, planner]]);
  if (hasRuntime) objects.set(runtimeEntry, 'export {};');
  return { tagCommit: () => commit, readBlob: (pin, path) => {
    assert.equal(pin, commit);
    const content = objects.get(path);
    assert.ok(content, 'Missing release fixture object ' + path);
    return { oid: blobId(content), content };
  } };
}

/** Use a synthetic caller pin independently of the current production pin. */
function fixtureCallerAt(commit: string): string {
  return text.replace(caller.jobs.release.uses, caller.jobs.release.uses.replace(/@[a-f0-9]{40}$/u, '@' + commit));
}

/** Select a workflow fixture whose adapter and planner are valid source objects. */
function selectFixtureWorkflow(workflow: string, hasRuntime = true, commit = legacyPublisherPin) {
  const adapter = 'import { decideReleaseContinuation } from "../release-continuation.ts";';
  const planner = 'export function decideReleaseContinuation() {}';
  return selectWorkflowPlanner(fixtureCallerAt(commit), probeTools(adapter, planner, workflow, hasRuntime, commit));
}

test('probe requires the runtime file when the pinned workflow runs its preflight', t => {
  offline(t);
  const control = workflowFixture(adapterPath, [{ run: runtimeFloor, shell: 'bash' }]);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  assert.throws(() => selectFixtureWorkflow(control, false), /Missing release fixture object dist\/continuation-runtime\.js/);
  assert.equal(selectFixtureWorkflow(workflowFixture(adapterPath), false).adapter, adapterPath);
});

test('approved hourly reconciliation cannot be skipped or bypass approval', t => {
  offline(t);
  const workflow = parseDocument(workflowFixture(adapterPath));
  const guard = ['jobs', 'reconcile', 'if'];
  assert.equal(selectFixtureWorkflow(workflow.toString()).adapter, adapterPath);
  for (const condition of [approvedMain + ' && !inputs.reconcile-only', "github.ref == 'refs/heads/main'", 'inputs.release-enabled']) {
    workflow.setIn(guard, condition);
    assert.throws(() => selectFixtureWorkflow(workflow.toString()), /must run on approved main even in hourly mode/);
  }
  workflow.deleteIn(guard);
  assert.throws(() => selectFixtureWorkflow(workflow.toString()), /must run on approved main even in hourly mode/);
});

test('release handoff requires the pinned receipt and both artifact selectors', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  const release = ['jobs', 'release'];
  const paths = [
    { path: ['jobs', 'reconcile', 'outputs', 'receipt'], message: /must expose the probe output receipt/ },
    { path: [...release, 'env', 'CANDIDATE_RECEIPT'], message: /must bind CANDIDATE_RECEIPT/ },
    { path: [...release, 'steps', releaseFixtureSteps.download, 'with', 'artifact-ids'], message: /must download by the reconciled artifact ID/ },
    { path: [...release, 'steps', releaseFixtureSteps.download, 'with', 'run-id'], message: /must download from the reconciled run/ },
  ];
  for (const { path, message } of paths) {
    const changed = parseDocument(control);
    changed.deleteIn(path);
    assert.throws(() => selectFixtureWorkflow(changed.toString()), message);
  }
  const shadowed = parseDocument(control);
  shadowed.setIn([...release, 'steps', releaseFixtureSteps.verify, 'env', 'CANDIDATE_RECEIPT'], '');
  assert.throws(() => selectFixtureWorkflow(shadowed.toString()), /must inherit the reconciled receipt/);
});

test('release handoff admits all actionable decisions on approved main', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  const guard = ['jobs', 'release', 'if'];
  for (const action of ['recover', 'publish', 'complete']) {
    const changed = parseDocument(control);
    const condition = String(changed.getIn(guard));
    const actions = ['publish', 'recover', 'complete'].filter(candidate => candidate !== action);
    changed.setIn(guard, condition.replace('["publish","recover","complete"]', JSON.stringify(actions)));
    assert.throws(() => selectFixtureWorkflow(changed.toString()), /Release must admit publish, recover and complete on approved main/);
  }
  for (const condition of [undefined, approvedMain, 'true']) {
    const changed = parseDocument(control);
    if (condition === undefined) changed.deleteIn(guard);
    else changed.setIn(guard, condition);
    assert.throws(() => selectFixtureWorkflow(changed.toString()), /Release must admit publish, recover and complete on approved main/);
  }
});

for (const output of ['merged_sha', 'pending', 'pr_number', 'tools_sha', ...candidateOutputs]) test('reconciliation handoff requires the ' + output + ' job output', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  const path = ['jobs', 'reconcile', 'outputs', output];
  for (const replacement of [undefined, '${{ steps.other.outputs.' + output + ' }}']) {
    const changed = parseDocument(control);
    if (replacement === undefined) changed.deleteIn(path);
    else changed.setIn(path, replacement);
    assert.throws(() => selectFixtureWorkflow(changed.toString()), new RegExp('Reconciliation must expose the probe output ' + output, 'u'));
  }
});

test('release checkout and downstream consumers use the reconciled merge SHA', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  const release = ['jobs', 'release'];
  for (const { path, message } of [
    { path: [...release, 'steps', releaseFixtureSteps.merged, 'env', 'MERGED_SHA'], message: /Checkout must use the reconciled merge SHA/ },
    { path: [...release, 'outputs', 'commit'], message: /Release must expose the checked-out merge SHA/ },
  ]) {
    const changed = parseDocument(control);
    changed.setIn(path, '${{ needs.reconcile.outputs.headSha }}');
    assert.throws(() => selectFixtureWorkflow(changed.toString()), message);
  }
});

test('release installer receives the archived tools version and directory', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  const version = ['jobs', 'release', 'env', 'PM_OPS_VERSION'];
  const removed = parseDocument(control);
  removed.deleteIn(version);
  assert.throws(() => selectFixtureWorkflow(removed.toString()), /Installer must inherit the reconciled PM_OPS_VERSION/);
  const shadowed = parseDocument(control);
  shadowed.setIn(['jobs', 'release', 'steps', releaseFixtureSteps.install, 'env', 'PM_OPS_VERSION'], '2026.11.27');
  assert.throws(() => selectFixtureWorkflow(shadowed.toString()), /Installer must inherit the reconciled PM_OPS_VERSION/);
  for (const index of [releaseFixtureSteps.recorded, releaseFixtureSteps.locate, releaseFixtureSteps.install]) {
    const incomplete = parseDocument(control);
    incomplete.deleteIn(['jobs', 'release', 'steps', index]);
    assert.throws(() => selectFixtureWorkflow(incomplete.toString()), /Archived tools checkout and export must precede installation and download/);
  }
  const duplicate = parseDocument(control);
  const steps = duplicate.getIn(['jobs', 'release', 'steps']);
  assert.ok(isSeq(steps));
  steps.items.splice(releaseFixtureSteps.download, 0, duplicate.createNode({ shell: 'bash', run: installRecordedTools, env: { PM_OPS_VERSION: '2026.11.27' } }));
  assert.throws(() => selectFixtureWorkflow(duplicate.toString()), /Archived tools checkout and export must precede installation and download/);
  const wrongDirectory = parseDocument(control);
  wrongDirectory.setIn(['jobs', 'release', 'steps', releaseFixtureSteps.install, 'env', 'RELEASE_TOOLS_ROOT'], '.pm-ops-release-tools');
  assert.throws(() => selectFixtureWorkflow(wrongDirectory.toString()), /Installer must inherit the exported archived tools directory/);
});

test('merged checkout requires the caller repository in the workspace', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  const checkout = ['jobs', 'release', 'steps', releaseFixtureSteps.caller];
  const removed = parseDocument(control);
  removed.deleteIn(checkout);
  assert.throws(() => selectFixtureWorkflow(removed.toString()), /Release must check out the caller main in the workspace/);
  for (const [field, value] of [['repository', 'unbraind/pm-ops'], ['path', 'nested-caller'], ['ref', 'release/fixture']]) {
    const changed = parseDocument(control);
    changed.setIn([...checkout, 'with', field], value);
    assert.throws(() => selectFixtureWorkflow(changed.toString()), /Release must check out the caller main in the workspace/);
  }
  const moved = parseDocument(control);
  moved.setIn(['jobs', 'release', 'steps', releaseFixtureSteps.merged, 'working-directory'], 'nested-caller');
  assert.throws(() => selectFixtureWorkflow(moved.toString()), /Merged checkout must work in the caller workspace/);
});

test('publisher binds the explicitly verified signer output and candidate version', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  const env = ['jobs', 'release', 'steps', releaseFixtureSteps.publish, 'env'];
  const removed = parseDocument(control);
  removed.deleteIn([...env, 'PROVENANCE_SIGNER_WORKFLOW']);
  assert.throws(() => selectFixtureWorkflow(removed.toString()), /Publisher must consume the verified signer/);
  const bypass = parseDocument(control);
  bypass.setIn([...env, 'PROVENANCE_SIGNER_WORKFLOW'], signerBinding);
  assert.throws(() => selectFixtureWorkflow(bypass.toString()), /Publisher must consume the verified signer/);
  const version = parseDocument(control);
  version.deleteIn([...env, 'NPM_VERSION']);
  assert.throws(() => selectFixtureWorkflow(version.toString()), /Publisher must consume the reconciled package version/);
});

test('publisher follows the merged checkout and tree check', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  const reordered = parseDocument(control);
  const steps = reordered.getIn(['jobs', 'release', 'steps']);
  assert.ok(isSeq(steps));
  const [merged] = steps.items.splice(releaseFixtureSteps.merged, 1);
  steps.items.push(merged);
  assert.throws(() => selectFixtureWorkflow(reordered.toString()), /Publisher must follow the verified merged checkout/);
});

test('publication retains the verified checkout through the handoff', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  for (const { step, replace } of [
    { step: { uses: 'actions/checkout@fixture', with: { ref: 'main' } } },
    { step: { uses: 'actions/checkout@fixture', with: { ref: 'main', path: './.' } } },
    { step: { uses: './.github/actions/restore-worktree' } },
    { step: { shell: 'bash', run: 'git checkout main' } },
    { step: { shell: 'bash', run: 'git reset --hard origin/main' } },
    { step: { ...releasePreflight[0], run: releasePreflight[0].run + 'git switch main\n' }, replace: 0 },
    { step: { ...releasePreflight[1], env: { ...releasePreflight[1].env, GIT_WORK_TREE: '.' } }, replace: 1 },
  ]) {
    const changed = parseDocument(control);
    const steps = changed.getIn(['jobs', 'release', 'steps']);
    assert.ok(isSeq(steps));
    const index = replace === undefined ? releaseFixtureSteps.publish : releaseFixtureSteps.merged + 1 + replace;
    steps.items.splice(index, replace === undefined ? 0 : 1, changed.createNode(step));
    assert.throws(() => selectFixtureWorkflow(changed.toString()), /Only the reviewed package-input and OIDC preflight/);
  }
});

test('publication requires an executing shell at the effective scope', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  const publish = ['jobs', 'release', 'steps', releaseFixtureSteps.publish];
  for (const scope of [[...publish, 'shell'], ['jobs', 'release', 'defaults', 'run', 'shell'], ['defaults', 'run', 'shell']]) {
    const changed = parseDocument(control);
    changed.deleteIn([...publish, 'shell']);
    changed.setIn(scope, 'bash -n {0}');
    assert.throws(() => selectFixtureWorkflow(changed.toString()), /require an executing Bash shell/);
  }
});

test('publisher requires the validated working directory and an executable publication contract', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  const publisher = ['jobs', 'release', 'steps', releaseFixtureSteps.publish];
  for (const [field, replacement, reason] of [
    ['working-directory', '.pm-ops-release-tools', /must run in the validated npm project directory/],
    ['run', 'true', /must publish the verified archive/],
  ] as const) {
    const changed = parseDocument(control);
    changed.setIn([...publisher, field], replacement);
    assert.throws(() => selectFixtureWorkflow(changed.toString()), reason);
  }
});

test('replacement publisher pins admit enabled publish and recovery decisions only', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  const replacement = 'b'.repeat(40);
  assert.equal(selectFixtureWorkflow(control, true, replacement).adapter, adapterPath);
  const path = ['jobs', 'release', 'steps', releaseFixtureSteps.publish, 'if'];
  for (const condition of [legacyPublisherGate, false, 'false', 'inputs.npm-publish', "steps.continue.outputs.action == 'publish' && inputs.npm-publish",
    "steps.continue.outputs.action != 'complete'"]) {
    const changed = parseDocument(control);
    changed.setIn(path, condition);
    assert.throws(() => selectFixtureWorkflow(changed.toString(), true, replacement), /Publisher must admit publish and recovery only when npm is enabled/);
  }
});

test('probe resolves its working directory from step, job, then workflow defaults', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  const step = ['jobs', 'reconcile', 'steps', 3, 'working-directory'];
  const job = ['jobs', 'reconcile', 'defaults', 'run', 'working-directory'];
  const workflow = ['defaults', 'run', 'working-directory'];
  for (const path of [step, job, workflow]) {
    const changed = parseDocument(control);
    changed.setIn(path, '.pm-ops-release-tools');
    assert.throws(() => selectFixtureWorkflow(changed.toString()), /Probe must work in the caller workspace/);
  }
  const override = parseDocument(control);
  override.setIn(workflow, '.pm-ops-release-tools');
  override.setIn(job, '.');
  override.setIn(['jobs', 'release', 'defaults', 'run', 'working-directory'], '.');
  assert.equal(selectFixtureWorkflow(override.toString()).adapter, adapterPath);
  override.setIn(job, '.pm-ops-release-tools');
  for (const index of [2, 3]) override.setIn(['jobs', 'reconcile', 'steps', index, 'working-directory'], '.');
  assert.equal(selectFixtureWorkflow(override.toString()).adapter, adapterPath);
});

test('release checkout enforces the reconciled tree after detaching the merge', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  const path = ['jobs', 'release', 'steps', releaseFixtureSteps.merged];
  for (const script of [
    mergedCheckoutScript.slice(0, -1), [...mergedCheckoutScript.slice(0, -1), '# ' + mergedTreeGuard],
    [mergedTreeGuard, ...mergedCheckoutScript.slice(0, -1)], [...mergedCheckoutScript.slice(0, -1), mergedTreeGuard + ' || true'],
    [...mergedCheckoutScript, 'git checkout --detach another-ref'],
  ]) {
    const changed = parseDocument(control);
    changed.setIn([...path, 'run'], script.join('\n'));
    assert.throws(() => selectFixtureWorkflow(changed.toString()), /Checkout must enforce the reconciled tree after detaching the merge/);
  }
  const ignored = parseDocument(control);
  ignored.setIn([...path, 'continue-on-error'], true);
  assert.throws(() => selectFixtureWorkflow(ignored.toString()), /Release must check out the merged commit after verifying the receipt/);
});

test('offline workflow rollout command requires the preloaded source store', () => {
  const guide = readFileSync('docs/release-caller-rollout.md', 'utf8');
  const onlineSetup = guide.split('Preload the canonical pm-ops tag')[0];
  assert.match(onlineSetup, /Before going offline, use Node\.js 22\.19\.0 or newer and run `npm ci`/u);
  const command = /^PM_UNIT_RELEASE_TOOLS=.* node --test .*test\/release-workflow\.test\.ts$/mu.exec(guide)?.[0];
  assert.ok(command, 'Rollout guide must document the offline workflow source command');
  if (process.platform === 'win32') {
    assert.match(command, /\$\{TOOLS_GIT_DIR:\?/u, 'Rollout command must fail when the source store is unset');
    return;
  }
  const shell = 'node() { printf "%s\\n" "$PM_UNIT_RELEASE_TOOLS" "$PM_OPS_OFFLINE"; }\n' + command;
  const env = { PATH: process.env.PATH };
  const missing = spawnSync('sh', ['-c', shell], { env, encoding: 'utf8', timeout: 5000 });
  assert.ifError(missing.error);
  assert.notEqual(missing.status, 0, 'Rollout command must fail when the source store is unset');
  assert.match(missing.stderr, /preloaded bare pm-ops repository/);
  const configured = spawnSync('sh', ['-c', shell], { env: { ...env, TOOLS_GIT_DIR: 'preloaded-release-tools' }, encoding: 'utf8', timeout: 5000 });
  assert.ifError(configured.error);
  assert.equal(configured.status, 0);
  assert.equal(configured.stdout, 'preloaded-release-tools\n1\n');
});

test('daily preparation depends on reconciliation and requires an empty candidate queue', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  const prepare = ['jobs', 'prepare'];
  for (const condition of [canPrepare.replace("'false'", "'true'"), canPrepare.replace('!inputs.reconcile-only && ', '')]) {
    const changed = parseDocument(control);
    changed.setIn([...prepare, 'if'], condition);
    assert.throws(() => selectFixtureWorkflow(changed.toString()), /Prepare must wait for a daily run with no pending candidate/);
  }
  const delayed = parseDocument(control);
  delayed.setIn([...prepare, 'needs'], ['reconcile', 'release']);
  assert.throws(() => selectFixtureWorkflow(delayed.toString()), /Prepare must depend only on reconciliation/);
});

test('release handoff depends only on reconciliation for hourly recovery', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  const path = ['jobs', 'release', 'needs'];
  for (const needs of ['reconcile', ['reconcile'], ['reconcile', 'prepare'], ['prepare', 'reconcile'], ['prepare']]) {
    const changed = parseDocument(control);
    changed.setIn(path, needs);
    if ([needs].flat().length === 1 && [needs].flat()[0] === 'reconcile') assert.equal(selectFixtureWorkflow(changed.toString()).adapter, adapterPath);
    else assert.throws(() => selectFixtureWorkflow(changed.toString()), /Release must depend only on reconciliation/);
  }
});

test('release verify requires an executing shell at the effective scope', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  const verify = ['jobs', 'release', 'steps', releaseFixtureSteps.verify, 'shell'];
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  for (const scope of [verify, ['jobs', 'release', 'defaults', 'run', 'shell'], ['defaults', 'run', 'shell']]) {
    const changed = parseDocument(control);
    changed.deleteIn(verify);
    changed.setIn(scope, 'bash -n {0}');
    assert.throws(() => selectFixtureWorkflow(changed.toString()), /require an executing Bash shell/);
  }
  const checkout = parseDocument(control);
  checkout.setIn(['jobs', 'release', 'steps', releaseFixtureSteps.merged, 'shell'], 'bash -n {0}');
  assert.throws(() => selectFixtureWorkflow(checkout.toString()), /require an executing Bash shell/);
  const inherited = parseDocument(control);
  inherited.deleteIn(verify);
  assert.equal(selectFixtureWorkflow(inherited.toString()).adapter, adapterPath);
  inherited.setIn(['jobs', 'release', 'runs-on'], 'windows-latest');
  assert.throws(() => selectFixtureWorkflow(inherited.toString()), /require an executing Bash shell/);
});

test('continuation jobs install the caller Node version before running the adapter', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  assert.equal(caller.jobs.release.with['node-version'], '22.19.0');
  for (const job of ['reconcile', 'release']) {
    const path = ['jobs', job, 'steps'];
    const setup = [...path, 0];
    const message = /must set up Node from inputs.node-version before continuation/;
    for (const key of [['with', 'node-version'], ['if']]) {
      const changed = parseDocument(control);
      changed.setIn([...setup, ...key], key[0] === 'with' ? '22.17.0' : 'false');
      assert.throws(() => selectFixtureWorkflow(changed.toString()), message);
    }
    const delayed = parseDocument(control);
    const steps = delayed.getIn(path);
    assert.ok(isSeq(steps));
    const installation = steps.items.shift();
    assert.ok(installation);
    steps.items.push(installation);
    assert.throws(() => selectFixtureWorkflow(delayed.toString()), message);
  }
});

for (const { key, wrong, message } of [
  { key: 'path', wrong: '${{ github.workspace }}/release-artifact', message: /must download into the verify handoff directory/ },
  { key: 'github-token', wrong: '${{ github.actor }}', message: /must authenticate the cross-run download with the workflow token/ },
]) test('release handoff requires the pinned artifact ' + key, t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  const path = ['jobs', 'release', 'steps', releaseFixtureSteps.download, 'with', key];
  for (const value of [undefined, wrong]) {
    const changed = parseDocument(control);
    if (value === undefined) changed.deleteIn(path);
    else changed.setIn(path, value);
    assert.throws(() => selectFixtureWorkflow(changed.toString()), message);
  }
});

test('release artifact download cannot combine its artifact ID with a name', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  for (const key of ['name', 'NaMe']) {
    const changed = parseDocument(control);
    changed.setIn(['jobs', 'release', 'steps', releaseFixtureSteps.download, 'with', key], 'release-artifact');
    assert.throws(() => selectFixtureWorkflow(changed.toString()), /must not specify a name when downloading by artifact ID/);
  }
});

test('release handoff extracts the reconciled archive before verify', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  const inputs = ['jobs', 'release', 'steps', releaseFixtureSteps.download, 'with'];
  for (const value of [false, 'false', 'False', ' FALSE ']) {
    const changed = parseDocument(control);
    changed.setIn([...inputs, 'skip-decompress'], value);
    assert.equal(selectFixtureWorkflow(changed.toString()).adapter, adapterPath);
  }
  for (const [key, value] of [['skip-decompress', true], ['skip-decompress', 'TRUE'],
    ['SKIP-DECOMPRESS', true], ['skip-decompress', '${{ inputs.reconcile-only }}']]) {
    const changed = parseDocument(control);
    changed.setIn([...inputs, key], value);
    assert.throws(() => selectFixtureWorkflow(changed.toString()), /Release must extract the reconciled artifact before verify/);
  }
});

test('adapter commands must inherit the path exported by workflow setup', t => {
  offline(t);
  const control = workflowFixture(adapterPath, [{ run: runtimeFloor, shell: 'bash' }]);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  for (const [job, index] of [['reconcile', 3], ['reconcile', 4], ['release', releaseFixtureSteps.verify]] as const) {
    const changed = parseDocument(control);
    changed.setIn(['jobs', job, 'steps', index, 'env', 'CONTINUATION_SCRIPT'], 'missing/scripts/adapter.ts');
    assert.throws(() => selectFixtureWorkflow(changed.toString()), /must inherit the selected adapter/);
  }
});

test('release verification keeps the step ID consumed by publication', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  for (const id of ['renamed', undefined]) {
    const changed = parseDocument(control);
    const path = ['jobs', 'release', 'steps', releaseFixtureSteps.verify, 'id'];
    if (id === undefined) changed.deleteIn(path);
    else changed.setIn(path, id);
    assert.throws(() => selectFixtureWorkflow(changed.toString()), /Verify must keep the continue step ID/);
  }
});

test('release verification receives the adapter from the trusted checkout and export', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  const steps = ['jobs', 'release', 'steps'];
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  const dropped = parseDocument(control);
  const setup = [...steps, releaseFixtureSteps.setup, 'run'];
  dropped.setIn(setup, String(dropped.getIn(setup)).split('\n').filter(line => !line.includes('CONTINUATION_SCRIPT=')).join('\n'));
  assert.throws(() => selectFixtureWorkflow(dropped.toString()), /exactly one continuation adapter for release verification/);
  const moved = parseDocument(control);
  moved.setIn([...steps, releaseFixtureSteps.tools, 'with', 'ref'], '${{ needs.reconcile.outputs.tools_sha }}');
  assert.throws(() => selectFixtureWorkflow(moved.toString()), /Release verification must check out its own tools commit/);
  const changed = parseDocument(control);
  changed.setIn(setup, String(changed.getIn(setup)).replace(adapterPath, 'scripts/other.ts'));
  assert.throws(() => selectFixtureWorkflow(changed.toString()), /Release verification must use the same pinned adapter as reconciliation/);
  const overwritten = parseDocument(control);
  const pipeline = overwritten.getIn(steps);
  assert.ok(isSeq(pipeline));
  pipeline.items.splice(releaseFixtureSteps.setup + 1, 0, overwritten.createNode({ run: ': > "$GITHUB_ENV"', shell: 'bash' }));
  assert.throws(() => selectFixtureWorkflow(overwritten.toString()), /Unexpected command between release adapter setup and verify/);
  const earlyRuntime = parseDocument(control);
  const reordered = earlyRuntime.getIn(steps);
  assert.ok(isSeq(reordered));
  reordered.items.splice(releaseFixtureSteps.setup, 0, earlyRuntime.createNode({ run: runtimeFloor, shell: 'bash' }));
  assert.throws(() => selectFixtureWorkflow(earlyRuntime.toString()), /runtime and tools commands must follow the adapter export/);
  const missingContext = parseDocument(control);
  missingContext.deleteIn(['jobs', 'release', 'env', 'TRIGGER_SHA']);
  assert.throws(() => selectFixtureWorkflow(missingContext.toString()), /Pinned release job must declare TRIGGER_SHA/);
  const shadowedContext = parseDocument(control);
  shadowedContext.setIn([...steps, releaseFixtureSteps.verify, 'env', 'TRIGGER_SHA'], 'f'.repeat(40));
  assert.throws(() => selectFixtureWorkflow(shadowedContext.toString()), /Verify must inherit the pinned job binding for TRIGGER_SHA/);
  const shadowedSigner = parseDocument(control);
  shadowedSigner.setIn([...steps, releaseFixtureSteps.verify, 'env', 'PUBLISHING_WORKFLOW_REF'], 'fixture');
  assert.throws(() => selectFixtureWorkflow(shadowedSigner.toString()), /must inherit the selected adapter and signer/);
});

test('probe inherits declared reconciliation bindings from the pinned YAML job', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  assert.ok(selectFixtureWorkflow(control).bindings.some(([key, binding]) => key === 'RELEASE_CONFIG' && binding === 'toJSON(inputs)'));
  for (const name of Object.keys(reconcileBindings)) {
    const missing = parseDocument(control);
    missing.deleteIn(['jobs', 'reconcile', 'env', name]);
    missing.setIn(['env', name], 'workflow-level fixture');
    assert.throws(() => selectFixtureWorkflow(missing.toString()), { message: 'Pinned reconciliation job must declare ' + name });
  }
  const wrong = parseDocument(control);
  wrong.setIn(['jobs', 'reconcile', 'env', 'RELEASE_CONFIG'], '${{ toJSON(github) }}');
  assert.throws(() => selectFixtureWorkflow(wrong.toString()), /must bind RELEASE_CONFIG to toJSON\(inputs\)/);
  const shadowed = parseDocument(control);
  shadowed.setIn(['jobs', 'reconcile', 'steps', 3, 'env', 'RELEASE_CONFIG'], '{}');
  assert.throws(() => selectFixtureWorkflow(shadowed.toString()), /must inherit the pinned job binding for RELEASE_CONFIG/);
});

test('probe setup rejects commands that can erase or replace the adapter export', t => {
  offline(t);
  const control = workflowFixture(adapterPath);
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  const steps = ['jobs', 'reconcile', 'steps'];
  const run = [...steps, 2, 'run'];
  for (const command of [': > "$GITHUB_ENV"', 'exit 0', 'printf "%s\\n" "other=overwrites" > "$GITHUB_ENV"']) {
    const mutated = parseDocument(control);
    mutated.setIn(run, mutated.getIn(run) + '\n' + command);
    assert.throws(() => selectFixtureWorkflow(mutated.toString()), /setup suffix must preserve the adapter export/);
  }
  assert.throws(() => selectFixtureWorkflow(workflowFixture(adapterPath, [{ run: ': > "$GITHUB_ENV"' }])), /Unexpected step between the adapter setup and probe/);
});

test('workflow shell must execute setup runtime and probe on Ubuntu', t => {
  offline(t);
  const control = workflowFixture(adapterPath, [{ run: runtimeFloor, shell: 'bash' }]);
  const job = ['jobs', 'reconcile'];
  const stepShell = (index: number) => [...job, 'steps', index, 'shell'];
  assert.equal(selectFixtureWorkflow(control).adapter, adapterPath);
  for (const index of [2, 3, 4]) {
    const mutated = parseDocument(control);
    mutated.setIn(stepShell(index), 'bash -n {0}');
    assert.throws(() => selectFixtureWorkflow(mutated.toString()), /require an executing Bash shell/);
  }
  const inherited = parseDocument(control);
  inherited.deleteIn(stepShell(4));
  inherited.setIn(['defaults', 'run', 'shell'], 'bash -n {0}');
  assert.throws(() => selectFixtureWorkflow(inherited.toString()), /require an executing Bash shell/);
  inherited.setIn([...job, 'defaults', 'run', 'shell'], 'bash');
  assert.equal(selectFixtureWorkflow(inherited.toString()).adapter, adapterPath);
  inherited.setIn([...job, 'defaults', 'run', 'shell'], 'bash -n {0}');
  assert.throws(() => selectFixtureWorkflow(inherited.toString()), /require an executing Bash shell/);
  inherited.setIn(stepShell(4), 'bash');
  assert.equal(selectFixtureWorkflow(inherited.toString()).adapter, adapterPath);
  inherited.setIn([...job, 'runs-on'], 'windows-latest');
  assert.throws(() => selectFixtureWorkflow(inherited.toString()), /requires an Ubuntu reconciliation runner/);
});

test('probe output records retain Ubuntu carriage returns and ignore multiline lookalikes', () => {
  assert.equal(probeOutputs('action=publish\n').get('action'), 'publish');
  assert.equal(probeOutputs('action=publish\r\n').get('action'), 'publish\r', 'Ubuntu preserves carriage returns in output values');
  assert.equal(probeOutputs('diagnostic<<EOF\naction=publish\nEOF\n').get('action'), undefined);
  assert.equal(probeOutputs('action=publish\r\naction=recover\r\n').get('action'), 'recover\r');
  assert.equal(probeOutputs('diagnostic<<EOF\naction=publish\nEOF\naction<<END\nrecover\nEND\n').get('action'), 'recover');
  assert.throws(() => probeOutputs('diagnostic<<EOF\naction=publish\n'), /Unterminated probe output record/);
});

test('probe output records use the last value across output-name casing', () => {
  const outputs = probeOutputs('action=publish\nACTION=Pending\r\nrunId=12\nRUNID<<END\n23\nEND\n');
  assert.equal(outputs.get('action'), 'Pending\r', 'Mixed-case outputs must share a last-write slot');
  assert.equal(outputs.get('runid'), '23');
  assert.equal(outputs.size, 2);
});

test('Actions must exercise a selected planner regression even when the installed planner passes', t => {
  offline(t);
  const queuedRegression = `
import { createHash } from 'node:crypto';
export function releaseDigest(bytes: Uint8Array | string) { return createHash('sha256').update(bytes).digest('hex'); }
export function releaseConfigDigest(inputs: Record<string, unknown>) {
  return releaseDigest(JSON.stringify(Object.entries(inputs).filter(([key]) => key !== 'reconcile-only')));
}
export function decideReleaseContinuation(candidate: unknown, evidence: { pr: { merged: boolean } }) {
  return evidence.pr.merged ? 'publish' : 'pending';
}
`;
  const tools = probeTools('import { decideReleaseContinuation } from "../release-continuation.ts";', queuedRegression);
  const source = selectedReleaseForRun(t, { GITHUB_ACTIONS: 'true' }, () => tools, fixtureCallerAt(legacyPublisherPin));
  assert.ok(source, 'GitHub Actions must require the workflow-selected source');
  assert.doesNotThrow(() => assertReconciliation(installedPlanner));
  assert.throws(() => assertPinnedReconciliation(t, source), /Missing expected exception/);
  assert.equal(selectedReleaseForRun(t, { PM_OPS_OFFLINE: '1' }, () => assert.fail('Local offline must use only installed dependencies')), undefined);
  assert.throws(() => selectedReleaseForRun(t, { GITHUB_ACTIONS: 'true', PM_OPS_OFFLINE: '1' },
    () => assert.fail('Offline GitHub Actions must never fetch')), /requires preloaded workflow Git objects/);
});

test('either offline spelling prevents Actions from fetching and permits a preloaded store', t => {
  const directory = emptyReleaseToolsStore(t);
  const preload = () => assert.fail('Offline GitHub Actions must never fetch');
  for (const value of ['1', 'true']) {
    const env = { GITHUB_ACTIONS: 'true', PM_OPS_OFFLINE: value };
    assert.throws(() => releaseToolsForRun(t, env, preload), /requires preloaded workflow Git objects/);
    assert.ok(releaseToolsForRun(t, { ...env, PM_UNIT_RELEASE_TOOLS: directory }, preload));
  }
});

test('distinct evaluated scheduled inputs expose a digest that includes the reconciliation flag', () => {
  const daily = evaluatedScheduledInputs(false);
  const hourly = evaluatedScheduledInputs(true);
  assert.equal(daily['reconcile-only'], false);
  assert.deepEqual(hourly, { ...daily, 'reconcile-only': true });
  assert.equal(daily['release-enabled'], true);
  assert.equal(daily['retire-unpublished'], false);
  const flagSensitive: Planner = { ...installedPlanner,
    releaseConfigDigest(inputs) {
      return installedPlanner.releaseDigest(installedPlanner.releaseConfigDigest(inputs) + JSON.stringify(inputs['reconcile-only']));
    },
  };
  assert.throws(() => assertReconciliation(flagSensitive), /Hourly inputs must reconcile the daily preparation receipt/);
  const probe = mergedProbeEvidence(assertReconciliation(installedPlanner), 'SUCCESS');
  assert.deepEqual(probe.configuration, hourly);
});

test('adapter probe rejects startup failure and planner bypass despite the correct import', t => {
  offline(t);
  const planner = 'export function decideReleaseContinuation(check: string) { if (check !== "SUCCESS") throw new Error("Required protection proof"); return "publish"; }';
  const imports = 'import { decideReleaseContinuation } from "../release-continuation.ts";\nimport { appendFileSync } from "node:fs";\n';
  const invoke = 'appendFileSync(process.env.GITHUB_OUTPUT!, "action=" + decideReleaseContinuation(check) + "\\n");';
  const receipt = { candidate: assertReconciliation(installedPlanner).candidate, artifactId: 17 };
  assert.ok(receipt.candidate.toolsSha);
  const write = (name: string, value: string | number) => 'appendFileSync(process.env.GITHUB_OUTPUT!, ' + JSON.stringify(name + '=' + value + '\n') + ');';
  const writeReceipt = write('receipt', JSON.stringify(receipt));
  const writeArtifactId = write('artifact_id', receipt.artifactId);
  const writeRunId = write('runId', receipt.candidate.runId);
  const mergeSha = 'c'.repeat(40);
  const writeMerge = write('merged_sha', mergeSha);
  const writePendingFalse = write('pending', 'false');
  const empty = 'if (check === "NONE") { ' + writePendingFalse + ' process.exit(0); }';
  const program = 'if (process.argv[2] !== "probe") throw new Error("Unexpected mode");\n'
    + 'const check = await (await fetch("https://fixture.invalid/check")).json();\n'
    + [empty, invoke, writeReceipt, writeArtifactId, writeRunId, writeMerge, write('pending', 'true'), write('pr_number', 1),
      write('tools_sha', receipt.candidate.toolsSha), ...candidateOutputs.map(key => write(key, receipt.candidate[key]))].join('\n');
  const base = { configuration: evaluatedScheduledInputs(true), receipt, repository: 'example/daily-release', workflow: '.github/workflows/release.yml',
    head: 'a'.repeat(40), mergeSha, prNumber: 1, cli: {} };
  const noCandidate = { ...base, configuration: evaluatedScheduledInputs(false), http: { 'https://fixture.invalid/check': 'NONE' } };
  const blocked = { ...base, http: { 'https://fixture.invalid/check': 'QUEUED' } };
  const green = { ...base, http: { 'https://fixture.invalid/check': 'SUCCESS' } };
  const start = (adapter: string, witness?: 'throw' | 'recover' | 'complete') => {
    const tools = probeTools(imports + adapter, planner);
    return pinnedProbe(t, tools, selectWorkflowPlanner(fixtureCallerAt(legacyPublisherPin), tools), witness);
  };
  assertProbeDecisions(start(program), [blocked], green);
  assertNoCandidateProbe(start(program), noCandidate);
  const opensRelease = program.replace(writePendingFalse, writePendingFalse + write('action', 'publish'));
  assert.throws(() => assertNoCandidateProbe(start(opensRelease), noCandidate), /must not emit a release action/);
  assertPlannerInvocation(start(program, 'throw'), green);
  assertPlannerDecision(start(program, 'recover'), green);
  const daily = { ...green, configuration: evaluatedScheduledInputs(false) };
  assertPlannerDecision(start(program, 'complete'), daily, 'complete');
  const reopened = program.replace(write('pending', 'true'), writePendingFalse);
  assert.throws(() => assertPlannerDecision(start(reopened, 'complete'), daily, 'complete'), /must block fresh preparation/);
  assert.throws(() => assertProbeDecisions(start(program.replace(writeReceipt, '')), [], green), /must emit the archived receipt/);
  assert.throws(() => assertProbeDecisions(start(program.replace('\\"artifactId\\":17', '\\"artifactId\\":18')), [], green),
    /must match the archived candidate and artifact ID/);
  assert.throws(() => assertProbeDecisions(start(program.replace(writeArtifactId, '')), [], green), /must emit the archived artifact ID separately/);
  assert.throws(() => assertProbeDecisions(start(program.replace(writeRunId, '')), [], green), /must emit the archived run ID separately/);
  for (const wrongMerge of ['', write('merged_sha', receipt.candidate.headSha)]) {
    assert.throws(() => assertProbeDecisions(start(program.replace(writeMerge, wrongMerge)), [], green), /must emit the PR merge SHA separately/);
  }
  for (const wrongPending of ['', write('pending', 'true')]) {
    assert.throws(() => assertNoCandidateProbe(start(program.replace(writePendingFalse, wrongPending)), noCandidate), /must emit pending=false/);
  }
  assert.throws(() => assertProbeDecisions(start('throw new Error("adapter startup regression");\n' + program), [blocked], green), /adapter startup regression/);
  assert.throws(() => assertProbeDecisions(start(program.replace(invoke, 'appendFileSync(process.env.GITHUB_OUTPUT!, "action=publish\\n");')), [blocked], green),
    /must refuse incomplete protection/);
  const bypass = program.replace(invoke, 'if (check !== "SUCCESS") throw new Error("Required protection proof");\n'
    + 'appendFileSync(process.env.GITHUB_OUTPUT!, "action=publish\\n");');
  assertProbeDecisions(start(bypass), [blocked], green);
  assert.throws(() => assertPlannerInvocation(start(bypass, 'throw'), green), /must observe the selected planner invocation witness/);
  const discarded = program.replace(invoke, 'decideReleaseContinuation(check);\n'
    + 'appendFileSync(process.env.GITHUB_OUTPUT!, "action=publish\\n");');
  assertProbeDecisions(start(discarded), [blocked], green);
  assertPlannerInvocation(start(discarded, 'throw'), green);
  assert.throws(() => assertPlannerDecision(start(discarded, 'recover'), green), /must emit the selected planner return value/);
  const diagnostic = program.replace(invoke, 'appendFileSync(process.env.GITHUB_OUTPUT!, "diagnostic<<EOF\\naction="'
    + ' + decideReleaseContinuation(check) + "\\nEOF\\n");');
  assert.throws(() => assertProbeDecisions(start(diagnostic), [blocked], green), /must emit the publish action as an output record/);
});
