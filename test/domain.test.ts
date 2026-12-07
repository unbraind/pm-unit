import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { createExtensionTestHarness, decodeToon } from '@unbrained/pm-cli/sdk/testing';
import extension, {
  canonical, compareQuantities, convertQuantity, declareDomain, declarePartition, deriveQuantity, digest, evaluateQuantityExpression, explainQuantity,
  quantityPacket, readQuantitySet, readState, recordQuantity, QuantitySetSchema, SemanticCompatibilitySchema, UnitDataSchema, UnitRefusal, UnitResultSchema,
} from '../dist/index.js';
import type { Expression, Host, Quantity, SemanticCompatibility, UnitResult } from '../dist/index.js';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { partitionFixture, partitionRequest } from './partition-helpers.ts';
import { fixture, hasCode, historyEvents, request } from './helpers.ts';

/** Read equivalent TypeScript fences from LF and CRLF Markdown. */
function readmeTypeScript(markdown: string): string[] {
  return [...markdown.replace(/\r\n/gu, '\n').matchAll(/^```ts\n([\s\S]*?)^```$/gmu)].map(([, source]) => source);
}

/** Resolve the README imports through the built public package in a disposable directory. */
function readmeWorkspace(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'pm-unit-readme-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(resolve('.'), join(root, 'node_modules', 'pm-unit'), 'junction');
  return root;
}

test('Unit docs identify the read commands and typed write boundary', () => {
  for (const name of ['README.md', 'ARCHITECTURE.md']) {
    const text = readFileSync(name, 'utf8');
    assert.match(text, /`unit convert`[^\n]*`unit compare`[^\n]*`unit explain`[^\n]*`unit packet`/);
    assert.match(text, /`unit create`[^\n]*`unit record`[^\n]*`unit declare`[^\n]*`unit derive`[^\n]*`read_output_surface_unsupported`/);
    assert.match(text, /`--cursor`/);
    assert.match(text, /`--budget`/);
  }
});

test('README example extraction preserves TypeScript fences on CRLF checkouts', () => {
  const lf = readFileSync('README.md', 'utf8').replace(/\r\n/gu, '\n');
  const snippets = readmeTypeScript(lf);
  assert.ok(snippets.length >= 3, 'Expected the SDK, mapping and partition examples');
  assert.deepEqual(readmeTypeScript(lf.replace(/\n/gu, '\r\n')), snippets, 'CRLF checkouts must retain every example');
});

test('README SDK examples typecheck independently against the public package', t => {
  const snippets = readmeTypeScript(readFileSync('README.md', 'utf8'));
  assert.ok(snippets.length >= 3, 'Expected the SDK, mapping and partition examples');
  const root = readmeWorkspace(t);
  for (const [index, source] of snippets.entries()) writeFileSync(join(root, 'example-' + (index + 1) + '.mts'), source);
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: {
    strict: true, target: 'ES2022', module: 'NodeNext', noEmit: true, skipLibCheck: true, types: [],
  } }));
  const checked = spawnSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '-p', root], { encoding: 'utf8', timeout: 20000 });
  assert.ifError(checked.error);
  assert.equal(checked.status, 0, 'README examples must typecheck:\n' + checked.stdout + checked.stderr);
});

test('README partition helper supports independent operation and quantity identities on one owner', async t => {
  const { host, id, pmRoot } = await partitionFixture(t);
  const { declaration } = await partitionRequest(host, id);
  const source = readmeTypeScript(readFileSync('README.md', 'utf8')).find(code => code.includes('function sumReviewedPartition('));
  assert.ok(source);
  const script = join(readmeWorkspace(t), 'partition.mts');
  writeFileSync(script, source + `
import { createDirectoryHost } from 'pm-unit';
const { pmRoot, id, declaration } = JSON.parse(process.argv[2]);
const host = createDirectoryHost(pmRoot, 'test-agent');
for (const suffix of ['first', 'second']) {
  await sumReviewedPartition(host, id, { ...declaration, declaration_id: 'partition-' + suffix },
    { review: 'review-' + suffix, sum: 'sum-' + suffix, quantity: 'total-' + suffix });
}
`);
  const executed = spawnSync(process.execPath, [script, JSON.stringify({ pmRoot, id, declaration })], {
    env: { ...process.env, PM_TELEMETRY_DISABLED: '1', PM_SENTRY_DISABLED: '1' }, encoding: 'utf8', timeout: 30000,
  });
  assert.ifError(executed.error);
  assert.equal(executed.status, 0, 'Both reviewed partitions must commit:\n' + executed.stderr);
  const { state } = await readQuantitySet(host, id);
  assert.deepEqual(state.operations.slice(-4).map(row => row.operation_id), ['review-first', 'sum-first', 'review-second', 'sum-second']);
  assert.deepEqual(state.derivations.map(row => row.quantity.quantity_id), ['total-first', 'total-second']);
});

/** Pin two observed labels and a separate review source on a real owner. */
async function mappingFixture(t: TestContext, right: Partial<Quantity> = {}, leftPatch: Partial<Quantity> = {}) {
  const context = await fixture(t);
  const { host, id } = context;
  await recordQuantity(host, await request(host, id, 'left', leftPatch));
  await recordQuantity(host, await request(host, id, 'right', {
    semantic_kind: 'elapsed_duration', value: { numerator: '1', denominator: '1' }, unit_code: 'min', ...right,
  }));
  const { revision, state } = await readQuantitySet(host, id);
  const [left] = state.observations;
  const declaration: SemanticCompatibility = {
    version: 1, declaration_id: 'review', kind: 'semantic_compatibility', direction: 'forward',
    operands: state.observations.map(q => ({ quantity_id: q.quantity_id, digest: digest(q) })),
    population_key: left.population_key, population_digest: left.population_digest,
    reviewed_by: 'reviewer', reviewed_at: '2026-11-28T00:00:00Z', rationale: 'Both sources measure the same elapsed duration.',
    evidence: [{ item_id: 'review-source', item_hash: digest('review'), field_pointer: '/body' }],
  };
  return { ...context, input: { id, op: 'review', revision, declaration } };
}

