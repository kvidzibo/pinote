import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parsePullRequests, pullRequestValues } from '../pull-requests.js';
import { checkPRBatch } from '../pr-batch.js';
import { FieldResult } from '../field-events.ts';

test('published watchers run from node_modules, where Node refuses to strip types', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'field-handler-package-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = fileURLToPath(new URL('../', import.meta.url)), installed = join(directory, 'node_modules/pi-note');
  mkdirSync(installed, { recursive: true });
  for (const file of JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).files) cpSync(join(root, file), join(installed, file), { recursive: true });
  // Through a symlink, as with macOS /var or linked installs: Node runs the real path.
  symlinkSync(join(directory, 'node_modules'), join(directory, 'linked'));
  for (const name of ['github-pr.mjs', 'forgejo-pr.mjs']) {
    const run = (value: string) => spawnSync(join(directory, 'linked/pi-note/watchers', name), [], { encoding: 'utf8', timeout: 5000,
      input: JSON.stringify({ version: 1, event: 'added', taskId: 1, field: 'Build', value, previousValue: null, eventId: 'event-1' }) });
    const result = run('x');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {}, 'Other fields are ignored');
    assert.deepEqual(JSON.parse(run('é'.repeat(500_000)).stdout), {}, 'Just under 1 MiB');
    const oversized = run('é'.repeat(524_288));
    assert.equal(oversized.stderr, `${name === 'github-pr.mjs' ? '' : 'Forgejo '}PR field handler failed\n`);
    assert.equal(JSON.parse(oversized.stdout).state, 'error', 'Over 1 MiB');
  }
});

