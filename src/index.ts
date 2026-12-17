// The Jira plugin's CLI entry (Jira, Jira Pull): `eidos jira-sync` and its
// commands, the `jira-sync/<code>` findings `eidos check` reports, the timer that
// fetches on its own where the app's server runs it, and the API the app's
// half answers through. Built as a CommonJS bundle whose one import from the
// CLI is `eidosmd/plugin`.
import { boardKey, boardOf, boardsSupported, settingsFor } from './boards.ts';
import type { CliEntry, FoundProblem, Host } from 'eidosmd/plugin';
import { jiraClient, JiraError, type Credentials } from './client.ts';
import {
  connection as connectionNamed,
  ConnectionError,
  connections,
  credentials,
  heldSignIns,
  MAPPING_PARTS,
  opposed,
  readConnection,
  removeSignIn,
  saveSignIn,
  SCOPE_WORDS,
  signIn,
  signedInSites,
  type Scope,
  siteKey,
  useSignIn,
  writeConnections,
  type Connection,
  type Mapping,
  type MappingPart,
  type Pair,
} from './connections.ts';
import { cachedDescription, keepDescription, readDescription, type Description } from './describe.ts';
import {
  checkMapping,
  compactFields,
  defaultFields,
  draftMapping,
  editorModel,
  fieldsOf,
  type DraftEntry,
  type EditorModel,
  type MappingChoice,
  type MappingProblem,
  PARENT_RULES,
} from './mapping.ts';
import { ask, confirm, readLines } from './prompt.ts';
import { create as createIssue, parentsFirst, prepareCreate, type CreateOptions, type CreatePlan, type Created } from './create.ts';
import { heldOf, readState, run, skipOf, writeState, type Done, type Plan } from './pull.ts';
import { readNeeds, setNeed, startAutoSync, type Need } from './autosync.ts';
import { apply as applySync, editedHere, journalOf, prepare as prepareSync, sendComment, SyncRefused, taskFor, changesOf, taskStates, type ChangeRow, type SyncDone, type SyncOptions, type SyncPlan, type TaskSyncState } from './sync.ts';
import { keyedProperties, keyPropertyRefusal } from './keyed.ts';
import { tokensFile } from './tokens.ts';
import { lift, onSite, pause, pauseOf, pauses, refusalOf, type Pause } from './pause.ts';
import { matchBoardChange, matchChange, type BoardMatch, type MatchList, type MatchMode } from './reshape.ts';
import { carriesSprints, readBoardSprints, SPRINT_SIDE } from './sprints.ts';
import type { AssetsApi, BacklogApi, CommentsApi, TaskView } from './types.ts';
import { automationSteps, pulledIn } from './automations.ts';

// What a draft reads of the board. One for a connection that has pulled before leaves out that the board is scrum, so saving
// its mapping for any other reason never turns its sprints into Backlog sprints: it stays as it works until the person moves it (Jira REQ26, REQ27).
function forDraft(host: Host, connection: Connection, read: Description): Description {
  return readState(host.workspace, connection.name).last_pull ? { ...read, board_type: null } : read;
}

// What moving a connection to Backlog sprints does (Jira REQ27).
// A connection gone or no longer carrying sprints lets its board's go, unless another connection carries them there: the sprints stay, and a person runs them.
async function letSprintsGo(host: Host, was: Connection): Promise<void> {
  const backlog = backlogOf(host);
  const pairs = (held: Connection): Pair[] => fieldsOf(held, settingsFor(backlog, held));
  if (!carriesSprints(was.mapping.fields ?? []) || !backlog.releaseSprints) return;
  const still = connections(host).some((held) => held.backlog_board === was.backlog_board && carriesSprints(pairs(held)));
  if (!still) await backlog.releaseSprints('jira-sync', was.backlog_board ? { board: was.backlog_board } : {});
}

export interface SprintMovePlan {
  connection: string;
  field: string;
  from: string | null;
  property_tasks: string[];
  milestones: Array<{ name: string; tasks: string[]; removed: boolean }>;
  already: boolean;
}

export interface JiraApi {
  connections(): Connection[];
  // a connection that keeps its sprints as something else moved to Backlog sprints (Jira REQ27); a dry run says what it would do
  moveToSprints(name: string, options?: { dryRun?: boolean }): Promise<SprintMovePlan>;
  fetch(name?: string): Promise<Plan[]>;
  pull(name?: string, options?: { full?: boolean; keepLocal?: boolean; only?: ReadonlySet<string> }): Promise<Done[]>;
  // what the Backlog's head says per pull connection: the last fetch's count, or why it failed
  status(): Array<{ connection: string; last_pull: string | null; last_fetch: { at: string; count: number; error?: string } | null }>;
  // The settings page's half (the app entry's routes answer through these, as the commands do)
  // each site this root's connections use or a sign-in names, with who signs in there and where that is kept
  signIns(): SignInRow[];
  login(site: string, email: string, token: string, global: boolean): Promise<{ site: string; email: string; name: string }>;
  logout(site: string, email?: string): Promise<string[]>;
  // every account kept on this machine, and which one is the default and which one this root picked
  heldSignIns(): Array<{ site: string; email: string; default: boolean; picked: boolean }>;
  use(site: string, email: string, global: boolean): Promise<void>;
  // every board the account can read on a site, every site signed in here when none is named (Jira REQ22)
  boards(site?: string): Promise<BoardRow[]>;
  // the connections what runs on its own is held off, and the person lifting a pause (Jira REQ23)
  pauses(): Pause[];
  // matching the Backlog to a board (Jira REQ24): the change shown first, then written, and the opening an agent is asked with
  matchPlan(name: string, mode: MatchMode): Promise<MatchPlan>;
  match(name: string, mode: MatchMode): Promise<MatchPlan>;
  matchAsk(name: string): { title: string; text: string };
  // the folders the Assets plugin manages, null with it off (Jira Pull REQ14)
  assetFolders(): string[] | null;
  // the Backlog's boards a connection may land on, with how many tasks each holds; null on a host from before boards
  backlogBoards(): Array<{ name: string; title: string; tasks: number }> | null;
  resume(name: string): boolean;
  connect(
    input: { name: string; title?: string; site: string; project: string; board?: string | number; jql?: string; direction?: 'pull' | 'push'; restricted_comments?: boolean } & BoardPick,
  ): Promise<Connection>;
  // The Backlog board a connection pulls onto (Jira REQ25): one the Backlog declares, a board of its own made for it, or none (the
  // backlog's first board, as before boards); `move` carries the tasks it already pulled there. The connection, and the tasks that
  // moved and those that could not (a status or a type the board does not use)
  pickBoard(name: string, pick: BoardPick, options?: { move?: boolean }): Promise<{ connection: Connection; moved: string[]; left: string[] }>;
  disconnect(name: string): Promise<void>;
  describe(name: string, refresh: boolean): Promise<Description>;
  draft(name: string): Promise<{ entries: DraftEntry[]; unmatched: string[] }>;
  accept(name: string, entries: Array<Pick<DraftEntry, 'part' | 'jira' | 'eidos'>>): Promise<Connection>;
  // a field pair naming issue types takes those types from the field's other pairs, and leaves its untyped pair be
  setPair(
    name: string,
    part: MappingPart | 'parent' | 'transition_fields' | 'create.types' | 'create.fields',
    jira: string,
    eidos: string | null,
    types?: string[],
    marks?: { push?: boolean; owner?: 'jira' | 'eidos'; also?: boolean; only?: string },
  ): Promise<{ connection: Connection; problems: MappingProblem[] }>;
  problems(name: string): MappingProblem[];
  // The mapping editor's half (Jira REQ12): what it draws, the whole mapping it saves, and a property made for a field
  model(name: string, refresh: boolean): Promise<EditorModel & { title: string }>;
  saveMapping(name: string, chosen: MappingChoice): Promise<{ connection: Connection; problems: MappingProblem[] }>;
  addProperty(declaration: { name: string; type: string; options?: string[] }): Promise<void>;
  // Jira Sync: what a sync of one task would do, and doing it once nothing stands in its way
  syncPlan(task: string, options?: SyncOptions): Promise<SyncPlan>;
  sync(task: string, options?: SyncOptions): Promise<SyncDone>;
  comment(task: string, text: string): Promise<{ key: string; id: string }>;
  // the tasks edited here since their last pull or sync, the creates cut short, and the syncs cut short, read from the root alone
  syncStatus(name?: string): SyncStatus[];
  // where each linked task stands with Jira, by its id, for the Jira Sync Status column (Workbench Surfaces REQ8): read from the root and the last fetch, never from Jira
  taskStatus(): Record<string, TaskSyncState>;
  // what differs between one board and the project, a row per task or new issue, for its Changes to sync page (Reviewing Jira Changes REQ3)
  changes(name: string): ChangeRow[];
  // Jira Push: what creating an issue from each task would send, and creating them once none is stopped
  createPlan(tasks: string[], connection: string, options?: CreateOptions): Promise<CreatePlan[]>;
  create(tasks: string[], connection: string, options?: CreateOptions): Promise<Created[]>;
  // the tasks an auto sync stopped on, waiting for the person (Jira Sync REQ20)
  needs(): Need[];
  // the task a file of the root holds, as the page shows it: the issue it is linked to, the create it waits on, or neither
  taskAt(file: string): TaskLink | null;
  // marks a task Don't sync, or clears the mark: a marked task is the root's own, never pulled over nor sent
  skip(task: string, on: boolean): void;
  // the Jira key written to a Text property (key_property): declared where the root has none, put on each connection's board
  // that uses a subset of the root's properties, and every linked task given its key; null turns it off, and the tasks keep
  // the keys they hold
  keyProperty(name: string | null): Promise<KeyPropertyDone>;
}

export interface KeyPropertyDone {
  property: string | null;
  // the tasks given their key now
  written: number;
  // why a connection's tasks were left without it
  refused: string[];
}

export interface TaskLink {
  task: string;
  title: string;
  key: string | null;
  url: string | null;
  // the connection it syncs through, or its cut-short create was made on; null when no connection here reaches it
  connection: string | null;
  pending: boolean;
  skipped: boolean;
}

export interface SyncStatus {
  connection: string;
  // the board's name as Jira gives it, else its project's key (Jira REQ22)
  title: string;
  // set while what runs on its own is held off the connection (Jira REQ23)
  paused: Pause | null;
  edited: Array<{ task: string; key: string; sides: string[] }>;
  pending: string[];
  interrupted: Array<{ key: string; at: string }>;
}

// The Backlog matched to a board (Jira REQ24): each list before and after, and every task that moves.
// Where a connection's issues land (Jira REQ25): `backlog_board` names a board the Backlog declares; `own_board` makes one for it,
// named for its Jira board, `existing` naming the board the backlog already is when it has none; `backlog_board: null` is none.
export interface BoardPick {
  backlog_board?: string | null;
  own_board?: boolean;
  existing?: { name: string; title?: string; folder?: string | null };
}

export interface MatchPlan {
  mode: MatchMode;
  // the Backlog board matched, when the connection pulls onto one; else the whole Backlog was
  board?: string;
  statuses: MatchList;
  priorities: MatchList;
  types: MatchList;
  moved: Array<{ task: string; field: 'status' | 'priority' | 'type'; from: string; to: string | null }>;
}

// A board the account signed in to a site can read (Jira REQ22), and the connection here over it, if any.
export interface BoardRow {
  site: string;
  id: number;
  name: string;
  type: string;
  project: string | null;
  projectName: string | null;
  connected: string | null;
}

export interface SignInRow {
  site: string;
  email: string | null;
  kept: string | null;
  scope: Scope | null;
}

const SETTINGS_PATH = '.eidos/plugins/jira-sync/settings.yaml';

