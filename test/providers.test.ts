import assert from 'node:assert/strict';
import test from 'node:test';
import { PmClient } from '@unbrained/pm-cli/sdk/core';
import {
  createDirectoryHost, createQuantitySet, readQuantitySet, recordQuantity, UnitRefusal,
} from '../dist/index.js';
import type { Host } from '../dist/index.js';
import { persistedSchemaPort } from '../dist/src/host.js';
import { fixture, hasCode, historyEvents, observation } from './helpers.ts';

/** The caller injects an owner-scoped port backed by its own independent native SDK session. */
function scopedHost(pmRoot: string, author: string, owner: string, afterLookup = async () => {}): Host {
  const native = new PmClient({ pmRoot, cwd: pmRoot, author, noExtensions: true });
  const nativeGet = native.get.bind(native);
  const nativeRevision = native.readItemRevision.bind(native);
  native.get = async (id, options) => {
    const snapshot = await nativeGet(id, options);
    await afterLookup();
    return snapshot;
  };
  native.readItemRevision = async id => {
    const revision = await nativeRevision(id);
    await afterLookup();
    return revision;
  };
  const port = persistedSchemaPort(native);
  /** Enforce the caller's owner policy before entering the native port. */
  function authorize(id: string | undefined) {
    if (id !== owner) throw new UnitRefusal('permission_denied', 'Owner outside the authorized scope');
  }
  return {
    capabilities: { provider: 'scoped-sdk', native_item_cas: true, create_if_absent: true, authorized: true, owner_snapshot: true },
    client: {
      get(id, options) { authorize(id); return port.get(id, options); },
      create(options) { authorize(options?.id); return port.create(options); },
      update(id, options) { authorize(id); return port.update(id, options); },
      readItemRevision(id) { authorize(id); return port.readItemRevision(id); },
      withExpectedItemRevisions(guards, update) {
        for (const guard of guards) authorize(guard.id);
        return port.withExpectedItemRevisions(guards, update);
      },
      listAllComplete() { throw new UnitRefusal('permission_denied', 'Only selected owner reads are authorized'); },
    },
  };
}

/** Hold both independent requests at the same native write boundary. */
function rendezvousAt(target: string): NonNullable<Host['boundary']> {
  let arrivals = 0;
  let release!: () => void;
  const both = new Promise<void>(resolve => { release = resolve; });
  return async step => {
    if (step !== target) return;
    if (++arrivals === 2) release();
    await both;
  };
}

for (const provider of ['directory', 'injected'] as const) test(`${provider} provider conformance admits exactly one concurrent creator`, async t => {
  const { pmRoot, birth } = await fixture(t);
  const make = provider === 'directory' ? createDirectoryHost : scopedHost;
  const id = 'corpus-exclusive-create';
  const hosts = [make(pmRoot, 'first', id), make(pmRoot, 'second', id)];
  const requests = hosts.map((_, index) => ({
    ...birth, id, op: 'create-' + index, title: 'Concurrent owner ' + index, quantity_set_key: 'measurements-' + index,
  }));
  const barrier = rendezvousAt('before_create');
  for (const host of hosts) host.boundary = barrier;
  const results = await Promise.allSettled(hosts.map((host, index) => createQuantitySet(host, requests[index])));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1, 'Exactly one native creator must commit');
  const winner = results.findIndex(result => result.status === 'fulfilled');
  const created = results[winner];
  const rejected = results[1 - winner];
  assert.equal(created.status, 'fulfilled');
  assert.equal(rejected.status, 'rejected');
  assert.ok(hasCode('operation_conflict')(rejected.reason));
  assert.equal(created.value.replayed, false);
  assert.equal(created.value.operation_id, requests[winner].op);
  const owner = await readQuantitySet(hosts[1 - winner], id);
  assert.equal(owner.revision, created.value.revision);
  assert.equal(owner.state.quantity_set_key, requests[winner].quantity_set_key);
  assert.equal((await hosts[winner].client.get(id)).item.title, requests[winner].title);
  assert.deepEqual(owner.state.operations.map(row => row.result_digest), [created.value.result_digest]);
  assert.equal(await historyEvents(pmRoot, id), 1);
});