test('reviewed semantic mapping scopes exact comparison and subtraction to its pinned operands and direction', async t => {
  const { host, id, input, pmRoot } = await mappingFixture(t);
  const query = { id, left: 'left', right: 'right' };
  assert.equal((await compareQuantities(host, query)).reason, 'semantic_mismatch');
  const receipt = await declareDomain(host, input);
  assert.equal(receipt.result.digest, digest(input.declaration));
  assert.equal((await declareDomain(host, input)).replayed, true);
  const mapped = { ...query, declaration_id: 'review' };
  const comparison = await compareQuantities(host, mapped);
  assert.equal(comparison.ordering, 1);
  assert.deepEqual(comparison.comparison_witness.declaration, input.declaration);
  assert.equal(comparison.comparison_witness.held_constant, null);
  const { direction, ...partitionFields } = input.declaration;
  assert.equal(direction, 'forward');
  assert.equal(UnitDataSchema.safeParse({ ...comparison, comparison_witness: { ...comparison.comparison_witness,
    declaration: { ...partitionFields, kind: 'disjoint_partition' } } }).success, false);
  const before = await readQuantitySet(host, id);
  const { left, right, declaration_id } = mapped;
  const expression = { op: 'subtract' as const, left, right, declaration_id };
  const preview = evaluateQuantityExpression(before.state, expression);
  const result = await deriveQuantity(host, { id, op: 'delta', revision: before.revision, expression, quantity_id: 'delta' });
  const explanation = await explainQuantity(host, { id, quantity: 'delta' });
  assert.deepEqual(explanation.quantity, { ...preview, quantity_id: 'delta' });
  assert.deepEqual(explanation.quantity.value, { numerator: '60', denominator: '1' });
  assert.deepEqual(explanation.declarations, [input.declaration]);
  assert.equal(explanation.derivation?.declaration_digest, receipt.result.digest);
  assert.ok(explanation.quantity.provenance.some(ref => ref.item_id === 'review-source'));
  assert.deepEqual((await quantityPacket(host, { id, quantity: 'delta' })).rows[0].declarations, explanation.declarations);

  const events = await historyEvents(pmRoot, id);
  for (const op of ['add', 'multiply', 'divide'] as const) {
    const invalid = { ...expression, op };
    assert.throws(() => evaluateQuantityExpression(before.state, invalid), hasCode('invalid_input'));
    await assert.rejects(deriveQuantity(host, { id, op, revision: result.revision, expression: invalid, quantity_id: op }), hasCode('invalid_input'));
  }
  const reversed = { ...mapped, left: right, right: left };
  await assert.rejects(compareQuantities(host, reversed), hasCode('invalid_input'));
  await assert.rejects(compareQuantities(host, { ...mapped, right: left }), hasCode('invalid_input'));
  await assert.rejects(compareQuantities(host, { ...mapped, declaration_id: 'missing' }), hasCode('not_found'));
  await assert.rejects(declareDomain(host, { ...input, op: 'duplicate', revision: result.revision }), hasCode('operation_conflict'));
  assert.equal(await historyEvents(pmRoot, id), events);
  const symmetric = { ...input.declaration, direction: 'symmetric' as const, declaration_id: 'both' };
  await declareDomain(host, { ...input, op: 'both', revision: result.revision, declaration: symmetric });
  assert.equal((await compareQuantities(host, { ...reversed, declaration_id: 'both' })).ordering, -1);
  await assert.rejects(compareQuantities(host, { ...mapped, left: right, declaration_id: 'both' }), hasCode('invalid_input'));
  const stored = (await readQuantitySet(host, id)).state;
  stored.declarations![0].reviewed_by = 'changed';
  assert.throws(() => readState(stored), hasCode('invalid_record'));
});

test('operators no declaration can authorize fail before declaration lookup', async t => {
  const { host, id, pmRoot } = await mappingFixture(t);
  const { state, revision } = await readQuantitySet(host, id);
  const events = await historyEvents(pmRoot, id);
  for (const [op, code] of [['multiply', 'invalid_input'], ['divide', 'invalid_input'], ['add', 'not_found'], ['subtract', 'not_found']] as const) {
    const expression = { op, left: 'left', right: 'right', declaration_id: 'missing' };
    assert.throws(() => evaluateQuantityExpression(state, expression), hasCode(code));
    await assert.rejects(deriveQuantity(host, { id, revision, op, quantity_id: op, expression }), hasCode(code));
  }
  assert.equal(await historyEvents(pmRoot, id), events);
});

test('unit compare help describes the reviewed mapping selector and both examples', async t => {
  const harness = await createExtensionTestHarness(extension, { capabilities: ['commands', 'schema', 'renderers'] });
  t.after(() => harness.deactivate());
  const { command: compare, flags } = harness.assertCommandContract({ command: 'unit compare' });
  assert.deepEqual(compare.examples, [
    'pm unit compare ledger --left elapsed --right summed',
    'pm unit compare ledger --left elapsed --right summed --declaration <id>',
  ]);
  const selector = flags.find(flag => flag.long === '--declaration');
  assert.equal(selector?.value_name, 'id');
  assert.match(selector.description ?? '', /ID of a reviewed semantic mapping/);
});

