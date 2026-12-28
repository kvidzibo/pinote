import assert from 'node:assert/strict';
import test from 'node:test';
import { initTheme } from '@earendil-works/pi-coding-agent';
import { mergePRs } from '../extension/merge-prs.ts';

const url = (number: number, name = 'app') => `https://github.com/o/${name}/pull/${number}`;
const ready = (over = {}) => ({ title: 'Fix it', state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: 'a'.repeat(40),
  headRefName: 'fix', baseRefName: 'main', headRepository: { name: 'app' }, headRepositoryOwner: { login: 'O' }, ...over });

/** `prs` is GitHub's state; `onMerge` runs instead of a successful merge. */
async function run(links: string[] | null, prs: Record<string, any>, { choice = /^Merge/, onMerge }: { choice?: RegExp; onMerge?: (url: string) => object | void } = {}) {
  initTheme('dark', false);
  const merges: string[][] = [], notices: string[] = [], prompts: string[] = [];
  const exec: any = async (command: string, args: string[]) => {
    assert.equal(command, 'gh');
    const [group, action, target] = args, ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
    if (group === 'repo') return ok({ viewerDefaultMergeMethod: 'SQUASH' });
    if (action === 'view') {
      const pr = Array.isArray(prs[target]) ? prs[target].length > 1 ? prs[target].shift() : prs[target][0] : prs[target];
      return pr ? ok({ url: target, ...pr }) : { code: 1, stdout: '', stderr: 'HTTP 404' };
    }
    merges.push(args.slice(2));
    const result = onMerge?.(target);
    if (result) return result;
    prs[target] = ready({ state: 'MERGED' });
    return ok('');
  };
  const session: any = { signal: new AbortController().signal, tool: async () => links && { id: 7, agent_notes: { PRs: links } } };
  const ctx: any = { mode: 'tui', ui: {
    notify: (message: string) => notices.push(message),
    select: async (title: string, options: string[]) => { prompts.push(title); assert.equal(options[0], 'Cancel'); return options.find(option => choice.test(option)); },
    custom: (factory: any) => new Promise(resolve => {
      const component = factory({ requestRender() {}, terminal: { rows: 40, columns: 120 } }, { fg: (_: string, text: string) => text }, {}, (value: unknown) => { component.dispose(); resolve(value); });
    }),
  } };
  await mergePRs(exec, session, ctx, 1);
  return { merges, notices: notices.join('\n'), prompts };
}

