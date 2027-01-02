// Reads and merges pull requests for the judge: on GitHub through gh, on a trusted Forgejo instance through its API.
// Both describe a pull request in nearly the same way. Every error has a message that may be shown and logged.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getAgentDir } from '../../pi/config-path.js';
import { instancePull, parseInstances } from '../../pi/forgejo-instances.js';
import { NoteError } from './compat.ts';
import { cancellationSignal, checkCancelled, xdgPath } from './runtime.ts';

const TIMEOUT = 30_000, MAX_BYTES = 4 * 1024 * 1024;
/** `date`: when the host answered, by its own clock. */
type Reply = { status: number; body: string; date: number };
/** `read` takes a path within the repository, `pull` is that of the pull request. */
interface Repository { host: 'GitHub' | 'Forgejo'; pull: string; read(path: string): Promise<Reply>; diff(): Promise<Reply>; merge(head: string): Promise<Reply> }
class TooLong extends NoteError { constructor() { super('The answer is too long.'); } }

/** Newer versions of gh want this to print terminal escape sequences, which a diff can hold. Older ones don't know it. */
const ESCAPES = '--allow-escape-sequences';
async function gh(path: string, options: string[] = []): Promise<Reply> {
  checkCancelled();
  const ask = (...more: string[]) => promisify(execFile)('gh', ['api', path, '--hostname', 'github.com', '--include', ...options, ...more],
    { timeout: TIMEOUT, killSignal: 'SIGKILL', signal: cancellationSignal, maxBuffer: MAX_BYTES });
  const { stdout } = await ask().catch(error => { if (String(error.stderr).includes(ESCAPES)) return ask(ESCAPES); throw error; }).catch(error => {
    if (error.name === 'AbortError') throw error;
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new TooLong();
    if (typeof error.code === 'number' && /^HTTP\/\S+ [45]/.test(error.stdout)) return error as { stdout: string }; // An error status is an answer, too. Any other one was cut off.
    throw new NoteError(error.code === 'ENOENT' ? 'gh is not installed.' : error.killed ? 'GitHub did not answer in time.' : error.code === 4 ? 'gh is not signed in to GitHub.' : 'GitHub cannot be reached.');
  });
  const head = /^HTTP\/\S+ (\d{3})[^\n]*\n(?:[^\r\n]+\r?\n)*\r?\n/.exec(stdout);
  if (!head) throw new NoteError('GitHub gave an unexpected answer.');
  return { status: Number(head[1]), body: stdout.slice(head[0].length), date: Date.parse(/^date: (.+?)\r?$/im.exec(head[0])?.[1] ?? '') };
}
async function forgejo(url: string, token: string | undefined, merge?: object): Promise<Reply> {
  checkCancelled(); // Maybe told so while the database or the token was read, which the signal does not know yet.
  try {
    // Never follow a redirect with a token.
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([cancellationSignal, AbortSignal.timeout(TIMEOUT)]), headers: { ...(token && { Authorization: `token ${token}` }), ...(merge && { 'Content-Type': 'application/json' }) },
      ...(merge && { method: 'POST', body: JSON.stringify(merge) }) });
    const chunks: Uint8Array[] = []; let bytes = 0;
    for await (const chunk of (response.body ?? []) as unknown as AsyncIterable<Uint8Array>) { bytes += chunk.byteLength; if (bytes > MAX_BYTES) throw new TooLong(); chunks.push(chunk); }
    return { status: response.status, body: Buffer.concat(chunks).toString(), date: Date.parse(response.headers.get('date') ?? '') };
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
/** The token that may merge on this instance: no other one gets to see it. The file is read for each merge and its content never leaves this process
 * otherwise, unlike the read-only token in the environment, which every Pi session inherits. */