test('mapping admission refuses unsupported context and incomplete review before consuming any revision', async t => {
  const cases: [Partial<Quantity>, string][] = [
    [{ semantic_kind: 'elapsed_latency' }, 'invalid_input'], [{ unit_code: 'm' }, 'dimension_mismatch'],
    [{ subject_ref: 'another' }, 'population_mismatch'], [{ population_key: 'another' }, 'population_mismatch'],
    [{ population_digest: digest('another') }, 'population_mismatch'], [{ time_window: 'another' }, 'window_mismatch'],
  ];
  for (const [patch, code] of cases) {
    const { host, input, id } = await mappingFixture(t, patch);
    await assert.rejects(declareDomain(host, input), hasCode(code));
    assert.equal((await readQuantitySet(host, id)).revision, input.revision);
  }
  const { host, input, id } = await mappingFixture(t);
  for (const patch of [{ population_key: 'other' }, { population_digest: digest('other') }]) {
    await assert.rejects(declareDomain(host, { ...input, declaration: { ...input.declaration, ...patch } }), hasCode('population_mismatch'));
  }
  for (const patch of [{ operands: input.declaration.operands.map(pin => ({ ...pin, digest: digest('changed') })) }, { evidence: [] }, { reviewed_by: '' }]) {
    await assert.rejects(declareDomain(host, { ...input, declaration: { ...input.declaration, ...patch } }), hasCode('invalid_input'));
  }
  assert.equal((await readQuantitySet(host, id)).revision, input.revision);
  assert.equal(SemanticCompatibilitySchema.safeParse({ ...input.declaration, direction: 'unrestricted' }).success, false);
});

for (const unknown of [false, true]) test(`mapping CLI and SDK return identical JSON and TOON for ${unknown ? 'unknown' : 'known'} operands and refusals`, async t => {
  const { host, id, input, pmRoot } = await mappingFixture(t, unknown ? { value: null, unknown_reason: 'No reading' } : {});
  const harness = await createExtensionTestHarness(extension, { capabilities: ['commands', 'schema', 'renderers'] });
  t.after(() => harness.deactivate());
  /** Execute the command and decode both exact renderer results. */
  async function run(name: string, options: Record<string, string>) {
    const command = 'unit ' + name;
    const execution = await harness.runCommand({ command, pmRoot, args: [id], options: { ...options, budget: '8192' } });
    const result = execution.result as UnitResult;
    const json = await harness.runRendererOverride({ command, format: 'json', result });
    const toon = await harness.runRendererOverride({ command, format: 'toon', result });
    const jsonValue = JSON.parse(String(json.rendered));
    const toonValue = decodeToon(String(toon.rendered));
    assert.deepEqual(jsonValue, toonValue);
    const expected = JSON.parse(JSON.stringify(result));
    assert.deepEqual(jsonValue, expected, 'JSON renderer must preserve the command envelope');
    assert.deepEqual(toonValue, expected, 'TOON renderer must preserve the command envelope');
    return result;
  }
  const review = await run('declare', { input: JSON.stringify({ declaration: input.declaration }), revision: input.revision, op: input.op });
  const recovered = await declareDomain(host, input);
  assert.equal(recovered.replayed, true);
  assert.deepEqual(review.data, { ...recovered, replayed: false });
  const pair = { left: 'left', right: 'right' };
  const unavailable = (await run('compare', pair)).data;
  assert.ok(unavailable && 'remedy' in unavailable && unavailable.reason === 'semantic_mismatch');
  const selector = /CLI --([a-z-]+) <id>/u.exec(unavailable.remedy)?.[1];
  assert.equal(selector, 'declaration');
  const sdkAdvice = await compareQuantities(host, { id, ...pair });
  assert.match(sdkAdvice.remedy, /SDK declaration_id/u);
  const query = { id, ...pair, declaration_id: 'review' };
  const sdk = await compareQuantities(host, query);
  const cli = await run('compare', { ...pair, [selector]: 'review' });
  assert.deepEqual(cli.data, sdk);
  assert.ok(cli.source_revisions.some(ref => ref.item_id === 'review-source'));
  assert.equal(sdk.reason, unknown ? 'unknown_operand' : null);
  assert.equal(sdk.ordering, unknown ? null : 1);
  assert.deepEqual(sdk.missing_ids, unknown ? ['right'] : []);
  if (unknown) {
    assert.match(sdk.remedy, /replacement quantities with known values.*review the new operand pair.*new declaration ID/);
    const unmappedUnknown = await compareQuantities(host, { id, left: 'right', right: 'right' });
    assert.equal(unmappedUnknown.reason, 'unknown_operand');
    assert.equal(unmappedUnknown.remedy, 'Record compatible units, semantic kinds, subjects and populations with known values and separable uncertainty intervals');
  }
  const expression = { op: 'subtract' as const, left: 'left', right: 'right', declaration_id: 'review' };
  const preview = evaluateQuantityExpression((await readQuantitySet(host, id)).state, expression);
  const derived = await run('derive', { op: 'delta', revision: recovered.revision, input: JSON.stringify({ quantity_id: 'delta', expression }) });
  assert.equal(derived.ok, true);
  const explained = await run('explain', { quantity: 'delta' });
  const packet = await run('packet', { quantity: 'delta' });
  assert.deepEqual(explained.data, await explainQuantity(host, { id, quantity: 'delta' }));
  assert.deepEqual(packet.data, await quantityPacket(host, { id, quantity: 'delta' }));
  assert.deepEqual(preview.value, unknown ? null : { numerator: '60', denominator: '1' });
  const bad = await run('compare', { left: 'right', right: 'left', declaration: 'review' });
  assert.equal(bad.refusal?.code, 'invalid_input');
  await assert.rejects(compareQuantities(host, { ...query, left: 'right', right: 'left' }), hasCode(bad.refusal!.code));
  const plain = await run('explain', { quantity: 'left' });
  const mixed = await run('packet', {});
  const unmapped = await run('compare', pair);
  for (const { version, results, message } of [
    { version: 2, results: [cli, explained, packet, mixed], message: 'Mapped witnesses require transport version 2' },
    { version: 1, results: [review, derived, plain, unmapped, bad], message: 'Existing payloads retain transport version 1' },
  ]) {
    for (const result of results) {
      const contract = { ...result } as UnitResult & { output_fit?: unknown };
      delete contract.output_fit;
      assert.equal(contract.schema_version, version, message);
      assert.equal(UnitResultSchema.safeParse(contract).success, true);
      assert.equal(UnitResultSchema.safeParse({ ...contract, schema_version: 3 - version }).success, false, 'Strict readers must reject a mislabeled transport');
    }
  }
});

