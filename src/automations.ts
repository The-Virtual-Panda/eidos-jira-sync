// What Jira Sync offers the Automations plugin ([Automations] / More Triggers REQ11, More Actions REQ15): the step "Sync
// with Jira", which sends each task edited here to its issue and then pulls every board's changes in, and the trigger "A
// Jira sync brings changes in", fired after any pull that added, changed, or removed a task.
import type { Host } from 'eidosmd/plugin';
import type { Connection } from './connections.ts';
import type { Done } from './pull.ts';

// The part of the plugin's API the step drives.
export interface SyncsWithJira {
  connections(): Connection[];
  syncStatus(name?: string): Array<{ connection: string; title: string; paused: unknown; edited: Array<{ task: string; key: string }> }>;
  syncPlan(task: string, options?: object): Promise<{ blockers: unknown[] }>;
  sync(task: string, options?: object): Promise<unknown>;
  pull(name?: string): Promise<Done[]>;
}

const boardTitle = (connection: Connection): string => connection.title ?? connection.name;

// A pull that brought something in, told to the Automations plugin when it is on.
export function pulledIn(host: Host, connection: Connection, done: Done): void {
  const brought = done.added + done.changed + done.gone;
  if (brought === 0) return;
  const automations = host.plugin<{ fire?: (fired: { trigger: string; fields: Record<string, string>; subject: { kind: string; title: string } }) => unknown }>('automations');
  if (typeof automations?.fire !== 'function') return;
  automations.fire({
    trigger: 'jira-pulled',
    fields: { board: boardTitle(connection) },
    subject: { kind: 'sync', title: `${brought} ${brought === 1 ? 'task' : 'tasks'} from ${boardTitle(connection)}` },
  });
}

async function syncWithJira(api: SyncsWithJira, board: string): Promise<{ text: string }> {
  const pulling = api.connections().filter((connection) => connection.direction === 'pull');
  const chosen = board === '' ? pulling : pulling.filter((connection) => boardTitle(connection) === board || connection.name === board);
  if (chosen.length === 0) throw new Error(board === '' ? 'no Jira board is connected' : `no Jira board ${board} is connected`);
  const sent: string[] = [];
  const stopped: string[] = [];
  for (const connection of chosen) {
    const status = api.syncStatus(connection.name).find((held) => held.connection === connection.name);
    if (!status || status.paused) {
      stopped.push(`${boardTitle(connection)} is paused`);
      continue;
    }
    for (const edited of status.edited) {
      try {
        const plan = await api.syncPlan(edited.task, {});
        if (plan.blockers.length > 0) {
          stopped.push(`${edited.task} (${edited.key}) needs you first`);
          continue;
        }
        await api.sync(edited.task, {});
        sent.push(`${edited.task} to ${edited.key}`);
      } catch (cause) {
        stopped.push(`${edited.task} (${edited.key}): ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }
  }
  const brought: string[] = [];
  for (const connection of chosen) {
    if (stopped.includes(`${boardTitle(connection)} is paused`)) continue;
    for (const done of await api.pull(connection.name)) brought.push(`${boardTitle(connection)}: ${done.added} added, ${done.changed} changed, ${done.gone} gone`);
  }
  const lines = [...(sent.length > 0 ? [`Sent ${sent.join(', ')}`] : ['Nothing to send']), ...brought];
  if (stopped.length > 0) throw new Error(`${lines.join('; ')}; not synced: ${stopped.join('; ')}`);
  return { text: lines.join('\n') };
}

export function automationSteps(api: SyncsWithJira): { actions: object[]; triggers: object[] } {
  const boards = (): string[] => api.connections().filter((connection) => connection.direction === 'pull').map(boardTitle);
  return {
    actions: [
      {
        id: 'jira.sync',
        title: 'Sync with Jira',
        plugin: 'jira-sync',
        description: 'Sends changed tasks to the Jira board and brings its changes in',
        where: 'anywhere',
        leaves: true,
        get fields() {
          return [{ name: 'board', title: 'Board', options: boards() }];
        },
        run: ({ with: given }: { with: Record<string, string> }) => syncWithJira(api, (given['board'] ?? '').trim()),
      },
    ],
    triggers: [
      {
        id: 'jira-pulled',
        title: 'A Jira sync brings changes in',
        plugin: 'jira-sync',
        description: 'Jira Sync pulls changed issues into the Backlog',
        where: 'anywhere',
        get fields() {
          return [{ name: 'board', title: 'Board', options: boards() }];
        },
      },
    ],
  };
}