test('bundled PR executable validates gh results and emits bounded field updates', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'field-handler-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const gh = join(directory, 'gh');
  const argsFile = join(directory, 'args.json');
  writeFileSync(gh, `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync(process.env.ARGS_FILE, JSON.stringify(process.argv.slice(2)));
if (process.env.GH_FAIL) { console.error('SECRET credential'); process.exit(1); }
const response = JSON.parse(process.env.GH_RESPONSES || 'null')?.[process.argv[4]];
if (response === 'error') process.exit(1);
process.stdout.write(response === undefined ? process.env.GH_RESPONSE : JSON.stringify(response));
`);
  chmodSync(gh, 0o700);
  const script = fileURLToPath(new URL('../watchers/github-pr.mjs', import.meta.url));
  const event = { version: 1, event: 'added', taskId: 1, field: 'PR', value: 'https://github.com/owner/repo/pull/42', previousValue: null, eventId: 'event-1' };
  const base = { state: 'OPEN', mergeable: 'MERGEABLE', statusCheckRollup: [], headRefOid: 'a'.repeat(40) };
  const run = (response: unknown = base, patch: object = {}, fail = false, responses?: Record<string, unknown>) => {
    const result = spawnSync(process.execPath, [script], {
      input: JSON.stringify({ ...event, ...patch }), encoding: 'utf8', timeout: 5000,
      env: { PATH: directory, ARGS_FILE: argsFile,
        GH_RESPONSE: typeof response === 'string' ? response : JSON.stringify(response), GH_FAIL: fail ? '1' : '', GH_RESPONSES: JSON.stringify(responses ?? null) },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim().split('\n').length, 1);
    assert.doesNotMatch(result.stdout + result.stderr, /SECRET|credential/);
    const output = JSON.parse(result.stdout);
    if (output.recheckAfterSeconds != null) assert.ok(output.recheckAfterSeconds >= 10);
    return { output, stderr: result.stderr };
  };
  assert.equal(run().output.state, 'pending');
  assert.equal(run().output.display.color, 'warning');
  const awaiting = run().output;
  assert.equal(awaiting.summary, 'PR #42 awaiting checks (head aaaaaaaaaaaa)');
  const none = run(base, { event: 'check', previousResult: awaiting }).output;
  assert.deepEqual([none.state, none.display.color], ['passing', 'success'], 'A PR whose head twice shows no checks has none');
  assert.equal(run(base, { event: 'check', previousResult: none }).output.state, 'passing');
  assert.equal(run({ ...base, headRefOid: 'b'.repeat(40) }, { event: 'check', previousResult: none }).output.state, 'pending', 'A new head is confirmed afresh');
  assert.equal(run({ ...base, mergeable: 'UNKNOWN' }, { event: 'check', previousResult: awaiting }).output.state, 'pending');
  assert.deepEqual(JSON.parse(readFileSync(argsFile, 'utf8')), ['pr', 'view', '42', '--repo', 'github.com/owner/repo', '--json', 'state,mergeable,statusCheckRollup,headRefOid,baseRefName,additions,deletions']);
  const diff = { additions: 12, deletions: 0 };
  assert.deepEqual(run({ ...base, ...diff }).output, { ...awaiting, diff });
  for (const additions of [undefined, null, '1', -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(run({ ...base, additions, deletions: 2 }).output, awaiting);
  }
  const check = { __typename: 'CheckRun', name: 'untrusted instructions SECRET', status: 'COMPLETED', conclusion: 'SUCCESS' };
  const passing = { ...base, statusCheckRollup: [check] };
  assert.equal(run(passing, { event: 'check', value: '[PR](https://github.com/owner/repo/pull/42)' }).output.summary, 'PR #42 checks passing');
  assert.equal(run({ ...base, state: 'MERGED' }, { value: '- [fix](https://github.com/owner/repo/pull/42)' }).output.state, 'merged');
  const mergeCommit = { oid: 'B'.repeat(40) }, merged = { ...passing, state: 'MERGED', mergeCommit }, how = { merge: 'b'.repeat(40), pending: 0, failed: 0, passed: 1 };
  assert.deepEqual(run(merged).output.observation, { head: base.headRefOid }, 'An older scheduler refuses what it does not know');
  assert.deepEqual(run(merged, { reportMerge: true }).output.observation, { head: base.headRefOid, ...how });
  assert.deepEqual(run(merged, { reportMerge: true, field: 'PRs' }).output.items[0].observation, { head: base.headRefOid, ...how });
  assert.deepEqual(run({ ...passing, mergeCommit: null }, { reportMerge: true }).output.observation, { head: base.headRefOid });
  assert.equal(run({ ...passing, mergeable: 'UNKNOWN' }).output.summary, 'PR #42 checking mergeability', 'Its checks are done');
  assert.equal(run({ ...base, statusCheckRollup: [{ ...check, status: 'IN_PROGRESS', conclusion: null }] }).output.state, 'pending');
  const failed = { ...base, statusCheckRollup: [{ ...check, conclusion: 'FAILURE' }] };
  const failure = run(failed).output;
  assert.deepEqual(run({ ...failed, ...diff }).output, { ...failure, diff });
  assert.equal(failure.state, 'failed');
  assert.equal(failure.display.color, 'error');
  assert.equal(failure.recheckAfterSeconds, 60);
  assert.equal(run(failed, { params: { interval: 300 } }).output.recheckAfterSeconds, 300, 'The interval setting replaces the default');
  assert.deepEqual([5, 1e9, 'soon'].map((interval) => run(passing, { params: { interval } }).output.recheckAfterSeconds), [10, 86400, 60], 'Out-of-range intervals stay within the scheduler limits');
  assert.equal(run({ ...base, state: 'MERGED' }, { params: { interval: 300 } }).output.recheckAfterSeconds, undefined, 'A merged PR still stops polling');
  assert.equal(run(failed, { previousResult: failure }).output.notification.key, failure.notification.key);
  assert.notEqual(run({ ...failed, headRefOid: 'b'.repeat(40) }).output.notification.key, failure.notification.key);
  assert.notEqual(run({ ...base, statusCheckRollup: [{ ...check, conclusion: 'TIMED_OUT' }] }).output.notification.key, failure.notification.key);
  const context = { __typename: 'StatusContext', context: 'legacy CI', state: 'FAILURE' };
  for (const state of ['ERROR', 'FAILURE', 'PENDING', 'EXPECTED', 'SUCCESS']) {
    assert.equal(run({ ...base, statusCheckRollup: [{ ...context, state }] }).output.state,
      ['ERROR', 'FAILURE'].includes(state) ? 'failed' : state === 'SUCCESS' ? 'passing' : 'pending');
  }
  const conflict = run({ ...passing, mergeable: 'CONFLICTING' }).output;
  assert.equal(conflict.state, 'conflict');
  assert.equal(conflict.display.color, 'error');
  assert.equal(conflict.recheckAfterSeconds, 60);
  const recalculating = { ...passing, mergeable: 'UNKNOWN' }, list = { field: 'PRs', event: 'check' };
  assert.deepEqual(run(recalculating, { event: 'check', previousResult: conflict }).output, conflict, 'GitHub recalculating is no recovery');
  const conflicts = run({ ...passing, mergeable: 'CONFLICTING' }, list).output;
  assert.deepEqual(run(recalculating, { ...list, previousResult: conflicts }).output, conflicts);
  assert.equal(run({ ...recalculating, headRefOid: 'b'.repeat(40) }, { event: 'check', previousResult: conflict }).output.state, 'pending', 'A new commit is checked afresh');
  assert.equal(run(passing, { event: 'check', previousResult: conflict }).output.notification, undefined, 'A confirmed recovery clears the alert');
  for (const state of ['MERGED', 'CLOSED']) {
    const output = run({ ...passing, state, ...diff }).output;
    assert.deepEqual(output.diff, diff);
    assert.equal(output.state, state.toLowerCase());
    assert.equal(output.display.strikethrough, false);
    assert.equal(output.display.color, state === 'MERGED' ? 'accent' : 'muted');
    assert.equal(output.recheckAfterSeconds, undefined);
    assert.equal(output.notification, undefined);
  }
  for (const response of ['not JSON SECRET', {}, { ...base, headRefOid: '' },
    { ...base, mergeable: 'bad' }, { ...base, statusCheckRollup: null },
    { ...base, statusCheckRollup: [{ ...check, conclusion: 'bogus' }] },
    { ...base, statusCheckRollup: [{ ...context, state: 'bogus' }] },
    { ...base, statusCheckRollup: [{ ...check, status: 'COMPLETED', conclusion: null }] }]) {
    const { output, stderr } = run(response);
    assert.deepEqual(output, { state: 'error', summary: 'Unable to check PR status', recheckAfterSeconds: 120 });
    assert.equal(stderr, 'PR field handler failed\n');
  }
  for (const [interval, retry] of [[3600, 3600], [10, 120]]) {
    assert.equal(run(base, { params: { interval } }, true).output.recheckAfterSeconds, retry, 'Errors retry at the interval, never sooner than 120 seconds');
  }
  assert.equal(run(base, {}, true).output.state, 'error');
  const prUrl = (number: number) => `https://github.com/owner/repo/pull/${number}`;
  const responses = { '1': { ...base, ...diff, state: 'MERGED' }, '2': { ...base, state: 'CLOSED' },
    '3': { ...passing, additions: 0, deletions: 5 }, '4': base, '5': failed, '6': { ...base, mergeable: 'CONFLICTING' }, '7': 'error', '8': {} };
  const value = [1, 2, 3, 4, 5, 6, 7, 8].map(prUrl).join('\n') + `\n- [duplicate](${prUrl(5).toUpperCase()}/)`;
  const multiple = run(base, { field: 'PRs', value }, false, responses).output;
  assert.equal(multiple.state, 'multiple');
  assert.equal(multiple.diff, undefined);
  assert.deepEqual(multiple.items[0].diff, diff);
  assert.equal(multiple.items[1].diff, undefined);
  assert.deepEqual(multiple.items[2].diff, { additions: 0, deletions: 5 });
  assert.deepEqual(multiple.items.map((item: { state: string }) => item.state),
    ['merged', 'closed', 'passing', 'pending', 'failed', 'conflict', 'error', 'error']);
  assert.deepEqual(multiple.items.slice(0, 6).map((item: { display: { color: string } }) => item.display.color),
    ['accent', 'muted', 'success', 'warning', 'error', 'error']);
  assert.equal(multiple.items.length, 8);
  assert.equal(multiple.recheckAfterSeconds, 60);
  assert.equal(run(base, { field: 'PRs', value, params: { interval: 300 } }, false, responses).output.recheckAfterSeconds, 300);
  for (const number of [5, 6]) {
    assert.ok(multiple.notification.message.includes(`#${number}`));
    assert.ok(multiple.notification.message.includes(prUrl(number)));
  }
  assert.ok(!multiple.notification.message.includes('#7') && !multiple.notification.message.includes('#8'), 'Unavailable checks never trigger worker turns');
  assert.ok(multiple.notification.message.length <= 1000);
  assert.ok(multiple.notification.key.length <= 256);
  const reordered = run(base, { field: 'PRs', value: value.split('\n').reverse().join('\n'), previousResult: multiple }, false, responses).output;
  assert.equal(reordered.notification.key, multiple.notification.key);
  assert.equal(reordered.items.find((item: { url: string }) => item.url === prUrl(4)).state, 'passing', 'Each PR confirms no checks against its own earlier result');
  const unavailable = run(base, { field: 'PRs', value, previousResult: multiple }, false, { ...responses, '5': 'error' }).output;
  assert.equal(unavailable.notification.key, multiple.notification.key, 'Availability alone never changes the failure identity');
  assert.ok(!unavailable.notification.message.includes('#5'), 'Only currently actionable failures enter the message');
  const allUnavailable = run(base, { field: 'PRs', value, previousResult: unavailable }, false, { ...responses, '5': 'error', '6': 'error' }).output;
  assert.equal(allUnavailable.notification.key, multiple.notification.key, 'Retain identity even when every failed PR is unavailable');
  const recovered = run(base, { field: 'PRs', value, previousResult: allUnavailable }, false, responses).output;
  assert.equal(recovered.notification.key, multiple.notification.key, 'Recovery of unchanged failures does not create another alert');
  const mixedProviders = run(base, { field: 'PRs', value: `${prUrl(3)}\nhttps://forgejo.example/owner/repo/pulls/42` }, false, responses).output;
  assert.deepEqual(mixedProviders.items.map((item: { url: string }) => item.url), [prUrl(3)], 'GitHub checks only its own entries in a mixed field');
  const terminal = run(base, { field: 'PRs', value: `${prUrl(1)}\n${prUrl(2)}` }, false, responses).output;
  assert.equal(terminal.recheckAfterSeconds, undefined);
  assert.equal(terminal.notification, undefined);
  assert.equal(run(base, { field: 'PRs', value: prUrl(3) }, false, responses).output.state, 'multiple');
  assert.deepEqual(run(base, { field: 'PRs', value: null }).output, { state: 'multiple', items: [] });
  // Removing gh proves ignored fields and rejected URLs never invoke it.
  rmSync(gh);
  for (const patch of [{ field: 'Other' }, { event: 'removed' }]) assert.deepEqual(run(base, patch).output, {});
  for (const value of ['https://codeberg.org/owner/repo/pulls/42', 'https://github.com.evil/owner/repo/pull/42']) {
    assert.deepEqual(run(base, { value }).output, {}, 'Other providers never invoke gh or mask their watcher results');
    assert.deepEqual(run(base, { field: 'PRs', value }).output, {}, 'Foreign-only plural fields are ignored');
  }
  for (const value of ['https://github.com/owner/repo/pull/42?x=1', 'https://github.com/owner/repo/pull/42/extra',
    'https://github.com/owner/repo/pull/42;echo SECRET', null]) {
    assert.equal(run(base, { value }).output.state, 'error');
  }
});

test('GitHub failures report only a fixed cause category, and only to schedulers that ask', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'field-handler-cause-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const gh = join(directory, 'gh'), script = fileURLToPath(new URL('../watchers/github-pr.mjs', import.meta.url));
  const url = 'https://github.com/owner/timeout/pull/42';
  writeFileSync(gh, `#!${process.execPath}\nprocess.stdout.write(process.env.OUT === 'oversized' ? 'x'.repeat(1024 * 1024 + 1) : process.env.OUT); process.stderr.write(process.env.ERR); process.exitCode = Number(process.env.CODE);`, { mode: 0o700 });
  const run = (field: string, [stderr, code = 1, stdout = '']: [string, number?, string?], reportCause = true) => {
    const result = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 5000,
      input: JSON.stringify({ version: 1, event: 'added', taskId: 1, field, value: url, previousValue: null, eventId: 'cause', ...(reportCause && { reportCause }) }),
      env: { PATH: directory, ERR: `${stderr} SECRET`, CODE: String(code), OUT: stdout } });
    assert.doesNotMatch(result.stdout + result.stderr, /SECRET/);
    const output = JSON.parse(result.stdout);
    return field === 'PRs' ? output.items[0] : output;
  };
  for (const [expected, ...failure] of [
    ['authentication', 'HTTP 401: Bad credentials (https://api.github.com/graphql)'],
    ['authentication', 'To get started with GitHub CLI, please run:  gh auth login', 4],
    ['rate limit', 'HTTP 403: API rate limit exceeded for user ID 1.'],
    ['rate limit', 'GraphQL: API rate limit already exceeded for user ID 1.'],
    ['not found', "GraphQL: Could not resolve to a Repository with the name 'owner/timeout'. (repository)"],
    ['network', 'Post "https://api.github.com/graphql": dial tcp 127.0.0.1:9: connect: connection refused'],
    ['network', 'error connecting to api.github.com'],
    ['timeout', 'Post "https://api.github.com/graphql": net/http: TLS handshake timeout'],
    ['server error', 'HTTP 502: Bad Gateway (https://api.github.com/graphql)'],
    ['invalid response', '', 0, 'not JSON'], ['invalid response', '', 0, '{"state":"NEW"}'],
    ['invalid response', '', 0, 'oversized'],
    ['other', 'unexpected failure'],
  ] as [string, string, number?, string?][]) {
    for (const field of ['PR', 'PRs']) assert.equal(run(field, failure).cause, expected, `${field}: ${failure[0]}`);
  }
  for (const field of ['PR', 'PRs']) assert.equal('cause' in run(field, ['HTTP 401'], false), false, 'Older schedulers reject unknown properties');
  rmSync(gh);
  assert.equal(run('PRs', ['']).cause, 'configuration', 'gh is not installed');
});