function fail(error: unknown): void {
  process.stderr.write(`eidos jira-sync: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}

// A command's action, its failure said on stderr with exit code 1.
const action =
  <A extends unknown[]>(fn: (...args: A) => Promise<void> | void) =>
  async (...args: A): Promise<void> => {
    try {
      await fn(...args);
    } catch (error) {
      fail(error);
    }
  };

const print = (text: string): void => {
  process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
};
const json = (value: unknown): void => print(JSON.stringify(value, null, 2));

function backlogOf(host: Host): BacklogApi {
  const backlog = host.plugin<BacklogApi>('backlog');
  if (!backlog) throw new Error('the Backlog is off for this root; Jira pulls issues into it (eidos plugin enable backlog)');
  return backlog;
}

async function contextFor(host: Host, connection: Connection, given?: Credentials) {
  const client = jiraClient(connection.site, given ?? credentials(host, connection.site), connection.name);
  const me = await client.get<{ timeZone?: string; accountId: string; displayName?: string; emailAddress?: string }>('/rest/api/3/myself');
  return {
    host,
    backlog: backlogOf(host),
    comments: host.plugin<CommentsApi>('comments'),
    assets: host.plugin<AssetsApi>('assets'),
    client,
    connection,
    timeZone: me.timeZone ?? 'UTC',
    pullAttachments: host.settings().get<boolean>('pull_attachments') === true,
    addPeople: host.settings().get<boolean>('add_people') === true,
    me: { accountId: me.accountId, ...(me.displayName ? { displayName: me.displayName } : {}), ...(me.emailAddress ? { emailAddress: me.emailAddress } : {}) },
  };
}

// The connection a linked task syncs through: the one that made its issue, else the one over its issue's project and site.
function connectionOfTask(host: Host, task: TaskView): Connection {
  const held = heldOf(task);
  if (!held) throw new SyncRefused(`${task.id ?? task.name} holds no Jira issue; eidos jira-sync create <task> --connection <name> makes one`);
  if (held.connection) return connectionNamed(host, held.connection);
  const project = held.key.replace(/-\d+$/, '').toUpperCase();
  const found = connections(host).find((entry) => siteKey(entry.site) === siteKey(held.site) && entry.project === project);
  if (!found) throw new SyncRefused(`no connection in this root is over ${project} on ${held.site}; eidos jira-sync connect adds one`);
  return found;
}

const pairsOf = (values: string[] | undefined, what: string): Record<string, string> =>
  Object.fromEntries(
    (values ?? []).map((entry) => {
      const at = entry.indexOf('=');
      if (at <= 0) throw new Error(`${what} is <name>=<value>: '${entry}'`);
      return [entry.slice(0, at).trim(), entry.slice(at + 1).trim()];
    }),
  );

function describeSync(plan: SyncPlan): string {
  const lines = [`${plan.task} ⇄ ${plan.key}  ${plan.url}`];
  const arrows: Record<SyncPlan['fields'][number]['verdict'], string> = { unchanged: ' ', 'from-jira': '←', 'to-jira': '→', same: '=', conflict: '!' };
  const moving = plan.fields.filter((field) => field.verdict !== 'unchanged');
  if (moving.length === 0 && plan.comments.length === 0 && plan.blockers.length === 0) lines.push('  level: nothing to sync');
  for (const field of moving) {
    const what =
      field.verdict === 'from-jira'
        ? `from Jira: ${field.remote}`
        : field.verdict === 'to-jira'
          ? field.kept
            ? `kept here, not sent: ${field.reason}`
            : `to Jira: ${field.eidos}`
          : field.verdict === 'same'
            ? 'the same on both sides, settled'
            : `here ${field.eidos} | Jira ${field.remote}`;
    lines.push(`  ${arrows[field.verdict]} ${field.side.padEnd(22)} ${what}`);
  }
  if (plan.status)
    lines.push(`  → status: ${plan.status.from} → ${plan.status.path.join(' → ')}${Object.keys(plan.status.fields).length > 0 ? ` (${Object.keys(plan.status.fields).join(', ')})` : ''}`);
  for (const comment of plan.comments) lines.push(`  → comment: ${comment.text.replace(/\s+/g, ' ').slice(0, 80)}`);
  for (const [side, lost] of Object.entries(plan.loss)) lines.push(`  ⚠ ${side} drops from Jira: ${lost.map((entry) => `${entry.count} ${entry.kind}`).join(', ')}`);
  for (const blocker of plan.blockers) lines.push(`  ✗ ${blocker.message}\n      fix: ${blocker.fix}`);
  return lines.join('\n');
}

function describeCreate(plan: CreatePlan): string {
  if (plan.recovering) return `${plan.task} → ${plan.project}: a create was cut short; it is looked for by its mark`;
  const lines = [`${plan.task} → a new ${plan.type ?? '?'} in ${plan.project}${plan.parent ? ` under ${plan.parent}` : ''}`];
  for (const field of plan.fields)
    lines.push(`    ${field.jira.padEnd(20)} ${field.value}${field.from === 'task' ? '' : `  (${field.from === 'default' ? "the mapping's create default" : '--field'})`}`);
  if (plan.later.length > 0) lines.push(`    not on the create screen, sent by the first sync: ${plan.later.join(', ')}`);
  for (const blocker of plan.blockers) lines.push(`  ✗ ${blocker.message}\n      fix: ${blocker.fix}`);
  return lines.join('\n');
}

function pullConnections(host: Host, name: string | undefined): Connection[] {
  if (name) {
    const found = connectionNamed(host, name);
    if (found.direction !== 'pull') throw new Error(`${found.name} is a push connection, which pulls nothing; eidos jira-sync create makes issues from tasks`);
    return [found];
  }
  const all = connections(host).filter((entry) => entry.direction === 'pull');
  if (all.length === 0) throw new Error('this root has no pull connection; eidos jira-sync connect adds one');
  return all;
}

// ---- what a fetch and a pull print ------------------------------------------------------

function describePlan(plan: Plan): string {
  const lines: string[] = [];
  const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
  const comments = plan.comments.add + plan.comments.change + plan.comments.remove;
  const head = [
    `${count(plan.add.length, 'issue')} to add`,
    `${count(plan.change.length, 'task')} to change`,
    ...(comments > 0 ? [`comments: ${plan.comments.add} to add, ${plan.comments.change} to change, ${plan.comments.remove} to remove`] : []),
    ...(plan.people.length > 0 ? [`${count(plan.people.length, 'person', 'people')} to add`] : []),
    ...(plan.gone.length > 0 ? [`${plan.gone.length} gone`] : []),
  ];
  const sprintChanges = plan.sprints ? plan.sprints.add.length + plan.sprints.change.length + plan.sprints.rename.length + plan.sprints.remove.length : 0;
  const nothing = plan.add.length + plan.change.length + comments + plan.gone.length + plan.people.length + plan.attachments + sprintChanges === 0;
  lines.push(`${plan.connection}: ${nothing ? 'nothing to pull' : head.join(', ')}${plan.since ? ` (changed since ${plan.since})` : plan.remapped ? ' (the whole scope, read again as the mapping changed)' : ' (the whole scope)'}`);
  for (const add of plan.add) lines.push(`  + ${add.key}  ${add.title} (${add.type})`);
  for (const change of plan.change) lines.push(`  ~ ${change.key}  ${change.task}${change.fields.length > 0 ? `: ${change.fields.join(', ')}` : ''}`);
  for (const skipped of plan.skipped ?? []) lines.push(`  ⊘ ${skipped.key}  ${skipped.task} is marked Don't sync; the pull leaves it`);
  for (const waiting of plan.waiting ?? []) lines.push(`  … ${waiting.key}  made by ${waiting.task}'s create, cut short; eidos jira-sync create ${waiting.task} links it`);
  for (const owned of plan.owned ?? [])
    lines.push(`  ⇄ ${owned.key}  ${owned.task}: Jira changed ${owned.fields.join(', ')}, which this root owns; the pull leaves them (eidos jira-sync sync ${owned.task} settles it)`);
  for (const local of plan.local) lines.push(`  ! ${local.key}  ${local.task} was edited here: ${local.fields.join(', ')} (a pull overwrites it; --keep-local keeps it)`);
  for (const person of plan.people) lines.push(`  @ ${person}`);
  for (const gone of plan.gone) lines.push(`  - ${gone.key}  ${gone.task} is gone from the scope; its task stays`);
  for (const back of plan.back) lines.push(`  ↺ ${back.key}  ${back.task} is back in the scope`);
  if (plan.milestones.length > 0) lines.push(`  milestones to add: ${plan.milestones.join(', ')}`);
  if (plan.sprints) {
    if (plan.sprints.add.length > 0) lines.push(`  sprints to add: ${plan.sprints.add.join(', ')}`);
    if (plan.sprints.change.length > 0) lines.push(`  sprints to change: ${plan.sprints.change.join(', ')}`);
    for (const rename of plan.sprints.rename) lines.push(`  sprint renamed: ${rename.from} → ${rename.to}`);
    if (plan.sprints.remove.length > 0) lines.push(`  sprints to remove: ${plan.sprints.remove.join(', ')}`);
    if (plan.sprints.other_boards > 0) lines.push(`  left out: ${count(plan.sprints.other_boards, 'sprint')} another board runs`);
  }
  if (plan.attachments > 0) lines.push(`  ${count(plan.attachments, 'attachment')} to download`);
  const types = Object.entries(plan.left_out.types);
  if (types.length > 0) lines.push(`  left out: ${types.map(([type, n]) => `${n} ${type}`).join(', ')} (types the mapping does not carry)`);
  if (plan.left_out.links > 0) lines.push(`  left out: ${count(plan.left_out.links, 'link')} to issues not pulled or of unmapped types`);
  if (plan.left_out.parents > 0) lines.push(`  left out: ${count(plan.left_out.parents, 'parent')} not pulled`);
  return lines.join('\n');
}

function describeDone(done: Done): string {
  const parts = [`${done.added} added`, `${done.changed} changed`];
  if (done.kept_local > 0) parts.push(`${done.kept_local} kept local edits`);
  const comments = done.comments;
  if (comments.added + comments.changed + comments.removed > 0) parts.push(`comments ${comments.added} added, ${comments.changed} changed, ${comments.removed} removed`);
  if (done.people > 0) parts.push(`${done.people} people added`);
  if (done.gone > 0) parts.push(`${done.gone} marked gone`);
  if (done.attachments > 0) parts.push(`${done.attachments} attachments downloaded`);
  const types = Object.values(done.left_out.types).reduce((sum, n) => sum + n, 0);
  if (types > 0) parts.push(`${types} left out by type`);
  return `${done.connection}: ${parts.join(', ')}`;
}

function describeDescription(description: Description): string {
  const lines = [`${description.connection}, read ${description.read}`];
  if (description.columns.length > 0) {
    lines.push('', 'Board columns');
    for (const column of description.columns) lines.push(`  ${column.name}: ${column.statuses.join(', ') || '(none)'}`);
  }
  lines.push('', 'Issue types');
  for (const type of description.types) {
    lines.push(`  ${type.name}${type.subtask ? ' (sub-task)' : ''}: ${type.statuses.map((status) => `${status.name} [${status.category}]`).join(', ')}`);
    for (const field of type.fields)
      lines.push(`    ${field.id}  ${field.name}  ${field.type}${field.items ? `<${field.items}>` : ''}${field.required ? '  required' : ''}${field.allowed ? `  {${field.allowed.join(', ')}}` : ''}`);
  }
  lines.push('', `Priorities: ${description.priorities.join(', ')}`);
  lines.push(`Link types: ${description.link_types.map((type) => `${type.name} (${type.outward} / ${type.inward})`).join(', ')}`);
  if (description.sprints.length > 0) lines.push(`Sprints: ${description.sprints.map((sprint) => `${sprint.name} [${sprint.state}]`).join(', ')}`);
  return lines.join('\n');
}

// ---- the entry ------------------------------------------------------------------------

const entry: CliEntry = {
  register(host: Host) {
    const timers: Array<ReturnType<typeof setTimeout>> = [];

    const description = async (connection: Connection, refresh: boolean): Promise<Description> => {
      const held = cachedDescription(host.workspace, connection.name);
      if (held && !refresh) return held;
      const { client } = await contextFor(host, connection);
      const read = await readDescription(client, connection, (stage) => host.emit('describe', { connection: connection.name, ...stage }));
      keepDescription(host.workspace, read);
      return read;
    };

    // each pull connection's last fetch, until a pull settles it: the tasks Jira changed that a pull would bring in
    const fetched = new Map<string, Plan>();
    const fetchOne = async (connection: Connection): Promise<Plan> => {
      const plan = (await run(await contextFor(host, connection), false)).plan;
      fetched.set(connection.name, plan);
      return plan;
    };

    // what matching the Backlog to a board starts from: the board as describe last read it, the Backlog's settings, and the change worked out
    const matching = (name: string, mode: MatchMode) => {
      const connection = connectionNamed(host, name);
      const read = cachedDescription(host.workspace, connection.name);
      if (!read) throw new Error(`${connection.name}'s board has not been read yet; read it on the mapping page or with eidos jira-sync describe ${connection.name}`);
      const backlog = backlogOf(host);
      if (!backlog.reshape) throw new Error('matching the Backlog to Jira needs a later Eidos MD, whose Backlog can be reshaped by a plugin');
      const root = backlog.settings();
      const onto = boardOf(root, connection);
      if (connection.backlog_board && !onto)
        throw new Error(`${connection.name} pulls onto the Backlog board ${connection.backlog_board}, which the Backlog no longer declares; pick its board again first`);
      // a connection with a board of its own matches that board alone, leaving every other board as it is
      if (onto) return { backlog, connection, onto, matched: matchBoardChange(read, root, settingsFor(backlog, connection), connection.mapping, mode) };
      return { backlog, connection, onto: null, matched: matchChange(read, root, connection.mapping, mode) };
    };
    // the tasks on a board that a match moves: each holding a value the board leaves, to where it goes
    const boardMoves = (backlog: BacklogApi, board: string, moves: BoardMatch['moves']): MatchPlan['moved'] =>
      backlog.tasks().flatMap((task) => {
        if (task.board !== board) return [];
        const out: MatchPlan['moved'] = [];
        const status = task.status === null ? undefined : moves.status[task.status];
        const type = moves.type[task.type];
        if (task.status !== null && status) out.push({ task: task.id ?? task.name, field: 'status', from: task.status, to: status });
        if (type) out.push({ task: task.id ?? task.name, field: 'type', from: task.type, to: type });
        return out;
      });
    // a board of its own for a connection: named for its Jira board, in a folder of its own while board_folders is on; the first board
    // added to a backlog with none names the board the backlog already is, which keeps every task written so far
    const ownBoard = async (connection: Connection, existing: BoardPick['existing']): Promise<string> => {
      const backlog = backlogOf(host);
      if (!boardsSupported(backlog)) throw new Error('a board of its own needs a later Eidos MD, whose Backlog holds boards');
      const settings = backlog.settings();
      const title = connection.title ?? connection.project;
      const taken = new Set((settings.boards ?? []).map((board) => board.name.toLowerCase()));
      let name = boardKey(title);
      for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `${boardKey(title)}-${n}`;
      if ((settings.boards ?? []).length === 0 && !existing?.name?.trim())
        throw new Error(`the Backlog is one board now, holding every task; name that board, and ${title} gets a board of its own beside it, empty`);
      const folder = host.settings().get<boolean>('board_folders') === true ? name : null;
      const done = await backlog.addBoard!({ name, title, ...(folder ? { folder } : {}) }, (settings.boards ?? []).length === 0 && existing ? { existing } : {});
      return done.board.name;
    };
    // the board a pick lands a connection on, checked against the Backlog; undefined leaves it as it is, null is none
    const boardForPick = async (connection: Connection, pick: BoardPick): Promise<string | null | undefined> => {
      if (pick.own_board) return ownBoard(connection, pick.existing);
      if (pick.backlog_board === undefined) return undefined;
      if (pick.backlog_board === null || pick.backlog_board.trim() === '') return null;
      const backlog = backlogOf(host);
      const found = boardOf(backlog.settings(), { ...connection, backlog_board: pick.backlog_board });
      if (!found)
        throw new Error(
          `the Backlog declares no board ${pick.backlog_board}${(backlog.settings().boards ?? []).length > 0 ? ` (${(backlog.settings().boards ?? []).map((board) => board.name).join(', ')})` : ''}`,
        );
      return found.name;
    };

    const api: JiraApi = {
      connections: () => connections(host),
      fetch: async (name) => {
        const out: Plan[] = [];
        for (const connection of pullConnections(host, name)) {
          const plan = await fetchOne(connection);
          out.push(plan);
          host.emit('fetched', { connection: connection.name, count: plan.add.length + plan.change.length + plan.gone.length });
        }
        return out;
      },
      pull: async (name, options = {}) => {
        const out: Done[] = [];
        for (const connection of pullConnections(host, name)) {
          const done = (await run(await contextFor(host, connection), true, options)).done!;
          out.push(done);
          pulledIn(host, connection, done);
          // a pull of some issues leaves the rest of the last fetch standing, those it brought in aside
          const plan = fetched.get(connection.name);
          if (!options.only) fetched.delete(connection.name);
          else if (plan) plan.add = plan.add.filter((added) => !options.only!.has(added.key));
        }
        return out;
      },
      status: () =>
        connections(host)
          .filter((entry) => entry.direction === 'pull')
          .map((entry) => {
            const state = readState(host.workspace, entry.name);
            return { connection: entry.name, last_pull: state.last_pull ?? null, last_fetch: state.last_fetch ?? null };
          }),
      signIns: () => {
        const sites = [...new Set([...connections(host).map((entry) => siteKey(entry.site)), ...signedInSites(host)])];
        return sites.map((site) => {
          const found = signIn(host, site);
          return { site, email: found?.email ?? null, kept: found ? SCOPE_WORDS[found.scope] : null, scope: found?.scope ?? null };
        });
      },
      login: async (site, email, token, global) => {
        if (!email.trim() || !token.trim()) throw new Error('an email and a token are both needed');
        const client = jiraClient(site, { email: email.trim(), token: token.trim() }, siteKey(site));
        const me = await client.get<{ displayName?: string }>('/rest/api/3/myself').catch((error: unknown) => {
          if (error instanceof JiraError && error.status === 401) throw new Error(`${siteKey(site)} did not accept that email and token`);
          throw error;
        });
        await saveSignIn(host, site, { email: email.trim(), token: token.trim() }, global);
        // a sign-in made again is the person acting on a refused one
        lift(host, onSite(host, site));
        return { site: siteKey(site), email: email.trim(), name: me.displayName ?? email.trim() };
      },
      logout: (site, email) => removeSignIn(host, site, email),
      heldSignIns: () => heldSignIns(host),
      use: (site, email, global) => useSignIn(host, site, email.trim(), global),
      boards: async (site) => {
        const sites = site ? [siteKey(site)] : signedInSites(host);
        const held = connections(host);
        const out: BoardRow[] = [];
        for (const each of sites) {
          const client = jiraClient(each, credentials(host, each), siteKey(each));
          for (let startAt = 0; ;) {
            const page = await client.get<{ values?: Array<{ id: number; name: string; type?: string; location?: { projectKey?: string; projectName?: string } }>; isLast?: boolean }>(
              '/rest/agile/1.0/board',
              { startAt, maxResults: 50 },
            );
            const values = page.values ?? [];
            for (const board of values) {
              const connected = held.find((entry) => siteKey(entry.site) === siteKey(each) && entry.board === board.id);
              out.push({
                site: siteKey(each),
                id: board.id,
                name: board.name,
                type: board.type ?? 'scrum',
                project: board.location?.projectKey ?? null,
                projectName: board.location?.projectName ?? null,
                connected: connected?.name ?? null,
              });
            }
            if (page.isLast !== false || values.length === 0) break;
            startAt += values.length;
          }
        }
        return out.sort((a, b) => a.site.localeCompare(b.site) || a.name.localeCompare(b.name));
      },
      pauses: () => pauses(host),
      matchPlan: async (name, mode) => {
        const { backlog, onto, matched } = matching(name, mode);
        if (onto && 'board' in matched) {
          await backlog.reshape!(matched.pool, { dryRun: true });
          return { mode, board: onto.name, statuses: matched.statuses, priorities: matched.priorities, types: matched.types, moved: boardMoves(backlog, onto.name, matched.moves) };
        }
        const dry = await backlog.reshape!(matched.change, { dryRun: true });
        return { mode, statuses: matched.statuses, priorities: matched.priorities, types: matched.types, moved: dry.moved };
      },
      match: async (name, mode) => {
        const { backlog, connection, onto, matched } = matching(name, mode);
        if (onto && 'board' in matched) {
          // the pool widened first, then the board narrowed to what it ends with, then its tasks moved off what it leaves, their dates kept
          await backlog.reshape!(matched.pool);
          const moved = boardMoves(backlog, onto.name, matched.moves);
          // while its tasks move, the board also keeps the values they hold now, so each move lands on a value it uses
          const onIt = backlog.tasks().filter((task) => task.board === onto.name);
          const heldStatuses = onIt.flatMap((task) => (task.status === null ? [] : [task.status]));
          await backlog.setBoard!(onto.name, {
            statuses: [...new Set([...matched.board.statuses, ...heldStatuses])],
            types: [...new Set([...matched.board.types, ...onIt.map((task) => task.type)])],
          });
          for (const task of onIt) {
            const status = task.status !== null ? matched.moves.status[task.status] : undefined;
            const type = matched.moves.type[task.type];
            if (status || type) backlog.set(task.id ?? task.name, { ...(status ? { status } : {}), ...(type ? { type } : {}), ...(task.updated ? { updated: task.updated } : {}) });
          }
          await backlog.setBoard!(onto.name, { statuses: matched.board.statuses, types: matched.board.types, columns: matched.board.columns, default_status: matched.board.default_status });
          await writeConnections(
            host,
            connections(host).map((held) => (held.name === connection.name ? { ...held, mapping: { ...held.mapping, ...matched.mapping } } : held)),
          );
          host.emit('changed', {});
          return { mode, board: onto.name, statuses: matched.statuses, priorities: matched.priorities, types: matched.types, moved };
        }
        const done = await backlog.reshape!(matched.change);
        // each Jira value pairs with its namesake now
        await writeConnections(
          host,
          connections(host).map((held) => (held.name === connection.name ? { ...held, mapping: { ...held.mapping, ...matched.mapping } } : held)),
        );
        host.emit('changed', {});
        return { mode, statuses: matched.statuses, priorities: matched.priorities, types: matched.types, moved: done.moved };
      },
      matchAsk: (name) => {
        const connection = connectionNamed(host, name);
        const read = cachedDescription(host.workspace, connection.name);
        if (!read) throw new Error(`${connection.name}'s board has not been read yet; eidos jira-sync describe ${connection.name}`);
        const board = settingsFor(backlogOf(host), connection);
        const jiraStatuses = [...new Set(read.types.filter((type) => !type.subtask).flatMap((type) => type.statuses.map((status) => `${status.name} (${status.category})`)))];
        const title = connection.title ?? connection.project;
        return {
          title: `Match the Backlog to ${title}`,
          text: [
            `Match this root's Backlog to the Jira board ${title} (connection ${connection.name}). Propose the change before making any.`,
            '',
            `Jira's statuses: ${jiraStatuses.join(', ')}.`,
            `Jira's board columns: ${read.columns.map((column) => `${column.name} [${column.statuses.join(', ')}]`).join('; ')}.`,
            `Jira's priorities: ${read.priorities.join(', ')}.`,
            `Jira's issue types: ${read.types.map((type) => `${type.name}${type.subtask ? ' (sub-task)' : ''}`).join(', ')}.`,
            '',
            `The Backlog's statuses: ${board.statuses.map((status) => `${status} (${board.status_categories[status] ?? 'todo'})`).join(', ')}.`,
            `The Backlog's columns: ${board.columns.map((column) => `${column.name} [${column.statuses.join(', ')}]`).join('; ')}.`,
            `The Backlog's priorities: ${board.priorities.join(', ')}.`,
            `The Backlog's task types: ${board.types.map((type) => `${type.title} (${type.name})`).join(', ')}.`,
            '',
            'Read `eidos instructions backlog` and `eidos jira-sync map ' +
              connection.name +
              ' --help` first. Say which values you would add, rename, or remove, and where the tasks holding a removed value go, and how many tasks that touches (`eidos backlog --json`). Make each change with `eidos backlog configure:status`, `configure:priority`, `configure:column`, and `configure:type`, each run with `--dry-run` first, and change nothing I have not accepted. Then pair each Jira value with its Backlog value in the mapping with `eidos jira-sync configure:map ' +
              connection.name +
              '`.',
          ].join('\n'),
        };
      },
      assetFolders: () =>
        host
          .plugin<AssetsApi>('assets')
          ?.folders()
          .map((folder) => folder.name) ?? null,
      backlogBoards: () => {
        const backlog = host.plugin<BacklogApi>('backlog');
        if (!backlog || !boardsSupported(backlog)) return null;
        const tasks = backlog.tasks();
        return (backlog.settings().boards ?? []).map((board) => ({ name: board.name, title: board.title, tasks: tasks.filter((task) => task.board === board.name).length }));
      },
      resume: (name) => lift(host, [connectionNamed(host, name).name]),
      connect: async (input) => {
        const made = readConnection({ ...input, direction: input.direction ?? 'pull', mapping: {} });
        if (!made) throw new Error('a connection needs a name, a site, and a project');
        // the board's own name, or the project's, as Jira gives it; a connection made without it is named by its project key
        if (!made.title) {
          try {
            const client = jiraClient(made.site, credentials(host, made.site), made.name);
            made.title = made.board
              ? (await client.get<{ name: string }>(`/rest/agile/1.0/board/${made.board}`)).name
              : (await client.get<{ name: string }>(`/rest/api/3/project/${encodeURIComponent(made.project)}`)).name;
          } catch {
            made.title = made.project;
          }
        }
        const all = connections(host);
        if (all.some((held) => held.name.toLowerCase() === made.name.toLowerCase())) throw new Error(`a connection called ${made.name} is already here`);
        // a board of its own when asked, or by default with own_board on (Jira REQ25), made once the connection is sure to be added
        const own = input.own_board ?? (input.backlog_board === undefined && host.settings().get<boolean>('own_board') === true);
        const pick: BoardPick = {
          ...(input.backlog_board !== undefined ? { backlog_board: input.backlog_board } : {}),
          ...(own ? { own_board: true } : {}),
          ...(input.existing ? { existing: input.existing } : {}),
        };
        const opposedTo = opposed([...all, made], made);
        if (opposedTo)
          throw new Error(`${made.name} would ${made.direction} the issues ${opposedTo.name} already ${opposedTo.direction}s (${opposedTo.project}); a root never pulls and pushes the same issues`);
        const onto = await boardForPick(made, pick);
        if (onto) made.backlog_board = onto;
        await writeConnections(host, [...all, made]);
        return made;
      },
      pickBoard: async (name, pick, options = {}) => {
        const connection = connectionNamed(host, name);
        const backlog = backlogOf(host);
        if (!boardsSupported(backlog) && pick.backlog_board !== null) throw new Error('a Backlog board for a connection needs a later Eidos MD, whose Backlog holds boards');
        const onto = await boardForPick(connection, pick);
        const next: Connection = { ...connection };
        if (onto === null) delete next.backlog_board;
        else if (onto !== undefined) next.backlog_board = onto;
        await writeConnections(
          host,
          connections(host).map((held) => (held.name === connection.name ? next : held)),
        );
        // the tasks it pulled already, each carried to its board where the board uses its status and type, its date kept
        const moved: string[] = [];
        const left: string[] = [];
        const target = onto === undefined ? connection.backlog_board : onto;
        if (options.move && target)
          for (const task of backlog.tasks()) {
            if (!heldOf(task) || task.board === target) continue;
            let owner: Connection;
            try {
              owner = connectionOfTask(host, task);
            } catch {
              continue;
            }
            if (owner.name !== connection.name) continue;
            try {
              backlog.set(task.id ?? task.name, { board: target, ...(task.updated ? { updated: task.updated } : {}) });
              moved.push(task.id ?? task.name);
            } catch {
              left.push(task.id ?? task.name);
            }
          }
        host.emit('changed', {});
        return { connection: next, moved, left };
      },
      disconnect: async (name) => {
        const found = connectionNamed(host, name);
        await writeConnections(
          host,
          connections(host).filter((held) => held.name !== found.name),
        );
        await letSprintsGo(host, found);
      },
      moveToSprints: async (name, options = {}) => {
        const connection = connectionNamed(host, name);
        const backlog = backlogOf(host);
        if (connection.board === undefined) throw new Error(`${connection.name} names no board, and a sprint belongs to one`);
        const read = await description(connection, false);
        if (read.board_type && read.board_type !== 'scrum') throw new Error(`${connection.name}'s board is a ${read.board_type} board, which has no sprints to carry`);
        if (!read.sprint_field) throw new Error(`${connection.name}'s site has no sprint field`);
        const board = settingsFor(backlog, connection);
        const fields = connection.mapping.fields ?? defaultFields(board);
        const paired = fields.filter((pair) => pair.jira.toLowerCase() === read.sprint_field!.toLowerCase());
        const from = paired.find((pair) => pair.eidos !== SPRINT_SIDE)?.eidos ?? paired[0]?.eidos ?? null;
        const keyTaken = backlog.settings().properties.some((property) => property.name === SPRINT_SIDE);
        if (keyTaken && from !== `property:${SPRINT_SIDE}`)
          throw new Error(`a task property named sprint holds the key, and ${connection.name} does not write it; eidos backlog configure:property set sprint --rename <name> frees it first`);
        const site = siteKey(connection.site);
        const pulled = (task: TaskView): boolean => {
          const held = heldOf(task);
          return held !== null && siteKey(held.site) === site;
        };
        // the milestones that only named a sprint: a task of this connection's holds it, and no other task does
        const milestones: SprintMovePlan['milestones'] = [];
        if (from === 'milestone') {
          const names = new Set(
            (await readBoardSprints(jiraClient(connection.site, credentials(host, connection.site), connection.name), connection.board)).map((sprint) => sprint.name.toLowerCase()),
          );
          for (const name of [...new Set(backlog.tasks().flatMap((task) => (task.milestone ? [task.milestone] : [])))]) {
            if (!names.has(name.toLowerCase())) continue;
            const holders = backlog.tasks().filter((task) => task.milestone === name);
            const ours = holders.filter(pulled);
            milestones.push({ name, tasks: ours.map((task) => task.id ?? task.name), removed: ours.length === holders.length });
          }
        }
        const property = keyTaken ? await backlog.freeSprintKey!({ dryRun: true }) : { tasks: [] };
        const plan: SprintMovePlan = { connection: connection.name, field: read.sprint_field, from, property_tasks: property.tasks, milestones, already: from === SPRINT_SIDE && !keyTaken };
        if (options.dryRun || plan.already) return plan;
        if (keyTaken) await backlog.freeSprintKey!();
        for (const milestone of milestones) {
          if (milestone.removed) await backlog.removeMilestone!(milestone.name, { clearTasks: true });
          else
            for (const task of milestone.tasks) {
              const held = backlog.get(task);
              backlog.set(task, { milestone: null, ...(held.updated ? { updated: held.updated } : {}) });
            }
        }
        // a field may be paired per issue type: every pair of it moves, and they read as one, since a sprint is not a type's
        const others = fields.filter((pair) => pair.jira.toLowerCase() !== read.sprint_field!.toLowerCase());
        const next = [...others, { jira: read.sprint_field, eidos: SPRINT_SIDE }];
        await writeConnections(
          host,
          connections(host).map((held) => (held.name === connection.name ? { ...held, mapping: { ...held.mapping, fields: next } } : held)),
        );
        return plan;
      },
      describe: (name, refresh) => description(connectionNamed(host, name), refresh),
      draft: async (name) => {
        const connection = connectionNamed(host, name);
        return draftMapping(connection, settingsFor(backlogOf(host), connection), forDraft(host, connection, await description(connection, false)));
      },
      accept: async (name, entries) => {
        const connection = connectionNamed(host, name);
        const next = { ...connection, mapping: { ...connection.mapping } };
        for (const proposed of entries) {
          const rest = (next.mapping[proposed.part] ?? []).filter((pair) => pair.jira.toLowerCase() !== proposed.jira.toLowerCase());
          next.mapping[proposed.part] = [...rest, { jira: proposed.jira, eidos: proposed.eidos }];
        }
        await writeConnections(
          host,
          connections(host).map((held) => (held.name === connection.name ? next : held)),
        );
        return next;
      },
      setPair: async (name, part, from, to, types = [], marks = {}) => {
        const connection = connectionNamed(host, name);
        const next = { ...connection, mapping: { ...connection.mapping } };
        if (part === 'transition_fields') {
          // a value for one field of the screen a transition to the status `from` shows: `to` is field=value
          if (!from) throw new Error('name the Jira status whose transition screen it is');
          const held = { ...(next.mapping.transition_fields ?? {}) };
          const screen = { ...(held[from] ?? {}) };
          const at = (to ?? '').indexOf('=');
          if (to !== null && at <= 0) throw new Error('a transition field is <field>=<value>');
          if (to === null) delete held[from];
          else {
            screen[to.slice(0, at).trim()] = to.slice(at + 1).trim();
            held[from] = screen;
          }
          next.mapping.transition_fields = held;
        } else if (part === 'create.types' || part === 'create.fields') {
          if (!from) throw new Error(part === 'create.types' ? 'name the Backlog type' : 'name the Jira field');
          const key = part === 'create.types' ? 'types' : 'fields';
          const held = { ...(next.mapping.create?.[key] ?? {}) };
          if (to === null) delete held[from];
          else held[from] = to;
          next.mapping.create = { ...(next.mapping.create ?? {}), [key]: held };
        } else if (part === 'parent') {
          if (to === null) delete next.mapping.parent;
          else if (from === 'subtasks' || from === 'all' || from === 'none') next.mapping.parent = from;
          else throw new Error('parent is subtasks, all, or none');
        } else {
          if (!(MAPPING_PARTS as readonly string[]).includes(part)) throw new Error(`a part is one of ${[...MAPPING_PARTS, 'parent'].join(', ')}`);
          if (!from) throw new Error('name the Jira side');
          if (types.length > 0 && part !== 'fields') throw new Error('only a field pair names issue types');
          const named = (type: string): boolean => types.some((held) => held.toLowerCase() === type.toLowerCase());
          // --also adds a section beside the ones a field already goes to, a bundle (Jira REQ21), starting from the
          // default fields where the connection names none; an unset naming the section takes out that one alone
          const held = part === 'fields' && marks.also && next.mapping.fields === undefined ? defaultFields(settingsFor(backlogOf(host), connection)) : (next.mapping[part] ?? []);
          const sameSide = (pair: Pair, eidos: string | null | undefined): boolean => eidos !== null && eidos !== undefined && pair.eidos.toLowerCase() === eidos.toLowerCase();
          const rest =
            part === 'fields' && (marks.also || marks.only)
              ? held.filter((pair) => !(pair.jira.toLowerCase() === from.toLowerCase() && sameSide(pair, marks.also ? to : marks.only)))
              : types.length === 0
                ? held.filter((pair) => pair.jira.toLowerCase() !== from.toLowerCase())
                : held.flatMap((pair) => {
                    if (pair.jira.toLowerCase() !== from.toLowerCase() || !pair.types?.length) return [pair];
                    const left = pair.types.filter((type) => !named(type));
                    return left.length > 0 ? [{ ...pair, types: left }] : [];
                  });
          if (marks.push && part === 'fields') throw new Error('--push names the Jira value a Backlog value is sent as; a field takes --owner');
          if (marks.owner && part !== 'fields') throw new Error('--owner is for a field pair');
          // the one Jira value a Backlog value is sent as: marking one unmarks the others of that Backlog value
          const unmarked =
            marks.push && to !== null
              ? rest.map((pair) => (pair.eidos.toLowerCase() === to.toLowerCase() && pair.push ? { jira: pair.jira, eidos: pair.eidos, ...(pair.types ? { types: pair.types } : {}) } : pair))
              : rest;
          next.mapping[part] =
            to === null
              ? rest
              : [...unmarked, { jira: from, eidos: to, ...(types.length > 0 ? { types } : {}), ...(marks.push ? { push: true } : {}), ...(marks.owner ? { owner: marks.owner } : {}) }];
        }
        await writeConnections(
          host,
          connections(host).map((held) => (held.name === connection.name ? next : held)),
        );
        return { connection: next, problems: checkMapping(next, settingsFor(backlogOf(host), next), cachedDescription(host.workspace, connection.name)) };
      },
      problems: (name) => {
        const connection = connectionNamed(host, name);
        return checkMapping(connection, settingsFor(backlogOf(host), connection), cachedDescription(host.workspace, connection.name));
      },
      model: async (name, refresh) => {
        const connection = connectionNamed(host, name);
        // the board's name as Jira gives it, which the page titles itself by (Jira REQ22)
        return {
          ...editorModel(connection, settingsFor(backlogOf(host), connection), forDraft(host, connection, await description(connection, refresh))),
          title: connection.title ?? connection.project,
        };
      },
      saveMapping: async (name, chosen) => {
        const connection = connectionNamed(host, name);
        const board = settingsFor(backlogOf(host), connection);
        const model = editorModel(connection, board, await description(connection, false));
        // the editor draws each part's choices alone; what it does not draw (a pair's push mark or owner, the users, the
        // transition fields, the create defaults) is kept as the mapping holds it
        const marked = (part: MappingPart, pair: Pair): Pair => {
          const held = (connection.mapping[part] ?? []).find((entry) => entry.jira.toLowerCase() === pair.jira.toLowerCase() && entry.eidos.toLowerCase() === pair.eidos.toLowerCase());
          return { ...pair, ...(held?.push ? { push: true } : {}), ...(held?.owner ? { owner: held.owner } : {}) };
        };
        const pairs = (part: MappingPart, values: Record<string, string> | undefined): Pair[] =>
          Object.entries(values ?? {}).flatMap(([jira, eidos]) => (eidos ? [marked(part, { jira, eidos })] : []));
        const mapping: Mapping = {
          types: pairs('types', chosen.types),
          statuses: pairs('statuses', chosen.statuses),
          priorities: pairs('priorities', chosen.priorities),
          link_types: pairs('link_types', chosen.link_types),
          fields: compactFields(Array.isArray(chosen.fields) ? chosen.fields : [], model, connection.mapping.fields ?? []).map((pair) => marked('fields', pair)),
          ...(connection.mapping.users ? { users: connection.mapping.users } : {}),
          ...(PARENT_RULES.includes(chosen.parent) ? { parent: chosen.parent } : {}),
          ...(connection.mapping.transition_fields ? { transition_fields: connection.mapping.transition_fields } : {}),
          ...(connection.mapping.create ? { create: connection.mapping.create } : {}),
        };
        const next = { ...connection, mapping };
        await writeConnections(
          host,
          connections(host).map((held) => (held.name === connection.name ? next : held)),
        );
        return { connection: next, problems: checkMapping(next, board, cachedDescription(host.workspace, connection.name)) };
      },
      addProperty: async (declaration) => {
        await backlogOf(host).addProperty(declaration);
      },
      syncPlan: async (ref, options = {}) => {
        const task = taskFor(backlogOf(host), ref);
        const context = await contextFor(host, connectionOfTask(host, task));
        return (await prepareSync(context, task, options)).plan;
      },
      sync: async (ref, options = {}) => {
        const task = taskFor(backlogOf(host), ref);
        const context = await contextFor(host, connectionOfTask(host, task));
        const done = await applySync(context, await prepareSync(context, task, options));
        // a task synced needs nobody any more, and its connection answered
        setNeed(host.workspace, done.task, null);
        lift(host, [context.connection.name]);
        // and what the last fetch said Jira changed on it is level now
        const plan = fetched.get(context.connection.name);
        if (plan) plan.change = plan.change.filter((changed) => changed.task !== done.task);
        // the page's two views, the boards and the open ticket, read their state again
        host.emit('changed', { task: done.task });
        return done;
      },
      comment: async (ref, text) => {
        const task = taskFor(backlogOf(host), ref);
        return sendComment(await contextFor(host, connectionOfTask(host, task)), task, text);
      },
      syncStatus: (name) => {
        const backlog = backlogOf(host);
        const chosen = name ? [connectionNamed(host, name)] : connections(host);
        return chosen.map((connection) => {
          const linked = backlog.tasks().filter((task) => {
            const held = heldOf(task);
            return held !== null && siteKey(held.site) === siteKey(connection.site);
          });
          const pending = backlog
            .tasks()
            .filter((task) => {
              const held = task.properties['jira-sync'] as { pending?: unknown; connection?: unknown } | null | undefined;
              return typeof held?.pending === 'string' && held.connection === connection.name;
            })
            .map((task) => task.id ?? task.name);
          const interrupted = linked.flatMap((task) => {
            const journal = journalOf(host.workspace, heldOf(task)!.id);
            return journal ? [{ key: journal.key, at: journal.at }] : [];
          });
          return {
            connection: connection.name,
            title: connection.title ?? connection.project,
            paused: pauseOf(host, connection.name),
            edited: editedHere({ backlog, connection }),
            pending,
            interrupted,
          };
        });
      },
      taskStatus: () => taskStates(backlogOf(host), connections(host), (connection) => fetched.get(connection.name), readNeeds(host.workspace)),
      changes: (name) => changesOf(backlogOf(host), connectionNamed(host, name), fetched.get(name), readNeeds(host.workspace)),
      needs: () => readNeeds(host.workspace),
      taskAt: (file) => {
        const wanted = file.replace(/\\/g, '/').toLowerCase();
        const task = backlogOf(host)
          .tasks()
          .find((candidate) => {
            const held = candidate.file.replace(/\\/g, '/').toLowerCase();
            return held === wanted || held.endsWith(`/${wanted}`) || wanted.endsWith(`/${held}`);
          });
        if (!task) return null;
        const held = heldOf(task);
        const raw = task.properties['jira-sync'] as { pending?: unknown; connection?: unknown } | null | undefined;
        const pending = !held && typeof raw?.pending === 'string';
        let connection: string | null = pending && typeof raw?.connection === 'string' ? raw.connection : null;
        if (held) {
          try {
            connection = connectionOfTask(host, task).name;
          } catch {
            connection = null;
          }
        }
        return {
          task: task.id ?? task.name,
          title: task.title,
          key: held?.key ?? null,
          url: held ? `https://${siteKey(held.site)}/browse/${held.key}` : null,
          connection,
          pending,
          skipped: skipOf(task),
        };
      },
      keyProperty: async (given) => {
        const backlog = backlogOf(host);
        const name = given?.trim() ?? '';
        if (name === '') {
          await host.settings().set('key_property', '');
          host.emit('changed', {});
          return { property: null, written: 0, refused: [] };
        }
        if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`a property's name is letters, digits, _ and -; got '${name}'`);
        const declared = backlog.settings().properties.find((property) => property.name.toLowerCase() === name.toLowerCase());
        if (declared && declared.type.toLowerCase() !== 'text') throw new Error(`${declared.name} is a ${declared.type} property; the Jira key goes in a Text one`);
        if (!declared) await backlog.addProperty({ name, type: 'Text', meaning: 'the Jira issue this task holds, written by Jira Sync' });
        const property = declared?.name ?? name;
        if (backlog.setBoard) {
          for (const connection of connections(host)) {
            const board = boardOf(backlog.settings(), connection);
            if (board === null || board.properties === null || board.properties.includes(property)) continue;
            await backlog.setBoard(board.name, { properties: [...board.properties, property] });
          }
        }
        await host.settings().set('key_property', property);
        const written: string[] = [];
        const refused = new Set<string>();
        for (const task of backlog.tasks()) {
          const held = heldOf(task);
          if (!held || skipOf(task)) continue;
          let connection: Connection;
          try {
            connection = connectionOfTask(host, task);
          } catch (cause) {
            // a task no connection here reaches keeps what it holds, as a pull would leave it
            if (cause instanceof SyncRefused || cause instanceof ConnectionError) continue;
            throw cause;
          }
          const refusal = keyPropertyRefusal(backlog, connection, property);
          if (refusal !== null) {
            refused.add(refusal);
            continue;
          }
          const keyed = keyedProperties(host, backlog, connection, task, held.key);
          if (Object.keys(keyed).length === 0) continue;
          backlog.set(task.id ?? task.name, { properties: keyed });
          written.push(task.id ?? task.name);
        }
        host.emit('changed', written.length > 0 ? { tasks: written } : {});
        return { property, written: written.length, refused: [...refused] };
      },
      skip: (ref, on) => {
        const backlog = backlogOf(host);
        const task = taskFor(backlog, ref);
        const held = { ...((task.properties['jira-sync'] as Record<string, unknown> | null | undefined) ?? {}) };
        if (on) held['skip'] = true;
        else delete held['skip'];
        backlog.set(task.id ?? task.name, { tool: { 'jira-sync': Object.keys(held).length > 0 ? held : null } });
        host.emit('changed', { task: task.id ?? task.name });
      },
      createPlan: async (refs, name, options = {}) => {
        const backlog = backlogOf(host);
        const tasks = parentsFirst(refs.map((ref) => taskFor(backlog, ref)));
        const context = await contextFor(host, connectionNamed(host, name));
        const batch = new Set(tasks.map((task) => (task.id ?? task.name).toLowerCase()));
        const out: CreatePlan[] = [];
        for (const task of tasks) out.push((await prepareCreate(context, task, { ...options, batch })).plan);
        return out;
      },
      create: async (refs, name, options = {}) => {
        const backlog = backlogOf(host);
        const tasks = parentsFirst(refs.map((ref) => taskFor(backlog, ref)));
        const context = await contextFor(host, connectionNamed(host, name));
        const batch = new Set(tasks.map((task) => (task.id ?? task.name).toLowerCase()));
        // Jira Push REQ4: nothing of the batch is made while one of its tasks is stopped
        const stopped: string[] = [];
        for (const task of tasks) {
          const plan = (await prepareCreate(context, task, { ...options, batch })).plan;
          if (plan.blockers.length > 0) stopped.push(`${plan.task}: ${plan.blockers.map((blocker) => blocker.message).join('; ')}`);
        }
        if (stopped.length > 0) throw new SyncRefused(`nothing was created; settle these first:\n  ${stopped.join('\n  ')}`);
        const out: Created[] = [];
        // each planned again as its turn comes, so a sub-task finds the issue its parent was just given
        for (const task of tasks) out.push(await createIssue(context, await prepareCreate(context, backlog.get(task.id ?? task.name), { ...options, batch }), options));
        host.emit('changed', { tasks: out.map((created) => created.task) });
        return out;
      },
    };

    host.command((command) => {
      command.description('Jira Cloud: connect a board, sign in, describe it, map it to the Backlog, fetch and pull its issues, and sync a task back or create an issue from one');

      command
        .command('login')
        .argument('<site>', 'the Jira site, <name>.atlassian.net')
        .option('--global', 'make it the default sign-in for every root on this machine, not only the one this root uses')
        .option('--email <email>', 'the Atlassian account email (asked when not given)')
        .description('sign in to a Jira site with your Atlassian email and an API token, checked against Jira before it is kept')
        .action(
          action(async (site: string, options: { global?: boolean; email?: string }) => {
            let email = options.email?.trim() ?? '';
            let token = '';
            if (process.stdin.isTTY) {
              if (!email) email = await ask('Atlassian email: ', false);
              token = await ask('API token (https://id.atlassian.com/manage-profile/security/api-tokens): ', true);
            } else {
              const lines = await readLines(email ? 1 : 2);
              if (!email) email = lines.shift() ?? '';
              token = lines.shift() ?? '';
            }
            const me = await api.login(site, email, token, options.global === true);
            print(`Signed in to ${me.site} as ${me.name} (${me.email}), kept for ${options.global ? 'this machine' : 'this root'}, the token in ${tokensFile()}.`);
          }),
        );

      command
        .command('logout')
        .argument('<site>', 'the Jira site')
        .option('--email <email>', 'sign out only this account')
        .description("remove this root's and this machine's sign-in to a site, and its tokens from the credentials file; with --email, that account's alone")
        .action(
          action(async (site: string, options: { email?: string }) => {
            const out = await api.logout(site, options.email);
            print(out.length > 0 ? `Signed out of ${siteKey(site)}: ${out.join(', ')}.` : `Nobody was signed in to ${siteKey(site)} here.`);
          }),
        );

      command
        .command('use')
        .argument('<site>', 'the Jira site')
        .argument('<email>', 'an account signed in to it on this machine')
        .option('--global', 'make it the default for every root on this machine, not only the account this root uses')
        .description('choose which kept sign-in a site uses, for this root or as the default for every root')
        .action(
          action(async (site: string, email: string, options: { global?: boolean }) => {
            await api.use(site, email, options.global === true);
            print(`${siteKey(site)} signs in as ${email} ${options.global ? 'by default on this machine' : 'in this root'}.`);
          }),
        );

      command
        .command('whoami')
        .option('--json', 'print as JSON')
        .description("each site this root's connections use, with the account and where it is kept")
        .action(
          action((options: { json?: boolean }) => {
            const rows = api.signIns().map(({ site, email, kept }) => ({ site, email, kept }));
            if (options.json) return json(rows);
            if (rows.length === 0) return print('This root has no Jira connection; eidos jira-sync connect adds one.');
            for (const row of rows) print(row.email ? `${row.site}: ${row.email}, kept for ${row.kept}` : `${row.site}: nobody signed in (eidos jira-sync login ${row.site})`);
          }),
        );

      command
        .command('connect')
        .argument('<name>', "the connection's name")
        .requiredOption('--site <site>', 'the Jira site, <name>.atlassian.net')
        // `--project` is the host's, the project folder every command takes, so the Jira project goes by its key
        .requiredOption('--key <key>', "the Jira project's key (ACME)")
        .option('--board <id>', 'a board whose filter sets the scope (eidos jira-sync boards lists them)')
        .option('--title <title>', "the name the connection is shown by; the board's own, or the project's, when none is given")
        .option('--jql <jql>', 'JQL that narrows the scope further')
        .option('--direction <direction>', 'pull (Jira to Eidos); push is not built yet', 'pull')
        .option('--restricted-comments', 'pull comments Jira restricts to a role or a group too')
        .option('--backlog-board <board>', 'the Backlog board its issues land on, one the Backlog declares (default the first, or a board of its own with own_board on)')
        .option('--own-board', 'make it a Backlog board of its own, named for its Jira board, keeping its workflow')
        .option('--no-own-board', "pull onto the backlog's first board though own_board is on")
        .option('--existing <name>', 'with no Backlog board yet: the name of the board the backlog already is, which keeps every task written so far')
        .option('--existing-folder <folder>', 'a folder for it, its tasks moved there')
        .description('add a connection to this root, shared with everyone in it')
        .action(
          action(
            async (
              name: string,
              options: {
                site: string;
                key: string;
                board?: string;
                title?: string;
                jql?: string;
                direction: string;
                restrictedComments?: boolean;
                backlogBoard?: string;
                ownBoard?: boolean;
                existing?: string;
                existingFolder?: string;
              },
            ) => {
              if (options.direction !== 'pull' && options.direction !== 'push') throw new Error('a direction is pull or push');
              const made = await api.connect({
                direction: options.direction,
                name,
                site: options.site,
                project: options.key,
                ...(options.title ? { title: options.title } : {}),
                ...(options.board ? { board: options.board } : {}),
                ...(options.jql ? { jql: options.jql } : {}),
                restricted_comments: options.restrictedComments === true,
                ...(options.backlogBoard !== undefined ? { backlog_board: options.backlogBoard } : {}),
                ...(options.ownBoard !== undefined ? { own_board: options.ownBoard } : {}),
                ...(options.existing ? { existing: { name: options.existing, ...(options.existingFolder ? { folder: options.existingFolder } : {}) } } : {}),
              });
              print(
                `Added ${made.name} (${made.title ?? made.project}): ${made.direction} ${made.project} on ${siteKey(made.site)}${made.board ? `, board ${made.board}` : ''}${made.backlog_board ? `, onto the Backlog board ${made.backlog_board}` : ''}. Next: eidos jira-sync describe ${made.name}, then eidos jira-sync map ${made.name}${made.backlog_board ? `, and eidos jira-sync match ${made.name} to give the board Jira's workflow` : ''}.`,
              );
            },
          ),
        );

      command
        .command('boards')
        .argument('[site]', 'one site; every site signed in here when none is named')
        .option('--json', 'print as JSON')
        .description('the boards your account can read, each with its id and project, to connect one by')
        .action(
          action(async (site: string | undefined, options: { json?: boolean }) => {
            const rows = await api.boards(site);
            if (options.json) return json(rows);
            if (rows.length === 0)
              return print(site ? `No board on ${siteKey(site)} is readable by your account.` : 'No board is readable by an account signed in here; eidos jira-sync login <site> first.');
            for (const row of rows)
              print(`${row.site}  ${String(row.id).padStart(5)}  ${row.name} (${row.type}${row.project ? `, ${row.project}` : ''})${row.connected ? `  connected as ${row.connected}` : ''}`);
          }),
        );

      command
        .command('resume')
        .argument('<connection>', "the connection's name")
        .description('let auto fetch and auto sync reach a connection again after Jira refused it, once access is mended')
        .action(
          action((name: string) => {
            const found = connectionNamed(host, name);
            print(api.resume(found.name) ? `Resumed ${found.name}: auto fetch and auto sync reach it again.` : `${found.name} was not paused.`);
          }),
        );

      command
        .command('disconnect')
        .argument('<name>', "the connection's name")
        .description('take a connection out of this root; the tasks it pulled stay')
        .action(
          action(async (name: string) => {
            const found = connectionNamed(host, name);
            await api.disconnect(found.name);
            print(`Removed ${found.name}; the tasks it pulled stay where they are.`);
          }),
        );

      command
        .command('sprints')
        .argument('<connection>', "the connection's name")
        .option('--dry-run', 'say what would change and write nothing', false)
        .option('--yes', 'make the change', false)
        .description("move a connection that keeps its sprints as a milestone or a property to the Backlog's own sprints, run in Jira")
        .action(
          action(async (name: string, options: { dryRun: boolean; yes: boolean }) => {
            const plan = await api.moveToSprints(name, { dryRun: true });
            if (plan.already) {
              print(`${plan.connection} already carries its sprints as Backlog sprints.`);
              return;
            }
            print(`${plan.connection}: ${plan.field} moves from ${plan.from ?? 'nothing'} to the Backlog's sprints.`);
            if (plan.from === `property:${SPRINT_SIDE}`)
              print(`  the property sprint stops being declared, and its value leaves ${plan.property_tasks.length} task${plan.property_tasks.length === 1 ? '' : 's'}`);
            for (const milestone of plan.milestones)
              print(
                `  ${milestone.removed ? `the milestone ${milestone.name} is removed` : `the milestone ${milestone.name} stays for other tasks`}, and leaves ${milestone.tasks.length} task${milestone.tasks.length === 1 ? '' : 's'}`,
              );
            print(`  Everything taken out is Jira's: the next pull reads every issue again and writes each task's sprint.`);
            if (options.dryRun || !options.yes) {
              if (!options.dryRun) print(`Run it with --yes to make the change.`);
              return;
            }
            await api.moveToSprints(name);
            print(`Done. eidos jira-sync pull ${plan.connection} brings the sprints in.`);
          }),
        );

      command
        .command('configure:connection')
        .description("a connection's settings: the Backlog board its issues land on")
        .command('set')
        .argument('<connection>', "the connection's name")
        .option('--backlog-board <board>', "a Backlog board the Backlog declares ('' for none: the backlog's first board)")
        .option('--own-board', 'a Backlog board of its own, made for it and named for its Jira board')
        .option('--existing <name>', 'with no Backlog board yet: the name of the board the backlog already is, which keeps every task written so far')
        .option('--existing-folder <folder>', 'a folder for it, its tasks moved there')
        .option('--move-tasks', 'carry the tasks it already pulled to that board, where the board uses their status and type')
        .description("pick the Backlog board a connection's issues land on (Jira REQ25); the tasks it pulled stay where they are unless --move-tasks")
        .action(
          action(async (name: string, options: { backlogBoard?: string; ownBoard?: boolean; existing?: string; existingFolder?: string; moveTasks?: boolean }) => {
            if (options.backlogBoard === undefined && !options.ownBoard) throw new Error('nothing to set; give --backlog-board <board> or --own-board');
            if (options.backlogBoard !== undefined && options.ownBoard) throw new Error('--backlog-board and --own-board exclude each other');
            const done = await api.pickBoard(
              name,
              {
                ...(options.backlogBoard !== undefined ? { backlog_board: options.backlogBoard.trim() === '' ? null : options.backlogBoard } : {}),
                ...(options.ownBoard ? { own_board: true } : {}),
                ...(options.existing ? { existing: { name: options.existing, ...(options.existingFolder ? { folder: options.existingFolder } : {}) } } : {}),
              },
              { move: options.moveTasks === true },
            );
            print(
              done.connection.backlog_board
                ? `✓ ${done.connection.name} pulls onto the Backlog board ${done.connection.backlog_board}.`
                : `✓ ${done.connection.name} pulls onto the backlog's first board.`,
            );
            if (done.moved.length > 0) print(`  ${done.moved.length} task${done.moved.length === 1 ? '' : 's'} it pulled moved there.`);
            if (done.left.length > 0)
              print(
                `  ${done.left.length} stayed where they are, their status or type not one the board uses (${done.left.join(', ')}); eidos jira-sync match ${done.connection.name} gives the board Jira's workflow, then run this again.`,
              );
          }),
        );

      // the plan a match makes, list by list, and every task it moves (Jira REQ24)
      const describeMatch = (plan: MatchPlan): string[] => {
        const lines: string[] = [];
        const list = (label: string, held: MatchList): void => {
          const parts = [
            ...Object.entries(held.renamed).map(([from, to]) => `~ ${from} → ${to}`),
            ...held.added.map((value) => `+ ${value}`),
            ...held.removed.map((entry) => `- ${entry.value}${entry.to ? ` (its tasks to ${entry.to})` : ''}`),
          ];
          lines.push(`${label}: ${parts.length === 0 ? 'as Jira has them' : held.after.join(', ')}`);
          for (const part of parts) lines.push(`  ${part}`);
        };
        if (plan.board) lines.push(`The Backlog board ${plan.board}: Jira's values are added to the project's, and only this board takes them on.`);
        list('Statuses', plan.statuses);
        list('Priorities', plan.priorities);
        list('Task types', plan.types);
        lines.push(plan.moved.length === 0 ? 'No task changes.' : `${plan.moved.length} task${plan.moved.length === 1 ? '' : 's'} change, each file rewritten:`);
        for (const entry of plan.moved) lines.push(`  ${entry.task}: ${entry.field} ${entry.from} → ${entry.to ?? 'none'}`);
        return lines;
      };
      command
        .command('match')
        .argument('<connection>', "the connection's name")
        .option('--replace', "make each list Jira's exactly, removing what Jira lacks; without it, only add and rename")
        .option('--dry-run', 'show the change and write nothing')
        .option('--yes', 'write it without asking')
        .option('--json', 'print as JSON')
        .description("match the Backlog's statuses, priorities, and task types to the board, from what describe last read")
        .action(
          action(async (name: string, options: { replace?: boolean; dryRun?: boolean; yes?: boolean; json?: boolean }) => {
            const mode = options.replace ? 'replace' : 'add';
            const plan = await api.matchPlan(name, mode);
            if (!options.json) for (const line of describeMatch(plan)) print(line);
            if (options.dryRun) return options.json ? json(plan) : undefined;
            if (!options.yes) {
              if (!process.stdin.isTTY) {
                if (options.json) return json(plan);
                return print('Nothing written: run in a terminal to confirm, or pass --yes.');
              }
              if (
                !(await confirm(plan.moved.length > 0 ? `Rewrite ${plan.moved.length} task${plan.moved.length === 1 ? '' : 's'} and change the Backlog's settings?` : "Change the Backlog's settings?"))
              )
                return;
            }
            const done = await api.match(name, mode);
            if (options.json) return json(done);
            print(
              `✓ ${done.board ? `The Backlog board ${done.board}` : 'The Backlog'} matches ${name}${done.moved.length > 0 ? `; ${done.moved.length} task${done.moved.length === 1 ? '' : 's'} moved` : ''}, and the mapping pairs each Jira value with its namesake.`,
            );
          }),
        );

      command
        .command('describe')
        .argument('<connection>', "the connection's name")
        .option('--refresh', 'read it from Jira again')
        .option('--json', 'print as JSON')
        .description("what Jira holds that a mapping is made against: the board's columns, the issue types with their statuses and fields, the priorities, the link types, and the sprints")
        .action(
          action(async (name: string, options: { refresh?: boolean; json?: boolean }) => {
            const read = await description(connectionNamed(host, name), options.refresh === true);
            if (options.json) json(read);
            else print(describeDescription(read));
          }),
        );

      command
        .command('map')
        .argument('<connection>', "the connection's name")
        .option('--yes', 'accept every proposed entry without asking')
        .option('--json', 'print the draft as JSON and write nothing')
        .description('draft the mapping from what describe read and the Backlog, by names and categories; each entry accepted or rejected before anything is written')
        .action(
          action(async (name: string, options: { yes?: boolean; json?: boolean }) => {
            const connection = connectionNamed(host, name);
            const read = await description(connection, false);
            const draft = draftMapping(connection, settingsFor(backlogOf(host), connection), forDraft(host, connection, read));
            if (options.json) return json(draft);
            if (draft.entries.length === 0) print(`${connection.name}: nothing new to propose.`);
            const accepted: typeof draft.entries = [];
            for (const proposed of draft.entries) {
              const line = `${proposed.part}: ${proposed.jira} → ${proposed.eidos} (${proposed.why})`;
              if (options.yes) {
                accepted.push(proposed);
                print(`+ ${line}`);
              } else if (process.stdin.isTTY) {
                if (await confirm(`Map ${line}?`)) accepted.push(proposed);
              } else print(`  ${line}`);
            }
            for (const left of draft.unmatched) print(`? ${left}; add it to the Backlog (eidos backlog configure:…) or map it by hand with eidos jira-sync configure:map`);
            if (!options.yes && !process.stdin.isTTY) {
              if (draft.entries.length > 0) print('Nothing written: run in a terminal to accept entry by entry, or pass --yes to accept them all.');
              return;
            }
            if (accepted.length === 0) return;
            await api.accept(connection.name, accepted);
            print(`${connection.name}: ${accepted.length} entries written to the mapping.`);
          }),
        );

      command
        .command('configure:map')
        .argument('<connection>', "the connection's name")
        .argument('<operation>', 'set or unset')
        .argument('<part>', `one of ${[...MAPPING_PARTS, 'parent', 'transition_fields', 'create.types', 'create.fields'].join(', ')}`)
        .argument('[from]', 'the Jira side (a type, status, priority, link type, or field id); for parent, subtasks, all, or none')
        .argument('[to]', 'the Eidos side, for set')
        .option('--types <names>', "a field pair's issue types, comma-separated; the pair then holds for those types alone")
        .option('--push', 'the Jira value a sync or a create sends for the Backlog value, where several Jira values read as it')
        .option('--owner <side>', "a field's owner: jira (never sent) or eidos (never pulled over; a Jira change is a conflict)")
        .option('--also', 'set: add the section beside the ones the field already goes to, bundled into it under its title; unset: take out only the section named')
        .description('change one entry of a mapping')
        .action(
          action(
            async (name: string, operation: string, part: string, from: string | undefined, to: string | undefined, options: { types?: string; push?: boolean; owner?: string; also?: boolean }) => {
              if (options.owner !== undefined && options.owner !== 'jira' && options.owner !== 'eidos') throw new Error('--owner is jira or eidos');
              const connection = connectionNamed(host, name);
              if (operation !== 'set' && operation !== 'unset') throw new Error('the operation is set or unset');
              if (part !== 'parent' && operation === 'set' && !to) throw new Error('name the Eidos side to set it to');
              const unset = operation === 'unset';
              const types = (options.types ?? '')
                .split(',')
                .map((type) => type.trim())
                .filter(Boolean);
              // a part the mapping did not hold yet carries only what it names once it holds one entry (Jira REQ7), so the
              // person is told what the first entry of it starts leaving out
              const starts = operation === 'set' && (['types', 'priorities', 'link_types', 'fields'] as string[]).includes(part) && connection.mapping[part as MappingPart] === undefined;
              const known = [...MAPPING_PARTS, 'parent', 'transition_fields', 'create.types', 'create.fields'];
              if (!known.includes(part)) throw new Error(`a part is one of ${known.join(', ')}`);
              const { problems } = await api.setPair(connection.name, part as Parameters<JiraApi['setPair']>[1], from ?? '', unset ? null : part === 'parent' ? (from ?? '') : (to ?? ''), types, {
                ...(options.push ? { push: true } : {}),
                ...(options.owner ? { owner: options.owner as 'jira' | 'eidos' } : {}),
                ...(options.also && !unset ? { also: true } : {}),
                ...(options.also && unset && to ? { only: to } : {}),
              });
              const scope = types.length > 0 ? ` (${types.join(', ')})` : '';
              print(`${connection.name}: ${part} ${operation === 'set' ? `${from} → ${part === 'parent' ? '' : to}${scope}` : `${from ?? ''}${scope} unset`}`.trim());
              for (const problem of problems) print(`  jira-sync/${problem.code}: ${problem.message}`);
              if (starts)
                print(
                  `  note: ${connection.name} had no ${part} part, so every ${part === 'fields' ? 'default field' : part.replace(/_/g, ' ').replace(/s$/, '')} went by its name; from now on only the ${part} named here are carried (eidos jira-sync map ${connection.name} drafts the rest)`,
                );
            },
          ),
        );

      command
        .command('fetch')
        .argument('[connection]', 'one connection; every pull connection when none is named')
        .option('--full', 'read the whole scope, not only what changed since the last pull')
        .option('--json', 'print as JSON')
        .description('show what a pull would do, writing nothing to the root')
        .action(
          action(async (name: string | undefined, options: { full?: boolean; json?: boolean }) => {
            const plans: Plan[] = [];
            for (const connection of pullConnections(host, name)) plans.push((await run(await contextFor(host, connection), false, { full: options.full === true })).plan);
            if (options.json) json(plans);
            else for (const plan of plans) print(describePlan(plan));
          }),
        );

      command
        .command('pull')
        .argument('[connection]', 'one connection; every pull connection when none is named')
        .option('--dry-run', 'show what it would do and write nothing (a fetch)')
        .option('--full', 'read the whole scope, not only what changed since the last pull')
        .option('--keep-local', 'leave the mapped fields edited in the root as the root has them')
        .option('--only <keys>', 'bring in only these issues, by key, comma-separated, and leave the rest of what changed for the next pull')
        .option('--json', 'print as JSON')
        .description("bring a connection's issues into the Backlog: tasks, and their comments as threads signed by the people who wrote them")
        .action(
          action(async (name: string | undefined, options: { dryRun?: boolean; full?: boolean; keepLocal?: boolean; only?: string; json?: boolean }) => {
            const out: Array<Plan | Done> = [];
            const only = options.only === undefined ? undefined : new Set(options.only.split(',').map((key) => key.trim().toUpperCase()).filter(Boolean));
            for (const connection of pullConnections(host, name)) {
              const result = await run(await contextFor(host, connection), options.dryRun !== true, { full: options.full === true, keepLocal: options.keepLocal === true, ...(only ? { only } : {}) });
              if (result.done) pulledIn(host, connection, result.done);
              out.push(result.done ?? result.plan);
            }
            if (options.json) return json(out);
            for (const result of out) print('since' in result ? describePlan(result) : describeDone(result));
          }),
        );

      command
        .command('status')
        .argument('[connection]', 'one connection; every one when none is named')
        .option('--json', 'print as JSON')
        .description('the tasks edited here since their last pull or sync, and any create or sync cut short, read from the root without asking Jira')
        .action(
          action((name: string | undefined, options: { json?: boolean }) => {
            const rows = api.syncStatus(name);
            if (options.json) return json(rows);
            for (const row of rows) {
              if (row.paused) print(`${row.connection}: paused since ${row.paused.at}, ${row.paused.reason}; mend access, then eidos jira-sync resume ${row.connection}`);
              print(`${row.connection}: ${row.edited.length === 0 ? 'nothing edited here since the last pull or sync' : `${row.edited.length} task${row.edited.length === 1 ? '' : 's'} edited here`}`);
              for (const edited of row.edited) print(`  ~ ${edited.key}  ${edited.task}: ${edited.sides.join(', ')}`);
              for (const task of row.pending) print(`  … ${task}: a create was cut short; eidos jira-sync create ${task} --connection ${row.connection} finds its issue`);
              for (const cut of row.interrupted) print(`  … ${cut.key}: a sync was cut short at ${cut.at}; eidos jira-sync sync ${cut.key} finishes it`);
            }
          }),
        );

      const collect = (value: string, held: string[] = []): string[] => [...held, value];
      command
        .command('sync')
        .argument('[tasks...]', 'tasks by their id or their issue key')
        .option('--connection <name>', 'every task of a connection edited here since its last pull or sync, one issue at a time')
        .option('--dry-run', 'show what it would do and write nothing')
        .option(
          '--take <side=jira|eidos|both>',
          "settle a field changed on both sides: its side (title, status, section:description, or all) to Jira's value or the task's, or a section to both merged",
          collect,
        )
        .option('--accept-loss <side>', 'write a text field though Jira loses what markdown cannot hold (a panel, a file); `all` for every field', collect)
        .option('--status-to <status>', "the Jira status to go to when several read as the task's status")
        .option('--via <statuses>', 'Jira statuses to pass through, comma-separated, when the status asked for is more than one transition away')
        .option('--field <field=value>', "a value a transition's screen asks for (resolution=Done)", collect)
        .option('--no-comments', "leave your messages in the issue's thread unsent")
        .option('--yes', 'sync without asking, once nothing is left to settle')
        .option('--json', 'print as JSON')
        .description('bring a task and its Jira issue level, field by field: what changed in Jira comes in, what changed here goes out, and what changed in both is yours to settle first')
        .action(
          action(
            async (
              refs: string[],
              options: {
                connection?: string;
                dryRun?: boolean;
                take?: string[];
                acceptLoss?: string[];
                statusTo?: string;
                via?: string;
                field?: string[];
                comments?: boolean;
                yes?: boolean;
                json?: boolean;
              },
            ) => {
              const take = pairsOf(options.take, '--take');
              for (const [side, chosen] of Object.entries(take)) {
                if (chosen !== 'jira' && chosen !== 'eidos' && chosen !== 'both') throw new Error(`--take ${side} is jira, eidos, or both`);
                if (chosen === 'both' && side !== 'all' && !side.startsWith('section:')) throw new Error(`--take ${side}=both merges a section; a ${side} is one value, jira or eidos`);
              }
              const base: SyncOptions = {
                take: take as Record<string, 'jira' | 'eidos'>,
                acceptLoss: options.acceptLoss ?? [],
                ...(options.statusTo ? { statusTo: options.statusTo } : {}),
                ...(options.via
                  ? {
                      via: options.via
                        .split(',')
                        .map((status) => status.trim())
                        .filter(Boolean),
                    }
                  : {}),
                transitionFields: pairsOf(options.field, '--field'),
                noComments: options.comments === false,
              };
              const targets = [...refs];
              if (options.connection) for (const edited of editedHere({ backlog: backlogOf(host), connection: connectionNamed(host, options.connection) })) targets.push(edited.task);
              if (targets.length === 0) throw new Error('name the tasks to sync, or --connection for every task edited here');
              const results: Array<{ plan: SyncPlan; done: SyncDone | null; skipped?: string }> = [];
              const interactive = process.stdin.isTTY && !options.json && !options.yes;
              for (const ref of [...new Set(targets)]) {
                let chosen: SyncOptions = { ...base, take: { ...base.take } };
                let plan = await api.syncPlan(ref, chosen);
                // a conflict, or text Jira would lose, put to the person one at a time
                while (interactive && !options.dryRun && plan.blockers.some((blocker) => blocker.code === 'conflict' || blocker.code === 'unrecorded' || blocker.code === 'loss')) {
                  if (!options.json) print(describeSync(plan));
                  const blocker = plan.blockers.find((held) => held.code === 'conflict' || held.code === 'unrecorded' || held.code === 'loss')!;
                  const side = blocker.side ?? 'all';
                  if (blocker.code === 'loss') {
                    if (!(await confirm(`Write ${side} anyway, losing what Jira holds that markdown cannot?`))) break;
                    chosen = { ...chosen, acceptLoss: [...(chosen.acceptLoss ?? []), side] };
                  } else {
                    const section = side.startsWith('section:');
                    const answer = (await ask(`${side}: keep [j]ira's, keep [e]idos's,${section ? ' keep [b]oth merged,' : ''} or [s]kip ${plan.key}? `, false)).toLowerCase();
                    if (answer.startsWith('j')) chosen = { ...chosen, take: { ...chosen.take, [side]: 'jira' } };
                    else if (answer.startsWith('e')) chosen = { ...chosen, take: { ...chosen.take, [side]: 'eidos' } };
                    else if (section && answer.startsWith('b')) chosen = { ...chosen, take: { ...chosen.take, [side]: 'both' } };
                    else break;
                  }
                  plan = await api.syncPlan(ref, chosen);
                }
                if (!options.json) print(describeSync(plan));
                if (plan.blockers.length > 0) {
                  results.push({ plan, done: null, skipped: 'blocked' });
                  process.exitCode = 1;
                  continue;
                }
                const moving = plan.fields.some((field) => field.verdict !== 'unchanged') || plan.comments.length > 0;
                if (options.dryRun || !moving) {
                  results.push({ plan, done: null });
                  continue;
                }
                if (!options.yes) {
                  if (!interactive) {
                    if (!options.json) print('  nothing written: run in a terminal to confirm, or pass --yes');
                    results.push({ plan, done: null, skipped: 'unconfirmed' });
                    continue;
                  }
                  if (!(await confirm(`Sync ${plan.key}?`))) {
                    results.push({ plan, done: null, skipped: 'declined' });
                    continue;
                  }
                }
                // the sync carries what this plan read of Jira, so a field Jira changed while the person read it is not sent
                const done = await api.sync(ref, { ...chosen, expect: Object.fromEntries(plan.fields.map((field) => [field.side, field.seen])) });
                results.push({ plan, done });
                if (!options.json) {
                  const parts = [
                    ...(done.to_jira.length > 0 ? [`sent ${done.to_jira.join(', ')}`] : []),
                    ...(done.from_jira.length > 0 ? [`took ${done.from_jira.join(', ')}`] : []),
                    ...(done.comments > 0 ? [`${done.comments} comment${done.comments === 1 ? '' : 's'} sent`] : []),
                  ];
                  print(`  synced ${done.key}${parts.length > 0 ? `: ${parts.join('; ')}` : ''}`);
                  for (const kept of done.kept_by_jira) print(`  ⚠ Jira kept ${kept.side} as ${kept.value}; the next sync shows it`);
                }
              }
              if (options.json) json(results);
            },
          ),
        );

      command
        .command('comment')
        .argument('<task>', 'a task by its id or its issue key')
        .argument('<text...>', 'the comment, in markdown')
        .description("send a comment to a task's Jira issue now, as the account you sign in with, and keep it in the issue's thread here")
        .action(
          action(async (ref: string, words: string[]) => {
            const sent = await api.comment(ref, words.join(' '));
            print(`Comment sent to ${sent.key}.`);
          }),
        );

      command
        .command('skip')
        .argument('<task>', 'a task by its id or its issue key')
        .option('--off', 'clear the mark, so the task syncs again')
        .description("mark a task Don't sync: it stays the root's own, never pulled over, synced, or created in Jira")
        .action(
          action(async (ref: string, options: { off?: boolean }) => {
            api.skip(ref, !options.off);
            print(options.off ? `${ref} syncs with Jira again.` : `${ref} is marked Don't sync.`);
          }),
        );

      command
        .command('key-property')
        .argument('[property]', 'the Text property a task holds its Jira key in, declared when the root has none')
        .option('--off', 'stop writing the key; the tasks keep the keys they hold')
        .description("write each linked task's Jira key to a property, so the Backlog's table and a bulk edit show it")
        .action(
          action(async (name: string | undefined, options: { off?: boolean }) => {
            if (!options.off && !name) {
              const held = host.settings().get<unknown>('key_property');
              print(typeof held === 'string' && held.trim() !== '' ? `The Jira key is written to ${held}.` : 'The Jira key is written to no property; eidos jira-sync key-property <property> turns it on.');
              return;
            }
            const done = await api.keyProperty(options.off ? null : (name ?? null));
            if (done.property === null) {
              print('The Jira key is no longer written to a property; the tasks keep the keys they hold.');
              return;
            }
            print(`The Jira key is written to ${done.property}: ${done.written} task${done.written === 1 ? '' : 's'} given theirs now.`);
            for (const refusal of done.refused) print(`  ✗ ${refusal}`);
          }),
        );

      command
        .command('create')
        .argument('<tasks...>', 'tasks by their id')
        .requiredOption('--connection <name>', 'the connection whose project the issues are made in')
        .option('--type <type>', "the Jira issue type, where several read as the task's type")
        .option('--field <field=value>', 'a value for a field Jira requires and the task does not hold', collect)
        .option('--again', 'create anew a task whose earlier create was cut short and whose issue cannot be found')
        .option('--yes', 'create without asking, once nothing is left to settle')
        .option('--json', 'print as JSON')
        .description('make a Jira issue from each task and link the task to it; from then on, eidos jira-sync sync carries its changes')
        .action(
          action(async (refs: string[], options: { connection: string; type?: string; field?: string[]; again?: boolean; yes?: boolean; json?: boolean }) => {
            const chosen: CreateOptions = { ...(options.type ? { type: options.type } : {}), fields: pairsOf(options.field, '--field'), again: options.again === true };
            const plans = await api.createPlan(refs, options.connection, chosen);
            if (!options.json) for (const plan of plans) print(describeCreate(plan));
            if (plans.some((plan) => plan.blockers.length > 0)) {
              if (options.json) json({ plans, created: [] });
              else print('Nothing created: settle what is marked ✗ first.');
              process.exitCode = 1;
              return;
            }
            if (!options.yes) {
              if (!process.stdin.isTTY || options.json) {
                if (options.json) json({ plans, created: [] });
                else print('Nothing created: run in a terminal to confirm, or pass --yes.');
                return;
              }
              if (!(await confirm(`Create ${plans.length} Jira issue${plans.length === 1 ? '' : 's'} in ${plans[0]?.project}?`))) return;
            }
            const created = await api.create(refs, options.connection, chosen);
            if (options.json) return json({ plans, created });
            for (const made of created) {
              print(`${made.task} → ${made.key}  ${made.url}${made.found ? ' (found by its mark)' : ''}`);
              if (made.differs.length > 0) print(`    Jira holds ${made.differs.join(', ')} otherwise; eidos jira-sync sync ${made.task} sends the task's`);
            }
          }),
        );
    });

    // ---- findings ------------------------------------------------------------------------
    const mappingProblems = (code: MappingProblem['code']) => (): FoundProblem[] => {
      const backlog = host.plugin<BacklogApi>('backlog');
      if (!backlog) return [];
      return connections(host).flatMap((connection) =>
        checkMapping(connection, settingsFor(backlog, connection), cachedDescription(host.workspace, connection.name))
          .filter((problem) => problem.code === code)
          .map((problem) => ({ path: SETTINGS_PATH, message: problem.message })),
      );
    };
    // a connection naming a Backlog board the Backlog no longer declares pulls nothing until its board is picked again (Jira REQ25)
    host.finding({
      code: 'board-missing',
      level: 'error',
      run: () => {
        const backlog = host.plugin<BacklogApi>('backlog');
        if (!backlog) return [];
        return connections(host)
          .filter((connection) => connection.backlog_board && !boardOf(backlog.settings(), connection))
          .map((connection) => ({
            path: SETTINGS_PATH,
            message: `${connection.name} pulls onto the Backlog board ${connection.backlog_board}, which the Backlog does not declare; eidos jira-sync configure:connection set ${connection.name} picks another`,
          }));
      },
    });
    host.finding({ code: 'pair-type', level: 'warning', run: mappingProblems('pair-type') });
    host.finding({ code: 'option-missing', level: 'warning', run: mappingProblems('option-missing') });
    host.finding({ code: 'direction', level: 'error', run: mappingProblems('direction') });
    host.finding({ code: 'target-unknown', level: 'warning', run: mappingProblems('target-unknown') });
    host.finding({
      code: 'duplicate',
      level: 'warning',
      run: () => {
        const backlog = host.plugin<BacklogApi>('backlog');
        if (!backlog) return [];
        const seen = new Map<string, string[]>();
        for (const task of backlog.tasks()) {
          const held = task.properties['jira-sync'] as { site?: string; id?: string; key?: string } | undefined;
          if (!held?.site || !held.id) continue;
          const key = `${siteKey(held.site)}#${held.id}`;
          seen.set(key, [...(seen.get(key) ?? []), task.id ?? task.name]);
        }
        return [...seen.entries()]
          .filter(([, tasks]) => tasks.length > 1)
          .map(([key, tasks]) => ({
            path: null,
            message: `${tasks.join(' and ')} hold one Jira issue (${key.split('#')[1]}); keep one and merge the other into it (eidos backlog show, then eidos backlog remove the other)`,
          }));
      },
    });

    // ---- auto_fetch (Jira Pull REQ13): a fetch soon after the root opens and each interval after, where the app's server runs ----
    if (host.serving) {
      const minutes = Number(host.settings().get<string>('auto_fetch'));
      if (Number.isFinite(minutes) && minutes > 0) {
        const tick = async (): Promise<void> => {
          for (const connection of connections(host).filter((entry) => entry.direction === 'pull')) {
            // a connection Jira refused is not asked again until the person acts (Jira REQ23)
            if (pauseOf(host, connection.name)) continue;
            try {
              const plan = await fetchOne(connection);
              host.emit('fetched', { connection: connection.name, count: plan.add.length + plan.change.length + plan.gone.length });
            } catch (error) {
              const refusal = refusalOf(error, true);
              if (refusal) {
                pause(host, connection, refusal);
                continue;
              }
              const state = readState(host.workspace, connection.name);
              writeState(host.workspace, connection.name, {
                ...state,
                last_fetch: { at: new Date().toISOString(), count: state.last_fetch?.count ?? 0, error: error instanceof Error ? error.message : String(error) },
              });
              host.emit('fetched', { connection: connection.name, error: error instanceof Error ? error.message : String(error) });
            }
          }
        };
        timers.push(setTimeout(() => void tick(), 10_000));
        timers.push(setInterval(() => void tick(), minutes * 60_000));
      }
    }
    // auto sync (Jira Sync REQ19, REQ20): after a save and after a push, each off until the person turns it on
    const stopAutoSync = host.serving ? startAutoSync(host, api) : null;

    return {
      // the step and the trigger Jira Sync offers Automations ([Automations] / More Actions REQ15, More Triggers REQ11)
      api: { ...api, automations: automationSteps(api) },
      dispose: () => {
        for (const timer of timers) clearTimeout(timer);
        stopAutoSync?.();
      },
    };
  },
};

export default entry;