test('merges every open linked PR in order, pinned to the confirmed commit', async () => {
  const forgejo = 'http://127.0.0.1:3000/o/r/pulls/4';
  const { merges, notices, prompts } = await run([url(2), url(1, 'lib'), url(3), forgejo],
    { [url(2)]: ready(), [url(1, 'lib')]: ready({ title: 'Two\nlines' }), [url(3)]: ready({ state: 'MERGED' }) });
  assert.deepEqual(merges, [url(2), url(1, 'lib')].map(target => [target, '--squash', '--match-head-commit', 'a'.repeat(40)]));
  assert.match(prompts[0], /o\/app#2 → main: Fix it\no\/lib#1 → main: Two lines\no\/app#3 already merged/);
  assert.ok(prompts[0].includes(forgejo) && notices.includes(forgejo));
  assert.match(notices, /o\/app#2 merged\no\/lib#1 merged/);
});

test('merges nothing when cancelled, unselected, unlinked or not entirely ready', async () => {
  assert.deepEqual((await run([url(1)], { [url(1)]: ready() }, { choice: /Cancel/ })).merges, []);
  for (const [links, prs, message] of [
    [null, {}, /No Pinote task/],
    [[], {}, /no linked PRs/],
    [[url(1), 'later'], { [url(1)]: ready() }, /not a PR link/],
    [[url(1), url(2)], { [url(1)]: ready(), [url(2)]: ready({ mergeStateStatus: 'UNSTABLE' }) }, /app#2: checks failing or pending/],
    [[url(1)], { [url(1)]: ready({ isDraft: true }) }, /draft/],
    [[url(1)], { [url(1)]: ready({ mergeStateStatus: 'NEW' }) }, /merge state NEW/],
    [[url(1), url(2)], { [url(1)]: ready(), [url(2)]: ready({ headRefName: 'next', baseRefName: 'fix' }) }, /app#2: stacked on o\/app#1/],
    [[url(1), url(2)], { [url(1)]: ready({ state: 'CLOSED' }), [url(2)]: ready({ headRefName: 'next', baseRefName: 'fix' }) }, /app#2: stacked on o\/app#1/],
    [[url(1), 'https://github.com/alice/app/pull/2'], { [url(1)]: ready({ headRepositoryOwner: { login: 'Alice' } }),
      'https://github.com/alice/app/pull/2': ready({ baseRefName: 'fix' }) }, /alice\/app#2: stacked on o\/app#1/],
    [[url(2, 'old'), url(1, 'old')], { [url(1, 'old')]: ready({ url: url(1) }), [url(2, 'old')]: ready({ url: url(2), headRefName: 'next', baseRefName: 'fix' }) }, /app#2: stacked on o\/app#1/],
    [Array.from({ length: 21 }, (_, i) => url(i + 1)), {}, /21 linked PRs/],
  ] as const) {
    const { merges, notices, prompts } = await run(links as any, { ...prs });
    assert.deepEqual([merges, prompts], [[], []]);
    assert.match(notices, message);
  }
  const forgejo = 'http://127.0.0.1:3000/o/r/pulls/4';
  assert.ok((await run([url(1), forgejo], { [url(1)]: ready({ isDraft: true }) })).notices.includes(forgejo));
  await assert.rejects(run([url(1), forgejo], {}), /HTTP 404[^]*pulls\/4/);
});

test('waits for GitHub to recompute mergeability and stops at the first problem', async () => {
  const waited = await run([url(1)], { [url(1)]: [ready({ mergeStateStatus: 'UNKNOWN' }), ready()] });
  assert.equal(waited.merges.length, 1);
  const pushed = await run([url(1), url(2), url(3)], { [url(1)]: ready(), [url(2)]: [ready(), ready({ headRefOid: 'b'.repeat(40) })], [url(3)]: ready() });
  assert.equal(pushed.merges.length, 1);
  assert.match(pushed.notices, /app#1 merged\nStopped at o\/app#2: changed since you confirmed\nNot attempted: o\/app#3/);
  const moved = await run([url(1, 'old')], { [url(1, 'old')]: ready({ url: 'https://github.com/New/app/pull/1' }), 'https://github.com/new/app/pull/1': ready() });
  assert.match(moved.prompts[0], /new\/app#1 → main/);
  assert.match(moved.notices, /new\/app#1 merged/);
  const retargeted = await run([url(1)], { [url(1)]: [ready(), ready({ baseRefName: 'release' })] });
  assert.deepEqual(retargeted.merges, []);
  const failed = await run([url(1)], { [url(1)]: ready() }, { onMerge: () => ({ code: 1, stdout: '', stderr: 'Not allowed' }) });
  assert.match(failed.notices, /Stopped at o\/app#1: Not allowed/);
});

test('reports what GitHub did, not gh’s exit code', async () => {
  const prs: Record<string, any> = { [url(1)]: ready() };
  const late = await run([url(1)], prs, { onMerge: () => { prs[url(1)] = ready({ state: 'MERGED' }); return { code: 1, stdout: '', stderr: 'timeout' }; } });
  assert.match(late.notices, /app#1 merged/);
  for (const [after, message] of [[undefined, /could not be verified/], [ready({ state: 'CLOSED' }), /closed/],
    [ready(), /not merged yet[^]*Not attempted: o\/app#2/], [ready({ state: 'MERGED', headRefOid: 'b'.repeat(40) }), /merged into main, but changed/]] as const) {
    const all: Record<string, any> = { [url(1)]: ready(), [url(2)]: ready() };
    const lost = await run([url(1), url(2)], all, { onMerge: target => { all[target] = after; return { code: 0, stdout: '', stderr: '' }; } });
    assert.equal(lost.merges.length, 1);
    assert.match(lost.notices, message);
  }
});