test('an interrupted mapping commit replays once and a competing declaration requires review', async t => {
  const { host, id, input, pmRoot } = await mappingFixture(t);
  const peer: Host = { ...host };
  host.boundary = async step => {
    if (step === 'before_update') await declareDomain(peer, { ...input, op: 'peer', declaration: { ...input.declaration, declaration_id: 'peer' } });
  };
  await assert.rejects(declareDomain(host, input), hasCode('revision_conflict'));
  const retry = { ...input, revision: (await readQuantitySet(host, id)).revision };
  host.boundary = async step => { if (step === 'after_update') throw new Error('Lost acknowledgement'); };
  await assert.rejects(declareDomain(host, retry), hasCode('outcome_unknown'));
  delete host.boundary;
  const events = await historyEvents(pmRoot, id);
  assert.equal((await declareDomain(host, retry)).replayed, true);
  assert.equal(await historyEvents(pmRoot, id), events);
  assert.deepEqual((await readQuantitySet(host, id)).state.declarations?.map(row => row.declaration_id), ['peer', 'review']);
});

test('seeded mapping expressions yield the same verdict and quantity in preview and native apply', async t => {
  const { host, id, input } = await mappingFixture(t);
  await declareDomain(host, input);
  let seed = 40;
  /** Reproducible expression choices for both permitted and refused requests. */
  function next(bound: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 12) % bound;
  }
  const operators = ['subtract', 'subtract', 'multiply', 'add', 'divide'] as const;
  const ids = ['left', 'right', 'absent'];
  let accepted = 0, refused = 0;
  for (let attempt = 0; attempt < 18; attempt++) {
    const owner = await readQuantitySet(host, id);
    const expression = { op: operators[next(operators.length)], left: ids[next(2)], right: ids[next(ids.length)], declaration_id: 'review' };
    const quantity_id = 'trial-' + attempt;
    const request = { id, revision: owner.revision, op: quantity_id, quantity_id, expression };
    let preview: Quantity;
    try {
      preview = evaluateQuantityExpression(owner.state, expression);
    } catch (error) {
      assert.ok(error instanceof UnitRefusal);
      await assert.rejects(deriveQuantity(host, request), hasCode(error.code));
      assert.equal((await readQuantitySet(host, id)).revision, owner.revision);
      refused++;
      continue;
    }
    await deriveQuantity(host, request);
    assert.deepEqual((await explainQuantity(host, { id, quantity: quantity_id })).quantity, { ...preview, quantity_id });
    accepted++;
  }
  assert.ok(accepted > 0 && refused > 0);
});

/** Build integer fractions at the public precision boundary. */
function integer(value: bigint) { return { numerator: String(value), denominator: '1' }; }

test('mixed-unit ordering and interval arithmetic bound only the final result', async t => {
  const bound = 10n ** 80n;
  const left = integer(bound - 1n);
  const right = integer(bound / 100n);
  const { host, id, input } = await mappingFixture(t, { unit_code: 'm', value: right },
    { unit_code: 'cm', value: left, uncertainty: { lower: integer(bound - 3n), upper: left } });
  const declaration = { ...input.declaration, direction: 'symmetric' as const };
  const review = await declareDomain(host, { ...input, declaration });
  const query = { id, left: 'left', right: 'right', declaration_id: declaration.declaration_id };
  const reverse = { ...query, left: 'right', right: 'left' };
  assert.equal((await compareQuantities(host, query)).ordering, -1);
  assert.equal((await compareQuantities(host, reverse)).ordering, 1);
  await assert.rejects(convertQuantity(host, { id, quantity: 'right', to: 'cm' }), hasCode('limit_exceeded'));
  const expression = { op: 'subtract' as const, left: query.left, right: query.right, declaration_id: query.declaration_id };
  await deriveQuantity(host, { id, op: 'boundary', quantity_id: 'boundary', revision: review.revision, expression });
  const result = (await explainQuantity(host, { id, quantity: 'boundary' })).quantity;
  assert.deepEqual(result.value, integer(-1n));
  assert.deepEqual(result.uncertainty, { lower: integer(-3n), upper: integer(-1n) });
  const central = integer(bound / 100n - 1n);
  await recordQuantity(host, await request(host, id, 'wide', {
    unit_code: 'm', value: central, uncertainty: { lower: central, upper: right },
  }));
  const overlap = await compareQuantities(host, { id, left: 'left', right: 'wide' });
  assert.equal(overlap.ordering, null);
  assert.equal(overlap.reason, 'uncertainty_overlap');
  const { state } = await readQuantitySet(host, id);
  const unknown = await mappingFixture(t, { unit_code: 'm', value: right },
    { unit_code: 'cm', value: null, unknown_reason: 'No reading' });
  await declareDomain(unknown.host, unknown.input);
  const unread = (await readQuantitySet(unknown.host, unknown.id)).state;
  assert.equal(evaluateQuantityExpression(unread, expression).value, null);
  assert.throws(() => evaluateQuantityExpression(state, { op: 'divide', left: 'left', right: 'right' }), hasCode('limit_exceeded'));
  await recordQuantity(host, await request(host, id, 'scale', {
    unit_code: '%', value: { numerator: '1', denominator: '9'.repeat(80) },
  }));
  await recordQuantity(host, await request(host, id, 'cm', { unit_code: 'cm', value: integer(10n ** 79n), semantic_kind: 'passed' }));
  const ratio = evaluateQuantityExpression((await readQuantitySet(host, id)).state, { op: 'divide', left: 'cm', right: 'right' });
  assert.deepEqual(ratio.value, { numerator: '1', denominator: '10' });
  await recordQuantity(host, await request(host, id, 'hundred', { unit_code: 'cm', value: integer(100n) }));
  const { state: withHundred } = await readQuantitySet(host, id);
  assert.deepEqual(evaluateQuantityExpression(withHundred, { op: 'multiply', left: 'hundred', right: 'scale' }).value,
    { numerator: '1', denominator: '9'.repeat(80) });
});

