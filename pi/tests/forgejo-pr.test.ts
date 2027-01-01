import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { FieldResult } from '../field-events.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'forgejo-watcher-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'pi-note.json');
  const requestsFile = join(dir, 'requests.json');
  const preload = join(dir, 'fetch.mjs');
  writeFileSync(preload, `import { writeFileSync } from 'node:fs';
const defaults = JSON.parse(process.env.SCENARIO);
const requests = []; const pulls = {};
const deadline = new AbortController(), repos = new Set();
const timeout = AbortSignal.timeout;
if (defaults.batchLimit) AbortSignal.timeout = ms => ms === 25000 ? deadline.signal : timeout(ms);
globalThis.fetch = async (url, options) => {
  requests.push({url, headers:options.headers, redirect:options.redirect, timed:!!options.signal});
  writeFileSync(process.env.REQUESTS_FILE, JSON.stringify(requests));
  const repo = /\\/repos\\/owner\\/([^/]+)/.exec(url)?.[1] ?? 'repo';
  if (defaults.batchLimit && !repos.has(repo) && repos.size >= defaults.batchLimit) {
    deadline.abort(); throw new Error('Deadline');
  }
  repos.add(repo);
  const scenario = { ...defaults, ...defaults.routes?.[repo] };
  if (scenario.fail) throw new Error('SECRET credential');
  if (scenario.httpStatus) return new Response('SECRET credential', {status:scenario.httpStatus});
  if (scenario.empty) return new Response(null, {status:204});
  if (scenario.oversize) return new Response('x'.repeat(1024 * 1024 + 1));
  if (scenario.raw !== undefined) return new Response(scenario.raw);
  if (/\\/repos\\/owner\\/[^/]+$/.test(url)) return scenario.repositoryStatus ? new Response('{}', {status:scenario.repositoryStatus})
    : new Response(JSON.stringify(scenario.repository ?? {has_actions:false}));
  if (/\\/actions\\/runs\\?/.test(url)) return scenario.runsStatus ? new Response('{}', {status:scenario.runsStatus})
    : new Response(JSON.stringify(scenario.runs ?? {workflow_runs:[],total_count:0}));
  const page = /[?&]page=(\\d+)/.exec(url)?.[1];
  const metadata = /\\/(issues\\/\\d+\\/comments|pulls\\/\\d+\\/reviews(?:\\/\\d+\\/comments)?)(?:\\?|$)/.exec(url)?.[1];
  if (metadata) {
    const sample = scenario.metadata?.[metadata];
    if (!sample || sample.status) return new Response('{}', {status:sample?.status ?? 404});
    return new Response(JSON.stringify(page ? sample.pages?.[Number(page)-1] ?? [] : sample.rows));
  }
  const body = page ? scenario.pages[Number(page)-1] ?? {statuses:null,total_count:0} : scenario.pulls[Math.min((pulls[repo] = (pulls[repo] ?? -1) + 1),scenario.pulls.length-1)];
  return new Response(JSON.stringify(body));
};`);
  const script = fileURLToPath(new URL('../watchers/forgejo-pr.mjs', import.meta.url));
  const base = 'https://forgejo.example/git';
  const value = `${base}/owner/repo/pulls/42`;
  const event = { version: 1, event: 'added', taskId: 1, field: 'PR', value, previousValue: null, eventId: 'event-1' };
  const pr = { state: 'open', merged: false, mergeable: true, head: { sha: 'a'.repeat(40) } };
  const check = { context: 'CI untrusted SECRET', status: 'success' };
  const page = (statuses: object[]) => ({ sha: pr.head.sha, total_count: statuses.length, statuses });
  const trusted = [{ url: base, tokenEnv: 'TEST_FORGEJO_TOKEN' }];
  function invoke(scenario: object = {}, patch: object = {}, entries: unknown = trusted, token = 'SECRET') {
    writeFileSync(config, JSON.stringify({ forgejoInstances: entries }));
    rmSync(requestsFile, { force: true });
    const result = spawnSync(script, [], {
      input: JSON.stringify({ ...event, ...patch }), encoding: 'utf8', timeout: 5000,
      env: { ...process.env, PI_CODING_AGENT_DIR: dir, TEST_FORGEJO_TOKEN: token,
        NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`, REQUESTS_FILE: requestsFile,
        SCENARIO: JSON.stringify({ pulls: [pr], pages: [page([check])], ...scenario }) },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim().split('\n').length, 1);
    assert.doesNotMatch(result.stdout + result.stderr, /SECRET|credential|untrusted/);
    let requests: any[] = [];
    try { requests = JSON.parse(readFileSync(requestsFile, 'utf8')); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    return { output: FieldResult.parse(JSON.parse(result.stdout)), requests, stderr: result.stderr };
  }
  return { base, value, pr, check, page, trusted, invoke };
}

test('Forgejo executable trusts configured instances only and checks complete current-head statuses', (t) => {
  const { base, value, pr, check, page, trusted, invoke: run } = fixture(t);
  const diff = { additions: 0, deletions: 7 };
  const passing = run({ pulls: [{ ...pr, additions: 1, deletions: 2 }, { ...pr, ...diff }] }, { event: 'check', value: `[PR](${value})` });
  assert.equal(passing.output.state, 'passing');
  assert.deepEqual(passing.output.diff, diff);
  assert.equal(run({ pulls: [{ state: 'closed', merged: true }] }, { value: `- [PR](${value})` }).output.state, 'merged');
  for (const deletions of [undefined, null, '1', -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const { output } = run({ pulls: [{ ...pr, ...diff }, { ...pr, additions: 1, deletions }] });
    assert.equal(output.state, 'passing');
    assert.equal(output.diff, undefined, 'Never reuse counts from an earlier snapshot');
  }
  assert.equal(passing.output.display?.color, 'success');
  assert.deepEqual(passing.requests.map((r) => r.url), [
    `${base}/api/v1/repos/owner/repo/pulls/42`,
    `${base}/api/v1/repos/owner/repo/commits/${pr.head.sha}/status?page=1&limit=50`,
    `${base}/api/v1/repos/owner/repo/commits/${pr.head.sha}/status?page=2&limit=50`,
    `${base}/api/v1/repos/owner/repo/pulls/42`,
  ]);
  assert.ok(passing.requests.every((r) => r.headers.Authorization === 'token SECRET' && r.redirect === 'error' && r.timed));
  for (const origin of ['https://forgejo.example:443/git', 'https://forgejo.example:8443/git', 'https://FORGEJO.example:443',
    'http://127.0.0.1:3000', 'http://127.0.0.1:3000/git', 'http://[::1]:3000/git']) {
    const { output, requests } = run({}, { value: `${origin}/owner/repo/pulls/42` }, [{ url: origin, tokenEnv: 'TEST_FORGEJO_TOKEN' }]);
    assert.equal(output.state, 'passing');
    assert.ok(requests.every((r) => r.url.startsWith(`${new URL(origin).href.replace(/\/$/, '')}/api/v1/`) && r.headers.Authorization === 'token SECRET'));
  }
  assert.equal(run({}, { value: value.replace('forgejo.example', 'forgejo.example:443') }).output.state, 'passing');
  assert.equal(run({}, {}, [{ url: base.replace('forgejo.example', 'forgejo.example:443') }]).output.state, 'passing');
  const anonymous = run({}, {}, [{ url: base }]);
  assert.ok(anonymous.requests.every((r) => !r.headers.Authorization));
  const failureScenario = { pages: [page([check]), page([{ ...check, context: 'other', status: 'failure' }])] };
  const failure = run(failureScenario).output;
  assert.equal(failure.state, 'failed', 'Server-capped pages and per-page totals cannot hide a later failure');
  assert.equal(failure.display?.color, 'error');
  assert.equal(failure.recheckAfterSeconds, 60);
  assert.equal(run(failureScenario, { params: { interval: 300 } }).output.recheckAfterSeconds, 300, 'The interval setting replaces the default');
  assert.equal(run(failureScenario, { previousResult: failure }).output.notification?.key, failure.notification?.key);
  assert.notEqual(run(failureScenario, { value: value.replace('forgejo.example', 'other.example') },
    [{ url: base.replace('forgejo.example', 'other.example') }]).output.notification?.key, failure.notification?.key);
  const moved = { ...pr, head: { sha: 'b'.repeat(40) } };
  assert.notEqual(run({ pulls: [moved], pages: [{ ...page([{ ...check, status: 'failure' }]), sha: moved.head.sha }] }).output.notification?.key,
    run({ pages: [page([{ ...check, status: 'failure' }])] }).output.notification?.key);
  const stale = run({ ...failureScenario, pulls: [pr, moved] }).output;
  assert.equal(stale.state, 'pending');
  assert.equal(stale.display?.color, 'warning');
  assert.equal(stale.notification, undefined, 'A changed head never triggers an obsolete failure');
  for (const status of ['pending', 'error', 'failure', 'warning', 'success', 'skipped']) {
    assert.equal(run({ pages: [page([{ ...check, status }])] }).output.state,
      ['error', 'failure', 'warning'].includes(status) ? 'failed' : status === 'pending' ? 'pending' : 'passing');
  }
  const unchecked = run({ pages: [] });
  assert.equal(unchecked.output.state, 'passing', 'A mergeable PR awaits nothing where Actions is disabled');
  assert.equal(unchecked.output.display?.color, 'success');
  assert.equal(unchecked.output.summary, 'PR #42 has no checks');
  assert.deepEqual(unchecked.requests.slice(-2).map((r) => r.url), [`${base}/api/v1/repos/owner/repo`, `${base}/api/v1/repos/owner/repo/pulls/42`]);
  const actions = { pages: [], repository: { has_actions: true } };
  const unreported = run(actions);
  assert.equal(unreported.output.state, 'pending', 'Actions may have yet to queue its runs');
  assert.equal(unreported.output.summary, 'PR #42 awaiting checks (head aaaaaaaaaaaa)');
  assert.deepEqual(unreported.requests.slice(-2).map((r) => r.url), [`${base}/api/v1/repos/owner/repo/actions/runs?head_sha=${pr.head.sha}`
    + '&status=unknown&status=waiting&status=running&status=blocked&limit=1', `${base}/api/v1/repos/owner/repo/pulls/42`]);
  for (const previousResult of [unreported.output, { ...passing.output, summary: 'PR #42 has no checks (head aaaaaaaaaaaa)' }]) {
    const idle = run(actions, { previousResult }).output;
    assert.equal(idle.state, 'passing', 'No run on two consecutive checks: nothing is awaited');
    assert.equal(idle.summary, 'PR #42 has no checks (head aaaaaaaaaaaa)');
  }
  assert.equal(run({ ...actions, pulls: [moved] }, { previousResult: unreported.output }).output.summary,
    'PR #42 awaiting checks (head bbbbbbbbbbbb)', 'A new head may have yet to queue its runs');
  assert.equal(run({ ...actions, pulls: [pr, moved] }, { previousResult: unreported.output }).output.summary,
    'PR #42 head changed; checks pending', 'A push during the runs lookup supersedes its evidence');
  const runsThenPull = (requests: any[]) => assert.deepEqual(requests.slice(-2).map((r) => r.url.replace(/\?.*/, '')),
    [`${base}/api/v1/repos/owner/repo/actions/runs`, `${base}/api/v1/repos/owner/repo/pulls/42`]);
  const drafted = run({ ...actions, pulls: [pr, { ...pr, draft: true, mergeable: false }] }, { previousResult: unreported.output });
  assert.equal(drafted.output.summary, 'PR #42 is a draft', 'Decisions use the snapshot read after the runs lookup');
  runsThenPull(drafted.requests);
  const closedRun = run({ ...actions, runs: { workflow_runs: [{ status: 'running' }], total_count: 1 }, pulls: [pr, { state: 'closed', merged: false }] });
  assert.equal(closedRun.output.state, 'closed', 'A PR closed during the runs lookup is closed');
  runsThenPull(closedRun.requests);
  assert.equal(run({ pages: [], repositoryStatus: 500, pulls: [pr, { state: 'closed', merged: false }] }).output.state, 'closed',
    'An unneeded repository error never hides a closed PR');
  assert.equal(run({ pages: [], pulls: [{ ...pr, mergeable: false }, pr] }).output.summary, 'PR #42 checks pending',
    'A PR that became mergeable during the check awaits evidence for its checks');
  for (const scenario of [{ runs: { workflow_runs: [{ status: 'running' }], total_count: 1 } }, { runs: { workflow_runs: [], total_count: 1 } },
    { runsStatus: 404 }, { runs: {} }]) {
    const running = run({ ...actions, ...scenario }, { previousResult: unreported.output }).output;
    assert.equal(running.state, 'pending', 'Active, unavailable or unrecognized runs never pass');
    assert.equal(running.summary, 'PR #42 checks pending');
  }
  assert.equal(run({ pages: [], repository: {} }).output.state, 'error');
  const unmergeablePR = { ...pr, mergeable: false };
  const checking = run({ pages: [], pulls: [unmergeablePR] });
  assert.equal(checking.output.state, 'pending');
  assert.equal(checking.output.summary, 'PR #42 checking mergeability (head aaaaaaaaaaaa)');
  assert.equal(checking.output.display?.color, 'warning');
  assert.equal(checking.output.notification, undefined, 'One false mergeability may be a merge check in progress');
  assert.ok(checking.requests.every((r) => !r.url.endsWith('/owner/repo')), 'Only a mergeable PR without statuses reads the repository');
  const conflict = run({ pulls: [unmergeablePR] }, { previousResult: checking.output }).output;
  assert.equal(conflict.state, 'conflict', 'Still not mergeable on the next check');
  assert.equal(conflict.summary, 'PR #42 not mergeable');
  assert.equal(conflict.display?.color, 'error');
  assert.ok(conflict.notification?.key.startsWith('forgejo-pr:'));
  assert.equal(run({ pulls: [unmergeablePR] }, { previousResult: conflict }).output.notification?.key, conflict.notification?.key);
  for (const previousResult of [checking.output, conflict]) {
    const pushed = run({ pulls: [{ ...unmergeablePR, head: moved.head }], pages: [] }, { previousResult }).output;
    assert.equal(pushed.summary, 'PR #42 checking mergeability (head bbbbbbbbbbbb)', 'A new head is checked afresh');
  }
  assert.equal(run({ pulls: [unmergeablePR], pages: [page([{ ...check, status: 'pending' }])] }, { previousResult: checking.output }).output.summary,
    'PR #42 checks pending');
  const draft = run({ pulls: [{ ...unmergeablePR, draft: true }] }, { previousResult: checking.output }).output;
  assert.equal(draft.state, 'pending', 'A draft is never mergeable');
  assert.equal(draft.summary, 'PR #42 is a draft');
  assert.equal(run({ pulls: [{ ...unmergeablePR, draft: true }], pages: [page([{ ...check, status: 'failure' }])] }).output.state, 'failed');
  const resolved = run({}, { previousResult: conflict }).output;
  assert.equal(resolved.state, 'passing');
  assert.equal(resolved.notification, undefined);
  for (const merged of [false, true]) {
    const terminal = { ...pr, state: 'closed', merged, ...diff };
    for (const response of [terminal, { state: 'closed', merged, head: { sha: '' } }, { state: 'closed', merged, head: null }]) {
      for (const pulls of [[response], [pr, response]]) {
        const { output, requests } = run({ pulls });
        assert.deepEqual(output.diff, response === terminal ? diff : undefined);
        assert.equal(output.state, merged ? 'merged' : 'closed');
        assert.equal(output.display?.strikethrough, false);
        assert.equal(output.display?.color, merged ? 'accent' : 'muted');
        assert.equal(output.recheckAfterSeconds, undefined);
        assert.equal(output.notification, undefined);
        if (pulls.length === 1) assert.equal(requests.length, 1, 'Terminal PRs need no commit-status request');
      }
    }
  }
  for (const scenario of [{ fail: true }, { httpStatus: 401 }, { httpStatus: 302 }, { raw: 'SECRET not JSON' },
    { oversize: true }, { pulls: [{}] }, { pulls: [{ ...pr, head: { sha: 'invalid' } }] }, { pulls: [{ ...pr, draft: 'yes' }] },
    { pages: [], repositoryStatus: 500 }, { pages: [{}] }, { pages: [{ statuses: [], total_count: 1 }] }, { pages: [page([{ ...check, status: 'bogus' }])] },
    { pages: [{ ...page([check]), sha: moved.head.sha }] }, { pages: [page([check]), page([check])] },
    { pages: Array.from({ length: 21 }, (_, i) => page([{ ...check, context: `CI ${i}` }])) }]) {
    const { output, stderr } = run(scenario);
    assert.deepEqual(output, { state: 'error', summary: 'Unable to check Forgejo PR status', recheckAfterSeconds: 120 });
    assert.equal(stderr, 'Forgejo PR field handler failed\n');
  }
  for (const [cause, scenario, ...rest] of [['authentication', { httpStatus: 401 }], ['not found', { httpStatus: 404 }], ['rate limit', { httpStatus: 429 }],
    ['server error', { httpStatus: 502 }], ['timeout', { httpStatus: 504 }], ['server error', { pages: [], repositoryStatus: 500 }],
    ['invalid response', { empty: true }], ['invalid response', { raw: 'SECRET not JSON' }], ['invalid response', { oversize: true }], ['invalid response', { pulls: [{}] }],
    ['other', { fail: true }], ['authentication', {}, trusted, ''], ['configuration', {}, null]] as [string, object, unknown?, string?][]) {
    assert.equal(run(scenario, { reportCause: true }, ...rest).output.cause, cause);
    if (cause !== 'configuration') assert.equal(run(scenario, { reportCause: true, field: 'PRs' }, ...rest).output.items?.[0].cause, cause);
  }
  assert.equal(run({ fail: true }, { params: { interval: 3600 } }).output.recheckAfterSeconds, 3600, 'Errors retry at a longer interval');
  for (const origin of ['http://forgejo.example', 'http://localhost:3000', 'http://localhost.localdomain:3000',
    'http://127.0.0.2:3000', 'http://192.168.1.1:3000', 'http://[::2]:3000', 'http://127.0.0.1.evil:3000']) {
    const { output, requests } = run({}, {}, [{ url: origin }]);
    assert.equal(output.state, 'error', `Non-loopback HTTP configuration must be rejected: ${origin}`);
    assert.equal(requests.length, 0);
    const untrusted = run({}, { value: `${origin}/owner/repo/pulls/42` });
    assert.deepEqual(untrusted.output, {});
    assert.equal(untrusted.requests.length, 0);
  }
  const localBase = 'http://127.0.0.1:3000/git';
  for (const candidate of ['http://127.0.0.1:3001/git', 'http://[::1]:3000/git',
    'http://127.0.0.1:3000/git-other', 'http://user:SECRET@127.0.0.1:3000/git']) {
    const { output, requests } = run({}, { value: `${candidate}/owner/repo/pulls/42` }, [{ url: localBase, tokenEnv: 'TEST_FORGEJO_TOKEN' }]);
    assert.deepEqual(output, {});
    assert.equal(requests.length, 0, 'Loopback HTTP still requires the exact configured instance scope');
  }
  for (const entries of [null, {}, [{ url: 'http://forgejo.example' }], [{ url: `${base}/../evil` }],
    [{ url: base, tokenEnv: 'bad-name' }], [{ url: base, token: 'SECRET' }], [...trusted, ...trusted]]) {
    const { output, requests } = run({}, {}, entries);
    assert.equal(output.state, 'error');
    assert.equal(requests.length, 0);
  }
  assert.equal(run({}, {}, trusted, '').output.state, 'error');
  for (const patch of [{ field: 'Other' }, { event: 'removed' }, ...[
    'https://github.com/owner/repo/pull/42', 'https://untrusted.example/owner/repo/pulls/42',
    'https://forgejo.example.evil/git/owner/repo/pulls/42', 'https://forgejo.example/git-other/owner/repo/pulls/42',
    'https://user:SECRET@forgejo.example/git/owner/repo/pulls/42',
    `${value}?x=1`, `${value}#fragment`, `${value}/extra`, `${value}\u001b[31m`,
    `${base}/owner/../pulls/42`, `${base}/owner/%2e%2e/pulls/42`, `${base}/owner/repo/pulls/9007199254740992`, null,
  ].map((value) => ({ value }))]) {
    const { output, requests } = run({}, patch);
    assert.deepEqual(output, {});
    assert.equal(requests.length, 0, 'Untrusted values cannot cause authenticated requests');
  }
  const routes = {
    passing: {},
    failed: { pulls: [{ ...pr, ...diff }], pages: [page([{ ...check, status: 'failure' }])] },
    pending: { pages: [page([{ ...check, status: 'pending' }])] },
    merged: { pulls: [{ state: 'closed', merged: true, additions: 3, deletions: 0 }] },
    closed: { pulls: [{ state: 'closed', merged: false }] },
    broken: { fail: true },
    conflict: { pulls: [{ ...pr, mergeable: false }] },
  };
  const batchURLs = Object.keys(routes).map((repo) => `${base}/owner/${repo}/pulls/42`);
  const foreign = [
    'https://github.com/owner/repo/pull/42', 'https://untrusted.example/owner/repo/pulls/42',
    `${base}-other/owner/repo/pulls/42`, `${value}?secret=1`, `${value}/extra`,
    `${base}/owner/%2e%2e/pulls/42`, 'https://user:SECRET@forgejo.example/git/owner/repo/pulls/42',
    `${base}/owner/repo/pulls/9007199254740992`,
  ];
  const batchValue = [...batchURLs.map((url) => `- [PR](${url})`), ...foreign].join('\n');
  const afterFooter = [...Array.from({ length: 64 }, (_, i) => `https://github.com/org/repo/pull/${i + 1}`), batchURLs[3]];
  assert.equal(run({ routes }, { field: 'PRs', value: afterFooter.join('\n') }).output.items?.[0].state, 'merged');
  const batch = run({ routes }, { field: 'PRs', value: batchValue });
  assert.deepEqual(batch.output.items?.map((item) => item.url), batchURLs);
  assert.deepEqual(batch.output.items?.map((item) => item.state), ['passing', 'failed', 'pending', 'merged', 'closed', 'error', 'pending']);
  assert.deepEqual(batch.output.items?.map((item) => item.diff),
    [undefined, diff, undefined, { additions: 3, deletions: 0 }, undefined, undefined, undefined]);
  const confirmedBatch = run({ routes }, { field: 'PRs', value: batchValue, previousResult: batch.output }).output;
  assert.equal(confirmedBatch.items?.[6].state, 'conflict', 'Each PR is confirmed against its own previous item');
  assert.equal(confirmedBatch.items?.[2].summary, 'PR #42 checks pending');
  assert.match(confirmedBatch.notification?.message ?? '', /owner\/conflict\/pulls\/42: PR is not mergeable/);
  assert.deepEqual(batch.output.items?.slice(0, 5).map((item) => item.display?.color), ['success', 'error', 'warning', 'accent', 'muted']);
  assert.equal(batch.output.items?.[1].notification?.key,
    run(routes.failed, { value: batchURLs[1] }).output.notification?.key, 'Batch failure retains single-PR identity');
  assert.equal(batch.output.items?.[5].recheckAfterSeconds, 120);
  assert.equal(batch.output.recheckAfterSeconds, 60);
  assert.equal(run({ routes }, { field: 'PRs', value: batchValue, params: { interval: 300 } }).output.recheckAfterSeconds, 300);
  assert.ok(batch.output.notification);
  assert.ok(batch.requests.every((request) => request.url.startsWith(`${base}/api/v1/repos/owner/`)
    && Object.keys(routes).some((repo) => request.url.startsWith(`${base}/api/v1/repos/owner/${repo}/`))
    && request.headers.Authorization === 'token SECRET' && request.redirect === 'error' && request.timed));
  const outage = run({ routes: { ...routes, failed: { fail: true } } },
    { field: 'PRs', value: batchValue, previousResult: confirmedBatch });
  assert.equal(outage.output.items?.[1].state, 'error');
  assert.equal(outage.output.items?.[1].notification?.key, batch.output.items?.[1].notification?.key);
  assert.equal(outage.output.notification?.key, confirmedBatch.notification?.key);
  assert.equal(outage.output.items?.[0].state, 'passing');
  // Four PRs fit per batch. The first two need a second observation of this head
  // after being queued in batch 2 and cut short or queued in batch 3.
  const slow = { batchLimit: 4, routes: { conflict: routes.conflict, empty: { pages: [], repository: { has_actions: true } } } };
  const slowURLs = ['conflict', 'empty', ...Array.from({ length: 10 }, (_, i) => `repo${i}`)]
    .map((repo) => `${base}/owner/${repo}/pulls/42`).join('\n');
  const rotate = (previousResult?: FieldResult) => run(slow, { field: 'PRs', value: slowURLs, previousResult }).output;
  const initial = rotate();
  assert.deepEqual(initial.items?.slice(0, 2).map((item) => item.state), ['pending', 'pending']);
  const deferred = rotate(rotate(initial));
  assert.deepEqual(deferred.items?.slice(0, 2).map((item) => item.state), ['error', 'error']);
  assert.equal(deferred.notification, undefined);
  const resumed = rotate(deferred);
  assert.deepEqual(resumed.items?.slice(0, 2).map((item) => item.state), ['conflict', 'passing']);
  assert.match(resumed.notification?.message ?? '', /owner\/conflict\/pulls\/42: PR is not mergeable/);

  const missingTokenURL = 'https://no-token.example/owner/repo/pulls/42';
  const missingToken = run({}, { field: 'PRs', value: `${batchURLs[0]}\n${missingTokenURL}` }, [
    ...trusted, { url: 'https://no-token.example', tokenEnv: 'TEST_FORGEJO_TOKEN' },
  ], '');
  assert.deepEqual(missingToken.output.items?.map((item) => item.state), ['error', 'error']);
  assert.equal(missingToken.requests.length, 0, 'Missing environment tokens never cause anonymous fallback');
  const ignoredBatch = run({}, { field: 'PRs', value: foreign.join('\n') });
  assert.deepEqual(ignoredBatch.output, {});
  assert.equal(ignoredBatch.requests.length, 0);
  const noTrust = run({ routes }, { field: 'PRs', value: batchValue }, []);
  assert.deepEqual(noTrust.output, {});
  assert.equal(noTrust.requests.length, 0);
  assert.deepEqual(run({}, {}, []).output, {});
});

