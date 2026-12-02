import { testTimeout } from './support/time.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, readFileSync, existsSync, unlinkSync, copyFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { npmEnvironment } from '../scripts/environment.ts';
import { digest } from '../dist/index.js';
import { observation } from './helpers.ts';
import { packedRequirement } from './install-tools.ts';
/** Run a credential-free consumer command and preserve only bounded diagnostics. */
function execute(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, input?: string, expected = 0): string {
  const result = spawnSync(executable, args, { cwd, env, input, encoding: 'utf8', timeout: testTimeout(180000), maxBuffer: 4 * 1024 * 1024 });
  assert.equal(result.status, expected, `${executable} ${args.slice(0, 4).join(' ')}: ${result.stderr.slice(-1500)} ${result.stdout.slice(-1500)}`); return result.stdout || result.stderr;
}
test('one captured artifact supports npm Bun npx bunx and SDK with Git absent', () => {
  assert.equal(packedRequirement(process.platform), null, packedRequirement(process.platform) ?? '');
  const tools = new Map(['bun', 'npm', 'npx'].flatMap(name => {
    const found = spawnSync('bash', ['-c', `command -v ${name}`], { encoding: 'utf8', env: npmEnvironment(process.env) });
    return found.status === 0 && found.stdout.trim() !== '' ? [[name, found.stdout.trim()] as const] : [];
  }));
  assert.equal(packedRequirement(process.platform, [...tools.keys()]), null, packedRequirement(process.platform, [...tools.keys()]) ?? '');
  const root = mkdtempSync(join(tmpdir(), 'unit-packed-')); const env = npmEnvironment(process.env); delete env.NODE_V8_COVERAGE;
  try {
    const packed = JSON.parse(execute('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', root], process.cwd(), env)) as { filename: string; files: { path: string }[] }[];
    const archive = join(root, packed[0].filename); const sha256 = createHash('sha256').update(readFileSync(archive)).digest('hex');
    const peerRange = JSON.parse(readFileSync('package.json', 'utf8')).peerDependencies['@unbrained/pm-cli'];
    assert.match(peerRange, /^>=\d+\.\d+\.\d+$/u);
    const floor = peerRange.slice(2);
    const hostAtFloor = `@unbrained/pm-cli@${floor}`;
    const bin = join(root, 'bin'); mkdirSync(bin); const bun = tools.get('bun')!;
    for (const [name, target] of [['sh', '/bin/sh'], ['node', process.execPath], ['bun', bun], ['bunx', bun]]) symlinkSync(target, join(bin, name));
    for (const name of ['npm', 'npx']) symlinkSync(tools.get(name)!, join(bin, name));
    const journeys: { manager: string; commands: number; runtime: string }[] = [];
    for (const manager of ['npm', 'bun']) {
      const cwd = join(root, manager); mkdirSync(cwd); writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'unit-consumer', version: '1.0.0', private: true, type: 'module' }));
      execute(manager, manager === 'npm' ? ['install', '--ignore-scripts', '--no-audit', '--no-fund', archive, hostAtFloor] : ['add', '--ignore-scripts', archive, hostAtFloor], cwd, env);
      const installedUnit = join(cwd, 'node_modules/pm-unit');
      assert.equal(JSON.parse(readFileSync(join(installedUnit, 'package.json'), 'utf8')).peerDependencies['@unbrained/pm-cli'], peerRange);
      assert.equal(JSON.parse(readFileSync(join(installedUnit, 'manifest.json'), 'utf8')).pm_min_version, floor);
      assert.equal(JSON.parse(readFileSync(join(cwd, 'node_modules/@unbrained/pm-cli/package.json'), 'utf8')).version, floor);
      const safe = { ...env, PM_PATH: join(cwd, '.agents/pm'), PM_AUTHOR: 'consumer', PATH: bin, GIT_CEILING_DIRECTORIES: root, HOME: join(root, 'isolated-home') }; mkdirSync(safe.HOME, { recursive: true });
      const runner = manager === 'npm' ? 'npx' : 'bunx'; const prefix = manager === 'npm' ? ['--no-install', 'pm'] : ['--bun', '--no-install', 'pm']; let commands = 0;
      /** Native consumer launcher with a PATH that cannot resolve Git. */
      const run = (args: string[], input?: string, expected = 0) => { commands++; return execute(runner, [...prefix, ...args], cwd, safe, input, expected); };
      run(['init', 'packed', '--defaults', '--agent-guidance', 'skip', '--no-merge-fence']); run(['package', 'install', './node_modules/pm-unit']); run(['unit', '--help']);
      assert.ok(JSON.parse(run(['contracts', '--json', '--output-budget', 'unbounded'])));
      const birthInput = JSON.stringify({ title: 'Public quantities', quantity_set_key: 'measurements' });
      const refusedCreate = run(['unit', 'create', '--id', 'host-refused', '--op', 'birth', '--input', '-', '--output-budget', '1', '--json'], birthInput, 2);
      assert.equal(JSON.parse(refusedCreate).code, 'read_output_surface_unsupported');
      const birth = JSON.parse(run(['unit', 'create', '--id', 'packed-ledger', '--op', 'birth', '--input', '-', '--json'], birthInput)); assert.equal(birth.ok, true);
      const firstInput = JSON.stringify({ quantity: observation('elapsed') });
      const first = JSON.parse(run(['unit', 'record', 'packed-ledger', '--op', 'elapsed', '--revision', birth.revision, '--input', '-', '--json'], firstInput)); assert.equal(first.ok, true);
      const second = JSON.parse(run(['unit', 'record', 'packed-ledger', '--op', 'summed', '--revision', first.revision, '--input', '-', '--json'], JSON.stringify({ quantity: observation('summed', { semantic_kind: 'summed_tool_duration' }) }))); assert.equal(second.ok, true);
      const exact = JSON.parse(run(['unit', 'convert', 'packed-ledger', '--quantity', 'elapsed', '--to', 'min', '--json', '--output-budget', '1600'])); assert.deepEqual(exact.data.quantity.value, { numerator: '2', denominator: '1' });
      assert.match(run(['unit', 'convert', 'packed-ledger', '--quantity', 'elapsed', '--to', 'h']), /denominator/);
      const mismatch = JSON.parse(run(['unit', 'compare', 'packed-ledger', '--left', 'elapsed', '--right', 'summed', '--json'])); assert.equal(mismatch.data.usable, false); assert.equal(mismatch.data.reason, 'semantic_mismatch');
      const previous = JSON.parse(run(['unit', 'record', 'packed-ledger', '--op', 'previous', '--revision', second.revision, '--input', '-', '--json'], JSON.stringify({ quantity: observation('previous', { time_window: '2026-11-04' }) }))); assert.equal(previous.ok, true);
      assert.equal(JSON.parse(run(['unit', 'compare', 'packed-ledger', '--left', 'previous', '--right', 'elapsed', '--json'])).data.reason, 'window_mismatch');
      const daily = JSON.parse(run(['unit', 'compare', 'packed-ledger', '--left', 'previous', '--right', 'elapsed', '--across-windows', '--json']));
      assert.equal(daily.data.ordering, 0); assert.equal(daily.data.comparison_witness.across_windows, true); assert.equal(daily.data.comparison_witness.left_time_window, '2026-11-04');
      assert.match(run(['unit', 'compare', 'packed-ledger', '--left', 'previous', '--right', 'elapsed', '--across-windows']), /held_constant/);
      const page = JSON.parse(run(['unit', 'packet', 'packed-ledger', '--output-limit', '1', '--json'])); assert.ok(page.continuation);
      assert.equal(JSON.parse(run(['unit', 'packet', 'packed-ledger', '--output-limit', '1', '--output-cursor', page.continuation, '--json'], undefined, 2)).code, 'read_output_cursor_invalid');
      assert.equal(JSON.parse(run(['unit', 'packet', 'packed-ledger', '--output-limit', '1', '--cursor', page.continuation, '--json'])).data.returned, 1);
      assert.equal(JSON.parse(run(['unit', 'record', 'packed-ledger', '--op', 'stale', '--revision', birth.revision, '--input', '-', '--json'], firstInput, 4)).refusal.code, 'revision_conflict');
      assert.equal(JSON.parse(run(['unit', 'record', 'packed-ledger', '--op', 'elapsed', '--revision', birth.revision, '--input', '-', '--json'], firstInput)).replayed, true);
      const read = ['unit', 'convert', 'packed-ledger', '--quantity', 'elapsed', '--to', 'min', '--json'];
      const tiny = JSON.parse(run([...read, '--output-budget', '1'], undefined, 2)).output_budget_exceeded;
      assert.equal(tiny?.omitted_result, true);
      assert.equal(tiny.reason, 'requested_budget_infeasible');
      assert.deepEqual(tiny.recovery, { outputBudget: 'unbounded' });
      assert.equal(JSON.parse(run([...read, '--output-budget', tiny.recovery.outputBudget])).ok, true);
      const packageRefusal = JSON.parse(run([...read, '--budget', '1'], undefined, 2)).refusal;
      assert.equal(packageRefusal?.code, 'output_budget');
      const minimum = packageRefusal.details.minimum_usable_budget;
      assert.ok(minimum > 1);
      assert.equal(JSON.parse(run(['unit', 'convert', 'packed-ledger', '--quantity', 'elapsed', '--to', 'min', '--json', '--budget', String(minimum)])).ok, true);
      assert.equal(JSON.parse(run(['unit', 'record', 'packed-ledger', '--op', 'bad', '--revision', second.revision, '--input', '-', '--json'], JSON.stringify({ quantity: observation('bad', { notes: '\u001b[31m' }) }), 2)).refusal.code, 'invalid_input');
      for (const denominator of ['1.5', 'abc']) assert.equal(JSON.parse(run(['unit', 'record', 'packed-ledger', '--op', 'bad-denominator', '--revision', second.revision, '--input', '-', '--json'], JSON.stringify({ quantity: observation('bad', { value: { numerator: '1', denominator } }) }), 2)).refusal.code, 'invalid_input');
      writeFileSync(join(cwd, 'sdk-write.mjs'), "import {createDirectoryHost,recordQuantity,readQuantitySet} from 'pm-unit';const host=createDirectoryHost(process.cwd()+'/.agents/pm','consumer');const owner=await readQuantitySet(host,'packed-ledger');await recordQuantity(host,{id:owner.id,op:'sdk-record',revision:owner.revision,quantity:{...owner.state.observations[0],quantity_id:'sdk-observation',population_key:'sdk-cohort',population_digest:'c'.repeat(64)}});console.log('SDK WRITE OK');\n");
      assert.match(execute(manager === 'npm' ? 'node' : 'bun', ['sdk-write.mjs'], cwd, safe), /SDK WRITE OK/);
      writeFileSync(join(cwd, 'sdk.mjs'), "import assert from 'node:assert/strict';import {createDirectoryHost,convertQuantity,readQuantitySet,compareQuantities} from 'pm-unit';const host=createDirectoryHost(process.cwd()+'/.agents/pm','consumer');assert.equal((await readQuantitySet(host,'packed-ledger')).state.observations.length,4);assert.deepEqual((await convertQuantity(host,{id:'packed-ledger',quantity:'elapsed',to:'min'})).quantity.value,{numerator:'2',denominator:'1'});assert.equal((await compareQuantities(host,{id:'packed-ledger',left:'previous',right:'elapsed',across_windows:true})).ordering,0);console.log('SDK OK '+(globalThis.Bun?'bun':'node'));\n");
      const runtime = manager === 'npm' ? 'node' : 'bun'; assert.match(execute(runtime, ['sdk.mjs'], cwd, safe), new RegExp(`SDK OK ${runtime}`));
      const installed = join(dirname(dirname(dirname(process.execPath))));
      for (const version of ['v22.19.0', 'v26.13.0']) {
        const node = join(installed, version, 'bin/node');
        if (!existsSync(node)) { assert.ok(process.env.GITHUB_ACTIONS, 'Minimum and current Node runtimes must be present for local acceptance'); continue; }
        unlinkSync(join(bin, 'node')); symlinkSync(node, join(bin, 'node'));
        assert.match(execute(node, ['sdk.mjs'], cwd, safe), /SDK OK node/);
        const converted = JSON.parse(execute('npx', ['--no-install', 'pm', 'unit', 'convert', 'packed-ledger', '--quantity', 'elapsed', '--to', 'min', '--json'], cwd, safe)); assert.deepEqual(converted.data.quantity.value, { numerator: '2', denominator: '1' });
      }
      unlinkSync(join(bin, 'node')); symlinkSync(process.execPath, join(bin, 'node'));
      const member = JSON.parse(run(['unit', 'packet', 'packed-ledger', '--quantity', 'sdk-observation', '--json']));
      const elapsed = JSON.parse(run(['unit', 'packet', 'packed-ledger', '--quantity', 'elapsed', '--json']));
      const declaration = { version: 1, declaration_id: 'partition', kind: 'disjoint_partition', operands: [elapsed.data.rows[0].quantity, member.data.rows[0].quantity].map((q: { quantity_id: string }) => ({ quantity_id: q.quantity_id, digest: digest(q) })), population_key: 'union', population_digest: digest('union'), reviewed_by: 'consumer', reviewed_at: '2026-11-06T00:00:00Z', rationale: 'Explicit consumer fixture partition.', evidence: elapsed.data.rows[0].quantity.provenance };
      const reviewed = JSON.parse(run(['unit', 'declare', 'packed-ledger', '--op', 'review', '--revision', member.revision, '--input', '-', '--json'], JSON.stringify({ declaration })));
      assert.equal(reviewed.data.result.kind, 'declare');
      const sum = JSON.parse(run(['unit', 'derive', 'packed-ledger', '--op', 'sum', '--revision', reviewed.revision, '--input', '-', '--json'], JSON.stringify({ quantity_id: 'sum', expression: { op: 'add', left: 'elapsed', right: 'sdk-observation', declaration_id: 'partition' } })));
      assert.equal(sum.ok, true);
      const explanation = JSON.parse(run(['unit', 'explain', 'packed-ledger', '--quantity', 'sum', '--budget', '8192', '--json']));
      assert.deepEqual(explanation.data.quantity.value, { numerator: '240', denominator: '1' }); assert.deepEqual(explanation.data.declarations, [declaration]);
      const quantity = elapsed.data.rows[0].quantity;
      const other = observation('elapsed-alias', { semantic_kind: 'wall_duration' });
      const recorded = JSON.parse(run(['unit', 'record', 'packed-ledger', '--op', 'alias', '--revision', sum.revision, '--input', '-', '--json'], JSON.stringify({ quantity: other })));
      const mapping = { ...declaration, declaration_id: 'labels', kind: 'semantic_compatibility', direction: 'forward',
        operands: [quantity, other].map(q => ({ quantity_id: q.quantity_id, digest: digest(q) })),
        population_key: quantity.population_key, population_digest: quantity.population_digest,
        rationale: 'Both synthetic clocks measure the same fixture interval.' };
      const scoped = JSON.parse(run(['unit', 'declare', 'packed-ledger', '--op', 'labels', '--revision', recorded.revision, '--input', '-', '--json'], JSON.stringify({ declaration: mapping })));
      assert.equal(scoped.data.result.digest, digest(mapping));
      const flags = ['unit', 'compare', 'packed-ledger', '--left', 'elapsed', '--right', 'elapsed-alias', '--declaration', 'labels', '--budget', '8192'];
      const mapped = JSON.parse(run([...flags, '--json']));
      assert.equal(mapped.data.ordering, 0);
      assert.deepEqual(mapped.data.comparison_witness.declaration, mapping);
      assert.match(run(flags), /semantic_compatibility/);
      writeFileSync(join(cwd, 'mapping.mjs'), `
        import assert from 'node:assert/strict';
        import { compareQuantities, createDirectoryHost, declareDomain, digest, recordQuantity } from 'pm-unit';
        const host = createDirectoryHost(process.cwd() + '/.agents/pm', 'consumer');
        const id = 'packed-ledger';
        const replay = await declareDomain(host, { id, op: 'labels', revision: process.argv[2], declaration: JSON.parse(process.argv[3]) });
        assert.equal(replay.replayed, true);
        const mapped = await compareQuantities(host, { id, left: 'elapsed', right: 'elapsed-alias', declaration_id: 'labels' });
        const review = JSON.parse(process.argv[3]);
        await assert.rejects(compareQuantities(host, { id, left: 'elapsed-alias', right: 'elapsed', declaration_id: 'labels' }), { code: 'invalid_input' });
        const missing = { ...mapped.right, quantity_id: 'missing-clock', value: null, unknown_reason: 'No reading' };
        const appended = await recordQuantity(host, { id, op: 'missing', revision: replay.revision, quantity: missing });
        const declaration = { ...review, declaration_id: 'missing-review', operands: [review.operands[0], { quantity_id: missing.quantity_id, digest: digest(missing) }] };
        await declareDomain(host, { id, op: 'missing-review', revision: appended.revision, declaration });
        const unknown = await compareQuantities(host, { id, left: 'elapsed', right: 'missing-clock', declaration_id: 'missing-review' });
        console.log(JSON.stringify({ mapped, unknown }));
      `);
      const sdkMapping = JSON.parse(execute(runtime, ['mapping.mjs', recorded.revision, JSON.stringify(mapping)], cwd, safe));
      assert.deepEqual(sdkMapping.mapped, mapped.data);
      const compare = ['unit', 'compare', 'packed-ledger', '--budget', '8192', '--json'];
      const unknown = JSON.parse(run([...compare, '--left', 'elapsed', '--right', 'missing-clock', '--declaration', 'missing-review']));
      assert.equal(unknown.data.reason, 'unknown_operand');
      assert.deepEqual(unknown.data.missing_ids, ['missing-clock']);
      assert.deepEqual(unknown.data, sdkMapping.unknown);
      const reverse = JSON.parse(run([...compare, '--left', 'elapsed-alias', '--right', 'elapsed', '--declaration', 'labels'], undefined, 2));
      assert.equal(reverse.refusal.code, 'invalid_input');
      journeys.push({ manager, commands, runtime });
    }
    writeFileSync('packed-receipt.local.json', JSON.stringify({ sha256, files: packed[0].files.map(file => file.path), journeys, git_in_path: false, handoff: { owner: 'pinned-pm-ops' } }, null, 2));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
