// Judge one stop of an ordinary task's agent and save the verdict.
import { execFile } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { judgedContent, judgeSessions, LocalStore, type JudgeStep, type MergedPR, type Verdict } from '../../pi/extension/local-store.ts';
import { fieldItems, type FieldValue } from '../../pi/field-values.ts';
import { reviewLinks } from '../../pi/pull-requests.js';
import { ModelError, providerExtension, type AskProgress } from './ask-model.ts';
import { imageHashes, MARKDOWN } from './images.ts';
import { fileProblem, MISSING, NOT_ATTACHED, type ListedFile } from './listed-files.ts';
import { judge, sameTitle, type FollowUp, type KnownTasks, type ReasonLength, type Spec, type Work } from './judge.ts';
import type { Source } from './preview.ts';
import { diffDigest, mergePull, readPull, withoutDeleted, type MergeResult, type PullRequest } from './pull-request.ts';
import { cancellationSignal, expandHome, log, privateDirectory, resolvePath, withDisplayLock, type Paths } from './runtime.ts';
import { NoteError, Store, type Id, type Note, type SuggestedFile, type SuggestedTask } from './store.ts';

/** A linked pull request, with checks only while it is open. */
export interface JudgedPR { url: string; state: 'open' | 'merged' | 'closed'; checks?: 'passed' | 'none'; head?: string }
/** `content` names the task text and fields that are judged. `merges`: Pinote may merge what is approved now; nothing else can be merged later. `links`: the follow-ups it suggests become a chain when they are created. */
export interface JudgeRequest { id: number; revision: string; run: string; content: string; model: string; launchThinking?: string; merges?: true; length?: ReasonLength; links?: true; /** The user lets Pinote accept what the agent recommends. */ accepts?: true; /** The user asked for this check, also of an agent that was interrupted or after an edit. */ asked?: true; /** Nothing follows from the verdict, so follow-ups come with any. */ advice?: true; prs: JudgedPR[] }
/** `followUps`: the tasks it suggests. Nothing is saved when the task changed or its agent went on meanwhile, a pull request was `moved` from its judged commit or state, or with a `failure`, whose text is safe to log. */
export type JudgeResult = { changed: boolean; verdict?: Verdict['verdict']; reason?: string; model?: string | null; thinking?: string | null; usd?: number | null; followUps?: Pick<SuggestedTask, 'id' | 'title' | 'ticked'>[]; worthKnowing?: string[]; moved?: true; failure?: string; retryAt?: number };
/** How a judgement goes. `checked`: what the app itself found, before the model is asked. */
export type JudgeProgress = AskProgress & { checked?: Required<Pick<JudgeStep, 'prs' | 'worktrees'>> };
/** Merges one pull request of a task the judge found finished, at the commit it judged. */
export interface MergeRequest { id: number; revision: string; run: string; url: string; head: string }

/** `merged`: every pull request linked to the task, none if it has none. `review`: the task stays in progress, as Agent complete, until the user accepts it.
 * `early`: the next step of its chain can start before that. */
export interface DoneRequest { id: number; revision: string; run: string; merged: string[]; /** How they were merged, to show it later. */ prs?: MergedPR[]; review?: true; early?: true }
/** `problem`: why the user has to look first. `created`: its ticked follow-ups. `next`: tasks of its chain that can start now, `early` before the user accepted all of the step before. */
export type DoneResult = { changed: boolean; id: number; problem?: string; created?: number[]; next?: { id: number; created_at: string }[]; early?: true };

