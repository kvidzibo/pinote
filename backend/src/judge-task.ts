// Judge one stop of an ordinary task's agent and save the verdict.
import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { LocalStore, type Verdict } from '../../pi/extension/local-store.ts';
import { fieldItems, type FieldValue } from '../../pi/field-values.ts';
import { ModelError, providerExtension } from './ask-model.ts';
import { judge, type Work } from './judge.ts';
import { cancellationSignal } from './runtime.ts';
import { NoteError, Store } from './store.ts';

/** A linked pull request, with checks only while it is open. They can be pending only beside one with a problem. */
export interface JudgedPR { url: string; state: 'open' | 'merged' | 'closed'; checks?: 'passed' | 'none' | 'failed' | 'conflict' | 'pending'; head?: string }
export interface JudgeRequest { id: number; revision: string; run: string; model: string; launchThinking?: string; prs: JudgedPR[] }
/** Nothing is saved when the task changed or its agent went on meanwhile, or with a `failure`, whose text is safe to log. */
export type JudgeResult = { changed: boolean; verdict?: Verdict['verdict']; model?: string | null; thinking?: string | null; usd?: number | null; failure?: string; retryAt?: number };

/** Git for a repository an agent chose: nothing its configuration names is run. */
async function gitIn(path: string) {
  const settings: [string, string][] = [['core.fsmonitor', 'false'], ['core.hooksPath', '/dev/null']];
  const git = async (...args: string[]) => (await promisify(execFile)('git', ['-C', path, '--no-optional-locks', ...args], { timeout: 5000, killSignal: 'SIGKILL', signal: cancellationSignal,
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: String(settings.length),
      ...Object.fromEntries(settings.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]])) } })).stdout.trim();
  const filters = await git('config', '--null', '--name-only', '--get-regexp', '^filter\\.').catch(error => { if (error.code === 1) return ''; throw error; }); // 1: none.
  const names = new Set(filters.split('\0').filter(Boolean).map(key => key.slice(0, key.lastIndexOf('.'))));
  for (const name of names) settings.push([`${name}.clean`, ''], [`${name}.process`, ''], [`${name}.required`, 'false']);
  return git;
}
/** Whether all of a worktree's work is in the default branch or a merged pull request; undefined if it is gone or not a repository. */
async function merged(path: string, heads: string[]): Promise<boolean | undefined> {
  try {
    if (!statSync(path).isDirectory()) return;
    const git = await gitIn(path);
    if (await git('status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=dirty')) return false;
    const inside = async (targets: string[]) => {
      for (const target of targets) if (await git('merge-base', '--is-ancestor', 'HEAD', target).then(() => true, () => false)) return true;
      return false;
    };
    if (await inside(heads)) return true; // A squash merge leaves the commits outside the default branch.
    // The branches a remote names as its default, and local ones of that name. Otherwise main or master, wherever they are.
    const refs = (await git('for-each-ref', '--format=%(refname) %(symref)', 'refs/remotes', 'refs/heads')).split('\n').map(line => line.split(' '));
    const name = (ref: string) => ref.replace(/^refs\/(?:heads|remotes\/[^/]+)\//, ''), defaults = refs.flatMap(([ref, target]) => name(ref) === 'HEAD' && target ? [target] : []);
    const names = defaults.length ? defaults.map(name) : ['main', 'master'];
    const targets = refs.map(([ref]) => ref).filter(ref => ref.startsWith('refs/heads/') || !defaults.length ? names.includes(name(ref)) : defaults.includes(ref));
    return targets.length ? await inside(targets) : undefined;
  } catch { cancellationSignal.throwIfAborted(); return; }
}
async function worktrees(value: FieldValue | undefined, prs: JudgedPR[]): Promise<Work['worktrees']> {
  const paths = fieldItems(value, true).map(line => line.replace(/^-\s+/, '')).filter(isAbsolute).slice(0, 20);
  const heads = prs.flatMap(({ state, head }) => state === 'merged' && head ? [head] : []);
  const found = await Promise.all(paths.map(async path => ({ path, merged: await merged(path, heads) })));
  return found.filter((item): item is Work['worktrees'][number] => item.merged !== undefined);
}

export async function judgeTask(database: string, { id, revision, run, model, launchThinking, prs }: JudgeRequest): Promise<JudgeResult> {
  if (!LocalStore.stops(database, [id]).some(stop => stop.run === run)) return { changed: false };
  // Which tasks and pull requests to judge was decided for this revision.
  const read = () => {
    const store = new Store(database, { timeout: 1, readOnly: true });
    try { const note = store.get(BigInt(id)); return note.updated_at === revision && note.state === 'in_progress' && !note.agent_status ? note : undefined; }
    finally { store.close(); }
  };
  const note = read();
  if (!note) return { changed: false };
  const commits = Object.fromEntries(prs.flatMap(({ url, state, head }) => state !== 'merged' && head ? [[url, head]] : []));
  const save = (verdict: Omit<Verdict, 'commits'>): JudgeResult => ({ changed: !!read() && LocalStore.recordVerdict(database, id, run, { ...verdict, commits }), verdict: verdict.verdict, model: verdict.model, thinking: verdict.thinking, usd: verdict.usd });
  const problems = prs.flatMap(({ url, checks }) => checks === 'failed' ? [`Checks failed on ${url}.`] : checks === 'conflict' ? [`${url} has merge conflicts.`] : []);
  if (problems.length) return save({ verdict: 'send_back', reason: problems.join(' ').slice(0, 1000), model: null, thinking: null, usd: null });
  if (prs.some(({ checks }) => checks === 'pending')) return { changed: false };
  try {
    const { runs } = LocalStore.settledRuns(database, id);
    const work: Work = { pull_requests: prs.map(({ url, state, checks }) => ({ url, state, checks: checks as 'passed' | 'none' | undefined })), worktrees: await worktrees(note.agent_notes.Worktrees, prs) };
    const verdict = await judge(model, { task: note.text, fields: note.agent_notes, work, runs }, { thinking: launchThinking, extension: await providerExtension(model) });
    return save({ ...verdict, model });
  } catch (error) {
    if (cancellationSignal.aborted) throw error;
    const { cause } = error as Error;
    if (cause instanceof ModelError) return { changed: false, failure: `${(error as Error).message} ${cause.reason}.`, retryAt: cause.retryAt };
    if (error instanceof ModelError) return { changed: false, failure: `The judge model did not answer. ${error.reason}.` };
    if ((error as Error).name === 'AbortError' || (error as { killed?: boolean }).killed) return { changed: false, failure: 'The judge model did not answer in time.' };
    if (error instanceof NoteError) return { changed: false, failure: error.message };
    throw error;
  }
}
