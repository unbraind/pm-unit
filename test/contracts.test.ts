import test from 'node:test';
import assert from 'node:assert/strict';
import { createExtensionTestHarness, decodeToon } from '@unbrained/pm-cli/sdk/testing';
import { createExtensionCommandSdk, fitOutputEnvelope, writeSettingsSection } from '@unbrained/pm-cli/sdk';
import { PmClient } from '@unbrained/pm-cli/sdk/core';
import extension, { createQuantitySet, recordQuantity, deriveQuantity, readQuantitySet, readState, quantityPacket, createDirectoryHost, digest, envelope, fitEnvelope, UnitRefusal } from '../dist/index.js';
import { runCommand, inputJson } from '../dist/src/commands.js';
import { fitsBudget, refusalEnvelope, wire } from '../dist/src/output.js';
import { persistedSchemaPort } from '../dist/src/host.js';
import type { UnitResult } from '../dist/index.js';
import type { CommandHandlerContext } from '@unbrained/pm-cli/sdk/authoring';
import { fixture, request, observation, hasCode, historyEvents } from './helpers.ts';

import { partitionFixture, partitionRequest } from './partition-helpers.ts';

test('native harness executes all commands and round-trips scoped JSON and TOON renderers', async t => {
  const { pmRoot, native } = await fixture(t); const ext = await createExtensionTestHarness(extension, { capabilities: ['commands', 'schema', 'renderers'] }); t.after(() => ext.deactivate());
  for (const name of ['create', 'record', 'declare', 'derive', 'convert', 'compare', 'explain', 'packet']) ext.assertCommandContract({ command: `unit ${name}` });
  ext.assertItemField({ name: 'unit_state', type: 'object' }); ext.assertItemType({ name: 'QuantitySet', folder: 'quantities' });
  /** Exercise the real extension host and assert portable envelope metadata. */
  const run = async (command: string, args: string[] = [], options: Record<string, unknown> = {}, global: Record<string, unknown> = {}, root = pmRoot) => {
    const value = await ext.runCommand({ command: `unit ${command}`, args, options, global, pmRoot: root }); if (value.cause) throw value.cause;
    assert.equal(value.handled, true); return value.result as UnitResult;
  };
  /** Each host control must refuse valid writes before the extension can change the tracker. */
  const assertHostRefusals = async (command: string, args: string[], options: Record<string, unknown>, root = pmRoot, afterRefusal?: () => Promise<void>) => {
    for (const global of [{ outputInclude: 'id' }, { outputLimit: 1 }, { outputBudget: '1600' }, { outputSession: 'x' }, { outputCursor: 'bad' }, { outputRowContract: true }]) {
      await assert.rejects(run(command, args, options, global, root), { code: 'read_output_surface_unsupported', exitCode: 2 });
      await afterRefusal?.();
    }
  };
  const create = { id: 'corpus-cli', op: 'birth', input: JSON.stringify({ title: 'CLI ledger', quantity_set_key: 'cli' }) };
  const refusedId = 'corpus-refused';
  await assertHostRefusals('create', [], { ...create, id: refusedId }, pmRoot, async () => {
    await assert.rejects(native.get(refusedId), hasCode('item_not_found'));
    await assert.rejects(historyEvents(pmRoot, refusedId), { code: 'ENOENT' });
  });
  const birth = await run('create', [], create); assert.equal(birth.ok, true);
  const record = { op: 'first', revision: birth.revision, input: JSON.stringify({ quantity: observation('first') }) };
  const beforeRecord = await historyEvents(pmRoot, 'corpus-cli');
  await assertHostRefusals('record', ['corpus-cli'], record);
  assert.equal(await historyEvents(pmRoot, 'corpus-cli'), beforeRecord);
  const first = await run('record', ['corpus-cli'], record); assert.equal(first.ok, true);
  const second = await run('record', ['corpus-cli'], { op: 'second', revision: first.revision, input: JSON.stringify({ quantity: observation('second') }) }); assert.equal(second.ok, true);
  const derivation = { op: 'derive', revision: second.revision, input: JSON.stringify({ quantity_id: 'ratio', expression: { op: 'divide', left: 'first', right: 'second' } }) };
  const beforeDerive = await historyEvents(pmRoot, 'corpus-cli');
  await assertHostRefusals('derive', ['corpus-cli'], derivation);
  assert.equal(await historyEvents(pmRoot, 'corpus-cli'), beforeDerive);
  const derived = await run('derive', ['corpus-cli'], derivation); assert.equal(derived.ok, true);
  const partition = await partitionFixture(t);
  const { op, revision, declaration } = await partitionRequest(partition.host, partition.id);
  const reviewed = { op, revision, input: JSON.stringify({ declaration }) };
  const beforeDeclare = await historyEvents(partition.pmRoot, partition.id);
  await assertHostRefusals('declare', [partition.id], reviewed, partition.pmRoot);
  assert.equal(await historyEvents(partition.pmRoot, partition.id), beforeDeclare);
  assert.equal((await run('declare', [partition.id], reviewed, {}, partition.pmRoot)).ok, true);
  for (const [command, options] of [['convert', { quantity: 'first', to: 'min' }], ['compare', { left: 'first', right: 'second' }], ['explain', { quantity: 'ratio' }], ['packet', { quantity: 'first' }]] as const) assert.equal((await run(command, ['corpus-cli'], options, { outputBudget: 'unbounded' })).ok, true);
  for (const denominator of ['1.5', 'abc']) {
    const rejected = await run('record', ['corpus-cli'], { op: 'malformed-rational', revision: derived.revision, input: JSON.stringify({ quantity: observation('invalid', { value: { numerator: '1', denominator } }) }) });
    assert.equal(rejected.refusal?.code, 'invalid_input'); assert.equal(rejected.exit_code, 2);
  }
  assert.equal((await native.readItemRevision('corpus-cli')).item_hash, derived.revision);
  const result = await run('packet', ['corpus-cli'], { limit: '1' }); assert.ok(result.continuation);
  const hostCursorRefusal = { code: 'read_output_cursor_invalid', exitCode: 2 };
  await assert.rejects(run('packet', ['corpus-cli'], { limit: '1' }, { outputCursor: result.continuation }), hostCursorRefusal);
  assert.equal((await run('packet', ['corpus-cli'], { limit: '1', cursor: result.continuation })).ok, true);
  await assert.rejects(run('packet', ['corpus-cli'], { cursor: result.continuation }, { outputCursor: result.continuation }), hostCursorRefusal);
  await assert.rejects(run('convert', ['corpus-cli'], { quantity: 'first', to: 's' }, { outputCursor: 'bad' }), hostCursorRefusal);

  await assert.rejects(run('packet', ['corpus-cli'], { quantity: [] }), { code: 'extension_flag_value_invalid', exitCode: 2 });
  await assert.rejects(run('packet', ['corpus-cli'], {}, { outputSession: 'x' }), { code: 'invalid_read_output_session', exitCode: 2 });

  for (const outputBudget of [0, [], '1.5', '999999999999999999999']) {
    await assert.rejects(run('packet', ['corpus-cli'], {}, { outputBudget }), { exitCode: 2, message: '--output-budget must be a positive integer or unbounded.' });
  }
  // Check the package guards directly because native validation stops these requests before dispatch.
  const sdk = createExtensionCommandSdk(pmRoot, native);
  for (const [command, options, global] of [
    ['packet', { cursor: result.continuation }, { outputCursor: result.continuation }],
    ['convert', { quantity: 'first', to: 's' }, { outputCursor: 'bad' }],
    ['packet', { quantity: [] }, {}],
    ['packet', {}, { outputSession: 'x' }],
    ['packet', {}, { outputBudget: 0 }],
    ['packet', {}, { outputBudget: [] }],
    ['packet', {}, { outputBudget: '1.5' }],
    ['packet', {}, { outputBudget: '999999999999999999999' }],
  ] as const) {
    const context = { command: `unit ${command}`, args: ['corpus-cli'], options, global, pm_root: pmRoot, sdk } as unknown as CommandHandlerContext;
    const result = await runCommand(command, context) as UnitResult;
    assert.equal(result.refusal?.code, 'invalid_input');
    assert.equal(result.exit_code, 2);
  }
  assert.equal((await run('packet', ['corpus-cli'], { limit: '1' }, { outputLimit: '2' })).refusal?.code, 'invalid_input');
  assert.equal((await run('packet', ['corpus-cli'], { limit: '1' }, { outputLimit: '1' })).refusal?.code, 'invalid_input');
  assert.equal((await run('packet', ['corpus-cli'], {}, { outputLimit: '1', outputBudget: '1600' })).ok, true);
  assert.equal((await run('packet', ['corpus-cli'], { budget: '1600', quantity: 'first' })).ok, true);
  assert.equal((await run('packet', ['corpus-cli'], { budget: '1600' }, { outputBudget: '1600' })).refusal?.code, 'invalid_input');
  for (const format of ['json', 'toon'] as const) {
    ext.assertRendererOverride({ format }); const output = await ext.runRendererOverride({ format, command: 'unit packet', result }); const decoded = format === 'json' ? JSON.parse(String(output.rendered)) : decodeToon(String(output.rendered)); assert.deepEqual(decoded, result);
  }
  for (const [command, options, global, expected] of [
    ['record', { op: 'stale', revision: birth.revision, input: JSON.stringify({ quantity: observation('stale') }) }, {}, 'revision_conflict'],
    ['record', { op: 'missing', revision: '', input: '{}' }, {}, 'invalid_input'],
    ['create', { id: 'corpus-refused', op: 'bad', input: '{"id":"other"}' }, {}, 'invalid_input'],
    ['create', { id: 'corpus-refused', op: 'tiny', input: '{"title":"tiny","quantity_set_key":"tiny"}', budget: '1' }, {}, 'output_budget'],
    ['packet', { limit: '1.5' }, {}, 'invalid_input'], ['packet', { limit: '101' }, {}, 'invalid_input'],
    ['packet', {}, { outputInclude: 'id' }, 'invalid_input'], ['packet', {}, { outputRowContract: 'x' }, 'invalid_input'],
    ['convert', { quantity: 'first', to: 's' }, { outputLimit: 1 }, 'invalid_input'],
  ] as const) { const failure = await run(command, ['corpus-cli'], options, global); assert.equal(failure.refusal?.code, expected); assert.equal(failure.ok, false); }
  await assert.rejects(native.get('corpus-refused'), hasCode('item_not_found'));
  await assert.rejects(historyEvents(pmRoot, 'corpus-refused'), { code: 'ENOENT' });
  const missingSdk = await runCommand('packet', { command: 'unit packet', args: [], options: {}, global: {}, pm_root: pmRoot } as CommandHandlerContext) as UnitResult;
  assert.equal(missingSdk.refusal?.code, 'backend_unsupported');
  assert.equal(missingSdk.refusal?.remedy, 'Use a supported pm-cli release or a conforming authorized host');
});

