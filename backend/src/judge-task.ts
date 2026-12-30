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

/** A linked pull request whose checks have finished. */
export interface JudgedPR { url: string; state: 'open' | 'merged' | 'closed'; checks: 'passed' | 'none' | 'failed' | 'conflict'; head?: string }
export interface JudgeRequest { id: number; run: string; model: string; launchThinking?: string; prs: JudgedPR[] }
/** Nothing is saved when the agent went on meanwhile, or with a `failure`, whose text is safe to log. */
export type JudgeResult = { changed: boolean; verdict?: Verdict['verdict']; model?: string | null; usd?: number | null; failure?: string; retryAt?: number };

/** Whether a worktree's work is all in the default branch; undefined if it is gone or not a repository. */
async function merged(path: string): Promise<boolean | undefined> {
  const git = async (...args: string[]) => (await promisify(execFile)('git', ['-C', path, ...args], { timeout: 5000, killSignal: 'SIGKILL', signal: cancellationSignal })).stdout.trim();
  try { if (await git('status', '--porcelain')) return false; } catch { return; }
  const branches = await git('for-each-ref', '--format=%(refname)', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master').catch(() => '');
  for (const branch of branches.split('\n').filter(Boolean)) if (await git('merge-base', '--is-ancestor', 'HEAD', branch).then(() => true, () => false)) return true;
  return false;
}
async function worktrees(value: FieldValue | undefined, prs: JudgedPR[]): Promise<Work['worktrees']> {
  const paths = fieldItems(value, true).map(line => line.replace(/^-\s+/, '')).filter(isAbsolute).slice(0, 20);
  // The pull requests tell more than a branch: a squash merge leaves its commits outside the default branch.
  if (prs.length) return paths.map(path => ({ path, merged: prs.every(({ state }) => state === 'merged') }));
  const found = await Promise.all(paths.map(async path => ({ path, merged: statSync(path, { throwIfNoEntry: false })?.isDirectory() ? await merged(path) : undefined })));
  return found.filter((item): item is Work['worktrees'][number] => item.merged !== undefined);
}

export async function judgeTask(database: string, { id, run, model, launchThinking: thinking, prs }: JudgeRequest): Promise<JudgeResult> {
  if (!LocalStore.stops(database).some(stop => stop.task === id && stop.run === run)) return { changed: false };
  const store = new Store(database, { timeout: 1, readOnly: true });
  let note: ReturnType<Store['get']>;
  try { note = store.get(BigInt(id)); } finally { store.close(); }
  if (note.state !== 'in_progress' || note.agent_status) return { changed: false };
  const commits = Object.fromEntries(prs.flatMap(({ url, state, head }) => state === 'open' && head ? [[url, head]] : []));
  const save = (verdict: Omit<Verdict, 'commits'>): JudgeResult => ({ changed: LocalStore.recordVerdict(database, id, run, { ...verdict, commits }), verdict: verdict.verdict, model: verdict.model, usd: verdict.usd });
  const problems = prs.flatMap(({ url, checks }) => checks === 'failed' ? [`Checks failed on ${url}.`] : checks === 'conflict' ? [`${url} has merge conflicts.`] : []);
  if (problems.length) return save({ verdict: 'send_back', reason: problems.join(' ').slice(0, 1000), model: null, thinking: null, usd: null });
  try {
    const { runs } = LocalStore.settledRuns(database, id);
    const work: Work = { pull_requests: prs.map(({ url, state, checks }) => ({ url, state, checks: checks as 'passed' | 'none' })), worktrees: await worktrees(note.agent_notes.Worktrees, prs) };
    const verdict = await judge(model, { task: note.text, fields: note.agent_notes, work, runs }, { thinking, extension: await providerExtension(model) });
    return save({ ...verdict, model, thinking: thinking ?? 'low' });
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