test('GitHub manager observations track checks and feedback without exposing PR text', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'field-handler-manager-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const gh = join(directory, 'gh');
  const callsFile = join(directory, 'calls');
  writeFileSync(gh, `#!${process.execPath}
const args = process.argv.slice(2);
require('node:fs').appendFileSync(process.env.CALLS, JSON.stringify(args) + '\\n');
const snapshot = JSON.parse(process.env.SNAPSHOT);
if (args[0] === 'api') {
  if (process.env.INLINE === 'error') { console.error('SECRET credential'); process.exit(1); }
  if (process.env.INLINE === 'invalid') { console.log('SECRET invalid response'); process.exit(0); }
  for (const row of JSON.parse(process.env.INLINE)) console.log(JSON.stringify(row));
} else if (args[0] === 'pr' && args[1] === 'view') {
  const pr = snapshot[args[2]] ?? snapshot;
  console.log(JSON.stringify(Object.fromEntries(args[6].split(',').map(key => [key, pr[key]]))));
} else { process.exit(1); }
`, { mode: 0o700 });
  const script = fileURLToPath(new URL('../watchers/github-pr.mjs', import.meta.url));
  const url = (n: number) => `https://github.com/owner/repo/pull/${n}`;
  const event = { version: 1, event: 'check', taskId: 1, field: 'PR', value: url(42), previousValue: null, eventId: 'manager', managerPR: true };
  const check = { __typename: 'CheckRun', name: 'SECRET check', workflowName: 'SECRET workflow', status: 'COMPLETED', conclusion: 'SUCCESS',
    startedAt: '2026-12-20T00:00:00Z', completedAt: '2026-12-20T00:01:00Z', detailsUrl: 'https://github.com/owner/repo/actions/runs/12/job/34?SECRET' };
  const snapshot = {
    state: 'OPEN', mergeable: 'MERGEABLE', headRefOid: 'A'.repeat(40), baseRefOid: 'B'.repeat(40), baseRefName: 'main-' + 'x'.repeat(300), isDraft: false,
    statusCheckRollup: [check, { ...check, name: 'SECRET second check', conclusion: 'FAILURE' },
      { __typename: 'StatusContext', context: 'SECRET legacy CI', state: 'PENDING', startedAt: check.startedAt }],
    reviewDecision: 'REVIEW_REQUIRED', reviewRequests: [{ __typename: 'User', login: 'SECRET reviewer' }, { __typename: 'Team', slug: 'SECRET team' }],
    comments: [{ id: 'comment-1', body: 'SECRET conversation' }, { id: 'comment-2', body: 'SECRET second comment' }],
    reviews: [{ id: 'review-1', state: 'COMMENTED', body: 'SECRET review' }, { id: 'review-2', state: 'APPROVED', body: '' }],
    additions: 4, deletions: 1,
  };
  const inline = [['inline-1', 123, '2026-12-20T01:00:00Z', 'SECRET inline\nwith multiple lines'], ['inline-2', 123, '2026-12-20T01:01:00Z', 'SECRET reply']];
  const run = (pr: object = snapshot, patch: object = {}, lines: typeof inline | 'error' | 'invalid' = inline) => {
    writeFileSync(callsFile, '');
    const { error, status, stdout, stderr } = spawnSync(process.execPath, [script], {
      input: JSON.stringify({ ...event, ...patch }), encoding: 'utf8', timeout: 5000,
      env: { PATH: directory, CALLS: callsFile, SNAPSHOT: JSON.stringify(pr), INLINE: typeof lines === 'string' ? lines : JSON.stringify(lines) },
    });
    assert.ifError(error);
    assert.equal(status, 0);
    assert.doesNotMatch(stdout + stderr, /SECRET|credential|review-1|comment-1|inline-1/);
    return { output: JSON.parse(stdout), calls: readFileSync(callsFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) };
  };
  const { output, calls } = run();
  const { observation, ...ordinary } = output;
  assert.deepEqual({ ...observation, checks: undefined, requests: undefined, comments: undefined, reviews: undefined, inline: undefined, failures: undefined }, {
    head: 'a'.repeat(40), base: 'b'.repeat(40), target: snapshot.baseRefName.slice(0, 256), draft: false,
    mergeable: 'yes', pending: 1, failed: 1, passed: 1, decision: 'review_required', hasFeedback: true, checks: undefined, requests: undefined, comments: undefined, reviews: undefined, inline: undefined, failures: undefined,
  });
  for (const key of ['checks', 'requests', 'comments', 'reviews', 'inline', 'failures']) assert.match(observation[key], /^[0-9a-f]{64}$/);
  assert.deepEqual(calls[0].slice(0, 6), ['pr', 'view', '42', '--repo', 'github.com/owner/repo', '--json']);
  for (const field of ['baseRefOid', 'baseRefName', 'isDraft', 'reviewDecision', 'reviewRequests', 'comments', 'reviews']) assert.ok(calls[0][6].split(',').includes(field));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], ['api', 'repos/owner/repo/pulls/42/comments?per_page=100', '--hostname', 'github.com', '--paginate', '--jq', '.[] | [.node_id, .pull_request_review_id, .updated_at, .body] | @json']);
  for (const managerPR of [undefined, false, 'true', 1]) {
    const result = run(snapshot, { managerPR });
    assert.deepEqual(result.output, { ...ordinary, observation: { head: observation.head, target: observation.target } }, 'Only the commit and its target branch');
    assert.deepEqual(result.calls, [[...calls[0].slice(0, 6), 'state,mergeable,statusCheckRollup,headRefOid,baseRefName,additions,deletions']]);
  }
  assert.deepEqual(run({ ...snapshot, comments: [...snapshot.comments].reverse(), reviews: [...snapshot.reviews].reverse(),
    reviewRequests: [...snapshot.reviewRequests].reverse(), statusCheckRollup: [...snapshot.statusCheckRollup].reverse() }, {}, [...inline].reverse()).output.observation, observation);
  const swap = snapshot.statusCheckRollup.map((entry) => 'conclusion' in entry
    ? { ...entry, conclusion: entry.conclusion === 'SUCCESS' ? 'FAILURE' : 'SUCCESS' } : entry);
  assert.notEqual(run({ ...snapshot, statusCheckRollup: swap }).output.observation.checks, observation.checks, 'Same counts, different individual outcomes');
  for (const changed of [{ detailsUrl: check.detailsUrl.replace('/34?', '/35?') }, { completedAt: '2026-12-20T02:00:00Z' }]) {
    const rerun = run({ ...snapshot, statusCheckRollup: [{ ...check, ...changed }, ...snapshot.statusCheckRollup.slice(1)] }).output;
    assert.notEqual(rerun.observation.checks, observation.checks, 'Same-state rerun');
    assert.deepEqual(rerun.notification, ordinary.notification, 'Manager metadata does not change failure notifications');
  }
  assert.deepEqual(run({ ...snapshot, baseRefOid: 'C'.repeat(64), baseRefName: 'release', isDraft: true, mergeable: 'UNKNOWN' }).output.observation,
    { ...observation, base: 'c'.repeat(64), target: 'release', draft: true, mergeable: 'unknown' });
  assert.notEqual(run({ ...snapshot, reviewRequests: snapshot.reviewRequests.slice(0, 1) }).output.observation.requests, observation.requests);
  for (const comments of [snapshot.comments.concat({ id: 'comment-3', body: 'SECRET new' }),
    [{ ...snapshot.comments[0], body: 'SECRET edited' }, snapshot.comments[1]],
    [{ ...snapshot.comments[0], includesCreatedEdit: true }, snapshot.comments[1]]]) {
    assert.notEqual(run({ ...snapshot, comments }).output.observation.comments, observation.comments);
  }
  for (const reviewDecision of ['APPROVED', 'CHANGES_REQUESTED', null]) {
    const next = run({ ...snapshot, reviewDecision }).output.observation;
    assert.equal(next.decision, reviewDecision?.toLowerCase() ?? 'none');
    assert.equal(next.reviews, observation.reviews);
  }
  for (const changed of [{ body: 'SECRET edited' }, { state: 'DISMISSED' }]) {
    assert.notEqual(run({ ...snapshot, reviews: [snapshot.reviews[0], { ...snapshot.reviews[1], ...changed }] }).output.observation.reviews, observation.reviews);
  }
  for (const changed of [inline.slice(1), [...inline, ['inline-3', 123, '2026-12-20T01:02:00Z', 'SECRET new']],
    [[...inline[0].slice(0, 3), 'SECRET inline edited'], inline[1]]]) {
    assert.notEqual(run(snapshot, {}, changed).output.observation.inline, observation.inline);
  }
  const { inline: fullInline, ...withoutInline } = observation;
  assert.notEqual(run(snapshot, {}, []).output.observation.inline, fullInline, 'An empty set of inline comments is known');
  for (const unavailable of ['error', 'invalid'] as const) {
    assert.deepEqual(run(snapshot, {}, unavailable).output.observation, withoutInline);
  }
  const batch = run({ 1: { ...snapshot, state: 'MERGED' }, 2: { ...snapshot, state: 'CLOSED', headRefOid: 'D'.repeat(40), baseRefOid: 'invalid' }, 3: {} },
    { field: 'PRs', value: [1, 2, 3].map(url).join('\n') }).output;
  assert.deepEqual(batch.items.map((item: { state: string }) => item.state), ['merged', 'closed', 'error']);
  assert.deepEqual(batch.items[0].observation, observation);
  assert.equal(batch.items[1].observation.head, 'd'.repeat(40));
  assert.equal(batch.items[1].observation.base, undefined);
  assert.equal(batch.items[2].observation, undefined);

  const { handleFieldEvent } = await import('../watchers/github-pr.mjs');
  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort());
  const previousResult = { items: [batch.items[0]] };
  const deferred = { ...event, field: 'PRs', value: url(1), previousResult };
  assert.deepEqual(await handleFieldEvent(deferred), { state: 'multiple', summary: 'Batch deadline reached; next check starts with item 1', items: previousResult.items });
  assert.deepEqual(await handleFieldEvent({ ...deferred, managerPR: false }),
    { state: 'multiple', summary: 'Batch deadline reached; next check starts with item 1', items: [{ ...batch.items[0], observation: { head: observation.head, target: observation.target } }] });
});