test('bounded stdin rejects malformed UTF-8, injection and oversized JSON before writes', async () => {
  /** Deterministic byte stream, including malformed UTF-8. */
  async function* stream(bytes: Uint8Array) { yield bytes; }
  assert.deepEqual(await inputJson('-', stream(Buffer.from('{"safe":"é"}'))), { safe: 'é' });
  for (const value of ['{', '[]', 'null', '"text"', 'x'.repeat(32769)]) await assert.rejects(inputJson(value), hasCode('invalid_input'));
  await assert.rejects(inputJson('-', stream(Buffer.from([0xff]))), hasCode('invalid_input'));
  await assert.rejects(inputJson('-', stream(Buffer.concat([Buffer.from('{"safe":"'), Buffer.from([0xff]), Buffer.from('"}')]))), hasCode('invalid_input'));
  await assert.rejects(inputJson('-', stream(Buffer.alloc(32769))), hasCode('invalid_input'));
});

test('packet cursors bind query projection and revision, with complete omission receipts', async t => {
  const { host, id } = await fixture(t); await recordQuantity(host, await request(host, id, 'a')); await recordQuantity(host, await request(host, id, 'b'));
  const first = await quantityPacket(host, { id, limit: 1 }); assert.equal(first.returned, 1); assert.equal(first.omitted, 1); assert.equal(first.total, 2); assert.ok(first.continuation);
  const last = await quantityPacket(host, { id, limit: 1, cursor: first.continuation }); assert.equal(last.continuation, null); assert.equal(last.rows[0].quantity.quantity_id, 'b'); assert.equal(last.omitted, 0); assert.equal(envelope(last).omitted, 0);
  for (const cursor of ['bad', Buffer.from('null').toString('base64url'), Buffer.from('{}').toString('base64url'), Buffer.from(JSON.stringify({ offset: -1, query: 'x', revision: first.revision })).toString('base64url')]) await assert.rejects(quantityPacket(host, { id, limit: 1, cursor }), hasCode('stale_cursor'));
  await assert.rejects(quantityPacket(host, { id, limit: 2, cursor: first.continuation }), hasCode('stale_cursor'));
  const changedOffset = JSON.parse(Buffer.from(first.continuation, 'base64url').toString('utf8')); changedOffset.offset = 100;
  await assert.rejects(quantityPacket(host, { id, limit: 1, cursor: Buffer.from(JSON.stringify(changedOffset)).toString('base64url') }), hasCode('stale_cursor'));
  await recordQuantity(host, await request(host, id, 'c')); await assert.rejects(quantityPacket(host, { id, limit: 1, cursor: first.continuation }), hasCode('stale_cursor'));
  assert.equal((await quantityPacket(host, { id, quantity: 'a' })).rows.length, 1);
});

