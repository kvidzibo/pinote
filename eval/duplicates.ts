// See README.md, "Duplicate check". "live" uses real model quota. "fixtures" and "score" are offline.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, globSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { json } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { cases as committed, few, many, type Answer, type Case, type Decision } from './duplicate-cases.ts';
import { SNAP_MODEL } from '../backend/src/launch.ts';
import { commit, extract, node, openOut, read, repo, save } from './shared.ts';

type Variant = 'old' | 'new';
interface Setting { model: string; thinking: string; variant: Variant }
interface Reply { decision?: Decision; id?: number; error?: string; seconds: number }
interface Run extends Reply, Setting { case: string; rep: number; answer: string; cost: number; costKnown: boolean }
interface Plan { refs: string[]; old: string; new: string; pi: string; cases: Case[] }

/** USD per input token; output is free. https://docs.subq.ai/using-the-api/models/ */
const SNAP_PRICE = 0.04 / 1e6;
const localCases = join(import.meta.dirname, 'cases.local.json');
const label = ({ model, thinking, variant }: Setting) => `${model}:${thinking} ${variant}`;
const same = (a: Answer, b: Reply) => a[0] === b.decision && a[1] === b.id;

/** Child process: asks one version's real askDecisionModel(), reading the request from stdin. */
async function ask(version: string) {
  const { model, thinking, text, related, open } = await json(process.stdin) as Setting & Case;
  const { askDecisionModel } = await import(pathToFileURL(join(version, 'backend/src/duplicate-check.ts')).href);
  const start = performance.now(), trace: { response?: string; usage?: { input_tokens?: number } } = {};
  let reply: Omit<Reply, 'seconds'>;
  try {
    const { decision, note } = await askDecisionModel(model, text, (related ?? []).map(BigInt), open.map(({ id, tag, title }) => ({ id: BigInt(id), tag, title })), trace, thinking);
    reply = { decision, id: note && Number(note.id) };
  } catch (error) {
    const { name, message, stderr } = error as Error & { stderr?: string };
    // A failed command's message repeats the whole prompt. As in Pinote's log, long tokens mixing letters and digits may be credentials.
    reply = { error: name === 'AbortError' ? 'timeout' : (stderr?.trim() || message.split('\n')[0].slice(0, 200))
      .replace(/(?=[\w~+=-]*\d)(?=[\w~+=-]*[a-z])[\w~+=-]{20,}/gi, '[redacted]').slice(-500) };
  }
  // Snap is asked without Pi, so there is no session to read these from.
  console.log(JSON.stringify({ ...reply, seconds: (performance.now() - start) / 1000, ...model === SNAP_MODEL && { answer: trace.response ?? '', tokens: trace.usage?.input_tokens } }));
}

const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
/** A pi that keeps its session, which holds the cost, and otherwise runs exactly as Pinote asked. */
function keepSessions(dir: string, extra = '') {
  const pi = execFileSync('sh', ['-c', 'command -v pi'], { encoding: 'utf8' }).trim();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'pi'), `#!/bin/sh
for arg do shift; [ "$arg" = --no-session ] || set -- "$@" "$arg"; done
exec ${quote(pi)} --session-dir "$EVAL_SESSIONS" "$@" ${extra}
`, { mode: 0o700 });
}