/** Synthetic owner exported by the unmodified a4c8634 merge-base writer. */
function historicalNullDivisionOwner() {
  return QuantitySetSchema.parse(JSON.parse(readFileSync(new URL('./fixtures/null-division-v4.json', import.meta.url), 'utf8')));
}

test('historical wide null division and unrelated quantities load without rewriting', async t => {
  const historical = historicalNullDivisionOwner();
  const { host, id, pmRoot } = await fixture(t);
  await host.client.update(id, { field: [`unit_state=${canonical(historical)}`] });
  const events = await historyEvents(pmRoot, id);
  const { state, revision } = await readQuantitySet(host, id);
  assert.equal(state.version, 4);
  assert.equal(state.precision_policy, 'final-bounds-v1');
  assert.deepEqual(state, historical);
  assert.equal((await explainQuantity(host, { id, quantity: 'historical-quotient' })).quantity.value, null);
  assert.deepEqual((await explainQuantity(host, { id, quantity: 'unrelated' })).quantity.value, integer(120n));
  assert.equal((await readQuantitySet(host, id)).revision, revision);
  assert.equal(await historyEvents(pmRoot, id), events);

  const forged = structuredClone(state);
  const result = forged.derivations[0].quantity;
  result.unknown_reason = 'Not the original missing operand';
  const receipt = forged.operations.find(row => row.result.identity === result.quantity_id)!;
  receipt.result.digest = digest(result);
  receipt.result_digest = digest(receipt.result);
  assert.throws(() => readState(forged), { code: 'invalid_record', message: 'Derived result does not reproduce its exact witnesses' });
});

test('new null division refuses the historical zero-spanning denominator on write and preview', async t => {
  const { host, id, pmRoot } = await fixture(t);
  const historicalOwner = historicalNullDivisionOwner();
  const [{ expression, operands }] = historicalOwner.derivations;
  for (const { quantity_id } of operands) {
    const observation = historicalOwner.observations.find(row => row.quantity_id === quantity_id)!;
    await recordQuantity(host, await request(host, id, quantity_id, observation));
  }
  const zero = integer(0n), one = integer(1n);
  const safe = await recordQuantity(host, await request(host, id, 'safe', { unit_code: '%', value: one, uncertainty: { lower: one, upper: one } }));
  await recordQuantity(host, await request(host, id, 'negative', {
    unit_code: '%', value: integer(-2n), uncertainty: { lower: integer(-3n), upper: integer(-1n) },
  }));
  const { state, revision } = await readQuantitySet(host, id);
  const events = await historyEvents(pmRoot, id);
  await assert.rejects(deriveQuantity(host, { id, revision, op: 'unsafe-division', quantity_id: 'delta', expression }), hasCode('divide_by_zero'));
  assert.throws(() => evaluateQuantityExpression(state, expression), hasCode('divide_by_zero'));
  assert.equal(await historyEvents(pmRoot, id), events);
  const safeExpression = { ...expression, right: 'safe' };
  assert.equal(evaluateQuantityExpression(state, safeExpression).value, null);
  assert.equal(evaluateQuantityExpression(state, { ...expression, right: 'negative' }).value, null);
  await deriveQuantity(host, { id, revision, op: 'safe-division', quantity_id: 'delta', expression: safeExpression });
  const historical = (await readQuantitySet(host, id)).state;
  assert.equal(historical.version, 1);
  // Reconstruct a formerly admissible receipt: the historical denominator point fits, but its interval includes zero.
  const denominator = historical.observations.find(row => row.quantity_id === 'safe')!;
  denominator.uncertainty!.lower = zero;
  const operation = historical.operations.find(row => row.operation_id === safe.operation_id)!;
  operation.result.digest = digest(denominator);
  operation.result_digest = digest(operation.result);
  historical.derivations[0].operands[1].digest = operation.result.digest;
  assert.deepEqual(readState(historical), historical);
  assert.throws(() => evaluateQuantityExpression(historical, safeExpression), hasCode('divide_by_zero'));
  historical.version = 4;
  historical.precision_policy = 'final-bounds-v1';
  assert.deepEqual(readState(historical), historical, 'Upgraded owners can still contain legacy null derivations');
});