test('Forgejo manager observations track PR, status attempts, reviews and comment edits without exposing text', (t) => {
  const { base, pr, check, page, invoke } = fixture(t);
  const commentsPath = 'issues/42/comments', reviewsPath = 'pulls/42/reviews', feedbackPath = 'pulls/42/reviews/4/comments';
  const initial = { ...pr, title: 'untrusted title', body: 'untrusted PR body', base: { ref: 'old', sha: 'A'.repeat(40) } };
  const current = { ...initial, head: { sha: pr.head.sha.toUpperCase() }, base: { ref: 'b'.repeat(260), sha: 'B'.repeat(64) }, draft: false };
  const checks = [{ ...check, id: 1 }, { context: 'other', status: 'pending', id: 2 }, { context: 'third', status: 'error', id: 3 },
    { context: 'fourth', status: 'skipped', id: 4 }];
  const comment = { id: 1, body: 'untrusted comment', updated_at: '2026-01-01T00:00:00Z' };
  const approval = { id: 4, state: 'APPROVED', body: 'untrusted feedback', user: { id: 10, login: 'untrusted login' }, comments_count: 1 };
  const request = { id: 5, state: 'REQUEST_REVIEW', team: { id: 11, name: 'untrusted team' } };
  const metadata = {
    [commentsPath]: { pages: [[comment], [{ ...comment, id: 2 }]] },
    [reviewsPath]: { pages: [[approval, request]] },
    [feedbackPath]: { rows: [{ ...comment, path: 'untrusted path' }] },
  };
  const scenario = { pulls: [initial, current], pages: checks.map((check) => page([check])), metadata };
  const manage = (patch: object = {}) => invoke({ ...scenario, ...patch }, { managerPR: true });
  const { output, requests } = manage();
  assert.equal(output.state, 'failed');
  const obs = output.observation!;
  const { checks: checkHash, requests: requestHash, comments: commentHash, reviews: reviewHash, failures: failedHash, inline: inlineHash, ...details } = obs;
  for (const hash of [checkHash, requestHash, commentHash, reviewHash, failedHash, inlineHash]) assert.match(String(hash), /^[0-9a-f]{64}$/);
  assert.deepEqual(details, {
    head: pr.head.sha, base: 'b'.repeat(64), target: 'b'.repeat(256), draft: false, mergeable: 'yes',
    pending: 1, failed: 1, passed: 2, decision: 'approved', hasFeedback: true,
  });
  assert.ok(requests.every((r) => r.url.startsWith(`${base}/api/v1/repos/owner/repo/`)
    && r.headers.Authorization === 'token SECRET' && r.redirect === 'error' && r.timed));
  const same = manage({ pages: [page([...checks].reverse())], metadata: {
    ...metadata, [commentsPath]: { pages: [...metadata[commentsPath].pages].reverse() },
    [reviewsPath]: { pages: [[request], [approval]] },
  } }).output;
  assert.deepEqual(same.observation, obs, 'Reordering or repaging metadata does not change it');
  for (const attempt of [{ id: 12 }, { run_attempt: 2 }, { updated_at: '2026-01-01T00:01:00Z' }]) {
    const rerun = manage({ pages: [page([{ ...checks[0], ...attempt }, ...checks.slice(1)])] }).output;
    assert.notEqual(rerun.observation?.checks, checkHash, 'Same-state rerun');
    assert.equal(rerun.notification?.key, output.notification?.key, 'Attempts do not change ordinary failure alert identity');
  }
  const swapped = checks.map((check, index) => ({ ...check, status: checks[index === 0 ? 1 : index === 1 ? 0 : index].status }));
  assert.notEqual(manage({ pages: [page(swapped)] }).output.observation?.checks, checkHash, 'Same counts, different individual statuses');
  const rebased = manage({ pulls: [current, { ...current, base: { ...current.base, sha: 'c'.repeat(64) } }] }).output;
  assert.deepEqual(rebased.observation, { ...obs, base: 'c'.repeat(64) });
  const moved = manage({ pulls: [initial, { ...current, head: { sha: 'd'.repeat(40) }, draft: true, mergeable: false }] }).output;
  assert.equal(moved.state, 'pending');
  assert.equal(moved.observation?.head, 'd'.repeat(40));
  assert.equal(moved.observation?.draft, true);
  assert.equal(moved.observation?.mergeable, 'no');
  for (const key of ['checks', 'pending', 'failed', 'passed'] as const) assert.equal(moved.observation?.[key], undefined);
  const updated = (path: string, sample: object) => manage({ metadata: { ...metadata, [path]: sample } }).output.observation;
  assert.notEqual(updated(commentsPath, { pages: [[{ ...comment, body: 'untrusted edit' }], metadata[commentsPath].pages[1]] })?.comments, commentHash);
  assert.notEqual(updated(feedbackPath, { rows: [{ ...comment, body: 'untrusted inline edit' }] })?.inline, inlineHash);
  assert.notEqual(updated(reviewsPath, { pages: [[request, { ...approval, body: 'untrusted review edit' }]] })?.reviews, reviewHash);
  assert.notEqual(updated(reviewsPath, { pages: [[approval]] })?.requests, requestHash);
  const outage = manage({ pulls: [initial, { ...current, requested_reviewers: [approval.user] }],
    metadata: { ...metadata, [reviewsPath]: { status: 503 } } }).output.observation;
  assert.equal(outage?.requests, undefined, 'a partial request list is not a new snapshot');
  assert.equal(outage?.decision, undefined);
  const changes = { ...approval, id: 6, state: 'REQUEST_CHANGES', comments_count: 0 };
  const changed = updated(reviewsPath, { pages: [[approval, request, changes]] });
  assert.equal(changed?.decision, 'changes_requested');
  assert.notEqual(changed?.reviews, reviewHash);
  const stale = updated(reviewsPath, { pages: [[approval, request, { ...changes, stale: true, updated_at: '2026-12-25T10:00:00Z' }]] });
  assert.equal(stale?.reviews, changed?.reviews, 'a push is not new feedback');
  assert.equal(stale?.decision, 'changes_requested', 'a push cannot dismiss a rejection');
  assert.equal(updated(reviewsPath, { pages: [[{ ...approval, stale: true }]] })?.decision, 'none', 'stale approvals are not evidence');
  assert.equal(updated(reviewsPath, { pages: [[{ ...changes, dismissed: true }, approval, request]] })?.decision, 'review_required');
  assert.equal(updated(reviewsPath, { pages: [] })?.decision, 'none');
  for (const flag of [undefined, false, 'true']) {
    const ordinary = invoke(scenario, { managerPR: flag });
    assert.deepEqual(ordinary.output.observation, { head: pr.head.sha, target: 'b'.repeat(256) }, 'Only the commit and its target branch');
    assert.equal(ordinary.requests.length, scenario.pages.length + 3, 'No optional network calls for ordinary events');
  }
});