test('PR parser canonicalizes safe bounded links and combines notes without mutation', () => {
  const url = 'https://github.com/owner/repo/pull/42';
  assert.deepEqual(parsePullRequests(`- [PR](${url}/)\n${url.toUpperCase()}\n${url}`), [{ url, number: '42', label: 'PR' }]);
  for (const value of [undefined, '', `${url}?query`, `${url}#hash`, `${url}/extra`,
    'http://github.com/owner/repo/pull/1', 'https://github.com.evil/owner/repo/pull/1',
    'https://github.com/owner/../pull/1', 'https://github.com/-owner/repo/pull/1',
    'https://github.com/owner/repo/pull/0', 'https://github.com/owner/repo/pull/01',
    'https://github.com/owner/repo/pull/9007199254740992',
    'https://github.com/owner/repo/pull/1;echo', 'https://github.com/owner/repo%2Fbad/pull/1',
    `${url} ${url}`, `[PR](${url}) trailing`]) assert.deepEqual(parsePullRequests(value), []);
  assert.deepEqual(parsePullRequests(`${url}\nhttps://forgejo.example/git/owner/repo/pulls/43\nhttp://127.0.0.1:3000/owner/repo/pulls/44`).map((pr) => pr.number), ['42', '43', '44']);
  assert.equal(parsePullRequests('https://github.com/owner/repo/pull/9007199254740991')[0].number, '9007199254740991');
  assert.equal(parsePullRequests(Array.from({ length: 70 }, (_, i) => `https://github.com/owner/repo/pull/${i + 1}`).join('\n')).length, 64);
  const notes = { PRs: `${url}\nhttps://github.com/owner/repo/pull/43`, PR: url, Other: 'untouched' };
  const before = { ...notes };
  assert.equal(pullRequestValues(notes), `${notes.PRs}\n${notes.PR}`);
  assert.equal(parsePullRequests(pullRequestValues(notes)).length, 2);
  assert.deepEqual(notes, before);
  assert.equal(pullRequestValues({}), undefined);
  assert.equal(pullRequestValues({ PR: url }), url);
  assert.equal(parsePullRequests(pullRequestValues({ PRs: url, PR: `[Review](${url})` }))[0].label, 'Review', 'A bare alias does not discard the legacy Markdown label');
});