for (const provider of ['directory', 'injected'] as const) test(`${provider} provider conformance preserves guarded writes under concurrent writers`, async t => {
  // Provision schema using a separate native owner before handing out scoped clients.
  const { pmRoot, birth } = await fixture(t);
  const id = 'corpus-conformance';
  const make = provider === 'directory' ? createDirectoryHost : scopedHost;
  const first = make(pmRoot, 'first', id);
  const second = make(pmRoot, 'second', id);
  const input = { ...birth, id };
  const created = await createQuantitySet(first, input);
  assert.equal((await createQuantitySet(second, input)).replayed, true);
  await assert.rejects(createQuantitySet(second, { ...input, op: 'collision' }), hasCode('operation_conflict'));

  // Both clients must have read the same revision before either native guard runs.
  first.boundary = second.boundary = rendezvousAt('before_update');
  const receipts = await Promise.all([first, second].map((host, i) => recordQuantity(host, {
    id, op: 'write-' + i, revision: created.revision, quantity: observation('q' + i),
  })));
  assert.deepEqual(receipts.map(receipt => receipt.attempts).sort(), [1, 2]);
  assert.equal(await historyEvents(pmRoot, id), 3);
  const owner = await readQuantitySet(second, id);
  assert.equal(owner.revision, (await first.client.readItemRevision(id)).item_hash);
  assert.deepEqual(owner.state.observations.map(q => q.quantity_id).sort(), ['q0', 'q1']);
  assert.deepEqual(owner.state.operations.slice(1).map(row => row.result_digest).sort(), receipts.map(row => row.result_digest).sort());
  await assert.rejects(recordQuantity(first, { id, op: 'stale', revision: created.revision, quantity: observation('stale') }), hasCode('revision_conflict'));
  if (provider === 'injected') {
    await assert.rejects(readQuantitySet(first, birth.id), hasCode('permission_denied'));
    await assert.rejects(createQuantitySet(first, { ...birth, id: 'corpus-foreign' }), hasCode('permission_denied'));
  }
  assert.equal((await readQuantitySet(first, id)).revision, owner.revision);
});

test('injected owner snapshot stays coherent across a write between native lookups', async t => {
  const { host: writer, pmRoot, id } = await fixture(t);
  const before = await readQuantitySet(writer, id);
  let pendingWrite = true;
  let writtenRevision: string | undefined;
  const reader = scopedHost(pmRoot, 'reader', id, async () => {
    if (!pendingWrite) return;
    pendingWrite = false;
    const receipt = await recordQuantity(writer, { id, op: 'interleaved', revision: before.revision, quantity: observation('interleaved') });
    writtenRevision = receipt.revision;
  });

  const overlapped = await readQuantitySet(reader, id);
  assert.ok(writtenRevision && writtenRevision !== before.revision);
  assert.deepEqual(overlapped, before, 'Read must pair the captured contents with that same revision');
  const latest = await readQuantitySet(reader, id);
  assert.equal(latest.revision, writtenRevision);
  assert.deepEqual(latest.state.observations.map(q => q.quantity_id), ['interleaved']);
});

test('legacy injected Host capabilities support native reads and guarded writes', async t => {
  const { host: directory, pmRoot, id, birth } = await fixture(t);
  const initial = await readQuantitySet(directory, id);
  const scoped = scopedHost(pmRoot, 'legacy-reader', id);
  const legacy: Host = {
    client: scoped.client,
    capabilities: { provider: 'existing-adapter', native_item_cas: true, create_if_absent: true },
  };
  assert.deepEqual(await readQuantitySet(legacy, id), initial);
  assert.equal((await createQuantitySet(legacy, birth)).replayed, true);
  const receipt = await recordQuantity(legacy, { id, op: 'legacy', revision: initial.revision, quantity: observation('legacy') });
  const current = await readQuantitySet(directory, id);
  assert.equal(current.revision, receipt.revision);
  assert.equal(current.state.observations[0].quantity_id, 'legacy');
  await assert.rejects(readQuantitySet(legacy, 'corpus-foreign'), hasCode('permission_denied'));
  assert.equal(await historyEvents(pmRoot, id), 2);
});

test('missing provider atomicity authorization or snapshot refuses before storage access', async t => {
  const { host, id, birth } = await fixture(t, false);
  for (const key of ['native_item_cas', 'create_if_absent', 'authorized', 'owner_snapshot'] as const) {
    for (const value of [false, undefined, 'true']) {
      const unsupported: Host = {
        ...host, capabilities: { ...host.capabilities, [key]: value },
        get client(): Host['client'] { return assert.fail('Entered storage'); },
        async prepareCreate() { assert.fail('Provisioned schema'); },
      };
      await assert.rejects(readQuantitySet(unsupported, id), hasCode('backend_unsupported'));
      await assert.rejects(createQuantitySet(unsupported, birth), hasCode('backend_unsupported'));
    }
  }
  await assert.rejects(readQuantitySet({ ...host, capabilities: undefined } as unknown as Host, id), hasCode('backend_unsupported'));
});
