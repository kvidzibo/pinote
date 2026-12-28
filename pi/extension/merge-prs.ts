import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { setTimeout as delay } from 'node:timers/promises';
import { reviewLinks } from '../pull-requests.js';
import { working } from './dialogs.ts';
import { clean } from './protocol.ts';
import type { PinoteSession } from './session.ts';

type PR = { url: string; title: string; state: string; isDraft: boolean; mergeStateStatus: string; headRefOid: string; headRefName: string; baseRefName: string;
  headRepository: { name: string } | null; headRepositoryOwner: { login: string } | null };
const line = (text: string, length: number) => clean(text).replace(/\n/g, ' ').slice(0, length);
/** Keeps every PR visible in the one confirmation. */
const maxLinks = 20;
const prFields = 'url,title,state,isDraft,mergeStateStatus,headRefOid,headRefName,baseRefName,headRepository,headRepositoryOwner';
const name = (url: string) => url.replace(/^https:\/\/github\.com\/(.+)\/pull\/(\d+)$/, '$1#$2');
const repo = (url: string) => url.replace(/\/pull\/\d+$/, '');
const headRepo = (pr: PR) => `https://github.com/${pr.headRepositoryOwner?.login}/${pr.headRepository?.name}`.toLowerCase();
/** GitHub's own verdict, including branch protection. UNSTABLE also covers checks that are not required. */
const blockers: Record<string, string> = {
  BEHIND: 'branch is behind its base', BLOCKED: 'blocked by required reviews or checks', DIRTY: 'merge conflicts',
  DRAFT: 'draft', UNKNOWN: 'mergeability still unknown', UNSTABLE: 'checks failing or pending',
};
const blocker = (pr: PR) => pr.isDraft ? blockers.DRAFT
  : ['CLEAN', 'HAS_HOOKS'].includes(pr.mergeStateStatus) ? undefined : blockers[pr.mergeStateStatus] ?? `merge state ${pr.mergeStateStatus}`;

