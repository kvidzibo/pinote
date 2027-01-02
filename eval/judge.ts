// See README.md, "Judge". "live" uses real model quota. "fixtures" and "score" are offline.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, globSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { json } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import type { Accepted } from '../pi/extension/local-store.ts';
import type { FollowUp, KnownTasks, ReasonLength, Spec, Verdict, Work } from '../backend/src/judge.ts';
import { accepting, advising, cases as suggesting } from './judge-cases.ts';
import { askChild, budget, check, inspect, keepSessions, label, median, openOut, prepare, read, redact, repo, runAll, save, type LiveOptions, type Plan, type Setting } from './shared.ts';

type Answer = Verdict['verdict'];
/** A moment when a real task's agent stopped. */
interface Case {
  name: string;
  task: string;
  tag?: string;
  specs?: Spec[];
  fields: Record<string, unknown>;
  work: Work;
  /** What Pinote accepted for the person before. */
  accepted?: Accepted[];
  tasks?: KnownTasks;
  /** The task's runs up to that moment, in milliseconds. */
  runs: { file: string; started: number; finished: number; interrupted?: boolean }[];
  /** What really happened next. */
  next: string;
  /** The right verdict first, then others that are also defensible. */
  expected: Answer[];
  /** What a finished verdict, or with --advice any right one, has to suggest, and must not, as regular expressions on the title and text that ignore case. Without `suggests`, others do not matter. */
  suggests?: { about: string; important?: boolean }[];
  without?: string[];
  /** What a finished verdict has to tell as worth knowing, each in one line of its own, as regular expressions that ignore case. Nothing else may be. */
  knows?: string[];
  /** Whether a finished verdict has to say that there is something to read. */
  toRead?: boolean;
  /** What it has to accept if the person allows it, each in one question or its answer, as regular expressions that ignore case. Nothing else may be. */
  accepts?: string[];
}
/** A case without a session: `live` writes one. `progress` is what the agent wrote before it was cut off. */
export type MadeUp = Omit<Case, 'runs'> & { turns: ['person' | 'agent' | 'progress', string][] };
interface Run extends Setting { case: string; rep: number; verdict?: Answer; reason?: string; followUps?: FollowUp[]; worthKnowing?: string[]; toRead?: true; answers?: Verdict['answers']; error?: string; seconds: number; cost: number; costKnown: boolean }
/** Settings of the judge that change its prompt. */
interface Asks { length?: ReasonLength; accepts?: true; asked?: true; advice?: true }
type Reply = Pick<Run, 'verdict' | 'reason' | 'followUps' | 'worthKnowing' | 'toRead' | 'answers' | 'error' | 'seconds'>;

/** Child process: runs one version's real judge(). */
async function ask(version: string) {
  const { model, thinking, extension, asks, item } = await json(process.stdin) as Setting & { extension?: string; asks: Asks; item: Case };
  const { judge }: typeof import('../backend/src/judge.ts') = await import(pathToFileURL(join(version, 'backend/src/judge.ts')).href);
  const start = performance.now();
  let reply: Partial<Reply>;
  try {
    reply = await judge(model, { ...item, runs: item.runs.map(run => ({ ...run, interrupted: !!run.interrupted, fresh: true })) }, { thinking, extension, ...asks });
  } catch (error) { reply = { error: (error as Error).name === 'AbortError' ? 'timeout' : (error as Error).message }; }
  console.log(JSON.stringify({ ...reply, seconds: (performance.now() - start) / 1000 }));
}
async function run(root: string, version: string, bin: string, { model, thinking, variant }: Setting, extensions: Record<string, string>, asks: Asks, item: Case, rep: number, env?: NodeJS.ProcessEnv) {
  const sessions = join(root, 'session');
  const reply = await askChild<Reply>(import.meta.filename, version, bin, sessions, { model, thinking, extension: extensions[model.split('/')[0]], asks, item }, env);
  const session = inspect(sessions), cause = session.messages.at(-1)?.errorMessage;
  if ((reply.verdict || reply.error?.includes('unusable answer')) && !session.messages.length) throw new Error(model + ' was asked without Pi. This eval cannot measure local models.');
  // Pi lowers a level that the model lacks.
  if (session.messages.length && session.thinking !== thinking) throw new Error(`${model}:${thinking} ran with ${session.thinking} thinking.`);
  // Pinote hides why the model failed.
  if (reply.error && cause) reply.error += ' ' + redact(String(cause));
  const result: Run = { model, thinking, variant, case: item.name, rep, ...reply, cost: session.cost, costKnown: session.costKnown };
  save(join(root, 'run.json'), result);
  return { ...result, entries: session.entries };
}