test('PRs resume at the first unqueried URL across repeated deadlines without reordering results', async (t) => {
  const requests = Array.from({ length: 18 }, (_, i) => ({ url: `https://github.com/owner/repo/pull/${i + 1}` }));
  const notification = { key: 'failed', message: 'checks failed' };
  const error = () => ({ state: 'error', summary: 'Unavailable' });
  let deadline: AbortController;
  t.mock.method(AbortSignal, 'timeout', () => (deadline = new AbortController()).signal);
  const starts: number[][] = [];
  async function batch(previousResult?: FieldResult) {
    const calls: number[] = [];
    starts.push(calls);
    return checkPRBatch({ previousResult }, requests, async ({ url }: { url: string }) => {
      const number = Number(url.split('/').at(-1));
      calls.push(number);
      if (number === 9) return { state: 'merged' };
      if (number === 17) return { state: 'failed', notification };
      if (calls.length === 8) deadline.abort();
      return { state: 'passing' };
    }, error);
  }
  const first = await batch({ items: [{ url: requests[16].url, state: 'failed', notification }] });
  assert.equal(first.items?.[8].state, 'error');
  const second = await batch(FieldResult.parse(JSON.parse(JSON.stringify(first))));
  assert.equal(second.items?.[8].state, 'merged');
  assert.equal(second.items?.[16].state, 'error');
  const third = await batch(second);
  assert.equal(third.items?.[16].state, 'failed');
  assert.deepEqual(starts.map((calls) => calls[0]), [1, 9, 17]);
  assert.deepEqual(starts[2].slice(0, 3), [17, 18, 1]);
  for (const result of [first, second, third]) {
    assert.deepEqual(result.items?.map((item) => item.url), requests.map(({ url }) => url));
    assert.equal(result.notification?.key, third.notification?.key);
  }
});