test('a merged Forgejo PR names its merge commit and how its checks ended, if asked', (t) => {
  const { base, pr, invoke } = fixture(t), head = pr.head.sha, merge = 'c'.repeat(40);
  const pulls = [{ state: 'closed', merged: true, head: pr.head, merge_commit_sha: merge }], event = { field: 'PRs', value: `${base}/owner/repo/pulls/42` };
  const observed = (scenario: object, reportMerge = true) => invoke({ pulls, ...scenario }, { ...event, reportMerge }).output.items![0].observation;
  assert.deepEqual(observed({}, false), { head });
  assert.deepEqual(observed({}), { head, merge, pending: 0, failed: 0, passed: 1 });
  assert.deepEqual(observed({ pages: [{}] }), { head, merge }, 'A merge counts without its checks');
});

test('Forgejo manager batches retain independent terminal and check evidence when metadata is unavailable', (t) => {
  const { base, pr, invoke } = fixture(t);
  const terminal = { state: 'closed', merged: true, head: pr.head, additions: 2, deletions: 0 };
  const metadata = {
    'issues/42/comments': { pages: [[{ id: 1, body: 'untrusted comment' }]] },
    'pulls/42/reviews': { status: 403 },
  };
  const routes = {
    open: { metadata },
    merged: { pulls: [terminal], pages: [{}], metadata },
    closed: { pulls: [{ ...terminal, merged: false, head: null }] },
    error: { fail: true },
  };
  const urls = Object.keys(routes).map((repo) => `${base}/owner/${repo}/pulls/42`);
  const event = { field: 'PRs', value: urls.join('\n'), managerPR: true };
  const { output } = invoke({ routes }, event);
  const [open, merged, closed, error] = output.items!;
  assert.equal(output.observation, undefined);
  assert.deepEqual(output.items?.map((item) => item.state), ['passing', 'merged', 'closed', 'error']);
  assert.equal(open.observation?.passed, 1);
  assert.equal(merged.observation?.head, pr.head.sha);
  assert.equal(merged.observation?.checks, undefined, 'Missing terminal statuses are not empty statuses');
  assert.equal(merged.observation?.comments, open.observation?.comments);
  assert.match(String(merged.observation?.comments), /^[0-9a-f]{64}$/);
  assert.equal(merged.observation?.reviews, undefined);
  assert.equal(merged.observation?.decision, undefined);
  assert.deepEqual(merged.diff, { additions: 2, deletions: 0 });
  assert.deepEqual(closed.observation, { mergeable: 'unknown' });
  assert.equal(error.observation, undefined);
  for (const managerPR of [false, true]) {
    const deferred = invoke({ routes, batchLimit: 1 }, { ...event, managerPR, previousResult: output }).output;
    assert.equal(deferred.items?.[1].state, 'merged');
    assert.deepEqual(deferred.items?.[1].observation, managerPR ? merged.observation : { head: pr.head.sha });
  }
});