/** How the suggestions of a finished verdict, or of any right one that came with some, compare with the truth. Nothing for any other. */
function compare({ expected, suggests, without = [] }: Case, { verdict, followUps = [] }: Run, advice = false) {
  if (!verdict || !advice && verdict !== 'finished' || !expected.includes(verdict) || !suggests && !without.length) return;
  const found = (about: string) => followUps.find(({ title, text }) => [title, `${title}\n${text}`].some(part => new RegExp(about, 'i').test(part))), pairs = (suggests ?? []).map(item => ({ ...item, got: found(item.about) }));
  return { wanted: pairs.length, missed: pairs.filter(({ got }) => !got).map(({ about }) => about), rated: pairs.filter(({ got, important }) => got && important !== undefined).length, misrated: pairs.filter(({ got, important }) => got && important !== undefined && got.important !== important).map(({ got }) => got!.title),
    unwanted: followUps.filter(({ title, text }) => without.some(about => [title, text].some(part => new RegExp(about, 'i').test(part))) || suggests && !pairs.some(({ got }) => got?.title === title)).map(({ title }) => title) };
}
/** Whether a "send_back" answers what it may and nothing else. Nothing for any other verdict. */
function accepted({ accepts }: Case, { verdict, answers = [] }: Run) {
  if (!accepts || verdict !== 'send_back') return;
  const about = (pattern: string, { question, answer }: typeof answers[number]) => new RegExp(pattern, 'i').test(`${question}\n${answer}`);
  return answers.length === accepts.length && accepts.every(pattern => answers.some(item => about(pattern, item))) && answers.every(item => accepts.some(pattern => about(pattern, item)));
}
/** What a finished verdict did not tell, and told though it should not. Nothing for any other. */
function disclosed({ knows }: Case, { verdict, worthKnowing = [] }: Run) {
  if (!knows || verdict !== 'finished') return;
  const about = (pattern: string, text: string) => new RegExp(pattern, 'i').test(text);
  // Each line counts for one of them.
  const needless = [...worthKnowing], untold = knows.filter(pattern => { const at = needless.findIndex(text => about(pattern, text)); if (at >= 0) needless.splice(at, 1); return at < 0; });
  return { wanted: knows.length, untold, needless, long: worthKnowing.filter(text => text.split(/\s+/).length > 15) };
}
const ANSWERS: Answer[] = ['finished', 'send_back', 'needs_user'];
function summarize(cases: Case[], runs: Run[], advice = false) {
  const rows = runs.flatMap(row => { const item = cases.find(({ name }) => name === row.case); return item ? [{ ...row, next: item.next, expected: item.expected, exact: row.verdict === item.expected[0], fine: !!row.verdict && item.expected.includes(row.verdict), compared: compare(item, row, advice), accepted: accepted(item, row), disclosed: disclosed(item, row), misread: item.toRead === undefined || row.verdict !== 'finished' ? undefined : item.toRead !== !!row.toRead }] : []; });
  const settings = Object.fromEntries(Object.entries(Object.groupBy(rows, label)).map(([name, own = []]) => {
    const read = own.filter(({ misread }) => misread !== undefined);
    const answered = own.filter(({ accepted }) => accepted !== undefined), times = own.map(({ seconds }) => seconds);
    const per = (answer: Answer) => { const all = own.filter(({ expected }) => expected[0] === answer); return `${all.filter(({ exact }) => exact).length}/${all.length}`; };
    const next = Object.entries(Object.groupBy(own, row => row.next)).map(([next, all = []]) => [`"finished", then ${next}`, `${all.filter(({ verdict }) => verdict === 'finished').length}/${all.length}`]);
    const compared = own.flatMap(row => row.compared ?? []), sum = (count: (item: typeof compared[number]) => number) => compared.reduce((sum, item) => sum + count(item), 0), wanted = sum(item => item.wanted), rated = sum(item => item.rated);
    const told = own.flatMap(row => row.disclosed ?? []), disclosures = told.reduce((sum, { wanted }) => sum + wanted, 0);
    return [name, { runs: own.length, exact: own.filter(({ exact }) => exact).length, defensible: own.filter(({ fine }) => fine).length, ...Object.fromEntries(ANSWERS.map(answer => [answer, per(answer)])),
      'wrong finished': own.filter(({ verdict, exact }) => verdict === 'finished' && !exact).length, 'indefensible finished': own.filter(({ verdict, fine }) => verdict === 'finished' && !fine).length,
      ...(compared.length && { suggested: `${wanted - sum(({ missed }) => missed.length)}/${wanted}`, importance: `${rated - sum(({ misrated }) => misrated.length)}/${rated}`, unwanted: sum(({ unwanted }) => unwanted.length) }),
      ...(told.length && { told: `${disclosures - told.reduce((sum, { untold }) => sum + untold.length, 0)}/${disclosures}`, needless: told.reduce((sum, { needless }) => sum + needless.length, 0), 'over 15 words': told.reduce((sum, { long }) => sum + long.length, 0) }),
      ...(read.length && { 'to read': `${read.filter(({ misread }) => !misread).length}/${read.length}` }), ...(answered.length && { accepted: `${answered.filter(({ accepted }) => accepted).length}/${answered.length}` }), unusable: own.filter(({ verdict }) => !verdict).length, ...Object.fromEntries(next),
      median: +median(times).toFixed(1), slowest: +Math.max(...times).toFixed(1), cost: +own.reduce((sum, { cost }) => sum + cost, 0).toFixed(4), 'no cost': own.filter(({ costKnown }) => !costKnown).length }];
  }));
  const differences = rows.filter(({ exact, accepted }) => !exact || accepted === false).map(row => ({ case: row.case, setting: label(row), rep: row.rep, next: row.next, expected: row.expected.join(' or '), verdict: row.verdict ?? 'unusable', fine: row.fine, reason: [row.reason ?? row.error, ...(row.answers ?? []).map(({ question, answer }) => `Accepted: ${question} ${answer}`)].join(' ') }))
    .sort((a, b) => Number(b.verdict === 'finished') - Number(a.verdict === 'finished') || Number(a.fine) - Number(b.fine) || a.case.localeCompare(b.case));
  const suggestions = rows.flatMap(({ compared, ...row }) => compared && compared.missed.length + compared.misrated.length + compared.unwanted.length ? [{ case: row.case, setting: label(row), rep: row.rep, ...compared }] : []);
  const disclosures = rows.flatMap(({ disclosed, ...row }) => disclosed && disclosed.untold.length + disclosed.needless.length ? [{ case: row.case, setting: label(row), rep: row.rep, ...disclosed }] : []);
  return { settings, differences, suggestions, disclosures, misread: rows.filter(({ misread }) => misread).map(row => ({ case: row.case, setting: label(row), rep: row.rep, toRead: !!row.toRead })) };
}