test('mapping admission previews each authorized subtraction before writing', async t => {
  const { host, id, input, pmRoot } = await mappingFixture(t, { unit_code: 'cm', value: integer(100n - 10n ** 80n) }, { unit_code: 'm', value: integer(1n) });
  const events = await historyEvents(pmRoot, id);
  const reverse = { ...input.declaration, direction: 'symmetric' as const };
  await assert.rejects(declareDomain(host, { ...input, declaration: reverse }), hasCode('limit_exceeded'));
  const evidence = Array.from({ length: 16 }, (_, i) => ({ item_id: 'source-' + i, item_hash: digest(i), field_pointer: '/body' }));
  await assert.rejects(declareDomain(host, { ...input, declaration: { ...input.declaration, evidence } }), hasCode('limit_exceeded'));
  assert.equal(await historyEvents(pmRoot, id), events);
  const { state, revision } = await readQuantitySet(host, id);
  assert.equal(revision, input.revision);
  assert.equal(state.version, 1);
  assert.equal(state.declarations, undefined);
  await declareDomain(host, input);
  const current = await readQuantitySet(host, id);
  const result = evaluateQuantityExpression(current.state, { op: 'subtract', left: 'left', right: 'right', declaration_id: input.declaration.declaration_id });
  assert.deepEqual(result.value, integer(10n ** 78n));
  assert.deepEqual(readState(current.state), current.state, 'The same pair is readable as a forward-only review');
  const restored = structuredClone(current.state);
  restored.declarations![0] = reverse;
  const receipt = restored.operations.at(-1)!;
  receipt.result.digest = digest(reverse);
  receipt.result_digest = digest(receipt.result);
  assert.throws(() => readState(restored), hasCode('limit_exceeded'), 'Restored symmetric review must pass the reverse subtraction preview');
});

test('owner versions distinguish bare records, reviewed partitions and semantic mappings', async t => {
  const { host, id, input } = await mappingFixture(t);
  const first = (await readQuantitySet(host, id)).state;
  assert.equal(first.version, 1);
  assert.deepEqual(readState(first), first);
  for (const key of ['member-a', 'member-b']) {
    await recordQuantity(host, await request(host, id, key, { population_key: key, population_digest: digest(key) }));
  }
  const partition = await partitionRequest(host, id);
  partition.declaration.operands = (await readQuantitySet(host, id)).state.observations.slice(-2).map(q => ({ quantity_id: q.quantity_id, digest: digest(q) }));
  const reviewed = await declarePartition(host, partition);
  const versionTwo = (await readQuantitySet(host, id)).state;
  assert.equal(versionTwo.version, 2);
  assert.deepEqual(readState(versionTwo), versionTwo);
  const mapped = await declareDomain(host, { ...input, revision: reviewed.revision });
  const versionFour = (await readQuantitySet(host, id)).state;
  assert.equal(versionFour.version, 4);
  assert.deepEqual(readState(versionFour), versionFour);
  assert.equal((await declarePartition(host, partition)).replayed, true);
  await declarePartition(host, { ...partition, op: 'second-partition', revision: mapped.revision, declaration: { ...partition.declaration, declaration_id: 'another' } });
  assert.equal((await readQuantitySet(host, id)).state.version, 4);
  for (const invalid of [{ ...first, version: 4 }, { ...versionTwo, version: 4 }, { ...versionFour, version: 2 }, { ...versionFour, version: 1 }]) {
    assert.equal(QuantitySetSchema.safeParse(invalid).success, false);
    assert.throws(() => readState(invalid), hasCode('invalid_record'));
  }
});

test('operator rules allow distinct numerator and denominator labels and document that contract', async t => {
  const { host, id, input } = await mappingFixture(t, { value: integer(4n), unit_code: 'count', semantic_kind: 'total' },
    { value: integer(3n), unit_code: 'count', semantic_kind: 'passed' });
  const review = await declareDomain(host, input);
  const expression = { op: 'divide' as const, left: 'left', right: 'right' };
  const request = { id, op: 'ratio', revision: review.revision, quantity_id: 'ratio', expression };
  await assert.rejects(deriveQuantity(host, { ...request, expression: { ...expression, declaration_id: 'review' } }), hasCode('invalid_input'));
  await deriveQuantity(host, request);
  assert.deepEqual((await explainQuantity(host, { id, quantity: 'ratio' })).quantity.value, { numerator: '3', denominator: '4' });
  for (const path of ['README.md', 'ARCHITECTURE.md']) {
    const text = readFileSync(path, 'utf8');
    assert.match(text, /Division permits distinct semantic kinds without a mapping/u);
    assert.doesNotMatch(text, /Different semantic kinds require an explicit pinned mapping\./u);
  }
});

/** Promote an owner using independent members whose reviewed sum fits the legacy reader. */
async function addLegacyPartition(host: Host, id: string) {
  for (const key of ['legacy-left', 'legacy-right']) {
    await recordQuantity(host, await request(host, id, key, { population_key: key, population_digest: digest(key) }));
  }
  const { state } = await readQuantitySet(host, id);
  const input = await partitionRequest(host, id);
  const operands = state.observations.slice(-2).map(q => ({ quantity_id: q.quantity_id, digest: digest(q) }));
  await declarePartition(host, { ...input, op: 'legacy-partition', declaration: { ...input.declaration, declaration_id: 'legacy', operands } });
}

test('newly evaluable derivations promote both legacy owner formats before commit', async t => {
  const wide = 10n ** 80n;
  for (const version of [1, 2]) {
    const { host, id, pmRoot } = await mappingFixture(t, {
      semantic_kind: 'elapsed_latency', unit_code: 'm',
      value: integer(wide / 100n),
    }, { unit_code: 'cm', value: integer(wide - 1n) });
    const expression: Expression = { op: 'subtract', left: 'left', right: 'right' };
    if (version === 2) await addLegacyPartition(host, id);
    const before = await readQuantitySet(host, id);
    assert.equal(before.state.version, version);
    assert.equal(before.state.precision_policy, undefined);
    assert.deepEqual(evaluateQuantityExpression(before.state, expression).value, integer(-1n));
    const events = await historyEvents(pmRoot, id);
    const request = { id, revision: before.revision, op: 'wide-result', quantity_id: 'wide-result', expression };
    await deriveQuantity(host, request);
    const after = await readQuantitySet(host, id);
    assert.equal(after.state.version, 4);
    assert.equal(after.state.precision_policy, 'final-bounds-v1');
    assert.deepEqual(after.state.derivations[0].quantity.value, integer(-1n));
    assert.equal((await deriveQuantity(host, request)).replayed, true);
    assert.equal(await historyEvents(pmRoot, id), events + 1);
    const { precision_policy, ...result } = after.state;
    assert.equal(precision_policy, 'final-bounds-v1');
    assert.throws(() => readState(result), hasCode('invalid_record'));
    assert.throws(() => readState({ ...result, version }), hasCode('invalid_record'));
    assert.equal(QuantitySetSchema.safeParse({ ...after.state, version }).success, false);
  }
});