test('stored records reject future versions corruption out-of-band edits and broken pins', async t => {
  const { host, id } = await fixture(t);
  for (const key of ['a', 'b']) await recordQuantity(host, await request(host, id, key));
  await deriveQuantity(host, { id, op: 'ratio', revision: (await readQuantitySet(host, id)).revision, quantity_id: 'ratio', expression: { op: 'divide', left: 'a', right: 'b' } });
  const state = (await readQuantitySet(host, id)).state;
  for (const [raw, code] of [[null, 'invalid_record'], [{}, 'invalid_record'], [{ version: 3 }, 'unsupported_version'], [{ version: 1, unknown: true }, 'invalid_record']] as const) assert.throws(() => readState(raw), hasCode(code));
  const changes = [
    (copy: typeof state) => { copy.quantity_set_key = 'changed-domain'; },
    (copy: typeof state) => copy.observations.push(copy.observations[0]),
    (copy: typeof state) => copy.operations.push(copy.operations[0]),
    (copy: typeof state) => { copy.observations[0].value!.numerator = '0120'; },
    (copy: typeof state) => { copy.observations[0].notes = 'out of band'; },
    (copy: typeof state) => { copy.observations[0].supersedes = 'a'; copy.observations[0].correction_reason = 'invalid self'; },
    (copy: typeof state) => { copy.derivations[0].declaration_digest = digest('changed'); },
    (copy: typeof state) => { copy.derivations[0].operands[0].digest = digest('changed'); },
    (copy: typeof state) => { copy.derivations[0].operands[0].quantity_id = 'b'; },
    (copy: typeof state) => { copy.operations[0].result_digest = digest('changed'); },
    (copy: typeof state) => { copy.operations[0].result.sequence = 2; },
    (copy: typeof state) => { copy.operations.pop(); },
    (copy: typeof state) => { copy.observations[0].provenance[0].item_hash = 'not-a-hash'; },
    (copy: typeof state) => { copy.observations[0].notes = '\u001b'; },
  ];
  for (const change of changes) { const copy = structuredClone(state); change(copy); assert.throws(() => readState(copy), hasCode('invalid_record')); }
  await recordQuantity(host, await request(host, id, 'correction', { supersedes: 'a', correction_reason: 'Reviewed correction' }));
  await assert.rejects(recordQuantity(host, await request(host, id, 'bad-correction', { supersedes: 'absent', correction_reason: 'not witnessed' })), hasCode('invalid_input'));
  await assert.rejects(readQuantitySet(host, 'corpus-missing'), hasCode('not_found'));
});