test('each configured Forgejo instance receives only its own token', (t) => {
  const { base, trusted, invoke } = fixture(t);
  process.env.TEST_OTHER_TOKEN = 'OTHER';
  t.after(() => { delete process.env.TEST_OTHER_TOKEN; });
  const other = 'https://other.example';
  const { output, requests } = invoke({}, { field: 'PRs', value: [base, other].map((url) => `${url}/owner/repo/pulls/42`).join('\n') },
    [...trusted, { url: other, tokenEnv: 'TEST_OTHER_TOKEN' }]);
  assert.equal(output.items?.length, 2);
  const tokens = (origin: string) => [...new Set(requests.filter((r) => r.url.startsWith(`${origin}/`)).map((r) => r.headers.Authorization))];
  assert.deepEqual([tokens(base), tokens(other)], [['token SECRET'], ['token OTHER']]);
});

test('Forgejo loopback HTTP uses native fetch, configured API scope and token without following redirects', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'forgejo-http-'));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const previousToken = process.env.TEST_FORGEJO_HTTP_TOKEN;
  t.after(() => {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    if (previousToken === undefined) delete process.env.TEST_FORGEJO_HTTP_TOKEN;
    else process.env.TEST_FORGEJO_HTTP_TOKEN = previousToken;
    rmSync(dir, { recursive: true, force: true });
  });
  const sha = 'c'.repeat(40);
  const api = '/git/api/v1/repos/tomas/production-deploy';
  const pullPath = `${api}/pulls/135`;
  const statusPath = `${api}/commits/${sha}/status`;
  const requests: { path: string | undefined; token: string | undefined; accept: string | undefined }[] = [];
  let mode: 'passing' | 'redirect' | 'batch' | 'stalled' | 'stalledRepository' | 'stalledMetadata' = 'passing';
  const server = createServer((req, res) => {
    requests.push({ path: req.url, token: req.headers.authorization, accept: req.headers.accept });
    res.setHeader('Content-Type', 'application/json');
    const stalling = mode === 'stalled' || mode === 'stalledRepository';
    if (mode === 'stalledMetadata' && req.url?.startsWith(`${api}/issues/135/comments?`)) return;
    if (mode === 'stalled' && req.url?.startsWith(`${api}/actions/runs?`) || mode === 'stalledRepository' && req.url === api) return;
    if (mode === 'stalled' && req.url === api) res.end(JSON.stringify({ has_actions: true }));
    else if (stalling && req.url?.startsWith(statusPath)) res.end(JSON.stringify({ sha, total_count: 0, statuses: [] }));
    else if (mode === 'stalledRepository' && req.url === pullPath && requests.filter((r) => r.path === pullPath).length > 1) {
      res.end(JSON.stringify({ state: 'closed', merged: false }));
    }
    else if (mode === 'batch' && req.url === `${api}/pulls/137`) {
      res.end(JSON.stringify({ state: 'closed', merged: true }));
    } else if ((mode === 'redirect' && req.url === pullPath) || (mode === 'batch' && req.url === `${api}/pulls/136`)) {
      res.writeHead(302, { Location: '/redirect-target' });
      res.end('{}');
    } else if (req.url === pullPath) {
      res.end(JSON.stringify(mode === 'stalledMetadata' ? { state: 'closed', merged: true, head: null }
        : { state: 'open', merged: false, mergeable: true, head: { sha } }));
    } else if (req.url === `${statusPath}?page=1&limit=50`) {
      res.end(JSON.stringify({ sha, total_count: 1, statuses: [{ context: 'CI', status: 'success' }] }));
    } else if (req.url === `${statusPath}?page=2&limit=50`) {
      res.end(JSON.stringify({ sha, total_count: 0, statuses: [] }));
    } else {
      res.writeHead(404);
      res.end('{}');
    }
  });
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/git`;
  writeFileSync(join(dir, 'pi-note.json'), JSON.stringify({
    forgejoInstances: [{ url: base, tokenEnv: 'TEST_FORGEJO_HTTP_TOKEN' }],
  }));
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.TEST_FORGEJO_HTTP_TOKEN = 'fake-loopback-only-token';
  const { handleFieldEvent } = await import(new URL('../watchers/forgejo-pr.mjs', import.meta.url).href);
  const event = { version: 1, event: 'check', taskId: 1, field: 'PR',
    value: `[PR](${base}/tomas/production-deploy/pulls/135)`, previousValue: null, eventId: 'local-http' };
  const passing = FieldResult.parse(await handleFieldEvent(event));
  assert.equal(passing.state, 'passing');
  assert.deepEqual(requests.map((r) => r.path), [pullPath,
    `${statusPath}?page=1&limit=50`, `${statusPath}?page=2&limit=50`, pullPath]);
  assert.ok(requests.every((r) => r.token === 'token fake-loopback-only-token' && r.accept === 'application/json'));

  requests.length = 0;
  mode = 'batch';
  const batchURLs = [135, 136, 137].map((number) => `${base}/tomas/production-deploy/pulls/${number}`);
  const batch = FieldResult.parse(await handleFieldEvent({ ...event, field: 'PRs', value: [
    ...batchURLs, `${base}-other/tomas/production-deploy/pulls/135`,
    'https://github.com/tomas/production-deploy/pull/135',
    `http://127.0.0.1:${address.port}/untrusted/tomas/production-deploy/pulls/135`,
  ].join('\n') }));
  assert.deepEqual(batch.items?.map((item) => item.url), batchURLs);
  assert.deepEqual(batch.items?.map((item) => item.state), ['passing', 'error', 'merged']);
  assert.equal(batch.items?.[0].display?.color, 'success');
  assert.equal(batch.items?.[1].recheckAfterSeconds, 120);
  assert.equal(batch.items?.[2].display?.color, 'accent');
  assert.ok(requests.every((request) => request.path?.startsWith(`${api}/`)
    && request.token === 'token fake-loopback-only-token' && request.accept === 'application/json'));
  assert.equal(requests.filter((request) => request.path === `${api}/pulls/136`).length, 1);
  assert.equal(requests.filter((request) => request.path === `${api}/pulls/137`).length, 1);
  assert.equal(requests.length, 6, 'Each PR is independent; foreign scopes and redirect targets are never requested');

  // Shorten only the budgets of optional lookups; the handler's 20-second deadline stays.
  const timeout = AbortSignal.timeout, budgets: number[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    if (ms < 20_000) budgets.push(ms);
    return timeout.call(AbortSignal, ms < 20_000 ? ms / 10 : ms);
  });
  requests.length = 0;
  mode = 'stalled';
  const stalled = FieldResult.parse(await handleFieldEvent(event));
  assert.equal(stalled.summary, 'PR #135 checks pending', 'A stalled runs lookup is no evidence and leaves time for the final read');
  assert.ok(budgets.length && budgets.reduce((sum, ms) => sum + ms, 0) < 15_000, 'Optional lookups leave time for the final read');
  assert.equal(requests.at(-1)?.path, pullPath);
  requests.length = 0;
  mode = 'stalledRepository';
  assert.equal(FieldResult.parse(await handleFieldEvent(event)).state, 'closed', 'A stalled repository lookup never hides a closed PR');

  requests.length = 0;
  mode = 'stalledMetadata';
  const managedMerge = await handleFieldEvent({ ...event, managerPR: true });
  assert.equal(managedMerge.state, 'merged', 'A stalled optional lookup never hides merge evidence');
  assert.deepEqual(managedMerge.observation, { mergeable: 'unknown' });
  assert.ok(requests.some((r) => r.path?.startsWith(`${api}/issues/135/comments?`)));

  requests.length = 0;
  mode = 'redirect';
  await assert.rejects(() => handleFieldEvent(event), { category: 'invalid response' });
  assert.deepEqual(requests.map((r) => r.path), [pullPath], 'Native fetch must not follow the redirect even on the local server');
  const closed = createServer();
  await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const { port } = closed.address() as { port: number };
  await new Promise((resolve) => closed.close(resolve));
  writeFileSync(join(dir, 'pi-note.json'), JSON.stringify({ forgejoInstances: [{ url: `http://127.0.0.1:${port}` }] }));
  await assert.rejects(() => handleFieldEvent({ ...event, value: `http://127.0.0.1:${port}/owner/repo/pulls/1` }), { category: 'network' });
});