/** Generate nearly cancelling endpoints and an optional perturbation of the upper difference. */
function intervalReadings(power: bigint, perturbation = 0n) {
  const p = 10n ** power;
  const q = p + 1n;
  /** Construct the exact witness without using the package arithmetic. */
  const fraction = (n: bigint, d: bigint) => ({ numerator: String(n), denominator: String(d) });
  const value = fraction(1n, 2n);
  const left = { value, uncertainty: { lower: fraction(1n, p), upper: fraction(q + 1n, q) } };
  const right = { value, unit_code: 's' as const, uncertainty: { lower: fraction(1n, q + perturbation), upper: fraction(p + 1n, p) } };
  return { left, right };
}

/** Same exact sums expose both legacy overflow paths. */
function widePartitionCases() {
  const wide = 10n ** 80n;
  const { left, right } = intervalReadings(45n);
  const interval = right.uncertainty;
  return [
    { version: 1, commit: declarePartition, a: { unit_code: 'cm', value: integer(wide - 1n) },
      b: { unit_code: 'm', value: integer(-wide / 100n) }, value: integer(-1n), bounds: undefined },
    { version: 2, commit: declareDomain, a: left,
      b: { ...right, value: { numerator: '-1', denominator: '2' },
        uncertainty: { lower: { ...interval.upper, numerator: '-' + interval.upper.numerator },
          upper: { ...interval.lower, numerator: '-' + interval.lower.numerator } } },
      value: integer(0n), bounds: { lower: integer(-1n), upper: integer(1n) } },
  ] satisfies { version: number; commit: typeof declarePartition; a: Partial<Quantity>; b: Partial<Quantity>; value: Quantity['value']; bounds: Quantity['uncertainty'] }[];
}

/** Record disjoint members without writing a declaration. */
function widePartitionFixture(t: TestContext, a: Partial<Quantity>, b: Partial<Quantity>) {
  return mappingFixture(t, {
    ...b, semantic_kind: 'elapsed_latency', population_key: 'other', population_digest: digest('other'),
  }, a);
}

test('stored version-2 partitions remain readable and upgrade when a derived sum needs newer precision', async t => {
  for (const { a, b, value, bounds } of widePartitionCases()) {
    const { host, id, pmRoot } = await widePartitionFixture(t, a, b);
    const review = await partitionRequest(host, id);
    const state = (await readQuantitySet(host, id)).state;
    state.version = 2;
    state.declarations = [review.declaration];
    // Store the legacy writer's declaration and unmarked replay receipt before reading it through the SDK.
    const result = { kind: 'declare' as const, identity: review.declaration.declaration_id, sequence: state.operations.length + 1, digest: digest(review.declaration) };
    state.operations.push({ operation_id: review.op, request_digest: digest(review), result, result_digest: digest(result) });
    await host.client.update(id, { field: [`unit_state=${canonical(state)}`] });

    const before = await historyEvents(pmRoot, id);
    const owner = await readQuantitySet(host, id);
    assert.deepEqual(owner.state, state);
    assert.deepEqual((await declarePartition(host, review)).result, result);
    const expression = { op: 'add' as const, left: 'left', right: 'right', declaration_id: review.declaration.declaration_id };
    const preview = evaluateQuantityExpression(owner.state, expression);
    assert.deepEqual(preview.value, value);
    assert.deepEqual(preview.uncertainty, bounds);
    assert.equal(await historyEvents(pmRoot, id), before);
    const request = { id, revision: owner.revision, op: 'legacy-sum', quantity_id: 'sum', expression };
    const written = await deriveQuantity(host, request);
    const upgraded = (await readQuantitySet(host, id)).state;
    assert.equal(upgraded.version, 4);
    assert.equal(upgraded.precision_policy, 'final-bounds-v1');
    assert.deepEqual(upgraded.operations.slice(0, -1), state.operations);
    assert.deepEqual(upgraded.declarations, state.declarations);
    assert.deepEqual(upgraded.derivations[0].quantity, { ...preview, quantity_id: 'sum' });
    assert.equal((await deriveQuantity(host, request)).result_digest, written.result_digest);
    assert.equal(await historyEvents(pmRoot, id), before + 1);
  }
});