test('real native schema collisions and unsupported capabilities fail without adopting peer definitions', async t => {
  const { host, pmRoot, native, birth } = await fixture(t);
  await assert.rejects(readQuantitySet({ ...host, capabilities: { ...host.capabilities, native_item_cas: false } }, birth.id), hasCode('backend_unsupported'));
  await assert.rejects(createQuantitySet({ ...host, capabilities: { ...host.capabilities, create_if_absent: false } }, birth), hasCode('backend_unsupported'));
  await native.create({ id: 'corpus-peer', title: 'Peer task', type: 'Task' }); await assert.rejects(readQuantitySet(host, 'corpus-peer'), hasCode('invalid_record'));
  await assert.rejects(createQuantitySet(host, { ...birth, id: 'corpus-peer' }), hasCode('invalid_record'));
  assert.deepEqual(await host.settings!(), { output_budget: 1600 });
  const port = persistedSchemaPort(new PmClient({ pmRoot, noExtensions: true }));
  await port.update(birth.id, { description: 'Peer field preserved' });
  await assert.rejects(port.update(birth.id, { field: ['other=x'] }), hasCode('invalid_input'));
  await assert.rejects(port.update(birth.id, { field: [] }), hasCode('invalid_input'));
  const noOptional = { ...host, normalizeId: undefined, prepareCreate: undefined, fitOutputEnvelope: undefined };
  await createQuantitySet(noOptional, { ...birth, id: 'corpus-plain', op: 'plain', related: ['corpus-peer'] });
  await assert.rejects(createQuantitySet(host, { ...birth, id: 'corpus-new', related: ['corpus-missing'] }), error => error instanceof UnitRefusal);
});