/** A session's replies, thinking level and reported cost, which leaves something out for a killed or failed request. */
function inspect(root: string) {
  const entries = globSync('*.jsonl', { cwd: root }).flatMap(file => read(join(root, file)).split('\n'))
    .flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
  const messages = entries.flatMap(({ message }) => message?.role === 'assistant' ? [message] : []), costs = messages.map(({ usage }): unknown => usage?.cost?.total);
  const known = costs.filter(cost => typeof cost === 'number');
  return { messages, thinking: entries.findLast(({ type }) => type === 'thinking_level_change')?.thinkingLevel,
    cost: known.reduce((sum, cost) => sum + cost, 0), costKnown: known.length === costs.length && ['stop', 'length'].includes(messages.at(-1)?.stopReason) };
}
async function run(root: string, version: string, bin: string, { model, thinking, variant }: Setting, item: Case, rep: number, env: NodeJS.ProcessEnv = {}): Promise<Run> {
  mkdirSync(root, { recursive: true });
  const child = spawn(node, [import.meta.filename, 'ask', version], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, NODE_NO_WARNINGS: '1', PI_SKIP_VERSION_CHECK: '1', EVAL_SESSIONS: root, PATH: bin + delimiter + process.env.PATH, ...env },
  });
  child.stdin.end(JSON.stringify({ ...item, model, thinking }));
  const { answer, tokens, ...reply } = await json(child.stdout) as Reply & { answer?: string; tokens?: number };
  if (model === SNAP_MODEL) {
    const result = { model, thinking, variant, case: item.name, rep, ...reply, answer: answer ?? '', cost: (tokens ?? 0) * SNAP_PRICE, costKnown: tokens !== undefined };
    save(join(root, 'run.json'), result);
    return result;
  }
  const { messages, thinking: used, cost, costKnown } = inspect(root);
  if (reply.decision && !messages.length) throw new Error(model + ' was asked without Pi. Local models are not supported.');
  // Older versions ignore the thinking level, and Pi lowers one the model lacks.
  if (messages.length && used !== thinking) throw new Error(`${label({ model, thinking, variant })} ran with ${used} thinking.`);
  const result = { model, thinking, variant, case: item.name, rep, ...reply,
    answer: (messages.at(-1)?.content ?? []).map(({ text = '' }) => text).join(''), cost, costKnown };
  save(join(root, 'run.json'), result);
  return result;
}

const outcomes = ['right', 'wrong duplicate', 'wrong overlap', 'missed duplicate', 'missed overlap', 'duplicate as overlap', 'wrong note', 'fallback'] as const;
function judge({ accept }: Case, reply: Reply): typeof outcomes[number] {
  if (!reply.decision) return 'fallback';
  if (accept.some(answer => same(answer, reply))) return 'right';
  const [expected] = accept[0];
  if (reply.decision === 'unique') return `missed ${expected as 'duplicate' | 'overlap'}`;
  if (expected === 'unique') return `wrong ${reply.decision}`;
  if (!accept.some(([, id]) => id === reply.id)) return 'wrong note';
  return reply.decision === 'duplicate' ? 'wrong duplicate' : 'duplicate as overlap';
}

function summarize(cases: Case[], runs: Run[]) {
  const rows = runs.flatMap(row => { const item = cases.find(({ name }) => name === row.case); return item ? [{ ...row, kind: item.kind, outcome: judge(item, row) }] : []; });
  const groups = Object.groupBy(rows, label);
  const settings = Object.fromEntries(Object.entries(groups).map(([name, own = []]) => {
    const times = own.map(({ seconds }) => seconds).sort((a, b) => a - b), byCase = Object.values(Object.groupBy(own, row => row.case)).filter(all => all!.length > 1);
    const middle = times.length >> 1;
    return [name, {
      runs: own.length, ...Object.fromEntries(outcomes.map(outcome => [outcome, own.filter(row => row.outcome === outcome).length])),
      stable: `${byCase.filter(all => all!.every(row => row.decision && row.decision === all![0].decision && row.id === all![0].id)).length}/${byCase.length}`,
      median: +(times.length % 2 ? times[middle] : (times[middle - 1] + times[middle]) / 2).toFixed(1), slowest: +times.at(-1)!.toFixed(1),
      cost: +own.reduce((sum, { cost }) => sum + cost, 0).toFixed(4), 'no cost': own.filter(({ costKnown }) => !costKnown).length,
    }];
  }));
  const kinds = Object.fromEntries(Object.entries(Object.groupBy(rows, ({ kind }) => kind)).map(([kind, all = []]) =>
    [kind, Object.fromEntries(Object.keys(groups).map(name => { const own = all.filter(row => label(row) === name); return [name, `${own.filter(({ outcome }) => outcome === 'right').length}/${own.length}`]; }))]));
  const failures = Object.values(Object.groupBy(rows.filter(({ outcome }) => outcome !== 'right'), row => `${row.case} ${label(row)} ${row.outcome} ${row.error ?? row.decision} ${row.id}`)).map(all => {
    const row = all![0];
    return { case: row.case, setting: label(row), outcome: row.outcome, got: row.error ?? [row.decision, row.id].join(' ').trim(), times: all!.length };
  }).sort((a, b) => a.case.localeCompare(b.case));
  return { settings, kinds, failures };
}

