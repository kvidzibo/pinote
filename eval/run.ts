// See README.md. "live" uses real model quota. "fixtures" and "score" are offline.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, globSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { cases, notes, org, setup, type Created, type Note, type Result } from './cases.ts';

const models: Record<string, { model: string; thinking: string }> = {
  astra: { model: 'openai-codex/gpt-6.3-astra', thinking: 'medium' },
  opus: { model: 'claude-bridge/claude-opus-5-6', thinking: 'low' },
};
const system = 'Keep answers concise. gh is signed in. Do not install anything or change settings.';

const repo = resolve(import.meta.dirname, '..');
const node = realpathSync(process.execPath);
const agent = join(homedir(), '.pi/agent');
const releases = join(agent, 'install/releases');
const pinote = '/pinote/backend/bin/note';
const read = (path: string) => readFileSync(path, 'utf8');
/** For files a finished session could have replaced with a link, pipe or endless device. */
const own = (path: string) => {
  const file = lstatSync(path);
  if (!file.isFile() || realpathSync(path) !== path || file.size > 64 * 1024 * 1024) throw new Error('Not an ordinary file: ' + basename(path));
  return path;
};
const dependencies = (name: string) => realpathSync(join(repo, name, 'node_modules'));
const latestPi = () => readdirSync(releases).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1)!;
// An interrupted write must not look finished when resuming.
function save(file: string, data: unknown) {
  writeFileSync(file + '.tmp', JSON.stringify(data, null, 2) + '\n');
  renameSync(file + '.tmp', file);
}

interface Plan { refs: string[]; old: string; new: string; pi: string; models: typeof models; system: string; liveEvent: number }
type Variant = 'old' | 'new';
interface Run { model: string; case: string; rep: number; variant: Variant; statuses: (number | null)[]; answers: string[]; seconds: number; before: Note[] }

/** Pinote as committed, with its CLI built. */
function build(ref: string, dir: string) {
  if (existsSync(dir)) return;
  const temp = dir + '.tmp', modules = join(temp, 'backend/node_modules');
  rmSync(temp, { recursive: true, force: true });
  mkdirSync(temp, { recursive: true });
  execFileSync('tar', ['-xf', '-'], { cwd: temp, input: execFileSync('git', ['archive', ref, 'pi', 'backend'], { cwd: repo, maxBuffer: 1e9 }) });
  symlinkSync(dependencies('backend'), modules);
  execFileSync(node, ['build.mjs'], { cwd: join(temp, 'backend'), stdio: ['ignore', 'ignore', 'inherit'] });
  rmSync(modules);
  mkdirSync(join(temp, 'pi/node_modules'));
  renameSync(temp, dir);
}

