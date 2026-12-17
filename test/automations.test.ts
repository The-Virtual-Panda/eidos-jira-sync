// What Jira Sync offers Automations ([Automations] / More Actions REQ15, More Triggers REQ11): Sync with Jira sends each
// task edited here and then pulls each board, failing and naming what it could not send; A Jira sync brings changes in
// fires after a pull that brought something, never after one that brought nothing.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Host } from 'eidosmd/plugin';
import { automationSteps, pulledIn, type SyncsWithJira } from '../src/automations.ts';
import type { Connection } from '../src/connections.ts';
import type { Done } from '../src/pull.ts';

const BOARD = { name: 'ops', title: 'Ops board', direction: 'pull' } as unknown as Connection;
const done = (added: number, changed: number): Done => ({ connection: 'ops', added, changed, kept_local: 0, comments: { added: 0, changed: 0, removed: 0 }, people: 0, gone: 0, attachments: 0, left_out: [] }) as unknown as Done;

function fakeApi(edited: Array<{ task: string; key: string }>, blocked: string[] = []): SyncsWithJira & { sent: string[]; pulled: string[] } {
  const sent: string[] = [];
  const pulled: string[] = [];
  return {
    sent,
    pulled,
    connections: () => [BOARD],
    syncStatus: () => [{ connection: 'ops', title: 'Ops board', paused: null, edited }],
    syncPlan: async (task) => ({ blockers: blocked.includes(task) ? ['a field Jira requires'] : [] }),
    sync: async (task) => {
      sent.push(task);
      return {};
    },
    pull: async (name) => {
      pulled.push(name ?? '');
      return [done(1, 2)];
    },
  };
}

type Step = { id: string; leaves: boolean; run: (context: { with: Record<string, string> }) => Promise<{ text: string }> };

test('Sync with Jira sends each edited task, then pulls the board, and leaves this machine', async () => {
  const api = fakeApi([{ task: 'T-1', key: 'OPS-1' }]);
  const step = automationSteps(api).actions[0] as Step;
  assert.equal(step.id, 'jira.sync');
  assert.equal(step.leaves, true);
  const result = await step.run({ with: { board: 'Ops board' } });
  assert.deepEqual(api.sent, ['T-1']);
  assert.deepEqual(api.pulled, ['ops']);
  assert.match(result.text, /Sent T-1 to OPS-1/);
  assert.match(result.text, /Ops board: 1 added, 2 changed/);
});

test('Sync with Jira fails naming a task it could not send, and a board that is not connected', async () => {
  const api = fakeApi([{ task: 'T-2', key: 'OPS-2' }], ['T-2']);
  const step = automationSteps(api).actions[0] as Step;
  await assert.rejects(step.run({ with: {} }), /T-2 \(OPS-2\) needs you first/);
  assert.deepEqual(api.pulled, ['ops'], 'the board is still pulled');
  await assert.rejects(step.run({ with: { board: 'Nowhere' } }), /no Jira board Nowhere/);
});

test('a pull that brought changes fires A Jira sync brings changes in with its board; one that brought none fires nothing', () => {
  const fired: Array<{ trigger: string; fields: Record<string, string> }> = [];
  const host = { plugin: () => ({ fire: (event: { trigger: string; fields: Record<string, string> }) => fired.push(event) }) } as unknown as Host;
  pulledIn(host, BOARD, done(0, 0));
  assert.equal(fired.length, 0);
  pulledIn(host, BOARD, done(2, 0));
  assert.deepEqual(fired, [{ trigger: 'jira-pulled', fields: { board: 'Ops board' }, subject: { kind: 'sync', title: '2 tasks from Ops board' } }]);
  const trigger = automationSteps(fakeApi([])).triggers[0] as { id: string; fields: Array<{ name: string; options: string[] }> };
  assert.equal(trigger.id, 'jira-pulled');
  assert.deepEqual(trigger.fields[0]?.options, ['Ops board']);
});