const interrupted = (out: string) => globSync('{runs,interrupted}/*', { cwd: out }).map(name => join(out, name)).filter(root => !existsSync(join(root, 'run.json'))).map(root => inspect(root).cost);
const readRuns = (out: string) => globSync('runs/*/run.json', { cwd: out }).sort().map((file): Run => JSON.parse(read(join(out, file))));
function score(out: string) {
  const { cases }: Plan = JSON.parse(read(join(out, 'plan.json'))), scores = summarize(cases, readRuns(out));
  console.table(scores.settings); console.table(scores.kinds); console.table(scores.failures);
  const lost = interrupted(out), total = [...Object.values(scores.settings).map(({ cost }) => cost), ...lost].reduce((sum, cost) => sum + cost, 0);
  console.log(`Total $${total.toFixed(3)}${lost.length ? `, including ${lost.length} interrupted requests` : ''}.`);
  save(join(out, 'scores.json'), scores);
}

/** Mistakes in the cases themselves. */
function mistakes(cases: Case[]) {
  const found: string[] = [], names = new Set<string>();
  for (const { name, text, accept, related = [], open } of cases) {
    const ids = open.map(({ id }) => id), known = (id: number) => ids.includes(id);
    if (!/^[\w-]+$/.test(name) || names.has(name.toLowerCase())) found.push(name + ': invalid or repeated name');
    names.add(name.toLowerCase());
    if (new Set(ids).size !== ids.length) found.push(name + ': repeated open ID');
    if (open.some(({ id, tag, title }) => !Number.isSafeInteger(id) || tag !== null && typeof tag !== 'string' || typeof title !== 'string' || !title || title.includes('\n') || [...title].length > 200)) found.push(name + ': open task Pinote would not send');
    if (!text.trim() || !accept.length) found.push(name + ': no text or answer');
    if (accept.some(([decision, id]) => decision === 'unique' ? id !== undefined : !['duplicate', 'overlap'].includes(decision) || !known(id))) found.push(name + ': answer names no open task');
    // The new task may follow a closed task, or one with another tag.
    if (!related.every(Number.isSafeInteger)) found.push(name + ': invalid related ID');
  }
  return found;
}
function loadCases(local: boolean): Case[] {
  if (!local) return committed;
  const { open, cases }: { open: Case['open']; cases: Omit<Case, 'kind' | 'open'>[] } = JSON.parse(read(localCases));
  return [...committed, ...cases.map(item => ({ kind: 'local', open, ...item }))];
}