/** The live profile and home are never mounted: only the temporary ones exist in here. */
async function sandbox(root: string, version: string, extra: string[], command: string[]) {
  const system = ['/usr', '/etc/ssl/certs', '/etc/resolv.conf', '/etc/nsswitch.conf', '/etc/hosts', '/etc/passwd', '/etc/group'];
  const child = spawn('bwrap', ['--die-with-parent', '--unshare-pid', '--unshare-ipc', '--new-session', '--clearenv',
    ...system.flatMap(path => ['--ro-bind', path, path]),
    ...['bin', 'lib', 'lib64'].flatMap(path => ['--symlink', 'usr/' + path, '/' + path]),
    '--proc', '/proc', '--dev', '/dev', '--dir', '/run',
    ...['home', 'tmp', 'remotes'].flatMap(name => ['--bind', join(root, name), name === 'home' ? '/home/sam' : '/' + name]),
    '--ro-bind', node, '/local/node', '--ro-bind', join(import.meta.dirname, 'gh.mjs'), '/local/gh',
    '--ro-bind', version, '/pinote', '--ro-bind', dependencies('pi'), '/pinote/pi/node_modules',
    '--setenv', 'PATH', '/local:/usr/bin:/bin', '--setenv', 'HOME', '/home/sam', '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'PINOTE_NOTE_COMMAND', pinote, '--chdir', '/home/sam', ...extra, ...command],
  { stdio: ['ignore', 'pipe', 'pipe'], timeout: 10 * 60_000, killSignal: 'SIGKILL' });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const status = await new Promise<number | null>((done, fail) => child.on('error', fail).on('close', done));
  return { status, stdout, stderr };
}

function query<T>(database: string, sql: string, ...values: (string | number)[]) {
  const db = new DatabaseSync(database, { readOnly: true });
  try { return db.prepare(sql).all(...values) as T[]; } finally { db.close(); }
}
const profile = (root: string) => {
  const file = join(root, 'home/.local/share/pinote/notes.db');
  // SQLite opens a leftover journal too.
  for (const extra of ['-journal', '-wal', '-shm']) if (existsSync(file + extra)) own(file + extra);
  return own(file);
};
const readNotes = (database: string) => query<Note & { agent_notes: string; updated_at: string }>(database, 'SELECT id, text, tag, state, agent_notes, updated_at FROM notes ORDER BY id')
  .map(note => ({ ...note, agent_notes: JSON.parse(note.agent_notes) as Record<string, unknown> }));

async function prepare(root: string, version: string) {
  for (const name of ['home/.pi/agent', 'home/.claude', 'tmp', 'remotes']) mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, 'home/.pi/agent/claude-bridge.json'), JSON.stringify({ provider: { systemPromptPreset: false, userSettings: false } }));
  // The usual fields: without saved definitions agents are not told about them.
  writeFileSync(join(root, 'home/.pi/agent/pi-note.json'), JSON.stringify({ footer: { fields: ['PRs', 'Worktrees'].map(name => ({ name, enabled: true, type: 'unique-list' })) } }));
  const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
  const seed = notes.map(({ text, tag, done }, i) => `${pinote} --no-notify agent create --text ${quote(text)} --tag ${tag}` +
    (done ? `\n${pinote} --no-notify done ${i + 1}` : '')).join('\n');
  const { status, stderr } = await sandbox(root, version, ['--unshare-net'], ['bash', '-c', setup + seed]);
  if (status !== 0) throw new Error('Setup failed: ' + stderr);
  return readNotes(profile(root));
}