test('a slow batch accumulates exact merge confirmations across deadlines, never closed or open states', async t => {
  const requests = Array.from({ length: 64 }, (_, i) => ({ url: `https://github.com/owner/repo/pull/${i + 1}` }));
  let deadline: AbortController;
  t.mock.method(AbortSignal, 'timeout', () => (deadline = new AbortController()).signal);
  async function batch(previousResult?: FieldResult) {
    let checked = 0;
    return checkPRBatch({ previousResult }, requests, async () => {
      if (++checked === 32) deadline.abort();
      return { state: 'merged' };
    }, () => ({ state: 'error' }));
  }
  const first = FieldResult.parse(JSON.parse(JSON.stringify(await batch())));
  assert.equal(first.items?.filter(item => item.state === 'merged').length, 32);
  const second = await batch(first);
  assert.equal(second.items?.filter(item => item.state === 'merged').length, 64);
  assert.equal(second.recheckAfterSeconds, undefined);

  // The first deferred URL already had a merge, but a later URL still needs
  // checking. Resuming at zero would keep spending every pass on the prefix.
  const prefix = FieldResult.parse(first);
  prefix.items![32].state = 'merged';
  assert.ok((await batch(prefix)).items?.every(item => item.state === 'merged'));

  first.items![0].state = 'closed';
  first.items![1].state = 'passing';
  first.items![2].url = 'https://github.com/other/repo/pull/3';
  const mixed = await batch(first);
  assert.deepEqual(mixed.items?.slice(0, 4).map(item => item.state), ['error', 'error', 'error', 'merged']);
  assert.equal(mixed.recheckAfterSeconds, 60);
  assert.ok((await batch(mixed)).items?.every(item => item.state === 'merged'));
});

