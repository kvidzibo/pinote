import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { parsePR } from './pr-url.js';

/** One pull request to compare. `head`: its commit as last checked. `folder`: where a clone of its repository may be. The user must
 * have chosen it: Git runs commands that the clone's configuration names, to connect for example. */
export type ComparedPR = { url: string; target?: string; head?: string; folder?: string };
/** The repository of a pull request, as one key. */
export const prRepository = (url: string) => url.replace(/\/pulls?\/\d+$/, '').toLowerCase();

/** Host and path of a remote: `https://host/owner/repo.git`, `ssh://git@host:22/owner/repo` or `git@host:owner/repo`. */
function remoteRepository(remote: string): { host: string; path: string } | undefined {
  const match = /^[a-z+]+:\/\/(?:[^@/]*@)?([^/:]*)(?::\d+)?\/(.+)$/i.exec(remote) ?? /^(?:[^@/:]*@)?([^/:]+):(.+)$/.exec(remote) ?? /^()(\/.+)$/.exec(remote);
  return match ? { host: match[1].toLowerCase(), path: match[2].replace(/^\/+|\/+$|\.git\/*$/g, '').toLowerCase() } : undefined;
}
function gitIn(folder: string, signal: AbortSignal) {
  return (args: string[], timeout = 10_000) => promisify(execFile)('git', ['-C', folder, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
    timeout, signal, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', SSH_ASKPASS_REQUIRE: 'never',
      GIT_AUTHOR_NAME: 'Pinote', GIT_AUTHOR_EMAIL: 'pinote@localhost', GIT_COMMITTER_NAME: 'Pinote', GIT_COMMITTER_EMAIL: 'pinote@localhost' },
  }).then(({ stdout }) => stdout.trim());
}
type Git = ReturnType<typeof gitIn>;
/** Merges two commits without a working tree. Git writes the files with conflicts too, and then ends with 1. */
async function merge(git: Git, ours: string, theirs: string): Promise<{ tree: string; clean: boolean }> {
  const done = (stdout: string, clean: boolean) => {
    const tree = stdout.split('\n')[0];
    if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new Error('Git merged nothing');
    return { tree, clean };
  };
  try { return done(await git(['merge-tree', '--write-tree', '--name-only', ours, theirs]), true); }
  catch (error) { if ((error as { code?: unknown }).code !== 1) throw error; return done(String((error as { stdout?: unknown }).stdout), false); }
}

/** Whether both pull requests change the same places, so that merging one puts the other in conflict. Undefined when Git cannot tell, with the reason.
 *
 * Each is first merged with the target branch, and those two results with each other. The heads alone do not do: once one of them
 * has the newest target branch, it also conflicts with whatever the other one's conflict is about.
 *
 * Only objects are added to the clone: no branch, tag or FETCH_HEAD, and nothing in a working tree. */
export async function prsOverlap(a: ComparedPR, b: ComparedPR, signal: AbortSignal): Promise<{ overlap?: boolean; why?: string }> {
  const target = a.target ?? b.target;
  if (!a.head || !b.head || !target || /[\s:?*[\\^~]/.test(target)) return { why: 'the watcher did not report the commits or the target branch' };
  let why = 'no clone in the task folders has a remote for this repository';
  const repository = new URL(prRepository(a.url)), path = repository.pathname.slice(1);
  const pull = (url: string) => `refs/pull/${parsePR(url)?.number}/head`;
  const refs = [`refs/heads/${target}`, pull(a.url), pull(b.url)];
  for (const folder of new Set([a.folder, b.folder])) {
    if (!folder || !isAbsolute(folder)) continue;
    const git = gitIn(folder, signal);
    try {
      const remotes = (await git(['remote', '-v'])).split('\n').flatMap(line => {
        const [, name, url] = /^(\S+)\t(.+) \(fetch\)$/.exec(line) ?? [], found = url && remoteRepository(url);
        // Another host name or a shorter path may be the same server over SSH. The commits are checked below.
        return found && (`/${found.path}`.endsWith(`/${path}`) || found.path.includes('/') && path.endsWith(`/${found.path}`)) ? [{ name, near: found.host === repository.hostname }] : [];
      }).sort((one, other) => Number(other.near) - Number(one.near));
      for (const { name } of remotes) {
        const listed = new Map((await git(['ls-remote', name, ...refs], 20_000)).split('\n').map(line => line.split('\t').reverse() as [string, string]));
        const [base, ...heads] = refs.map(ref => listed.get(ref));
        // Another repository, or a push that the next check has yet to see.
        if (!base || heads[0] !== a.head || heads[1] !== b.head) { why = 'the remote has other commits than the last check'; continue; }
        const has = (commit: string) => git(['cat-file', '-e', `${commit}^{commit}`]).then(() => true, () => false);
        if (!(await Promise.all([base, a.head, b.head].map(has))).every(Boolean))
          await git(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance', '--no-recurse-submodules', '--refmap=', name, ...refs], 60_000);
        const merged = [];
        for (const head of [a.head, b.head]) merged.push(await git(['commit-tree', (await merge(git, head, base)).tree, '-p', base, '-m', 'Compared by Pinote']));
        return { overlap: !(await merge(git, merged[0], merged[1])).clean };
      }
    } catch (error) {
      if (signal.aborted) break;
      // Another folder may do. Git's own message can hold a remote's address, so only the step is named.
      const { cmd, code, killed } = error as { cmd?: string; code?: unknown; killed?: boolean }, step = /core\.fsmonitor=false ([a-z-]+)/.exec(cmd ?? '')?.[1];
      if (step !== 'remote') why = `git ${step ?? 'merge'} ${killed ? 'timed out' : `failed (${code ?? 'no result'})`}`;
    }
  }
  return { why };
}
