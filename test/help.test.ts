/** The help of a command says what each option means, and pm knows which ones it needs. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createExtensionTestHarness } from '@unbrained/pm-cli/sdk/testing';
import extension from '../dist/index.js';

test('help explains every option and names the ones that a command needs', async t => {
  const ext = await createExtensionTestHarness(extension, { capabilities: ['commands', 'schema', 'renderers'] }); t.after(() => ext.deactivate());
  const needed: Record<string, string[]> = {};
  for (const { command, arguments: args = [] } of ext.activation.registrations.commands) {
    const { flags } = ext.assertFlags({ targetCommand: command });
    needed[command.replace('unit ', '')] = flags.filter(flag => flag.required).map(flag => flag.long!.slice(2));
    for (const { name, description = '' } of [...args, ...flags.map(flag => ({ name: flag.long!, description: flag.description }))]) {
      assert.match(description, /^\S+[ ,].{8,}/, `${command}: ${name} needs an explanation`);
      assert.doesNotMatch(description, /pm unit .*--|undefined/, `${command}: an example does not explain ${name}`);
    }
  }
  assert.deepEqual(needed, {
    create: ['id', 'input', 'op'], record: ['input', 'op', 'revision'], declare: ['input', 'op', 'revision'], derive: ['input', 'op', 'revision'],
    convert: ['quantity', 'to'], compare: ['left', 'right'], explain: ['quantity'], packet: [],
  });
});