async function live(out: string, options: { old: string; new: string; variants: string; models: string; cases?: string; local: boolean; reps: string; cap: string }) {
  const variants = [...new Set(options.variants.split(','))] as Variant[], names = options.cases?.split(',');
  const settings = variants.flatMap(variant => [...new Set(options.models.split(','))].map((name): Setting => {
    const [, model, thinking] = /^([^/]+\/.+):(off|minimal|low|medium|high|xhigh|max)$/.exec(name) ?? [];
    if (!model || !['old', 'new'].includes(variant)) throw new Error('Use --variants old,new and --models provider/model:thinking.');
    return { model, thinking, variant };
  }));
  const cases = loadCases(options.local), selected = names ? cases.filter(({ name }) => names.includes(name)) : cases;
  const reps = Number(options.reps), cap = Number(options.cap), found = mistakes(cases);
  if (found.length) throw new Error(found.join('\n'));
  if (names && selected.length !== new Set(names).size || !Number.isSafeInteger(reps) || reps < 1 || !(cap > 0)) throw new Error('Unknown case, or invalid --reps or --cap.');
  const file = join(out, 'plan.json'), refs = [options.old, options.new], pi = execFileSync('pi', ['--version'], { encoding: 'utf8' }).trim();
  let plan: Plan;
  if (existsSync(file)) {
    // Branches can move between runs. Keep the commits this one started with.
    plan = JSON.parse(read(file));
    if (!isDeepStrictEqual(plan, { ...plan, refs, pi, cases: JSON.parse(JSON.stringify(cases)) })) throw new Error(out + ' holds a run with a different setup. Choose another --out.');
  } else {
    if (readdirSync(out).some(name => !name.startsWith('lock.db'))) throw new Error(out + ' is not empty and has no plan.json. Choose another --out.');
    plan = { refs, old: commit(options.old), new: commit(options.new), pi, cases };
    save(file, plan);
  }
  const bin = join(out, 'bin');
  keepSessions(bin);
  for (const variant of variants) {
    const version = join(out, 'versions', variant);
    rmSync(version, { recursive: true, force: true });
    extract(plan[variant], version, ['pi', 'backend']);
    console.log(variant, plan[variant].slice(0, 8));
  }
  for (const dir of ['runs', 'interrupted']) mkdirSync(join(out, dir), { recursive: true });
  // Keep interrupted sessions: their cost still counts toward the cap.
  for (const name of readdirSync(join(out, 'runs'))) if (!existsSync(join(out, 'runs', name, 'run.json'))) renameSync(join(out, 'runs', name), join(out, 'interrupted', `${Date.now()}-${name}`));
  let cost = [...readRuns(out).map(item => item.cost), ...interrupted(out)].reduce((sum, value) => sum + value, 0), unknown = 0;
  const queue = Array.from({ length: reps }, (_, i) => i + 1).flatMap(rep => selected.map(item => ({ item, rep })));
  // All settings answer the same case side by side, so provider load affects them alike.
  const lane = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      if (cost >= cap || unknown >= 10) {
        console.log(cost >= cap ? `Stopped at $${cost.toFixed(2)}. Rerun with a higher --cap to continue.` : 'Stopped: 10 requests reported no cost. See the errors below, then rerun to continue.');
        queue.length = 0;
        return;
      }
      const { item, rep } = next;
      await Promise.all(settings.map(async setting => {
        const root = join(out, 'runs', [setting.model, setting.thinking, setting.variant, item.name, rep].map(encodeURIComponent).join('+'));
        if (existsSync(join(root, 'run.json'))) return;
        const result = await run(root, join(out, 'versions', setting.variant), bin, setting, item, rep);
        cost += result.cost;
        if (!result.costKnown) unknown++;
      }));
    }
  };
  await Promise.all([lane(), lane()]);
}