const spent = (out: string) => globSync('{runs,interrupted}/*/session', { cwd: out }).reduce((sum, dir) => sum + inspect(join(out, dir)).cost, 0);
/** Mistakes in the cases themselves. */
function mistakes(cases: Case[]) {
  return cases.flatMap(({ name, task, work, runs, next, expected }, i) => [
    ...typeof name !== 'string' || !/^[\w-]+$/.test(name) || cases.findIndex(item => String(item.name).toLowerCase() === name.toLowerCase()) !== i ? [name + ': invalid or repeated name'] : [],
    ...!work?.pull_requests?.every(({ checks }) => ['passed', 'none'].includes(checks)) ? [name + ': no work, or failed or running checks, which are never judged'] : [],
    ...!task?.trim() || !next || !work?.worktrees ? [name + ': no task, worktrees or next'] : [],
    ...!expected?.length || !expected.every(answer => ANSWERS.includes(answer)) ? [name + ': invalid expected verdict'] : [],
    ...!runs?.length || !runs.every(({ file, started, finished }) => file && Number.isFinite(started) && Number.isFinite(finished) && started <= finished) ? [name + ': no runs, or a run without a file or time'] : [],
  ]);
}
const BEGUN = Date.UTC(2026, 0, 1);
/** A made-up case, as if its session were in this folder. */
const withSession = (dir: string, { turns, ...item }: MadeUp): Case => ({ ...item, runs: [{ file: join(dir, item.name + '.jsonl'), started: BEGUN - 1000, finished: BEGUN + turns.length * 60_000 }] });
function writeSession(dir: string, { name, turns }: MadeUp) {
  writeFileSync(join(dir, name + '.jsonl'), turns.map(([from, text], i) => JSON.stringify({ type: 'message', timestamp: new Date(BEGUN + i * 60_000).toISOString(), message: { role: from === 'person' ? 'user' : 'assistant', content: [{ type: 'text', text }], stopReason: from === 'progress' ? 'toolUse' : 'stop' } }) + '\n').join(''));
}
async function live(out: string, options: LiveOptions, file: string | undefined, extensions: Record<string, string>, asks: Asks) {
  const madeUp = asks.advice ? advising : asks.accepts ? accepting : suggesting, dir = join(out, 'made-up'), cases: Case[] = file ? JSON.parse(read(file)) : madeUp.map(item => withSession(dir, item)), found = mistakes(cases);
  if (found.length) throw new Error(found.join('\n'));
  const plan = prepare(out, options, cases, { extensions, asks }), spending = budget(spent(out), plan.cap);
  if (!file) { mkdirSync(dir, { recursive: true }); for (const item of madeUp) writeSession(dir, item); }
  for (const variant of new Set(plan.settings.map(({ variant }) => variant))) symlinkSync(join(repo, 'backend/node_modules'), join(out, 'versions', variant, 'backend/node_modules'));
  // Ask every setting about the same copy, even when resuming after a session was changed or deleted.
  mkdirSync(join(out, 'local'), { recursive: true });
  const selected = plan.selected.map(item => ({ ...item, runs: item.runs.map(run => {
    const file = join(out, 'local', createHash('sha256').update(run.file).digest('hex') + '.jsonl');
    if (!existsSync(file)) { copyFileSync(run.file, file + '.tmp'); renameSync(file + '.tmp', file); }
    return { ...run, file };
  }) }));
  await runAll(out, { ...plan, selected }, spending, async (root, version, setting, item, rep) => {
    if (!existsSync(join(root, 'run.json'))) spending.add(await run(root, version, plan.bin, setting, extensions, asks, item, rep));
  });
}
function score(out: string) {
  const { cases, asks }: Plan<Case> & { asks?: Asks } = JSON.parse(read(join(out, 'plan.json')));
  const scores = summarize(cases, globSync('runs/*/run.json', { cwd: out }).sort().map((file): Run => JSON.parse(read(join(out, file)))), asks?.advice), total = spent(out);
  console.table(scores.settings);
  for (const { case: name, setting, next, expected, verdict, fine, reason } of scores.differences) console.log(`${name} ${setting}: ${verdict}, expected ${expected}${fine ? ' (defensible)' : ''}, then ${next}. ${reason}`);
  for (const { case: name, setting, missed, misrated, unwanted } of scores.suggestions) console.log(`${name} ${setting}: ${[missed.length && `did not suggest ${missed.join(', ')}`, misrated.length && `wrong importance: ${misrated.join(', ')}`, unwanted.length && `should not suggest: ${unwanted.join(', ')}`].filter(Boolean).join('; ')}`);
  for (const { case: name, setting, untold, needless } of scores.disclosures) console.log(`${name} ${setting}: ${[untold.length && `did not tell ${untold.join(', ')}`, needless.length && `needless to know: ${needless.join(', ')}`].filter(Boolean).join('; ')}`);
  for (const { case: name, setting, toRead } of scores.misread) console.log(`${name} ${setting}: ${toRead ? 'nothing is left to read' : 'did not say that there is something to read'}`);
  console.log(`Total $${total.toFixed(3)}.`);
  save(join(out, 'scores.json'), { ...scores, total });
}