test('whole envelopes preserve witnesses and return verified retry budgets', async t => {
  const { host, id } = await fixture(t); await recordQuantity(host, await request(host, id, 'a'));
  const value = envelope(await quantityPacket(host, { id })); const fitted = fitEnvelope(host, value); assert.ok(fitted.output_fit.estimated_tokens <= 1600);
  assert.throws(() => fitEnvelope(host, value, 0), hasCode('invalid_input'));
  let minimum = 0; try { fitEnvelope({}, value, 1); } catch (error) { assert.ok(error instanceof UnitRefusal); minimum = error.details.minimum_usable_budget as number; }
  assert.ok(minimum > 1); assert.ok(fitEnvelope({}, value, minimum).output_fit.estimated_tokens <= minimum);
  const oversized = { ...value, warnings: ['x'.repeat(40000)] }; assert.throws(() => fitEnvelope(host, oversized, 8192), hasCode('output_budget'));
  assert.equal(refusalEnvelope(new UnitRefusal('not_found', 'Missing')).exit_code, 3);
  assert.deepEqual(JSON.parse(wire(fitted, 'json')), decodeToon(wire(fitted, 'toon')));
  const calls: number[] = []; const observing: typeof fitOutputEnvelope = (rows, options) => { calls.push(options.tokenBudget!); return fitOutputEnvelope(rows, options); };
  fitEnvelope({ fitOutputEnvelope: observing }, value); assert.ok(calls.length > 0);
});

test('an explicit budget is not refused by an invalid stored budget setting', async t => {
  const { pmRoot, id, host, native } = await fixture(t); const ext = await createExtensionTestHarness(extension, { capabilities: ['commands', 'schema', 'renderers'] }); t.after(() => ext.deactivate());
  for (let at = 0; at < 4; at++) await recordQuantity(host, await request(host, id, `budget-${at}`, { notes: 'Public context. '.repeat(30) }));
  for (const stored of [0, -1, 1.5, 8193]) {
    await writeSettingsSection(pmRoot, 'unit', { output_budget: stored }, { author: 'fixture' });
    for (const transport of [{ options: { budget: '1600' }, global: {} }, { options: {}, global: { outputBudget: '1600' } }, { options: {}, global: { outputBudget: 'unbounded' } }]) {
      const ran = await ext.runCommand({ command: 'unit packet', args: [id], options: { limit: '1', ...transport.options }, global: transport.global, pmRoot }); if (ran.cause) throw ran.cause;
      assert.equal((ran.result as UnitResult).ok, true, `Explicit budget must override stored ${stored}`);
    }
    for (const transport of ['options', 'global']) {
      for (const budget of ['1', 'unbounded']) {
        const invocation = ext.runCommand({ command: 'unit packet', args: [id], options: { limit: budget === '1' ? '1' : '4', ...(transport === 'options' ? { budget } : {}) }, global: transport === 'global' ? { outputBudget: budget } : {}, pmRoot });
        if (transport === 'global' && budget === '1') {
          await assert.rejects(invocation, (error: unknown) => {
            assert.ok(hasCode('output_budget_exceeded')(error));
            assert.ok(error instanceof Error && 'exitCode' in error && 'context' in error);
            assert.equal(error.exitCode, 2);
            assert.ok(error.context && typeof error.context === 'object' && 'required' in error.context);
            assert.match(String(error.context.required), /outputBudget/);
            return true;
          });
          continue;
        }
        const ran = await invocation;
        if (ran.cause) throw ran.cause;
        const result = ran.result as UnitResult;
        if (budget === '1') assert.equal(result.refusal?.code, 'output_budget', 'proof:explicit_tiny_budget');
        else { assert.equal(result.ok, true, 'proof:explicit_unbounded'); assert.ok((result as UnitResult & { output_fit: { estimated_tokens: number } }).output_fit.estimated_tokens > 1600, 'proof:exceeds_default'); }
      }
    }
    const fallback = await ext.runCommand({ command: 'unit packet', args: [id], options: { limit: '1' }, pmRoot }); if (fallback.cause) throw fallback.cause;
    assert.equal((fallback.result as UnitResult).ok, false, `Invalid stored ${stored} must still refuse without an explicit budget`);
  }
  for (const explicit of ['0', '-1', '1.5']) {
    const ran = await ext.runCommand({ command: 'unit packet', args: [id], options: { limit: '1', budget: explicit }, pmRoot }); if (ran.cause) throw ran.cause;
    assert.equal((ran.result as UnitResult).ok, false, 'Invalid explicit budgets still refuse');
  }
  const options = { limit: '1', budget: [] };
  await assert.rejects(ext.runCommand({ command: 'unit packet', args: [id], options, pmRoot }), { code: 'extension_flag_value_invalid', exitCode: 2 });
  const sdk = createExtensionCommandSdk(pmRoot, native);
  const direct = await runCommand('packet', { command: 'unit packet', args: [id], options, global: {}, pm_root: pmRoot, sdk }) as UnitResult;
  assert.equal(direct.refusal?.code, 'invalid_input');
});