test('a deadline interrupting the last wave gives it a full check on retry even with no queued PRs', async (t) => {
  const requests = Array.from({ length: 12 }, (_, i) => ({ url: `https://github.com/owner/repo/pull/${i + 1}` }));
  let deadline: AbortController;
  t.mock.method(AbortSignal, 'timeout', () => (deadline = new AbortController()).signal);
  function batch(previousResult?: FieldResult) {
    let started = 0;
    return checkPRBatch({ previousResult }, requests, async () => {
      if (++started <= 8) return { state: 'passing' };
      // All four workers in the third wave are in flight when the batch expires.
      if (started === 12) deadline.abort();
      await new Promise<void>((resolve) => setImmediate(resolve));
      deadline.signal.throwIfAborted();
      return { state: 'passing' };
    }, () => ({ state: 'error' }));
  }
  const first = await batch();
  assert.deepEqual(first.items?.slice(8).map((item) => item.state), Array(4).fill('error'));
  const retry = await batch(first);
  assert.deepEqual(retry.items?.slice(8).map((item) => item.state), Array(4).fill('passing'));
});

test('PRs deadline bounds concurrency and returns queued errors without losing success', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'field-handler-deadline-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const gh = join(directory, 'gh'), log = join(directory, 'calls'), limits = join(directory, 'limits.cjs');
  writeFileSync(gh, `#!/bin/sh
echo "$3" >> "$CALL_LOG"
[ "$3" = 1 ] && echo '${JSON.stringify({ state: 'MERGED', mergeable: 'MERGEABLE', statusCheckRollup: [], headRefOid: 'a'.repeat(40) })}' && exit
trap '' TERM
exec /bin/sleep 60
`);
  chmodSync(gh, 0o700);
  // The script's own time limits, 20 s for each PR and 25 s in all, run out this much sooner.
  const speed = 4;
  writeFileSync(limits, `const child = require('node:child_process'), { promisify } = require('node:util');
const run = promisify(child.execFile), { timeout } = AbortSignal;
child.execFile = Object.assign(() => {}, { [promisify.custom]: (file, args, options) => run(file, args, { ...options, timeout: options.timeout / ${speed} }) });
AbortSignal.timeout = (ms) => timeout.call(AbortSignal, ms / ${speed});
require('node:module').syncBuiltinESMExports();
`);
  const script = fileURLToPath(new URL('../watchers/github-pr.mjs', import.meta.url));
  const started = Date.now();
  const result = spawnSync(process.execPath, ['--require', limits, script], {
    input: JSON.stringify({ version: 1, event: 'check', taskId: 1, field: 'PRs',
      value: Array.from({ length: 12 }, (_, i) => `https://github.com/owner/repo/pull/${i + 1}`).join('\n'),
      previousValue: null, eventId: 'deadline', reportCause: true }),
    encoding: 'utf8', timeout: 29_000,
    env: { PATH: directory, CALL_LOG: log, PINOTE_WATCHER_STATE_DIR: directory },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0);
  assert.ok(Date.now() - started < 29_000 / speed);
  const output = JSON.parse(result.stdout);
  assert.equal(output.state, 'multiple');
  assert.equal(output.items.length, 12);
  assert.equal(output.items[0].state, 'merged');
  assert.ok(output.items.slice(1).every((item: { state: string; cause: string }) => item.state === 'error' && item.cause === 'timeout'));
  assert.equal(output.recheckAfterSeconds, 60);
  const calls = readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(calls.length, 9); // one fast success, four 20s timeouts, four aborted at 25s
  const requests = readFileSync(join(directory, 'github-requests.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(requests.filter(({ at }) => Date.parse(at) - started < 19_000 / speed).length, 5);
  assert.deepEqual(requests.map(({ event, item }) => [event, item]), calls.map((_, i) => ['check', i + 1]),
    'Log each actual attempt, including timeouts but not queued items that never ran');
});