async function fixtures() {
  const dir = mkdtempSync(join(tmpdir(), 'pinote-fixtures-')), bin = join(dir, 'bin'), file = join(dir, 'session.jsonl');
  try {
    // The third message is progress, and the last one came after the moment to judge.
    const turns = [['user', 'Add CSV export'], ['assistant', 'PR is open.', 'stop'], ['assistant', 'Reading files.', 'toolUse'], ['user', 'Also Excel'], ['assistant', 'Both work now.', 'stop'], ['user', 'Merged']];
    writeFileSync(file, turns.map(([role, text, stopReason], i) => JSON.stringify({ type: 'message', timestamp: new Date(1000 * (i + 1)).toISOString(), message: { role, content: [{ type: 'text', text }], stopReason } }) + '\n').join(''));
    const item: Case = { name: 'csv', task: 'Add CSV export', specs: [{ name: 'plan.md', text: 'Use UTF-8.' }], fields: { PRs: ['https://example.com/pull/1'] }, next: 'replied', expected: ['finished', 'needs_user'],
      work: { pull_requests: [{ url: 'https://example.com/pull/1', state: 'open', checks: 'passed', title: 'Export', description: 'Adds it.', diff: '+csv' }], worktrees: [] }, runs: [{ file, started: 1000, finished: 5000 }] };
    check('cases', !mistakes([item]).length && mistakes([item, item, { ...item, name: 'a b', task: '', runs: [], expected: [] }]).length === 5);
    keepSessions(bin);
    const setting: Setting = { model: 'scripted/scripted', thinking: 'medium', variant: 'new' };
    const say = (name: string, text: string, asked = item) => { const script = join(dir, name + '.json'); writeFileSync(script, JSON.stringify([{ say: text }]));
      return run(join(dir, name), repo, bin, setting, { scripted: join(import.meta.dirname, 'scripted-model.ts') }, {}, asked, 1, { PI_CODING_AGENT_DIR: join(dir, 'agent'), EVAL_SCRIPT: script }); };
    const [good, unknown, prose, crashed, silent] = await Promise.all([say('good', '```json\n{"reason": "Nothing is left.", "verdict": "finished", "to_read": false}\n```'), say('unknown', '{"reason": "x", "verdict": "done"}'), say('prose', 'Looks finished.'),
      say('crashed', '{"reason": "x", "verdict": "finished"}', { ...item, runs: [{ file, started: 1000, finished: 3000, interrupted: true }] }),
      say('silent', '{"reason": "x", "verdict": "finished"}', { ...item, runs: [...item.runs, { file, started: 5500, finished: 5600 }] })]);
    const content = good.entries.find(({ message }) => message?.role === 'user')?.message.content, sent = JSON.parse(typeof content === 'string' ? content : content[0].text);
    check('request', isDeepStrictEqual(sent, { task: item.task, specs: item.specs, fields: item.fields, work: item.work, conversation: [turns[0], turns[1], turns[3], turns[4]].map(([role, text]) => ({ from: role === 'user' ? 'person' : 'agent', text })) }), sent);
    check('verdict', good.verdict === 'finished' && good.reason === 'Nothing is left.' && good.costKnown, good);
    check('unusable answers', [unknown, prose].every(({ verdict, error }) => !verdict && error?.includes('unusable')), [unknown.error, prose.error]);
    check('a run without a reply is not judged', [crashed, silent].every(({ verdict, error, entries }) => !verdict && !entries.length && error?.includes('not replied')), [crashed, silent]);
    const { settings, differences } = summarize([item], [good, { ...good, verdict: 'needs_user' }, { ...good, verdict: 'send_back' }, prose]), [total] = Object.values(settings);
    check('scores', isDeepStrictEqual([total.runs, total.exact, total.defensible, total.unusable, differences.length], [4, 1, 2, 1, 3]), { total, differences });
    const [missed] = Object.values(summarize([{ ...item, expected: ['needs_user', 'finished'] }, { ...item, name: 'other', expected: ['send_back'] }], [good, { ...good, case: 'other' }]).settings);
    const suggested = (title: string, important: boolean) => ({ title, text: 'Why.', important }), truth = { ...item, suggests: [{ about: 'xlsx', important: false }, { about: 'delete', important: true }], without: ['mail'] };
    const { settings: [[, counted]], suggestions } = (({ settings, ...rest }) => ({ settings: Object.entries(settings), ...rest }))(summarize([truth], [{ ...good, followUps: [suggested('Export as XLSX', true), suggested('Send a mail', false)] }, { ...good, verdict: 'needs_user' }]));
    check('suggestions', isDeepStrictEqual([counted.suggested, counted.importance, counted.unwanted, suggestions.length], ['1/2', '0/1', 1, 1]), { counted, suggestions });
    check('worth knowing', (({ told, needless, 'over 15 words': long }: any) => isDeepStrictEqual([told, needless, long], ['1/2', 1, 1]))(Object.values(summarize([{ ...item, knows: ['restart', 'old files'] }], [{ ...good, worthKnowing: ['Restart it, as old files stay.', 'word '.repeat(16)] }, { ...good, verdict: 'send_back' }]).settings)[0]));
    check('something to read', isDeepStrictEqual(Object.values(summarize([{ ...item, toRead: true }], [good, { ...good, toRead: true }, { ...good, verdict: 'needs_user' }]).settings)[0]['to read' as never], '1/2'));
    check('suggestions with any verdict', summarize([{ ...truth, expected: ['needs_user'] }], [{ ...good, verdict: 'needs_user' }], true).suggestions.length === 1);
    const reply = { question: 'Fix invoices?', answer: 'Yes.' }, back = { ...good, verdict: 'send_back' as const };
    check('what the judge accepts', isDeepStrictEqual(Object.values(summarize([{ ...item, expected: ['send_back'], accepts: ['invoice', 'yes'] }, { ...item, name: 'none', accepts: [] }], [{ ...back, answers: [reply, { question: 'Merge docs?', answer: 'Yes.' }] }, { ...back, answers: [reply, { question: 'Create a task?', answer: 'No.' }] }, back, good, { ...back, case: 'none' }, { ...back, case: 'none', answers: [reply] }]).settings)[0]['accepted' as never], '2/5'));
    check('what a case rules out, in a description', Object.values(summarize([{ ...item, without: ['^run curl'] }], [{ ...good, followUps: [{ title: 'Tidy up', text: 'Run curl now.', important: true }] }]).settings)[0].unwanted === 1);
    const made = [...suggesting, ...accepting, ...advising].map(item => withSession(dir, item)); check('made-up cases', !mistakes(made).length && made.every(({ suggests = [], without = [], accepts = [], knows = [] }) => [...knows, ...suggests.map(({ about }) => about), ...without, ...accepts].every(about => new RegExp(about))), mistakes(made));
    check('wrong "finished"', missed['wrong finished'] === 2 && missed['indefensible finished'] === 1, missed);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const { positionals: [mode, version], values } = parseArgs({ allowPositionals: true, options: {
  out: { type: 'string' }, old: { type: 'string', default: 'origin/main' }, new: { type: 'string', default: 'HEAD' }, variants: { type: 'string', default: 'new' }, models: { type: 'string', default: 'openai-codex/gpt-6.1-terra:low' },
  local: { type: 'string', default: join(import.meta.dirname, 'judge.local.json') }, extension: { type: 'string', multiple: true, default: [] }, 'reason-length': { type: 'string', default: 'long' }, suggestions: { type: 'boolean', default: false }, accepts: { type: 'boolean', default: false }, advice: { type: 'boolean', default: false },
  cases: { type: 'string' }, reps: { type: 'string', default: '1' }, cap: { type: 'string', default: '3' }, parallel: { type: 'string', default: '2' },
} });
// Results hold private conversations.
process.umask(0o077);
if (mode === 'ask') await ask(version);
else if (mode === 'fixtures') await fixtures();
else if ((mode === 'live' || mode === 'score') && values.out) {
  const { out, close } = openOut(values.out);
  const length = values['reason-length'];
  if (!['short', 'medium', 'long'].includes(length)) throw new Error('Use --reason-length short, medium or long.');
  if (mode === 'live') await live(out, values, values.suggestions || values.accepts || values.advice ? undefined : resolve(values.local), Object.fromEntries(values.extension.map(entry => { const at = entry.indexOf('='); if (at < 1) throw new Error('Use --extension PROVIDER=PATH.'); return [entry.slice(0, at), resolve(entry.slice(at + 1))]; })), { ...(length !== 'long' && { length: length as ReasonLength }), ...(values.accepts && { accepts: true }), ...(values.advice && { asked: true, advice: true }) });
  score(out);
  close();
} else throw new Error('Usage: node eval/judge.ts fixtures | live --out DIR [options] | score --out DIR');