test('a packet page shrinks to the token budget and its cursor walks every row once', async t => {
  const { host, pmRoot, id } = await fixture(t); let { revision } = await readQuantitySet(host, id);
  for (let index = 0; index < 6; index++) revision = (await recordQuantity(host, { id, op: `row-${index}`, revision, quantity: observation(`row-${index}`) })).revision;
  const ext = await createExtensionTestHarness(extension, { capabilities: ['commands', 'schema', 'renderers'] }); t.after(() => ext.deactivate());
  /** Run one packet page and return its result, or the refusal. */
  const page = async (options: Record<string, unknown>, global: Record<string, unknown> = {}) => { const ran = await ext.runCommand({ command: 'unit packet', args: [id], options, global, pmRoot }); if (ran.cause) throw ran.cause; return ran.result as UnitResult; };
  const all = await quantityPacket(host, { id, limit: 100 }); assert.ok(all.total > 3);
  /** Measure the complete envelope of a page with `limit` rows. */
  const tokens = async (limit: number) => fitEnvelope(host, envelope(await quantityPacket(host, { id, limit })), 8192).output_fit.estimated_tokens;
  const budget = String(Math.ceil((await tokens(1) + await tokens(100)) / 2));
  for (const transport of [{ options: { budget }, global: {} }, { options: {}, global: { outputBudget: budget } }]) {
    const seen: unknown[] = []; let cursor: string | null = null; let pages = 0;
    do {
      const result = await page({ limit: '100', ...transport.options, ...(cursor ? { cursor } : {}) }, transport.global); assert.ok(result.ok && result.data && 'rows' in result.data, JSON.stringify(result.refusal));
      const { rows, returned, omitted, total, continuation } = result.data; seen.push(...rows); assert.equal(rows.length, returned); assert.equal(seen.length + omitted, total); assert.equal(result.returned, returned);
      cursor = continuation; pages++; assert.ok(returned > 0 && pages <= total);
    } while (cursor);
    assert.ok(pages > 1, 'the budget is too small for all rows'); assert.deepEqual(seen, all.rows);
  }
  const refused = await page({ limit: '100', budget: '50' }); assert.equal(refused.refusal?.code, 'output_budget');
  const minimum = refused.refusal?.details.minimum_usable_budget; assert.ok(typeof minimum === 'number'); const single = await page({ limit: '100', budget: String(minimum) }); assert.equal(single.returned, 1, 'the refusal names what one row needs');
  for (let size = 1; size <= all.total; size++) assert.equal((await quantityPacket(host, { id, limit: 100 }, row => row.returned <= size)).returned, size);
  assert.throws(() => fitsBudget({ fitOutputEnvelope: () => { throw new Error('broken fitter'); } }, envelope(all), 8192), /broken fitter/);
});
