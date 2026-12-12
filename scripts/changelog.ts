import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { readSettings, resolveRuntimeStatusRegistry } from '@unbrained/pm-cli/sdk';
import {
  PREVIOUS_RENDERING_VERSION, RENDERING_VERSION, buildChangelogDocument, describeChangelogDrift,
  formatChangelogDrift, lintChangelogEntries,
  readPmItems, resolveGitReleaseHistory, resolveReleaseContext, resolveReleaseTagWindowResolution, writeChangelog,
} from 'pm-changelog';
import type { ChangelogReleaseWindow, WriteChangelogOptions } from 'pm-changelog';

/** Source boundary for an npm publication made before this repository started tagging releases. */
interface Publication {
  version: string;
  source: string;
  publishedAt: string;
}

/** Extract one package calendar release from the generator's Markdown. */
function releaseBlock(markdown: string, version: string): string {
  const sections = markdown.split(/(?=^## \d{4}\.\d{1,2}\.\d{1,2}(?:-\d+)?(?: - |\r?$))/mu);
  const block = sections.find(section => section.startsWith(`## ${version} - `));
  if (!block) throw new Error(`Missing changelog release ${version}`);
  return block;
}

/** Add the artifact-backed source boundary without modifying Git refs. */
function addPublication(windows: ChangelogReleaseWindow[], publication: Publication): void {
  execFileSync('git', ['merge-base', '--is-ancestor', publication.source, 'HEAD'], { stdio: 'pipe' });
  const artifact = execFileSync('git', ['show', `${publication.source}:CHANGELOG.md`], { encoding: 'utf8' });
  const block = releaseBlock(artifact, publication.version);
  const heading = block.slice(3, block.indexOf('\n')).trimEnd();
  const tagged = windows.find(window => window.heading.split(' - ')[0] === publication.version);
  if (tagged) {
    const markdown = execFileSync('git', ['show', `${tagged.releaseTag}:CHANGELOG.md`], { encoding: 'utf8' });
    if (releaseBlock(markdown, publication.version) !== block) {
      throw new Error(`Release tag disagrees with npm publication ${publication.version}`);
    }
    return;
  }
  const next = windows.at(-1);
  if (!next || next.since || (next.until && Date.parse(next.until) <= Date.parse(publication.publishedAt))) {
    throw new Error(`Cannot place npm publication ${publication.version} before the Git release windows`);
  }
  next.since = publication.publishedAt;
  next.sinceExclusive = true;
  windows.push({ heading, releaseTag: publication.source, until: publication.publishedAt });
}

const { values } = parseArgs({
  options: {
    mode: { type: 'string', default: 'replace' },
    output: { type: 'string', short: 'o', default: 'CHANGELOG.md' },
    'include-empty': { type: 'boolean' },
    'dependency-updates': { type: 'boolean' },
    'no-pending-release': { type: 'boolean' },
    check: { type: 'boolean' },
    'check-pending': { type: 'boolean' },
    'check-preview': { type: 'boolean' },
    stdout: { type: 'boolean' },
    json: { type: 'boolean' },
    format: { type: 'string' },
    'changelog-json': { type: 'boolean' },
    'github-step-summary': { type: 'boolean' },
  },
});
if (values.mode !== 'replace' && values.mode !== 'prepend') throw new Error('Expected replace or prepend mode');
if (values.format && values.format !== 'md' && values.format !== 'json') throw new Error('Expected md or json format');
const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string; changelogPublication?: Publication };
const { version, changelogPublication } = manifest;
const gitCwd = process.cwd();
const { date } = resolveReleaseContext({ cwd: gitCwd, version, dateFromVersion: true });
const resolution = resolveReleaseTagWindowResolution({
  cwd: gitCwd, pendingVersion: version, pendingTimestamp: date, includeOrphaned: true,
  remoteVerification: {}, pendingRelease: !values['no-pending-release'] && version !== changelogPublication?.version,
});
if (changelogPublication) addPublication(resolution.windows, changelogPublication);
const pmRoot = resolve('.agents/pm');
const options: WriteChangelogOptions = {
  version, gitCwd, dateFromVersion: true, changelogPath: 'CHANGELOG.md',
  releaseWindows: resolution.windows, suppressedPendingRelease: resolution.suppressedPendingRelease,
  includeStatuses: ['closed', 'in_progress'], includeEmpty: values['include-empty'],
  dependencyUpdates: values['dependency-updates'], respectItemRelease: true,
  itemUrlBase: 'https://github.com/unbraind/pm-unit/blob/main/.agents/pm',
  statusRegistry: resolveRuntimeStatusRegistry((await readSettings(pmRoot)).schema),
  items: await readPmItems({
    cwd: gitCwd, pmRoot, pmBin: './node_modules/.bin/pm',
    pmArgs: ['--output-budget', 'unbounded', '--output-limit', 'unbounded', '--output-include', 'full'],
  }),
  mode: values.mode,
  output: values.output,
  check: values.check || values['check-pending'] || values['check-preview'] || values.stdout,
  checkPending: values['check-pending'],
};
Object.assign(options, await resolveGitReleaseHistory(options, pmRoot));

if (values.format === 'json' || values['changelog-json']) {
  const document = buildChangelogDocument(options);
  if (values.stdout) {
    document.releases = document.releases.filter(release => release.version === version);
    document.item_count = document.releases.reduce((count, release) => count + release.item_count, 0);
  }
  console.log(JSON.stringify(document, null, 2));
} else {
  if (values.check || values['check-pending']) {
    for (const warning of lintChangelogEntries(options)) console.error(`Warning: ${warning}`);
  }
  const result = writeChangelog(options);
  const markdown = values.stdout ? `# Changelog\n\n${releaseBlock(result.markdown, version)}` : result.markdown;
  const stepSummary = process.env.GITHUB_STEP_SUMMARY;
  if (values['github-step-summary'] && stepSummary) appendFileSync(stepSummary, markdown);

  if (values.json) {
    const itemCount = values.stdout
      ? buildChangelogDocument(options).releases.find(release => release.version === version)?.item_count ?? 0
      : result.itemCount;
    console.log(JSON.stringify({
      output: result.output,
      mode: values.mode,
      action: result.action,
      changed: result.changed,
      itemCount,
      excluded_non_change_count: result.excludedNonChangeCount,
      bytes: Buffer.byteLength(markdown),
      check: Boolean(values.check || values['check-pending']),
      rendering_version: RENDERING_VERSION,
      previous_rendering_version: PREVIOUS_RENDERING_VERSION,
      classification: result.classification,
      message: result.message,
      markdown: values.stdout || values['check-preview'] ? markdown : undefined,
    }, null, 2));
  } else if (values.stdout || values['check-preview']) {
    process.stdout.write(markdown);
  } else if (result.classification) {
    console.error(result.message ?? 'Drift classification: pending_only');
  } else if (options.check) {
    console.error(result.changed ? 'Changelog is out of date' : 'Changelog is up to date');
  } else {
    console.error(`Wrote ${values.output}`);
  }
  if ((values.check || values['check-pending']) && result.changed) {
    const existing = existsSync(values.output) ? readFileSync(values.output, 'utf8') : '';
    const comparison = {
      checkPending: values['check-pending'],
      pendingReleaseHeading: resolution.windows.find(window => window.pending)?.heading,
    };
    const drift = describeChangelogDrift(existing, result.markdown, comparison);
    console.error(`Drift classification: ${drift.verdict === 'order_only' ? 'order_only' : 'tracker_changed'}`);
    console.error(formatChangelogDrift(existing, result.markdown, comparison));
    process.exitCode = 1;
  }
}