test('partition admission signals the required precision policy before committing a replay receipt', async t => {
  for (const { version, commit, a, b, value, bounds } of widePartitionCases()) {
    const { host, id, pmRoot } = await widePartitionFixture(t, a, b);
    if (version === 2) await addLegacyPartition(host, id);
    const original = (await readQuantitySet(host, id)).state;
    assert.equal(original.version, version);
    assert.deepEqual(readState(original), original);
    const before = await historyEvents(pmRoot, id);
    const review = await partitionRequest(host, id);
    const committed = await commit(host, review);
    const { state } = await readQuantitySet(host, id);
    assert.equal(state.version, 4);
    assert.equal(state.precision_policy, 'final-bounds-v1');
    assert.equal(state.derivations.length, 0);
    assert.equal(state.operations.at(-1)?.precision_policy, 'final-bounds-v1');
    const { precision_policy, ...withoutPolicy } = state;
    assert.equal(precision_policy, 'final-bounds-v1');
    const downgraded = { ...withoutPolicy, version: 2 };
    assert.equal(QuantitySetSchema.safeParse(downgraded).success, true);
    assert.throws(() => readState(downgraded), hasCode('invalid_record'), 'Declaration-only owners must retain the required precision policy');
    const misplaced = structuredClone(state);
    misplaced.operations[0].precision_policy = 'final-bounds-v1';
    assert.throws(() => readState(misplaced), hasCode('invalid_record'));
    const replayed = await commit(host, review);
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.result_digest, committed.result_digest);
    assert.equal(await historyEvents(pmRoot, id), before + 1);
    const expression = { op: 'add' as const, left: 'left', right: 'right', declaration_id: review.declaration.declaration_id };
    const preview = evaluateQuantityExpression(state, expression);
    assert.deepEqual(preview.value, value);
    assert.deepEqual(preview.uncertainty, bounds);
    await deriveQuantity(host, { id, revision: committed.revision, op: 'sum', quantity_id: 'sum', expression });
    const after = await readQuantitySet(host, id);
    assert.equal(after.state.version, state.version);
    assert.deepEqual(after.state.derivations[0].quantity, { ...preview, quantity_id: 'sum' });
  }
});

test('only exact interval extrema are subject to the storage limit', async t => {
  for (const power of [41n, 45n, 79n]) {
    const { left, right } = intervalReadings(power);
    const { host, id, input } = await mappingFixture(t, right, left);
    const expected = { lower: integer(-1n), upper: integer(1n) };
    let revision = input.revision;
    if (power === 45n) {
      const alias = await recordQuantity(host, await request(host, id, 'same-label', { ...right, semantic_kind: 'elapsed_latency' }));
      const appended = await deriveQuantity(host, { id, op: 'legacy-interval', revision: alias.revision, quantity_id: 'legacy-interval',
        expression: { op: 'subtract', left: 'left', right: 'same-label' } });
      const { state } = await readQuantitySet(host, id);
      assert.equal(state.version, 4);
      assert.equal(state.precision_policy, 'final-bounds-v1');
      assert.deepEqual(state.derivations[0].quantity.uncertainty, expected);
      revision = appended.revision;
    }
    const review = await declareDomain(host, { ...input, revision, declaration: { ...input.declaration, direction: 'symmetric' } });
    const expression = { op: 'subtract' as const, left: 'left', right: 'right', declaration_id: input.declaration.declaration_id };
    const { state } = await readQuantitySet(host, id);
    for (const ast of [expression, { ...expression, left: expression.right, right: expression.left }]) {
      const result = evaluateQuantityExpression(state, ast);
      assert.deepEqual(result.value, integer(0n));
      assert.deepEqual(result.uncertainty, expected);
    }
    await deriveQuantity(host, { id, op: 'difference', revision: review.revision, quantity_id: 'difference', expression });
    assert.deepEqual((await explainQuantity(host, { id, quantity: 'difference' })).quantity.uncertainty, expected);
  }

  const { left, right } = intervalReadings(45n, 1n);
  const { host, id, input, pmRoot } = await mappingFixture(t, right, left);
  const events = await historyEvents(pmRoot, id);
  await assert.rejects(declareDomain(host, input), hasCode('limit_exceeded'));
  assert.equal((await readQuantitySet(host, id)).revision, input.revision);
  assert.equal(await historyEvents(pmRoot, id), events);
});

test('arithmetic refusal suggests a review that the requested operator accepts', async t => {
  const { host, id, input, pmRoot } = await mappingFixture(t);
  const ast = { op: 'subtract' as const, left: 'left', right: 'right' };
  const current = await readQuantitySet(host, id);
  const request = { id, op: 'recover', revision: current.revision, quantity_id: 'delta', expression: ast };
  let remedy: string | undefined;
  await assert.rejects(deriveQuantity(host, request), error => {
    assert.ok(error instanceof UnitRefusal && error.code === 'semantic_mismatch');
    assert.match(error.remedy, /semantic mapping.*declaration_id/u);
    assert.doesNotMatch(error.remedy, /partition/u);
    remedy = error.remedy;
    return true;
  });
  const harness = await createExtensionTestHarness(extension, { capabilities: ['commands', 'schema', 'renderers'] });
  t.after(() => harness.deactivate());
  const command = 'unit derive';
  const failure = await harness.runCommand({ command, pmRoot, args: [id],
    options: { op: request.op, revision: request.revision, input: JSON.stringify({ quantity_id: 'delta', expression: ast }) } });
  assert.equal((failure.result as UnitResult).refusal?.remedy, remedy);
  for (const format of ['json', 'toon'] as const) {
    const output = await harness.runRendererOverride({ command, format, result: failure.result });
    const decoded = format === 'json' ? JSON.parse(String(output.rendered)) : decodeToon(String(output.rendered));
    assert.equal((decoded as UnitResult).refusal?.remedy, remedy);
  }
  assert.match((await compareQuantities(host, { id, left: ast.left, right: ast.right })).remedy, /semantic mapping/u);
  await assert.rejects(deriveQuantity(host, { ...request, expression: { ...ast, op: 'add' } }), error => {
    assert.ok(error instanceof UnitRefusal && error.code === 'semantic_mismatch');
    assert.match(error.remedy, /matching dimension, meaning, subject and window.*reviewed partition/u);
    return true;
  });
  const reviewed = await declareDomain(host, input);
  await deriveQuantity(host, { ...request, revision: reviewed.revision, expression: { ...ast, declaration_id: input.declaration.declaration_id } });
  assert.deepEqual((await explainQuantity(host, { id, quantity: 'delta' })).quantity.value, integer(60n));
});