/** Merge the selected task's GitHub PRs in linked order, after one confirmation. Nothing merges unless all are ready. */
export async function mergePRs(exec: ExtensionAPI['exec'], session: Pick<PinoteSession, 'tool' | 'signal'>, ctx: ExtensionContext, pollMs = 2_000): Promise<void> {
  if (ctx.mode !== 'tui') return;
  const { signal } = session;
  const notify = (message: string, type: 'info' | 'warning' = 'warning') => { if (!signal.aborted) ctx.ui.notify(clean(message), type); };
  const gh = async (...args: string[]) => {
    const { code, stdout, stderr } = await exec('gh', args, { timeout: 60_000 });
    if (code) throw new Error(stderr.trim() || `gh exited with code ${code}`);
    return stdout;
  };
  const view = async (url: string): Promise<PR> => JSON.parse(await gh('pr', 'view', url, '--json', prFields));
  /** GitHub computes mergeability in the background, and again after its base moves. */
  const settled = async (url: string) => {
    let pr = await view(url);
    for (let tries = 15; tries && pr.state === 'OPEN' && pr.mergeStateStatus === 'UNKNOWN'; tries--) {
      await delay(pollMs, undefined, { signal });
      pr = await view(url);
    }
    return pr;
  };
  const task = await session.tool('get_current', {}) as { id: number; agent_notes: Record<string, string | string[]> } | null;
  if (!task) return notify('No Pinote task is selected.');
  const links = reviewLinks(task.agent_notes);
  if (!links) return notify(`Task #${task.id} has a PR entry that is not a PR link. Fix it, then retry.`);
  if (!links.length) return notify(`Task #${task.id} has no linked PRs.`);
  if (links.length > maxLinks) return notify(`Task #${task.id} has ${links.length} linked PRs; /merge-prs handles up to ${maxLinks}.`);
  const urls = links.filter(url => url.startsWith('https://github.com/')), others = links.filter(url => !urls.includes(url));
  const list = others.join('\n');
  const manual = others.length ? `\nNot on GitHub, merge in the browser:\n${list.length > 8_000 ? `${others.length} PRs, see the task's fields` : list}` : '';
  if (!urls.length) return notify(manual.trim());

  const found = await working(ctx, 'Checking PRs…', () => Promise.all(urls.map(async link => {
    const pr = await settled(link);
    return { url: pr.url.toLowerCase(), pr }; // GitHub's own URL: a link can predate a rename or transfer.
  }))
    .catch(error => { throw new Error(`${line((error as Error).message, 500)}${manual}`); }), signal);
  if (!found || signal.aborted) return;
  const open = found.filter(({ pr }) => pr.state === 'OPEN');
  const skipped = found.filter(({ pr }) => pr.state !== 'OPEN').map(({ url, pr }) => `\n${name(url)} already ${pr.state.toLowerCase()}`).join('');
  if (!open.length) return notify(`No open PRs to merge.${skipped}${manual}`, 'info');
  const blocked = open.flatMap(({ url, pr }) => {
    // A stacked PR would land in its parent's branch, even one already merged or closed.
    const parent = found.find(other => headRepo(other.pr) === repo(url) && other.pr.headRefName === pr.baseRefName);
    const reason = parent ? `stacked on ${name(parent.url)}` : blocker(pr);
    return reason ? [`${name(url)}: ${reason}`] : [];
  });
  if (blocked.length) return notify(`Nothing merged. Not ready:\n${blocked.join('\n')}${manual}`);

  const accept = `Merge ${open.length} PR${open.length === 1 ? '' : 's'}`;
  const summary = open.map(({ url, pr }) => `${name(url)} → ${line(pr.baseRefName, 255)}: ${line(pr.title, 100)}`).join('\n');
  if (await ctx.ui.select(clean(`Pinote / Merge PRs of #${task.id}\n${summary}${skipped}${manual}`), ['Cancel', accept], { signal }) !== accept || signal.aborted) return;

  const done: string[] = [];
  let failure: string | undefined;
  await working(ctx, 'Merging PRs…', async () => {
    for (const { url, pr: confirmed } of open) {
      const unchanged = (pr: PR) => { if (pr.headRefOid !== confirmed.headRefOid || pr.baseRefName !== confirmed.baseRefName) throw new Error(`${pr.state === 'MERGED' ? `merged into ${line(pr.baseRefName, 255)}, but ` : ''}changed since you confirmed`); };
      try {
        signal.throwIfAborted();
        const { viewerDefaultMergeMethod: method } = JSON.parse(await gh('repo', 'view', repo(url), '--json', 'viewerDefaultMergeMethod'));
        if (!['MERGE', 'SQUASH', 'REBASE'].includes(method)) throw new Error('unknown default merge method');
        // Last read before merging: gh can pin the commit, but not the base branch.
        const pr = await settled(url);
        unchanged(pr);
        if (pr.state === 'MERGED') { done.push(`${name(url)} merged`); continue; }
        const reason = pr.state !== 'OPEN' ? pr.state.toLowerCase() : blocker(pr);
        if (reason) throw new Error(reason);
        signal.throwIfAborted();
        let error: unknown;
        await gh('pr', 'merge', url, `--${method.toLowerCase()}`, '--match-head-commit', confirmed.headRefOid).catch(reason => { error = reason; });
        // gh can fail after the merge happened, or succeed by only adding the PR to a merge queue.
        const after = await view(url).catch(() => undefined);
        if (after?.state !== 'MERGED') throw error ?? new Error(!after ? 'merge requested, but its result could not be verified'
          : after.state === 'OPEN' ? 'accepted by GitHub, not merged yet (merge queue?)' : after.state.toLowerCase());
        unchanged(after);
        done.push(`${name(url)} merged`);
      } catch (error) { failure = `${name(url)}: ${line((error as Error).message, 500)}`; return; }
    }
  }, signal);
  const rest = open.slice(done.length + 1).map(({ url }) => name(url));
  notify([...done, ...(failure ? [`Stopped at ${failure}`] : []), ...(failure && rest.length ? [`Not attempted: ${rest.join(', ')}`] : [])].join('\n') + manual, failure ? 'warning' : 'info');
}