function mergeToken(instance: string): string {
  const path = join(xdgPath('XDG_CONFIG_HOME', '.config'), 'pinote', 'forgejo-merge-token'), file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) throw new NoteError('Pinote has no token to merge on Forgejo.');
  if (!file.isFile() || file.uid !== process.getuid?.() || file.mode & 0o077) throw new NoteError('The file with the Forgejo merge token must be readable only by you.');
  const line = readFileSync(path, 'utf8').split('\n').map(line => line.trim().split(/\s+/)).find(([url, token]) => url.replace(/\/+$/, '') === instance && /^[\x21-\x7e]+$/.test(token ?? ''));
  if (!line) throw new NoteError('The file with the Forgejo merge token has no line for this instance: its URL, a space and the token.');
  return line[1];
}
function repository(url: string): Repository {
  const [, owner, name, number] = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(url) ?? [];
  if (number) {
    const repo = `repos/${owner}/${name}`, pull = `/pulls/${number}`;
    return { host: 'GitHub', pull, read: path => gh(repo + path), diff: () => gh(repo + pull, ['--header', 'Accept: application/vnd.github.diff']),
      merge: head => gh(repo + pull + '/merge', ['--method', 'PUT', '--raw-field', 'merge_method=merge', '--raw-field', 'sha=' + head]) };
  }
  const found = instancePull(url, instances());
  if (!found) throw new NoteError('Pinote does not know the host of this pull request.');
  const { instance } = found, repo = `${instance.url}/api/v1/repos/${found.owner}/${found.repo}`, pull = `/pulls/${found.number}`, token = instance.tokenEnv && process.env[instance.tokenEnv];
  if (instance.tokenEnv && !token) throw new NoteError(`${instance.tokenEnv} is not set, so Forgejo cannot be read.`);
  return { host: 'Forgejo', pull, read: path => forgejo(repo + path, token), diff: () => forgejo(repo + pull + '.diff', token),
    merge: async head => forgejo(repo + pull + '/merge', mergeToken(instance.url), { Do: 'merge', head_commit_id: head }) };
}
const record = (value: unknown): value is Record<string, any> => typeof value === 'object' && value !== null && !Array.isArray(value);
async function read(repo: Repository, path: string): Promise<{ answer: unknown; date: number }> {
  const { status, body, date } = await repo.read(path);
  if (status !== 200) throw new NoteError(`${repo.host} answered with HTTP ${status}.`);
  try { return { answer: JSON.parse(body), date }; } catch { throw new NoteError(`${repo.host} gave an unexpected answer.`); }
}
/** A list in one round trip, if it ends within this many pages. A server may give fewer entries per page than asked for, so only an empty one is the end. */
async function entries(repo: Repository, path: string, pages: number, rows = (answer: unknown) => answer): Promise<Record<string, any>[] | undefined> {
  const found = await Promise.all(Array.from({ length: pages }, async (_, page) => {
    const more = rows((await read(repo, `${path}?page=${page + 1}&per_page=50&limit=50`)).answer);
    if (!Array.isArray(more) || !more.every(record)) throw new NoteError(`${repo.host} gave an unexpected answer.`);
    return more;
  }));
  return found.some(page => !page.length) ? found.flat() : undefined;
}
async function details(repo: Repository) {
  const { answer: pull, date } = await read(repo, repo.pull), changed = record(pull) ? Date.parse(pull.updated_at) : NaN;
  if (!record(pull) || !['open', 'closed'].includes(pull.state) || typeof pull.merged !== 'boolean' || typeof pull.draft !== 'boolean' || typeof pull.title !== 'string' || !record(pull.head) || typeof pull.head.sha !== 'string' || !record(pull.base) || typeof pull.base.ref !== 'string' ||
      !record(pull.base.repo) || typeof pull.base.repo.id !== 'number' || typeof pull.base.repo.default_branch !== 'string' || Number.isNaN(changed) || Number.isNaN(date)) throw new NoteError(`${repo.host} gave an unexpected answer.`);
  const { head, base } = pull;
  return { date, changed, state: pull.merged ? 'merged' as const : pull.state as 'open' | 'closed', head: head.sha.toLowerCase() as string, commit: typeof pull.merge_commit_sha === 'string' ? pull.merge_commit_sha : undefined,
    title: pull.title, description: typeof pull.body === 'string' ? pull.body : '', draft: pull.draft as boolean, fork: !record(head.repo) || head.repo.id !== base.repo.id,
    target: base.ref, main: base.repo.default_branch,
    // GitHub also tells what its checks and rules say about this commit; Forgejo applies its rules when it merges.
    blocked: repo.host === 'GitHub' && !['clean', 'has_hooks'].includes(pull.mergeable_state) ? String(pull.mergeable_state) : pull.mergeable === true ? undefined : 'not mergeable' };
}
/** Whether the last word of a reviewer is that changes are needed. Those whose account is gone cannot be told apart. */
function changesRequested(reviews: Record<string, any>[]): boolean {
  const at = ({ submitted_at }: Record<string, any>) => Date.parse(submitted_at) || 0, last = new Map<unknown, boolean>();
  for (const { user, state, dismissed } of reviews.toSorted((a, b) => at(a) - at(b))) if (/^(?:APPROVED|DISMISSED|CHANGES_REQUESTED|REQUEST_CHANGES)$/.test(state)) last.set(user?.id > 0 ? user.id : {}, /CHANGES/.test(state) && !dismissed);
  return [...last.values()].includes(true);
}
/** The whole diff, or nothing if it is too long to read. */
async function changes(repo: Repository): Promise<string | undefined> {
  const { status, body } = await repo.diff().catch((error): Pick<Reply, 'status' | 'body'> => { if (error instanceof TooLong) return { status: 406, body: '' }; throw error; });
  if (status !== 200 && status !== 406) throw new NoteError(`${repo.host} answered with HTTP ${status}.`); // 406: GitHub finds it too long.
  return status === 200 ? body : undefined;
}
/** A diff with only the path and number of lines of each file that was deleted whole. */
export const withoutDeleted = (diff: string): string => diff.split(/(?<=\n)(?=diff --git )/).map(file => {
  const lines = file.trimEnd().split('\n'), start = lines.findIndex(line => line.startsWith('@@ ')), gone = start < 0 ? [] : lines.slice(start + 1), empty = lines.length === 3 && lines[2].startsWith('index ');
  // Only if nothing else is in it. A file with nothing but text has one hunk, an empty one none.
  return (start > 0 || empty) && lines[1].startsWith('deleted file mode ') && gone.every(line => /^[-\\]/.test(line)) ? `${lines[0]}\n${lines[1]}\n(${gone.filter(line => line.startsWith('-')).length} lines deleted)\n` : file;
}).join('');
/** Tells whether a diff is the one the judge read. */
export const diffDigest = (diff: string): string => createHash('sha256').update(diff).digest('hex');

