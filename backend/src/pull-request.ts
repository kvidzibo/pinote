// Reads and merges pull requests for the judge: on GitHub through gh, on a trusted Forgejo instance through its API.
// Both describe a pull request in nearly the same way. Every error has a message that may be shown and logged.
import { execFile } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getAgentDir } from '../../pi/config-path.js';
import { instancePull, parseInstances } from '../../pi/forgejo-instances.js';
import { NoteError } from './compat.ts';
import { cancellationSignal, xdgPath } from './runtime.ts';

const TIMEOUT = 30_000, MAX_BYTES = 4 * 1024 * 1024;
type Reply = { status: number; body: string };
interface Repository { host: 'GitHub' | 'Forgejo'; read(path?: string): Promise<Reply>; diff(): Promise<Reply>; merge(head: string): Promise<Reply> }
class TooLong extends NoteError { constructor() { super('The answer is too long.'); } }

async function gh(path: string, options: string[] = []): Promise<Reply> {
  const { stdout } = await promisify(execFile)('gh', ['api', path, '--hostname', 'github.com', '--include', ...options],
    { timeout: TIMEOUT, killSignal: 'SIGKILL', signal: cancellationSignal, maxBuffer: MAX_BYTES }).catch(error => {
    if (error.name === 'AbortError') throw error;
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new TooLong();
    if (typeof error.code === 'number' && String(error.stdout).startsWith('HTTP/')) return error as { stdout: string }; // An error status is an answer, too.
    throw new NoteError(error.code === 'ENOENT' ? 'gh is not installed.' : error.killed ? 'GitHub did not answer in time.' : error.code === 4 ? 'gh is not signed in to GitHub.' : 'GitHub cannot be reached.');
  });
  const head = /^HTTP\/\S+ (\d{3})[^\n]*\n(?:[^\r\n]+\r?\n)*\r?\n/.exec(stdout);
  if (!head) throw new NoteError('GitHub gave an unexpected answer.');
  return { status: Number(head[1]), body: stdout.slice(head[0].length) };
}
async function forgejo(url: string, token: string | undefined, merge?: object): Promise<Reply> {
  try {
    // Never follow a redirect with a token.
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([cancellationSignal, AbortSignal.timeout(TIMEOUT)]), headers: { ...(token && { Authorization: `token ${token}` }), ...(merge && { 'Content-Type': 'application/json' }) },
      ...(merge && { method: 'POST', body: JSON.stringify(merge) }) });
    const body = await response.arrayBuffer();
    if (body.byteLength > MAX_BYTES) throw new TooLong();
    return { status: response.status, body: Buffer.from(body).toString() };
  } catch (error) {
    if (error instanceof TooLong) throw error;
    cancellationSignal.throwIfAborted();
    throw new NoteError((error as Error).name === 'TimeoutError' ? 'Forgejo did not answer in time.' : 'Forgejo cannot be reached.');
  }
}
function instances() {
  let text: string;
  try { text = readFileSync(join(getAgentDir(), 'pi-note.json'), 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  try { return parseInstances(JSON.parse(text).forgejoInstances ?? []); } catch { throw new NoteError('The Forgejo instances in pi-note.json cannot be read.'); }
}
/** The token that may merge. It is read for each merge and never leaves this process otherwise, unlike the read-only one in the environment, which every Pi session inherits. */
function mergeToken(): string {
  const path = join(xdgPath('XDG_CONFIG_HOME', '.config'), 'pinote', 'forgejo-merge-token'), file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) throw new NoteError('Pinote has no token to merge on Forgejo.');
  if (!file.isFile() || file.uid !== process.getuid?.() || file.mode & 0o077) throw new NoteError('The file with the Forgejo merge token must be readable only by you.');
  const token = readFileSync(path, 'utf8').trim();
  if (!/^[\x21-\x7e]+$/.test(token)) throw new NoteError('The file with the Forgejo merge token has no valid token.');
  return token;
}
function repository(url: string): Repository {
  const [, owner, name, number] = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(url) ?? [];
  if (number) {
    const pull = `repos/${owner}/${name}/pulls/${number}`;
    return { host: 'GitHub', read: (path = '') => gh(pull + path), diff: () => gh(pull, ['--header', 'Accept: application/vnd.github.diff']),
      merge: head => gh(pull + '/merge', ['--method', 'PUT', '--raw-field', 'merge_method=merge', '--raw-field', 'sha=' + head]) };
  }
  const trusted = instances(), found = instancePull(url, trusted);
  if (!found) throw new NoteError('Pinote does not know the host of this pull request.');
  const { instance } = found, pull = `${instance.url}/api/v1/repos/${found.owner}/${found.repo}/pulls/${found.number}`, token = instance.tokenEnv && process.env[instance.tokenEnv];
  if (instance.tokenEnv && !token) throw new NoteError(`${instance.tokenEnv} is not set, so Forgejo cannot be read.`);
  return { host: 'Forgejo', read: (path = '') => forgejo(pull + path, token), diff: () => forgejo(pull + '.diff', token), merge: async head => {
    // The file does not say which instance its token is for, and no other one may see it.
    if (trusted.length > 1) throw new NoteError('Pinote merges on Forgejo only while a single instance is set up.');
    return forgejo(pull + '/merge', mergeToken(), { Do: 'merge', head_commit_id: head });
  } };
}
const record = (value: unknown): value is Record<string, any> => typeof value === 'object' && value !== null && !Array.isArray(value);
async function read(repo: Repository, path?: string): Promise<unknown> {
  const { status, body } = await repo.read(path);
  if (status !== 200) throw new NoteError(`${repo.host} answered with HTTP ${status}.`);
  try { return JSON.parse(body); } catch { throw new NoteError(`${repo.host} gave an unexpected answer.`); }
}
async function details(repo: Repository) {
  const pull = await read(repo);
  if (!record(pull) || !['open', 'closed'].includes(pull.state) || typeof pull.merged !== 'boolean' || typeof pull.title !== 'string' || !record(pull.head) || typeof pull.head.sha !== 'string' || !record(pull.base) || !record(pull.base.repo))
    throw new NoteError(`${repo.host} gave an unexpected answer.`);
  const { head, base } = pull;
  return { state: pull.merged ? 'merged' as const : pull.state as 'open' | 'closed', head: head.sha.toLowerCase() as string, commit: typeof pull.merge_commit_sha === 'string' ? pull.merge_commit_sha : undefined,
    title: pull.title, description: typeof pull.body === 'string' ? pull.body : '', draft: pull.draft === true, fork: !record(head.repo) || head.repo.id !== base.repo.id,
    target: String(base.ref), main: String(base.repo.default_branch),
    // GitHub also tells what its checks and rules say about this commit; Forgejo applies them when it merges.
    blocked: repo.host === 'GitHub' && !['clean', 'has_hooks'].includes(pull.mergeable_state) ? String(pull.mergeable_state) : pull.mergeable === true ? undefined : 'not mergeable' };
}
/** Whether the last word of a reviewer is that changes are needed. */
async function changesRequested(repo: Repository): Promise<boolean> {
  const reviews: Record<string, any>[] = [];
  for (let page = 1; page <= 20; page++) {
    const more = await read(repo, `/reviews?page=${page}&per_page=50&limit=50`);
    if (!Array.isArray(more) || !more.every(record)) throw new NoteError(`${repo.host} gave an unexpected answer.`);
    if (!more.length) break;
    reviews.push(...more);
  }
  const at = ({ submitted_at }: Record<string, any>) => Date.parse(submitted_at) || 0, last = new Map<unknown, boolean>();
  for (const { user, state, dismissed } of reviews.sort((a, b) => at(a) - at(b))) if (/^(?:APPROVED|DISMISSED|CHANGES_REQUESTED|REQUEST_CHANGES)$/.test(state)) last.set(user?.id, /CHANGES/.test(state) && !dismissed);
  return [...last.values()].includes(true);
}

export interface PullRequest { state: 'open' | 'merged' | 'closed'; head: string; title: string; description: string; draft: boolean; /** The whole diff, unless it is too long to read. */ diff?: string }
export async function readPull(url: string): Promise<PullRequest> {
  const repo = repository(url);
  const { status, body } = await repo.diff().catch(error => { if (error instanceof TooLong) return { status: 406, body: '' }; throw error; });
  if (status !== 200 && status !== 406) throw new NoteError(`${repo.host} answered with HTTP ${status}.`); // 406: GitHub finds it too long.
  // Read last, so that the diff is at this commit or an older one, which the caller would notice.
  const { state, head, title, description, draft } = await details(repo);
  return { state, head, title, description, draft, ...(status === 200 && { diff: body }) };
}

/** `refused`: it needs the user. `waits`: it may work later. Both say why. */
export type MergeResult = { merged: true; commit?: string } | { refused: string } | { waits: string };
/** Merges a pull request into the default branch at exactly this commit, unless something speaks against it. Never forces it or bypasses a rule of the
 * host. The caller knows from the watchers that its checks have passed. `wanted` is asked again right before the merge. */
export async function mergePull(url: string, head: string, wanted: () => boolean): Promise<MergeResult> {
  const repo = repository(url), pull = await details(repo);
  if (pull.state === 'merged') return { merged: true, ...(pull.commit && { commit: pull.commit }) };
  if (pull.state === 'closed') return { waits: 'it is closed' };
  if (pull.head !== head) return { waits: 'it has another commit than the judge read' };
  // Anyone can open one from a fork of a public repository.
  const against = pull.draft ? 'it is a draft' : pull.fork ? 'it comes from a fork' : pull.target !== pull.main ? `it goes into ${pull.target} instead of ${pull.main}` : await changesRequested(repo) ? 'a review requests changes' : undefined;
  if (against) return { refused: against };
  if (pull.blocked) return { waits: `${repo.host} does not allow it (${pull.blocked})` };
  if (!wanted()) return { waits: 'the task or its agent went on' };
  const { status, body } = await repo.merge(head);
  let answer: unknown; try { answer = JSON.parse(body); } catch { /* Forgejo says nothing when it worked. */ }
  const said = record(answer) ? answer : {};
  if (status === 200 && (repo.host === 'Forgejo' || said.merged === true)) return { merged: true, ...(typeof said.sha === 'string' && { commit: said.sha }) };
  if (status >= 500) throw new NoteError(`${repo.host} answered with HTTP ${status}.`);
  const why = `${repo.host} says: ${typeof said.message === 'string' && said.message.trim() ? said.message.trim().replace(/\s+/g, ' ').slice(0, 300) : `HTTP ${status}`}`;
  // Someone else pushed or merged meanwhile.
  return status === 409 || /was modified|try again/i.test(why) ? { waits: why } : { refused: why };
}