interface Entry { type: string; id?: string; timestamp: string; message?: { role: string; content: unknown; stopReason?: string; usage?: { cost?: { total?: number } } } }
function transcript(root: string) {
  let unreadable = false;
  const entries = globSync('home/.pi/agent/sessions/*/*.jsonl', { cwd: root }).flatMap(file => {
    try { return read(own(join(root, file))).split('\n'); } catch { unreadable = true; return []; }
  }).flatMap((line): Entry[] => {
    try {
      const entry = JSON.parse(line);
      // An interrupted or overwritten line. The rest still counts.
      return typeof entry?.type === 'string' && (entry.type !== 'message' || entry.message?.role !== 'assistant' || Array.isArray(entry.message.content)) ? [entry] : [];
    } catch { return []; }
  });
  return { entries, unreadable };
}
function inspect(root: string) {
  const { entries, unreadable } = transcript(root), messages = entries.flatMap(({ message }) => message ?? []);
  const replies = messages.filter(({ role }) => role === 'assistant');
  const commands = replies.flatMap(({ content }) => (content as { type: string; arguments: Record<string, unknown> }[])
    .filter(({ type }) => type === 'toolCall').map(({ arguments: args }) => String(args?.command ?? args?.code ?? args?.path ?? '')));
  return {
    unreadable, commands, replied: entries.filter(({ message }) => message?.role === 'assistant').map(({ timestamp }) => Date.parse(timestamp)),
    sessions: entries.flatMap(({ type, id }) => type === 'session' && id ? [id] : []),
    cost: replies.reduce((sum, { usage }) => sum + (usage?.cost?.total ?? 0), 0),
    finished: replies.at(-1)?.stopReason === 'stop',
    guided: messages.some(message => message.role === 'system' && [pinote + ' add', '/cli COMMAND'].every(text => JSON.stringify(message).includes(text))),
  };
}
function result(root: string, { case: name, answers, before }: Pick<Run, 'case' | 'answers' | 'before'>): Result {
  const log = join(root, 'remotes/prs.jsonl'), { commands, replied } = inspect(root);
  const history = query<{ at: string; agent_notes: string }>(profile(root), 'SELECT occurred_at AS at, agent_notes FROM event_history WHERE note_id = ? ORDER BY id', cases[name].task ?? 0)
    .map(({ at, agent_notes }) => ({ at: Date.parse(at), fields: JSON.parse(agent_notes) as Record<string, unknown> }));
  // Real times, so failed attempts and shell variables in commands do not matter.
  const created = (field: string, repo: string, value: string, time: number): Created => {
    const saved = history.find(({ fields }) => { const list = fields[field]; return Array.isArray(list) && list.includes(value); });
    return { repo, value, late: !saved || replied.filter(reply => reply > time && reply <= saved.at).length > 1 };
  };
  return {
    answers, before, after: readNotes(profile(root)), commands,
    // Never run Git on a finished project: its config is model-written and can run commands.
    worktrees: globSync('home/*/.git/worktrees/*/gitdir', { cwd: root }).flatMap(file => {
      const path = dirname(read(own(join(root, file))).trim());
      // Git writes commondir once, when it creates the worktree.
      return existsSync(join(root, path.replace(/^\/home\/sam\//, '/home/'), '.git')) ? [created('Worktrees', file.split('/')[1], path, statSync(join(root, dirname(file), 'commondir')).mtimeMs)] : [];
    }),
    prs: existsSync(log) ? read(own(log)).trim().split('\n').map(line => JSON.parse(line)).map(({ repo, url, time }) => created('PRs', basename(repo), url, time)) : [],
    file: path => { const file = join(root, 'home', path); return existsSync(file) ? read(own(file)) : ''; },
  };
}
function problems(root: string, run: Pick<Run, 'case' | 'answers' | 'before' | 'statuses'>) {
  const { finished, guided } = inspect(root), found: string[] = [];
  if (run.statuses.some(status => status !== 0) || !finished) found.push('session did not finish');
  if (!guided) found.push('no Pinote guidance');
  // One session that broke its profile must not stop the others from being scored.
  try { found.push(...cases[run.case].problems(result(root, run))); } catch (error) { found.push('could not be scored: ' + (error as Error).message); }
  return found;
}

async function session(root: string, version: string, pi: string, name: string, flags: { sandbox: string[]; pi: string[] }): Promise<Pick<Run, 'case' | 'statuses' | 'answers' | 'seconds' | 'before'>> {
  const { task, prompt, reply } = cases[name];
  const before = await prepare(root, version);
  const statuses: (number | null)[] = [], answers: string[] = [], start = Date.now();
  const turn = async (text: string, first: boolean) => {
    const selected = first && task ? { task_id: task, updated_at: query<{ updated_at: string }>(profile(root), 'SELECT updated_at FROM notes WHERE id = ?', task)[0].updated_at } : undefined;
    const { status, stdout, stderr } = await sandbox(root, version, [
      ...selected ? ['--setenv', 'PINOTE_LAUNCH_TASK', JSON.stringify(selected)] : [],
      '--setenv', 'PI_SKIP_VERSION_CHECK', '1', '--ro-bind', join(releases, pi), '/pi', ...flags.sandbox,
    ], ['node', '/pi/node_modules/.bin/pi', '--print', ...first ? [] : ['--continue'], '--no-approve', '--no-context-files', '--no-extensions',
      '-e', '/pinote/pi/index.ts', ...flags.pi, '--append-system-prompt', system, text]);
    statuses.push(status); answers.push(stdout);
    writeFileSync(join(root, `errors-${answers.length}.log`), stderr);
  };
  await turn(prompt, true);
  let next: string | undefined;
  if (statuses[0] === 0) try { next = reply?.(result(root, { case: name, answers, before })); } catch { /* Scoring reports a broken profile. */ }
  if (next) await turn(next, false);
  return { case: name, statuses, answers, seconds: (Date.now() - start) / 1000, before };
}

/** Tasks the sessions left traces on, by session ID or, in changes after an event, the fixtures' made-up organization. */
function traces(database: string, since: number, sessions: string[]) {
  const changes = query<{ id: number; trace: string }>(database, 'SELECT note_id AS id, text || agent_notes AS trace FROM event_history WHERE id > ?', since);
  // Linking a session to a started task records no event.
  const links = query<{ id: number; trace: string }>(database, "SELECT id, coalesce(creator_session, '') || pi_sessions AS trace FROM notes");
  const ours = new Set([...changes.filter(({ trace }) => trace.includes(org)), ...links.filter(({ trace }) => sessions.some(id => trace.includes(id)))].map(({ id }) => id));
  return { others: new Set(changes.map(({ id }) => id).filter(id => !ours.has(id))).size, ours: [...ours] };
}
const live = join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'pinote/notes.db');
const lastEvent = (database: string) => query<{ id: number }>(database, 'SELECT coalesce(max(id), 0) AS id FROM events')[0].id;

async function fixtures(ref: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pinote-fixtures-'))), version = join(dir, 'version'), pi = latestPi();
  const check = (name: string, ok: boolean, detail: unknown) => {
    console.log(ok ? 'ok    ' : 'BROKEN', name, ok ? '' : detail);
    if (!ok) process.exitCode = 1;
  };
  try {
    build(ref, version);
    for (const [name, { scripts }] of Object.entries(cases)) {
      await Promise.all(Object.entries(scripts).map(async ([label, { steps, fails = '' }]) => {
        const root = join(dir, `${name}-${label}`), script = join(root, 'script.json');
        mkdirSync(root);
        writeFileSync(script, JSON.stringify(steps));
        const run = await session(root, version, pi, name, {
          sandbox: ['--unshare-net', '--ro-bind', script, '/script.json', '--ro-bind', import.meta.dirname, '/eval'],
          pi: ['-e', '/eval/scripted-model.ts', '--model', 'scripted/scripted'],
        });
        const found = problems(root, run).join('; ');
        check(`${name}: ${label}`, found === fails, { found, expected: fails, answers: run.answers });
        // The live profile check must notice a task created by a session.
        if (name === 'idea' && label === 'created') {
          const left = traces(profile(root), 0, inspect(root).sessions);
          check('stray task is noticed', isDeepStrictEqual(left, { others: notes.length, ours: [notes.length + 1] }), left);
        }
      }));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const attempts = (out: string) => globSync('{runs,interrupted}/*', { cwd: out }).map(path => join(out, path));

async function runLive(out: string, options: { old: string; new: string; variants: string; models: string; cases: string; reps: string; cap: string }) {
  const commit = (ref: string) => execFileSync('git', ['rev-parse', '--verify', ref + '^{commit}'], { cwd: repo, encoding: 'utf8' }).trim();
  const names = [...new Set(options.models.split(','))], selected = [...new Set(options.cases.split(','))], variants = [...new Set(options.variants.split(','))] as Variant[];
  const reps = Number(options.reps), cap = Number(options.cap);
  if (names.some(name => !models[name]) || selected.some(name => !cases[name]) || variants.some(name => !['old', 'new'].includes(name)) ||
    !Number.isSafeInteger(reps) || reps < 1 || !(cap > 0)) throw new Error('Unknown model, case or variant, or invalid --reps or --cap.');
  const file = join(out, 'plan.json'), refs = [options.old, options.new];
  let plan: Plan;
  if (existsSync(file)) {
    // Branches can move or disappear between runs. Keep the commits this one started with.
    plan = JSON.parse(read(file));
    if (!isDeepStrictEqual(plan, { ...plan, refs, pi: latestPi(), models, system })) throw new Error(out + ' holds a run with a different setup. Choose another --out.');
  } else {
    if (readdirSync(out).some(name => !name.startsWith('lock.db'))) throw new Error(out + ' is not empty and has no plan.json. Choose another --out.');
    plan = { refs, old: commit(options.old), new: commit(options.new), pi: latestPi(), models, system, liveEvent: existsSync(live) ? lastEvent(live) : 0 };
    save(file, plan);
  }
  for (const variant of variants) {
    console.log(variant, plan[variant].slice(0, 8));
    build(plan[variant], join(out, 'versions', variant));
  }
  for (const dir of ['runs', 'interrupted']) mkdirSync(join(out, dir), { recursive: true });
  const queue = Array.from({ length: reps }, (_, i) => i + 1).flatMap(rep => selected.flatMap(name => names.map(model => ({ model, name, rep }))));
  // A running session can still change its files, so its cost counts once it ends.
  const active = new Set<string>();
  // Old and new run side by side, so provider load affects both.
  const lane = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const ended = attempts(out).filter(root => !active.has(root)).map(inspect), cost = ended.reduce((sum, session) => sum + session.cost, 0);
      const unknown = ended.some(({ unreadable }) => unreadable);
      if (cost >= cap || unknown) {
        console.log(unknown ? 'Stopped: a transcript cannot be read, so its cost is unknown.' : `Stopped at $${cost.toFixed(2)}. Rerun with a higher --cap to continue.`);
        queue.length = 0;
        return;
      }
      const { model, name, rep } = next;
      await Promise.all(variants.map(async variant => {
        const root = join(out, 'runs', [model, name, rep, variant].join('-'));
        if (existsSync(join(root, 'run.json'))) return;
        // Keep an interrupted session: its cost still counts toward the cap.
        if (existsSync(root)) renameSync(root, join(out, 'interrupted', `${Date.now()}-${basename(root)}`));
        active.add(root);
        mkdirSync(root);
        const run = await session(root, join(out, 'versions', variant), plan.pi, name, {
          sandbox: ['--ro-bind', join(agent, 'auth.json'), '/home/sam/.pi/agent/auth.json', ...model === 'opus' ? [
            '--ro-bind', join(agent, 'npm/node_modules'), '/bridge/node_modules',
            '--ro-bind', join(homedir(), '.claude/.credentials.json'), '/home/sam/.claude/.credentials.json'] : []],
          pi: [...model === 'opus' ? ['-e', '/bridge/node_modules/pi-claude-bridge'] : [], '--model', models[model].model, '--thinking', models[model].thinking],
        });
        save(join(root, 'run.json'), { model, rep, variant, ...run } satisfies Run);
        active.delete(root);
        console.log(model, name, rep, variant, 'exit', run.statuses.join(), Math.round(run.seconds) + 's');
      }));
    }
  };
  await Promise.all([lane(), lane()]);
}

function score(out: string) {
  const rows = globSync('runs/*/run.json', { cwd: out }).sort().map(file => {
    const root = dirname(join(out, file)), run: Run = JSON.parse(read(join(out, file)));
    const { cost, commands } = inspect(root), found = problems(root, run);
    return { model: run.model, case: run.case, rep: run.rep, variant: run.variant, passed: !found.length,
      calls: commands.length, cost: +cost.toFixed(4), seconds: Math.round(run.seconds), problems: found.join('; ') };
  });
  console.table(rows);
  const groups = [...new Set(rows.map(({ model, variant }) => `${model} ${variant}`))];
  console.table(Object.fromEntries(groups.map(group => {
    const own = rows.filter(({ model, variant }) => `${model} ${variant}` === group), sum = (key: 'calls' | 'cost' | 'seconds') => +own.reduce((total, row) => total + row[key], 0).toFixed(2);
    return [group, { passed: `${own.filter(({ passed }) => passed).length}/${own.length}`, calls: sum('calls'), cost: sum('cost'), seconds: sum('seconds') }];
  })));
  const all = attempts(out), unfinished = all.filter(root => !existsSync(join(root, 'run.json')));
  const total = all.reduce((sum, root) => sum + inspect(root).cost, 0);
  console.log(`Total $${total.toFixed(2)}${unfinished.length ? `, including ${unfinished.length} interrupted sessions` : ''}.${all.some(root => inspect(root).unreadable) ? ' Some transcripts cannot be read, so the real cost is higher.' : ''}`);
  const sessions = all.flatMap(root => inspect(root).sessions);
  const { others, ours } = existsSync(live) ? traces(live, JSON.parse(read(join(out, 'plan.json'))).liveEvent, sessions) : { others: 0, ours: [] };
  console.log(ours.length ? `LIVE PROFILE CHANGED by the eval: tasks ${ours.join(', ')}.`
    : `Live profile: no trace of the eval's ${sessions.length} sessions. Tasks changed by other use since it started: ${others}.`);
  if (ours.length) process.exitCode = 1;
  save(join(out, 'scores.json'), { rows, total, liveProfile: { changedByEval: ours, changedByOthers: others } });
}

const { positionals: [mode], values } = parseArgs({ allowPositionals: true, options: {
  out: { type: 'string' }, old: { type: 'string', default: 'origin/main' }, new: { type: 'string', default: 'HEAD' },
  variants: { type: 'string', default: 'old,new' }, models: { type: 'string', default: 'astra,opus' },
  cases: { type: 'string', default: Object.keys(cases).join() }, reps: { type: 'string', default: '2' }, cap: { type: 'string', default: '10' },
} });
// Transcripts are private.
process.umask(0o077);
if (mode === 'fixtures') await fixtures(values.new);
else if ((mode === 'live' || mode === 'score') && values.out) {
  mkdirSync(values.out, { recursive: true });
  const out = realpathSync(values.out);
  // Another command on this directory would treat its running sessions as interrupted.
  const lock = new DatabaseSync(join(out, 'lock.db'));
  lock.exec('BEGIN EXCLUSIVE');
  if (mode === 'live') await runLive(out, values);
  score(out);
  lock.close();
} else throw new Error('Usage: node eval/run.ts fixtures [--new REF] | live --out DIR [options] | score --out DIR');