export interface PullRequest { state: 'open' | 'merged' | 'closed'; head: string; title: string; description: string; draft: boolean; /** The whole diff, unless it is too long to read. */ diff?: string }
/** Whether nothing happened to a pull request between two reads of its details. No request tells of which commit and target a diff is, so it is read between
 * them. The host tells only the second of the last change: one within two seconds before the first read could hide another. */
const unchanged = (before: Awaited<ReturnType<typeof details>>, now: typeof before) =>
  before.changed === now.changed && before.head === now.head && before.target === now.target && before.changed < before.date - 2000;
/** Nothing if it changes just now. */
export async function readPull(url: string): Promise<PullRequest | undefined> {
  const repo = repository(url), before = await details(repo), diff = await changes(repo), now = await details(repo), { state, head, title, description, draft } = now;
  return unchanged(before, now) ? { state, head, title, description, draft, ...(diff !== undefined && { diff }) } : undefined;
}

/** One page of a commit's statuses on Forgejo and what they come to, or nothing if it contradicts itself. An empty one has neither a count nor a state. */
const statuses = (head: string) => (page: unknown): unknown => !record(page) ? undefined : page.statuses?.length ? page.sha === head && page.total_count >= page.statuses.length && [...page.statuses, { status: page.state }] :
  page.total_count === 0 && !page.state ? [] : undefined;
/** What speaks for or against a merge right now, in one round trip: the last one before it, as the hosts make a merge depend only on the commit and their own rules. */
async function standing(repo: Repository, head: string) {
  for (let pages = 2; pages <= 32; pages *= 2) {
    const [pull, reviews, checks] = await Promise.all([details(repo), entries(repo, repo.pull + '/reviews', pages),
      repo.host === 'GitHub' ? [] // Told by its details.
        : entries(repo, `/commits/${head}/status`, pages, statuses(head))]);
    if (reviews && checks) return { pull, objection: changesRequested(reviews), failing: checks.some(({ status }) => !['success', 'skipped'].includes(status)) };
  }
  throw new NoteError('This pull request has more reviews or checks than Pinote reads.');
}

/** `refused`: it needs the user. `waits`: it may work later. Both say why. `stale`: the watcher's next check should tell it, too. */
export type MergeResult = { merged: true; commit?: string } | { refused: string } | { waits: string; stale?: true };
/** Merges a pull request into the default branch at exactly this commit, unless something speaks against it. Never forces it or bypasses a rule of the
 * host. `digest`: that of the diff the judge read, which another target would change, too. The caller knows from the watchers that its checks have
 * passed. `wanted` is asked again right before the merge. */
export async function mergePull(url: string, head: string, digest: string, wanted: () => boolean): Promise<MergeResult> {
  const repo = repository(url), before = await details(repo), diff = await changes(repo), { pull, objection, failing } = await standing(repo, head);
  if (pull.state === 'merged') return { merged: true, ...(pull.commit && { commit: pull.commit }) };
  if (pull.state === 'closed') return { waits: 'it is closed', stale: true };
  if (pull.head !== head) return { waits: 'it has another commit than the judge read', stale: true };
  if (!unchanged(before, pull)) return { waits: 'it changes just now', stale: true };
  // Anyone can open one from a fork of a public repository.
  const against = pull.draft ? 'it is a draft' : pull.fork ? 'it comes from a fork' : pull.target !== pull.main ? `it goes into ${pull.target} instead of ${pull.main}` : objection ? 'a review requests changes' : undefined;
  if (against) return { refused: against };
  // Forgejo needs a moment to see that the commits below it are merged by now.
  if (diff === undefined || diffDigest(diff) !== digest) return { waits: 'its diff is not the one the judge read' };
  if (failing) return { waits: 'not all of its checks have passed', stale: true };
  // Only the first two are about its rules. The others mean a conflict or red checks, or that it does not know yet.
  if (pull.blocked) return { waits: `${repo.host} does not allow it (${pull.blocked})`, ...(!['blocked', 'behind'].includes(pull.blocked) && { stale: true }) };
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