/** Git for a repository an agent chose: nothing its configuration names is run. */
async function gitIn(path: string) {
  const settings: [string, string][] = [['core.fsmonitor', 'false'], ['core.hooksPath', '/dev/null']];
  const git = async (...args: string[]) => (await promisify(execFile)('git', ['-C', path, '--no-optional-locks', ...args], { timeout: 5000, killSignal: 'SIGKILL', signal: cancellationSignal, maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: String(settings.length),
      ...Object.fromEntries(settings.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]])) } })).stdout.trim();
  const filters = await git('config', '--null', '--name-only', '--get-regexp', '^filter\\.').catch(error => { if (error.code === 1) return ''; throw error; }); // 1: none.
  const names = new Set(filters.split('\0').filter(Boolean).map(key => key.slice(0, key.lastIndexOf('.'))));
  for (const name of names) settings.push([`${name}.clean`, ''], [`${name}.process`, ''], [`${name}.required`, 'false']);
  return git;
}
type Git = Awaited<ReturnType<typeof gitIn>>;
/** Whether a commit is in the default branch, or in one of `heads`; undefined without a default branch. */
async function inDefault(git: Git, commit: string, heads: string[] = []): Promise<boolean | undefined> {
  const inside = async (targets: string[]) => {
    for (const target of targets) if (await git('merge-base', '--is-ancestor', commit, target).then(() => true, () => false)) return true;
    return false;
  };
  if (await inside(heads)) return true; // A squash merge leaves the commits outside the default branch.
  // The branches a remote names as its default, and local ones of that name. Otherwise main or master, wherever they are.
  const refs = (await git('for-each-ref', '--format=%(refname) %(symref)', 'refs/remotes', 'refs/heads')).split('\n').map(line => line.split(' '));
  const name = (ref: string) => ref.replace(/^refs\/(?:heads|remotes\/[^/]+)\//, ''), defaults = refs.flatMap(([ref, target]) => name(ref) === 'HEAD' && target ? [target] : []);
  const names = defaults.length ? defaults.map(name) : ['main', 'master'];
  const targets = refs.map(([ref]) => ref).filter(ref => ref.startsWith('refs/heads/') || !defaults.length ? names.includes(name(ref)) : defaults.includes(ref));
  return targets.length ? await inside(targets) : undefined;
}
/** Whether nothing is uncommitted, also in submodules. Each is asked by itself: Git would run what its configuration names. */
async function clean(git: Git, path: string): Promise<boolean> {
  if (await git('status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=dirty')) return false;
  for (const entry of (await git('ls-files', '--stage', '-z')).split('\0')) {
    const inner = entry.startsWith('160000 ') && join(path, entry.slice(entry.indexOf('\t') + 1));
    if (inner && existsSync(join(inner, '.git')) && !await clean(await gitIn(inner), inner)) return false;
  }
  return true;
}
/** Whether all of a worktree's work is in the default branch or a merged pull request; undefined if it is gone or not a repository. */
async function merged(path: string, heads: string[]): Promise<boolean | undefined> {
  try {
    if (!statSync(path).isDirectory()) return;
    const git = await gitIn(path);
    return await clean(git, path) && await inDefault(git, 'HEAD', heads);
  } catch { cancellationSignal.throwIfAborted(); return; }
}
/** Whether the commit that the repository of the task's folder lists for a worktree is in its default branch, also with the worktree's
 * folder gone. One removed after its merge is listed nowhere: nothing speaks against it. Undefined if Git cannot tell. */
async function listedWork(folder: string | null, path: string): Promise<boolean | undefined> {
  try {
    if (!folder) return true;
    const git = await gitIn(folder);
    if (!await git('rev-parse', '--git-dir').catch(error => { if (/not a git repository/.test(error.stderr)) return ''; throw error; })) return true;
    const entry = (await git('worktree', 'list', '--porcelain', '-z')).split('\0\0').map(item => item.split('\0')).find(([line]) => line.startsWith('worktree ') && resolvePath(line.slice(9)) === resolvePath(path));
    const commit = entry?.find(line => line.startsWith('HEAD '))?.slice(5);
    return commit ? await inDefault(git, commit) : true;
  } catch { cancellationSignal.throwIfAborted(); return; }
}
async function isRoot(path: string): Promise<boolean> {
  try { return resolvePath(await (await gitIn(path))('rev-parse', '--show-toplevel')) === resolvePath(path); }
  catch { cancellationSignal.throwIfAborted(); return false; }
}
/** Whether a folder holds files of which the repository around it knows none, such as in an ignored folder. */
async function unknownFiles(path: string): Promise<boolean> {
  try { return readdirSync(path).length > 0 && !await (await gitIn(path))('ls-files', '--', '.'); }
  catch { cancellationSignal.throwIfAborted(); return true; }
}
/** Why a task without pull requests may not be complete, by the worktrees saved on it. */
async function openWork(value: FieldValue | undefined, folder: string | null): Promise<string | undefined> {
  for (const line of fieldItems(value, true)) {
    const path = expandHome(line.replace(/^-\s+/, '').trim());
    if (!isAbsolute(path)) return `The worktree ${path} cannot be checked.`;
    let gone = false;
    try { gone = !lstatSync(path, { throwIfNoEntry: false }); } catch { /* Not readable, so not known to be gone. */ }
    let done = gone ? await listedWork(folder, path) : await merged(path, []);
    // In a folder created anew, Git finds the repository around it instead.
    if (!gone && done && !await isRoot(path)) done = await unknownFiles(path) ? undefined : await listedWork(folder, path);
    if (done === undefined) return `The worktree ${path} cannot be checked.`;
    if (!done) return gone ? `The worktree ${path} is gone, but its commits are not on the main branch.` : `The worktree ${path} has changes that are not on the main branch.`;
  }
}
function readTask(database: string, id: number): { note: Note; folder: string | null; content: string } {
  const store = new Store(database, { timeout: 1, readOnly: true });
  try { const [note, folder] = store.get_with_folder(BigInt(id)); return { note, folder, content: judgedContent({ started: store.last_start(note.id), tag: note.tag, text: note.text, agent_notes: note.agent_notes }) }; }
  finally { store.close(); }
}
/** Merges a pull request of a task that the judge found finished, unless its agent went on or the user typed something meanwhile. */
export async function mergeJudged(database: string, { id, revision, run, url, head }: MergeRequest): Promise<MergeResult & { changed: boolean }> {
  /** The digest of the diff the judge read, while its verdict counts. */
  const wanted = () => {
    const { note, content } = readTask(database, id);
    const item = LocalStore.openVerdicts(database, [id]).find(item => item.run === run && item.verdict === 'finished' && !item.touched && !item.advice && !item.untold && item.content === content && item.commits[url] === head);
    return note.updated_at === revision && note.state === 'in_progress' && reviewLinks(note.agent_notes)?.includes(url) ? item?.diffs[url] : undefined;
  };
  const digest = wanted(), result: MergeResult = digest ? await mergePull(url, head, digest, () => wanted() === digest) : { waits: 'the task or its agent went on' };
  return { changed: 'merged' in result, ...result };
}
/** Marks a task Done, or Agent complete, that the judge found finished, unless its agent went on or the user typed something meanwhile. */
export async function completeJudged(paths: Paths, { id, revision, run, merged: prs, prs: details = [], review, early }: DoneRequest): Promise<DoneResult> {
  const { database } = paths, { note, folder, content } = readTask(database, id);
  if (note.updated_at !== revision) return { changed: false, id }; // The rest is about this revision.
  const links = reviewLinks(note.agent_notes);
  if (!links) return { changed: false, id, problem: 'A pull request saved on the task cannot be checked.' };
  if (!links.every(url => prs.includes(url))) return { changed: false, id };
  const problem = links.length ? undefined : await openWork(note.agent_notes.Worktrees, folder);
  if (problem) return { changed: false, id, problem };
  return withDisplayLock(paths, false, () => {
    const store = new Store(database, { timeout: 0.1 }); let created: Parameters<Store['noteCreated']>[0] | undefined;
    try {
      // Tasks beside it in its chain step that wait for the user as Agent complete do not hold up the next step either.
      const beside = store.open_in_step(BigInt(id)).filter(task => task.id !== BigInt(id));
      const reviewed = early && beside.length ? LocalStore.finishedTasks(database, new Map(beside.filter(task => task.state === 'in_progress').map(({ id, tag, text, agent_notes }) => [Number(id), judgedContent({ started: store.last_start(id), tag, text, agent_notes })]))) : undefined;
      const goesOn = beside.every(task => reviewed?.has(Number(task.id))) && (!review || !!early), unaccepted = goesOn && (!!review || beside.length > 0);
      const act = () => {
        const done = review ? store.get(BigInt(id)).updated_at === revision :
          store.transition_with_revision(BigInt(id), 'done', { expected_states: new Set(['in_progress']), expected_updated_at: revision, judged: run, created: made => { created = made; } }) !== null;
        if (done && unaccepted) store.ready_early(BigInt(id));
        return done;
      };
      // Only the first of these changes the task, but the second one, too, is about this revision.
      const changed = LocalStore.finish(database, id, run, content, links.map(url => details.find(pr => pr.url === url) ?? { url }), act, review);
      if (!changed || review && !early) return { changed, id };
      if (created) store.noteCreated(created); // Not before: until then, the local store is locked.
      return { changed: true, id, ...(created && { created: created.tasks.map(({ id }) => id) }), ...(unaccepted && { early: true }), next: goesOn ? store.ready_after(BigInt(id)).map(task => ({ ...task, id: Number(task.id) })) : [] };
    } finally { store.close(); }
  });
}
async function worktrees(value: FieldValue | undefined, prs: JudgedPR[]): Promise<Work['worktrees']> {
  const paths = fieldItems(value, true).map(line => line.replace(/^-\s+/, '')).filter(isAbsolute).slice(0, 20);
  const heads = prs.flatMap(({ state, head }) => state === 'merged' && head ? [head] : []);
  const found = await Promise.all(paths.map(async path => ({ path, merged: await merged(path, heads) })));
  return found.filter((item): item is Work['worktrees'][number] => item.merged !== undefined);
}

/** What the judge reads at most of pull requests and specs, and of one file the task only names, in characters. The rest of a request is short. */
const MAX_READ = 400_000, MAX_NAMED = 40_000;
const outside = (from: string, to: string) => relative(from, to).split('/')[0] === '..';
/** Where a file that was opened really is. Throws if it is a link that leads from a Markdown file to another type, or out of the folder of the task. */
function realFile(opened: number, path: string, folder: string | null): string {
  const real = realpathSync(path), file = fstatSync(opened), there = statSync(real);
  if (file.ino !== there.ino || file.dev !== there.dev || /\.md$/i.test(path) && !/\.md$/i.test(real) || folder && !outside(folder, path) && outside(realpathSync(folder), real)) throw new NoteError('A link to another file.');
  return real;
}
/** Markdown files that say what was asked for: those attached to the task, and those its text names by path, as they are in its folder. Ends once they
 * have more than `room` characters. */
function specs(store: Store, { text }: Note, folder: string | null, room: number): Spec[] {
  const found: Spec[] = [], seen = new Set<string>(), links = /\[((?:\\.|[^\\\]\n])*)\]\(<?pinote:sha256-([0-9a-f]{64})/g;
  const add = (spec: Spec) => { found.push(spec); room -= spec.text?.length ?? 0; };
  const names = new Map(Array.from(text.matchAll(links), ([, name, hash]) => [hash, name.replace(/\\(.)/g, '$1')]));
  for (const hash of new Set(imageHashes(text))) {
    if (room < 0) return found;
    const file = store.image(hash);
    if (file?.mime === MARKDOWN) add({ name: names.get(hash) ?? 'attached.md', text: Buffer.from(file.bytes).toString() });
  }
  // A name may have spaces if it is all that is in quotes. One before a closing quote only is the rest of something else.
  for (const [, , quoted, plain] of text.replace(NOT_ATTACHED, '').replace(links, '').replace(/[“”<>]/g, '"').matchAll(/(?<!\w)(["'`])((?:(?!\1).)+\.md)\1(?!\w)|(?<![^\s"'`(\[*])([^\s"'`()[\]*]+?\.md)(?![\w/~"`-]|'(?!\w)|\.\w)/gi)) try {
    if (room < 0) return found;
    const name = (plain ?? quoted).replace(/^file:\/\//, ''), path = folder ? resolve(folder, expandHome(name)) : expandHome(name);
    if (name.includes('://') || !isAbsolute(path)) continue; // Not from the web.
    const opened = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK); // Before it is checked, so that nothing else can take its place.
    try {
      const real = realFile(opened, path, folder), file = fstatSync(opened);
      if (seen.has(real) || !file.isFile()) continue;
      seen.add(real);
      const text = file.size <= 4 * MAX_NAMED ? readFileSync(opened, 'utf8') : undefined; // At most four bytes each.
      add({ name, ...(text !== undefined && text.length <= MAX_NAMED && { text }) });
    } finally { closeSync(opened); }
  } catch { /* There is no such file. The agent may have had to do without it, too. */ }
  return found;
}

/** What the judge must not suggest again. */
function knownTasks(store: Store, { id }: Note, runs: { started: number; finished: number }[]): KnownTasks {
  const saved = store.outcome(id, Date.now(), runs.map(({ started, finished }) => [started, finished])).followUps;
  return { open: store.open_notes(null).filter(note => note.id !== id && !saved.some(task => task.id === Number(note.id))).map(({ title, tag }) => ({ title, tag })), saved: saved.map(({ title }) => title), previous: store.suggestions(id) };
}
/** What the agent listed with a draft, within the limits of `add`. It is read before anything is saved, and a file that cannot be used costs nothing else.
 * `copy`: what an earlier verdict stored of one that is gone since. */
async function readFiles(paths: string[], folder: string | null, copy: (path: string) => Uint8Array | undefined): Promise<ListedFile[]> {
  const { readImage, readMarkdown } = await import('./preview.ts'), files: ListedFile[] = []; let images = 0, documents = 0;
  for (const path of paths) {
    const markdown = /\.md$/i.test(path), read = (source: Source) => markdown ? readMarkdown(path, source) : readImage(path, source);
    let file: ListedFile;
    if (markdown ? documents === 10 : images === 20) file = { path, problem: markdown ? 'More than 10 Markdown files' : 'More than 20 images' };
    else try { file = { path, preview: await read({ check: opened => { realFile(opened, path, folder); } }) }; }
    catch (error) {
      if (cancellationSignal.aborted) throw error;
      const problem = fileProblem(error), bytes = problem === MISSING ? copy(path) : undefined;
      file = bytes ? { path, preview: await read({ copy: bytes }) } : { path, problem };
    }
    if (file.preview) { if (markdown) documents++; else images++; }
    files.push(file);
  }
  return files;
}
/** How many files came with the suggested tasks, and why others did not. */
function filesNote(files: SuggestedFile[]): string {
  const problems = new Map<string, number>(); for (const { problem } of files) if (problem) problems.set(problem, (problems.get(problem) ?? 0) + 1);
  const skipped = [...problems].map(([problem, count]) => `${count} ${problem}`).join(', ');
  return files.length ? `; files: ${files.filter(({ problem }) => !problem).length} attached, ${files.filter(({ problem }) => problem).length} skipped${skipped && ` (${skipped})`}` : '';
}
/** Without a folder for it, a judgement is only not saved as a session. */
function sessions(database: string): string | undefined {
  const directory = judgeSessions(database);
  try { privateDirectory(directory); return directory; }
  catch (error) { log('warning', `Judge sessions are not saved: ${(error as NodeJS.ErrnoException).code}`); }
}
export async function judgeTask(database: string, { id, revision, run, content, model, launchThinking, merges, length, links, accepts, asked, advice, prs }: JudgeRequest, progress: (part: JudgeProgress) => void = () => {}): Promise<JudgeResult> {
  if (!LocalStore.stops(database, [id], asked ? [id] : []).some(stop => stop.run === run)) return { changed: false };
  // Which tasks and pull requests to judge was decided for this revision.
  const read = <T>(use: (store: Store, note: Note, folder: string | null) => T): T | undefined => {
    const store = new Store(database, { timeout: 1, readOnly: true });
    try { const [note, folder] = store.get_with_folder(BigInt(id)); return note.updated_at === revision && note.state === 'in_progress' ? use(store, note, folder) : undefined; }
    finally { store.close(); }
  };
  if (!read(() => true)) return { changed: false };
  const commits = Object.fromEntries(prs.flatMap(({ url, state, head }) => state !== 'merged' && head ? [[url, head]] : []));
  const save = async ({ followUps = [], ...verdict }: Omit<Verdict, 'commits'> & { followUps?: FollowUp[] }): Promise<JudgeResult> => {
    const tasks: (Omit<FollowUp, 'files'> & { files?: ListedFile[] })[] = [];
    for (const { files, ...task } of followUps) {
      const known = files && read((store, note, folder) => ({ folder, files: store.suggestions(note.id).find(({ title, created }) => created === null && sameTitle(title, task.title))?.files }));
      const copy = (path: string) => { const hash = known?.files?.find(file => file.path === path)?.hash; return hash === undefined ? undefined : read(store => store.image(hash)?.bytes); };
      tasks.push({ ...task, ...(known && { files: await readFiles(files!, known.folder, copy) }) });
    }
    let suggested: SuggestedTask[] = [];
    // An earlier list stays with any other verdict, for the next judgement, unless this one comes with its own.
    const suggest = () => { const store = new Store(database, { timeout: 2 }); try { suggested = store.suggest(BigInt(id), run, tasks, links); } finally { store.close(); } };
    const changed = !!read(() => true) && LocalStore.recordVerdict(database, id, run, { ...verdict, commits, ...(advice && { advice }) }, content, verdict.verdict === 'finished' || advice ? suggest : undefined, asked);
    if (changed && suggested.length) log('info', `Task ${id} judged: ${suggested.length} suggested follow-ups, ${suggested.filter(({ text }) => text.includes('\n')).length} copied from its agent's drafts${filesNote(suggested.flatMap(({ files = [] }) => files))}.`);
    return { changed, verdict: verdict.verdict, reason: verdict.reason, model: verdict.model, thinking: verdict.thinking, usd: verdict.usd, ...(verdict.worthKnowing && { worthKnowing: verdict.worthKnowing }), ...(changed && suggested.length && { followUps: suggested.map(({ id, title, ticked }) => ({ id, title, ticked })) }) };
  };
  try {
    const pulls: (JudgedPR & { now?: PullRequest; /** What the judge gets of its diff. */ read?: string })[] = []; let size = 0;
    // One after the other, so that many long ones are not all kept.
    for (const pr of prs) {
      const now = pr.state === 'open' ? await readPull(pr.url) : undefined;
      if (pr.state === 'open' && (now?.state !== 'open' || now.head !== pr.head)) return { changed: false, moved: true };
      const read = now?.diff === undefined ? undefined : withoutDeleted(now.diff);
      pulls.push({ ...pr, now, read }); size += now ? now.description.length + (read?.length ?? Infinity) : 0;
      if (size > MAX_READ) break;
    }
    const found = read((store, note, folder) => ({ note, specs: specs(store, note, folder, MAX_READ - size) }));
    if (!found) return { changed: false };
    size += found.specs.reduce((sum, { text }) => sum + (text?.length ?? 0), 0);
    if (size > MAX_READ) {
      const reason = `The judge reads at most ${MAX_READ.toLocaleString('en')} characters of pull requests and Markdown files, and these have more. Check them yourself.`;
      return await save({ verdict: 'needs_user', reason, model: null, thinking: null, usd: null });
    }
    const { runs } = LocalStore.settledRuns(database, id, asked && run), tasks = read((store, note) => knownTasks(store, note, runs));
    if (!tasks) return { changed: false };
    const work: Work = { pull_requests: pulls.map(({ url, state, checks, now, read }) => ({ url, state, checks, ...(now && { ...(now.draft && { draft: true as const }), title: now.title, description: now.description, diff: read }) })), worktrees: await worktrees(found.note.agent_notes.Worktrees, prs) };
    progress({ checked: { prs: work.pull_requests.map(({ url, state, checks, draft }) => ({ url, state, ...(checks && { checks }), ...(draft && { draft }) })), worktrees: work.worktrees } });
    const verdict = await judge(model, { task: found.note.text, tag: found.note.tag, specs: found.specs, fields: found.note.agent_notes, work, accepted: LocalStore.accepted(database)[id]?.map(({ question, answer }) => ({ question, answer })), tasks, runs }, { thinking: launchThinking, length, accepts, asked, advice, extension: await providerExtension(model), record: { directory: sessions(database), progress } });
    // The same title under another tag can be another task: the judge was told of those.
    const known = [...tasks.open.filter(({ tag }) => tag === found.note.tag).map(({ title }) => title), ...tasks.saved, ...tasks.previous.filter(({ created }) => created !== null).map(({ title }) => title)];
    return await save({ ...verdict, followUps: verdict.followUps.filter(({ title }) => !known.some(other => sameTitle(other, title))), model, ...(merges && { diffs: Object.fromEntries(pulls.flatMap(({ url, now }) => now?.diff === undefined ? [] : [[url, diffDigest(now.diff)]])) }) });
  } catch (error) {
    if (cancellationSignal.aborted) throw error;
    const { cause } = error as Error;
    if (cause instanceof ModelError) return { changed: false, failure: `The judge model did not answer: ${cause.reason}.`, retryAt: cause.retryAt };
    if (error instanceof ModelError) return { changed: false, failure: `The judge model did not answer: ${error.reason}.` };
    if ((error as Error).name === 'AbortError' || (error as { killed?: boolean }).killed) return { changed: false, failure: 'The judge model did not answer in time.' };
    if (error instanceof NoteError) return { changed: false, failure: error.message };
    throw error;
  }
}
