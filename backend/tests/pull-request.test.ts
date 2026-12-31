import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diffDigest, mergePull, readPull } from '../src/pull-request.ts';

const head = 'a'.repeat(40), other = 'c'.repeat(40), commit = 'b'.repeat(40);

test('pull requests are read and merged on both hosts, only at the judged commit and with nothing against it', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pinote-pulls-')), bin = join(root, 'bin'), secret = join(root, 'pinote', 'forgejo-merge-token'), env = { ...process.env };
  /** What both hosts have. A merge is answered with `answer`, or works, and a diff with status `unread`, if there is one. Their clock is not this computer's. */
  let meanwhile: (() => void) | undefined, pull: Record<string, any>, reviews: object[], checks: object[] | null, wrong = {}, diff: string, unread: number | undefined, answer: { status: number; message?: string } | undefined, requests: { method: string; path: string; token?: string; sent?: object }[] = [], date: string | undefined = new Date('2026-01-01T00:01:00Z').toUTCString();
  const server = createServer(async (request, response) => {
    let text = ''; for await (const part of request) text += part;
    const { pathname, searchParams } = new URL(request.url!, 'http://x'), github = pathname.startsWith('/github/'), say = (status: number, body: string) => { response.statusCode = status; if (date) response.setHeader('Date', date); else response.sendDate = false; response.end(body); };
    requests.push({ method: request.method!, path: pathname, token: request.headers.authorization, ...(text && { sent: JSON.parse(text) }) });
    if (pathname.endsWith('/merge')) return answer ? say(answer.status, JSON.stringify({ message: answer.message })) : say(200, github ? JSON.stringify({ merged: true, sha: commit }) : '');
    const page = Number(searchParams.get('page')) - 1;
    if (pathname.endsWith('/reviews')) return say(200, JSON.stringify(reviews.slice(50 * page, 50 * page + 50)));
    if (pathname.endsWith(`/commits/${head}/status`)) return say(200, JSON.stringify(page ? { state: '', sha: '', statuses: null, total_count: 0 } : { state: checks?.length ? 'success' : '', sha: head, statuses: checks, total_count: checks?.length ?? 0, ...wrong }));
    if (pathname.endsWith('.diff') || request.headers.accept?.includes('diff')) { meanwhile?.(); return unread ? say(unread, '{}') : say(200, diff); }
    say(200, JSON.stringify(pull));
  }).listen(0, '127.0.0.1');
  t.after(() => { server.close(); process.env = env; rmSync(root, { recursive: true, force: true }); });
  await once(server, 'listening');
  const instance = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, trust = (...urls: string[]) => writeFileSync(join(root, 'pi-note.json'), JSON.stringify({ forgejoInstances: urls.map(url => ({ url, tokenEnv: 'READ_TOKEN' })) }));
  mkdirSync(bin); mkdirSync(join(root, 'pinote')); trust(instance, 'https://forgejo.example'); writeFileSync(secret, `https://forgejo.example other\n${instance}/ merger\n`, { mode: 0o600 });
  // Passes the request on, and prints the answer as `gh api --include` does.
  writeFileSync(join(bin, 'gh'), `#!${process.execPath}
const args = process.argv.slice(2), all = name => args.flatMap((arg, i) => arg === name ? [args[i + 1]] : []), fields = all('--raw-field').map(field => field.split('='));
if (args[0] !== 'api' || all('--hostname')[0] !== 'github.com') throw new Error('unexpected');
fetch('${instance}/github/' + args[1], { method: all('--method')[0], headers: { accept: (all('--header')[0] ?? 'Accept: */*').slice(8) }, body: fields.length ? JSON.stringify(Object.fromEntries(fields)) : undefined }).then(async answer => {
  const body = await answer.text(), escapes = body.includes('\\x1b'), allowed = args.includes('--allow-escape-sequences');
  if (allowed && !escapes) throw new Error('unknown flag'); // As in versions that don't look for them.
  process.stdout.write('HTTP/2.0 ' + answer.status + ' ' + answer.statusText + '\\n' + (answer.headers.has('date') ? 'Date: ' + answer.headers.get('date') + '\\r\\n' : '') + 'X-Header: 1\\r\\n\\r\\n' + (escapes && !allowed ? '' : body));
  if (escapes && !allowed) console.error('the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway');
  if (!answer.ok || escapes && !allowed) process.exitCode = 1;
});`, { mode: 0o700 });
  Object.assign(process.env, { PATH: bin, PI_CODING_AGENT_DIR: root, XDG_CONFIG_HOME: root, READ_TOKEN: 'reader' });
  for (const [host, url, api, sent] of [['GitHub', 'https://github.com/a/b/pull/7', '/github/repos/a/b/pulls/7', { merge_method: 'merge', sha: head }], ['Forgejo', `${instance}/a/b/pulls/7`, '/api/v1/repos/a/b/pulls/7', { Do: 'merge', head_commit_id: head }]] as const) await t.test(host, async () => {
    const open = () => { meanwhile = undefined; pull = { updated_at: '2026-01-01T00:00:00Z', state: 'open', merged: false, title: 'Fix', body: 'Why', draft: false, mergeable: true, mergeable_state: 'clean', merge_commit_sha: null, head: { sha: head, repo: { id: 1 } }, base: { ref: 'main', repo: { id: 1, default_branch: 'main' } } }; reviews = []; checks = [{ status: 'success' }, { status: 'skipped' }]; diff = 'diff --git a/x b/x\n'; answer = undefined; requests = []; };
    const digest = diffDigest('diff --git a/x b/x\n'), merge = async (wanted = true) => { requests = []; return mergePull(url, head, digest, () => wanted); }, asked = () => requests.filter(({ path }) => path.endsWith('/merge'));
    open(); assert.deepEqual(await readPull(url), { state: 'open', head, title: 'Fix', description: 'Why', draft: false, diff });
    diff = '+\x1b[31mred\n'; assert.equal((await readPull(url))!.diff, diff, 'With terminal escape sequences');
    diff = 'x'.repeat(5_000_000); assert.equal((await readPull(url))!.diff, undefined); unread = 406; assert.equal((await readPull(url))!.diff, undefined, 'GitHub finds it too long');
    unread = 404; await assert.rejects(readPull(url), { message: `${host} answered with HTTP 404.` }); unread = undefined;

    open(); assert.deepEqual(await merge(), { merged: true, ...(host === 'GitHub' && { commit }) });
    assert.deepEqual(asked(), [{ method: host === 'GitHub' ? 'PUT' : 'POST', path: api + '/merge', token: host === 'GitHub' ? undefined : 'token merger', sent }]);
    if (host === 'Forgejo') assert.ok(requests.filter(({ path }) => !path.endsWith('/merge')).every(({ token }) => token === 'token reader'), 'Only the merge gets the other token');
    // Whatever happens while it is read shows only afterwards.
    for (const change of [{ updated_at: '2026-01-01T00:00:01Z' }, { base: { ref: 'main', repo: { id: 1, default_branch: 'main' } } }]) {
      open(); if (change.base) pull.base.ref = 'next'; meanwhile = () => Object.assign(pull, change); assert.equal(await readPull(url), undefined);
      open(); if (change.base) pull.base.ref = 'next'; meanwhile = () => Object.assign(pull, change); assert.deepEqual(await merge(), { waits: 'it changes just now', stale: true }); assert.deepEqual(asked(), []);
    }
    // Nothing is asked of the host if something speaks against it.
    const not = async (change: object, result: object) => { open(); Object.assign(pull, change); assert.deepEqual(await merge(), result); assert.deepEqual(asked(), [], JSON.stringify(change)); };
    await not({ state: 'closed', merged: true, merge_commit_sha: commit, mergeable: false }, { merged: true, commit }); await not({ state: 'closed' }, { waits: 'it is closed', stale: true });
    await not({ head: { ...pull!.head, sha: other } }, { waits: 'it has another commit than the judge read', stale: true });
    await not({ draft: true }, { refused: 'it is a draft' }); await not({ base: { ...pull!.base, ref: 'next' } }, { refused: 'it goes into next instead of main' });
    for (const repo of [{ id: 2 }, {}, null]) await not({ head: { sha: head, repo } }, { refused: 'it comes from a fork' });
    await not({ mergeable: false, mergeable_state: 'dirty' }, { waits: `${host} does not allow it (${host === 'GitHub' ? 'dirty' : 'not mergeable'})`, stale: true });
    if (host === 'GitHub') for (const [mergeable_state, stale] of [['unstable', { stale: true }], ['blocked', {}]] as const) await not({ mergeable_state }, { waits: `GitHub does not allow it (${mergeable_state})`, ...stale }); // Red checks, or its rules.
    open(); diff = 'diff --git a/y b/y\n'; assert.deepEqual(await merge(), { waits: 'its diff is not the one the judge read' }, 'Such as with another target since'); assert.deepEqual(asked(), []);
    if (host === 'Forgejo') for (const status of ['pending', 'failure', 'warning']) { open(); checks!.push({ status }); assert.deepEqual(await merge(), { waits: 'not all of its checks have passed', stale: true }); assert.deepEqual(asked(), []); }
    open(); assert.deepEqual(await merge(false), { waits: 'the task or its agent went on' }); assert.deepEqual(asked(), []);
    // Nor if it contradicts itself about the checks: some it does not tell, those of another commit, or a failure without one.
    if (host === 'Forgejo') for (const [rows, change] of [[null, { total_count: 1 }], [[{ status: 'success' }], { sha: other }], [[{ status: 'success' }], { total_count: 0 }], [null, { state: 'failure' }]] as const) {
      open(); checks = rows as object[] | null; wrong = change; await assert.rejects(merge(), { message: 'Forgejo gave an unexpected answer.' }); assert.deepEqual(asked(), []); wrong = {}; }
    if (host === 'Forgejo') { open(); wrong = { state: 'failure' }; assert.deepEqual(await merge(), { waits: 'not all of its checks have passed', stale: true }); assert.deepEqual(asked(), []); wrong = {}; }
    open();
    // The last word of each reviewer counts.
    const review = (state: string, submitted_at: string, more = {}) => ({ user: { id: 1 }, state, submitted_at, ...more }), changes = host === 'GitHub' ? 'CHANGES_REQUESTED' : 'REQUEST_CHANGES';
    reviews = [review(changes, '2026-01-02T00:00:00Z'), review('APPROVED', '2026-01-01T00:00:00Z'), review('COMMENTED', '2026-01-03T00:00:00Z')]; assert.deepEqual(await merge(), { refused: 'a review requests changes' }); assert.deepEqual(asked(), []);
    for (const last of [review('APPROVED', '2026-01-04T00:00:00Z'), review(changes, '2026-01-04T00:00:00Z', { dismissed: true })]) { reviews = [review(changes, '2026-01-02T00:00:00Z'), last]; assert.ok('merged' in await merge()); }
    for (const user of [null, { login: 'gone' }, { id: -1 }]) { reviews = [review(changes, '2026-01-02T00:00:00Z', { user }), review('APPROVED', '2026-01-04T00:00:00Z', { user })]; assert.deepEqual(await merge(), { refused: 'a review requests changes' }, 'Maybe two of them'); }
    const comments = Array.from({ length: 120 }, () => review('COMMENTED', '2026-01-01T00:00:00Z')); reviews = [...comments, review(changes, '2026-01-02T00:00:00Z')]; assert.deepEqual(await merge(), { refused: 'a review requests changes' });
    reviews = Array.from({ length: 14 }, () => comments).flat(); await assert.rejects(merge(), { message: 'This pull request has more reviews or checks than Pinote reads.' }); assert.deepEqual(asked(), []);
    // A change in the same second as the one before would not show.
    open(); pull.updated_at = '2026-01-01T00:00:58Z'; assert.equal(await readPull(url), undefined); assert.deepEqual(await merge(), { waits: 'it changes just now', stale: true });
    const known = date; date = undefined; await assert.rejects(readPull(url), { message: `${host} gave an unexpected answer.` }, 'It cannot be told'); date = known;
    // Its own rules have the last word.
    open(); answer = { status: 405, message: 'At least 1 approving\nreview is required.' }; assert.deepEqual(await merge(), { refused: `${host} says: At least 1 approving review is required.` });
    answer = { status: 409, message: 'Head branch was modified.' }; assert.deepEqual(await merge(), { waits: `${host} says: Head branch was modified.` });
    answer = { status: 405, message: 'Base branch was modified. Review and try the merge again.' }; assert.ok('waits' in await merge());
    answer = { status: 403 }; assert.deepEqual(await merge(), { refused: `${host} says: HTTP 403` }); answer = { status: 502 }; await assert.rejects(merge(), { message: `${host} answered with HTTP 502.` });
    for (const base of [undefined, { repo: { id: 1, default_branch: 'main' } }, { ref: 'main', repo: { id: 1 } }, { ref: 'main', repo: { default_branch: 'main' } }]) { open(); pull.base = base; await assert.rejects(merge(), { message: `${host} gave an unexpected answer.` }); }
    open(); delete pull.draft; await assert.rejects(merge(), { message: `${host} gave an unexpected answer.` });
  });
  // The Forgejo token stays with the user and the instance it is for.
  const url = `${instance}/a/b/pulls/7`, fails = async (message: RegExp) => { requests = []; await assert.rejects(mergePull(url, head, diffDigest(diff), () => true), { message }); assert.ok(!requests.some(({ path }) => path.endsWith('/merge'))); };
  meanwhile = undefined; pull = { updated_at: '2026-01-01T00:00:00Z', state: 'open', merged: false, draft: false, title: 'Fix', mergeable: true, head: { sha: head, repo: { id: 1 } }, base: { ref: 'main', repo: { id: 1, default_branch: 'main' } } }; answer = undefined;
  reviews = []; checks = []; chmodSync(secret, 0o644); await fails(/readable only by you/); chmodSync(secret, 0o600);
  for (const text of ['merger\n', 'https://forgejo.example merger\n', `${instance}\n`]) { writeFileSync(secret, text); await fails(/no line for this instance/); }
  rmSync(secret); await fails(/no token/); trust(); await fails(/does not know the host/);
  // Cut off, a diff is not taken for the whole one.
  writeFileSync(join(bin, 'gh'), "#!/bin/sh\nprintf 'HTTP/2.0 200 OK\\r\\n\\r\\ndiff --git'; exit 1\n"); await assert.rejects(readPull('https://github.com/a/b/pull/7'), { message: 'GitHub cannot be reached.' });
  process.env.PATH = join(root, 'none'); await assert.rejects(readPull('https://github.com/a/b/pull/7'), { message: 'gh is not installed.' });
});
