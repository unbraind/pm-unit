import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdir, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { quantityPacket, readQuantitySet, recordQuantity } from '../dist/index.js';
import type { UnitResult } from '../dist/index.js';
import { fixture, historyEvents, request } from './helpers.ts';
import { npmEnvironment } from '../scripts/environment.ts';

for (const status of ['closed', 'archived']) {
  test(`fresh writes refuse ${status} quantity sets while reads and replay still work`, async t => {
    const { host, id, native, pmRoot } = await fixture(t);
    const original = await request(host, id, 'elapsed');
    await recordQuantity(host, original);
    if (status === 'closed') await native.close(id, 'Fixture complete');
    else {
      await native.schemaAddStatus(status, { role: ['terminal'] });
      await native.update(id, { status, closeReason: 'Fixture archived' });
    }
    const next = await request(host, id, 'later');
    const count = await historyEvents(pmRoot, id);
    await assert.rejects(recordQuantity(host, next), { code: 'owner_terminal', remedy: 'Reopen the set or record in a new QuantitySet' });
    assert.equal((await quantityPacket(host, { id })).total, 1);
    assert.equal((await recordQuantity(host, original)).replayed, true);
    assert.equal(await historyEvents(pmRoot, id), count);
  });
}

test('record accepts a timestamp with an offset and keeps it in the witness', async t => {
  const { host, id } = await fixture(t);
  const observed_at = '2026-12-30T08:45:00+05:45';
  const input = await request(host, id, 'elapsed', { observed_at });
  assert.equal((await recordQuantity(host, input)).outcome, 'committed');
  assert.equal((await recordQuantity(host, input)).replayed, true);
  assert.equal((await readQuantitySet(host, id)).state.observations[0].observed_at, observed_at);
  await assert.rejects(recordQuantity(host, {
    ...await request(host, id, 'missing-offset', { observed_at: '2026-12-30T08:45:00' }),
  }), { code: 'invalid_input' });
});

test('a missing owner names the command that lists quantity-set ids', async t => {
  const { host } = await fixture(t);
  await assert.rejects(quantityPacket(host, { id: 'missing' }), {
    code: 'not_found',
    remedy: 'Run pm list --all --type QuantitySet and use a listed id',
  });
});

test('MCP returns a page and continuation when a full packet exceeds the default budget', { timeout: 45_000 }, async t => {
  const { host, id, pmRoot, root } = await fixture(t);
  for (const key of ['first', 'second', 'third', 'fourth', 'fifth']) {
    await recordQuantity(host, await request(host, id, key, { notes: 'Recorded measurement. '.repeat(20) }));
  }
  const extension = join(pmRoot, 'extensions', 'pm-unit');
  await mkdir(extension, { recursive: true });
  for (const path of ['dist', 'manifest.json', 'package.json']) await cp(path, join(extension, path), { recursive: true });
  await symlink(resolve('node_modules'), join(root, 'node_modules'), 'junction');
  const server = spawn(process.execPath, [resolve('node_modules/@unbrained/pm-cli/dist/mcp/server.js')], {
    cwd: root, timeout: 20_000, stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...npmEnvironment(process.env), HOME: root, XDG_CONFIG_HOME: join(root, 'config'), PM_PATH: pmRoot, PM_MCP_PROFILE: 'full', PM_TELEMETRY_DISABLED: '1', PM_SENTRY_DISABLED: '1' },
  });
  const lines = createInterface({ input: server.stdout });
  t.after(() => { lines.close(); server.kill(); });
  const replies = lines[Symbol.asyncIterator]();
  server.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } },
  }) + '\n');
  assert.equal(JSON.parse((await replies.next()).value ?? '').id, 1);
  server.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  server.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'pm_run', arguments: { path: pmRoot, action: 'unit-packet', args: [id] } },
  }) + '\n');
  const response = JSON.parse((await replies.next()).value ?? '');
  const packet = response.result.structuredContent.result as UnitResult;
  assert.equal(packet.ok, true, packet.refusal?.code);
  assert.ok(packet.returned > 0 && packet.returned < 5);
  assert.ok(packet.continuation);
});