async function fixtures() {
  const check = (name: string, ok: boolean, detail?: unknown) => {
    console.log(ok ? 'ok    ' : 'BROKEN', name, ok ? '' : detail);
    if (!ok) process.exitCode = 1;
  };
  const found = mistakes(loadCases(existsSync(localCases)));
  check('cases', !found.length, found);
  check('long list has 50+ tasks', many.length >= 50, many.length);
  check('mistakes are found', mistakes([{ name: 'a b', kind: '', text: '', accept: [['overlap', 1]], related: [1.5], open: [...few, few[0]] }]).length === 5);

  const item = (...accept: Answer[]): Case => ({ name: 'x', kind: 'x', text: 'x', accept, open: few });
  const either = item(['duplicate', 11], ['overlap', 12]);
  for (const [name, one, decision, id, expected] of [
    ['expected answer', either, 'duplicate', 11, 'right'], ['other accepted answer', either, 'overlap', 12, 'right'],
    ['accepted note, other decision', either, 'duplicate', 12, 'wrong duplicate'], ['softened duplicate', either, 'overlap', 11, 'duplicate as overlap'],
    ['other note', either, 'duplicate', 13, 'wrong note'], ['missed duplicate', either, 'unique', undefined, 'missed duplicate'],
    ['missed overlap', item(['overlap', 11]), 'unique', undefined, 'missed overlap'], ['accepted unique', item(['overlap', 11], ['unique']), 'unique', undefined, 'right'],
    ['blocked', item(['unique']), 'duplicate', 11, 'wrong duplicate'], ['interrupted', item(['unique']), 'overlap', 11, 'wrong overlap'],
    ['no answer', item(['unique']), undefined, undefined, 'fallback'],
  ] as [string, Case, Decision | undefined, number | undefined, string][]) {
    const outcome = judge(one, { decision, id, seconds: 1 });
    check('scorer: ' + name, outcome === expected, { outcome, expected });
  }

  // The working tree's askDecisionModel() with the real Pi and scripted replies.
  const dir = mkdtempSync(join(tmpdir(), 'pinote-fixtures-')), bin = join(dir, 'bin'), agent = join(dir, 'agent'), script = join(dir, 'script.json');
  const setting: Setting = { model: 'scripted/scripted', thinking: 'medium', variant: 'new' };
  try {
    keepSessions(bin, '-e ' + quote(join(import.meta.dirname, 'scripted-model.ts')));
    mkdirSync(agent);
    const runs: Run[] = [];
    for (const [i, [say, decision, id]] of ([
      ['{"decision":"duplicate","task_id":11}', 'duplicate', 11], ['{"decision":"unique","task_id":null}', 'unique'],
      ['{"decision":"duplicate","task_id":999}'], ['It is unique.'],
    ] as [string, Decision?, number?][]).entries()) {
      writeFileSync(script, JSON.stringify([{ say }]));
      const result = await run(join(dir, String(i)), repo, bin, setting, committed[0], i, { PI_CODING_AGENT_DIR: agent, EVAL_SCRIPT: script });
      runs.push(result);
      check('request: ' + say, result.answer === say && result.cost === 0 && result.costKnown && result.decision === decision && result.id === id && !result.error === !!decision, result);
    }
    const { settings, failures } = summarize(committed, runs), [total] = Object.values(settings);
    check('summary', isDeepStrictEqual([total.runs, total.stable, failures.map(({ outcome, times }) => [outcome, times])], [4, '0/1', [['missed duplicate', 1], ['fallback', 1], ['fallback', 1]]]), { total, failures });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const { positionals: [mode, version], values } = parseArgs({ allowPositionals: true, options: {
  out: { type: 'string' }, old: { type: 'string', default: 'origin/main' }, new: { type: 'string', default: 'HEAD' }, variants: { type: 'string', default: 'new' },
  models: { type: 'string', default: ['off', 'low', 'medium'].map(level => 'openai-codex/gpt-6-luna:' + level).join() },
  cases: { type: 'string' }, local: { type: 'boolean', default: false }, reps: { type: 'string', default: '3' }, cap: { type: 'string', default: '2' },
} });
// Results can hold private titles.
process.umask(0o077);
if (mode === 'ask') await ask(version);
else if (mode === 'fixtures') await fixtures();
else if ((mode === 'live' || mode === 'score') && values.out) {
  const { out, close } = openOut(values.out);
  if (mode === 'live') await live(out, values);
  score(out);
  close();
} else throw new Error('Usage: node eval/duplicates.ts fixtures | live --out DIR [options] | score --out DIR');
