#!/usr/bin/env node
// Configure this executable as a field-event handler. Requires authenticated `gh`.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { appendFileSync, lstatSync, realpathSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { watcherPullRequests } from '../pull-requests.js';
import { checkPRBatch, prDiff, withInterval } from '../pr-batch.js';

const run = promisify(execFile);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const errorResult = () => ({ state: 'error', summary: 'Unable to check PR status', recheckAfterSeconds: 120 });

function validateResponse(pr) {
  if (!object(pr) || !['OPEN', 'CLOSED', 'MERGED'].includes(pr.state)
    || !['MERGEABLE', 'CONFLICTING', 'UNKNOWN'].includes(pr.mergeable)
    || typeof pr.headRefOid !== 'string' || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(pr.headRefOid)
    || !Array.isArray(pr.statusCheckRollup)) throw new Error('Invalid response');
  return pr.statusCheckRollup.map((check) => {
    if (!object(check)) throw new Error('Invalid check');
    if (check.__typename === 'CheckRun') {
      if (typeof check.name !== 'string' || !check.name
        || !['COMPLETED', 'IN_PROGRESS', 'QUEUED', 'REQUESTED', 'WAITING', 'PENDING'].includes(check.status)
        || !(check.conclusion === null || ['', 'SUCCESS', 'NEUTRAL', 'SKIPPED', 'FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STALE', 'STARTUP_FAILURE'].includes(check.conclusion))
        || (check.status === 'COMPLETED' && !check.conclusion)
        || (check.status !== 'COMPLETED' && check.conclusion)) throw new Error('Invalid check run');
      const failed = check.status === 'COMPLETED' && !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(check.conclusion);
      return { failed, pending: check.status !== 'COMPLETED', fingerprint: ['CheckRun', check.name, check.status, check.conclusion] };
    }
    if (check.__typename === 'StatusContext') {
      if (typeof check.context !== 'string' || !check.context
        || !['EXPECTED', 'ERROR', 'FAILURE', 'PENDING', 'SUCCESS'].includes(check.state)) throw new Error('Invalid status context');
      return { failed: ['ERROR', 'FAILURE'].includes(check.state), pending: ['EXPECTED', 'PENDING'].includes(check.state), fingerprint: ['StatusContext', check.context, check.state] };
    }
    throw new Error('Unknown check type');
  });
}

export async function handleFieldEvent(event) {
  if (!object(event) || event.version !== 1 || !['added', 'changed', 'removed', 'check'].includes(event.event)
    || !Number.isSafeInteger(event.taskId) || typeof event.field !== 'string'
    || !(event.value === null || typeof event.value === 'string')
    || !(event.previousValue === null || typeof event.previousValue === 'string')
    || typeof event.eventId !== 'string'
    || (event.previousResult !== undefined && !object(event.previousResult))) throw new Error('Invalid event');
  if (!['PR', 'PRs'].includes(event.field) || event.event === 'removed') return {};
  const parsed = watcherPullRequests(event.value ?? undefined);
  const requests = parsed.filter((pr) => /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\//.test(pr.url))
    .map((pr, index) => ({ ...pr, item: index + 1 }));
  if (event.field === 'PR' && !event.value?.trim().includes('\n')) {
    const value = event.value?.trim().replace(/^-\s+/, '') ?? '';
    const url = /^\[[^\]\r\n]*\]\(([^\s()]+)\)$/.exec(value)?.[1] ?? value;
    try { if (new URL(url).hostname !== 'github.com') return {}; } catch { /* Invalid GitHub values remain errors. */ }
    if (requests.length !== 1) return withInterval(event, errorResult());
    return withInterval(event, await checkPullRequest(requests[0], AbortSignal.timeout(25_000), event));
  }
  if (!requests.length && event.value?.trim()) return {};
  return checkPRBatch(event, requests, (request, signal) => checkPullRequest(request, signal, event), errorResult);
}

// Log actual CLI starts, not scheduled checks or items that missed the batch deadline.
function logRequest({ taskId, field, event }, item) {
  const dir = process.env.PINOTE_WATCHER_STATE_DIR;
  if (!dir) return;
  try {
    const path = join(dir, 'github-requests.log');
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (file && !file.isFile()) return;
    if (file && file.size >= 5 * 1024 * 1024) renameSync(path, path + '.1');
    const entry = { at: new Date().toISOString(), taskId, field, event, item };
    appendFileSync(path, JSON.stringify(entry) + '\n', { mode: 0o600 });
  } catch { /* Diagnostics must never interrupt a PR check. */ }
}

async function checkPullRequest({ url, number, item }, signal, event) {
  const [, owner, repo] = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\//.exec(url);
  signal.throwIfAborted();
  const execution = run('gh', ['pr', 'view', number, '--repo', `github.com/${owner}/${repo}`, '--json', 'state,mergeable,statusCheckRollup,headRefOid,additions,deletions'], { timeout: 20_000, signal, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, encoding: 'utf8' });
  execution.child.once('spawn', () => logRequest(event, item));
  // execFile's signal cancellation uses SIGTERM independently of its timeout killSignal.
  const abort = () => execution.child.kill('SIGKILL');
  signal.addEventListener('abort', abort, { once: true });
  let stdout;
  try {
    ({ stdout } = await execution);
  } finally {
    signal.removeEventListener('abort', abort);
  }
  const pr = JSON.parse(stdout);
  const checks = validateResponse(pr);
  const summary = `PR #${number}`;
  if (pr.state === 'MERGED') return { state: 'merged', summary: `${summary} merged`, ...prDiff(pr), display: { strikethrough: false, color: 'accent' } };
  if (pr.state === 'CLOSED') return { state: 'closed', summary: `${summary} closed`, ...prDiff(pr), display: { strikethrough: false, color: 'muted' } };
  const conflict = pr.mergeable === 'CONFLICTING';
  const failed = checks.filter((check) => check.failed);
  if (conflict || failed.length) {
    const state = conflict ? 'conflict' : 'failed';
    const fingerprint = createHash('sha256').update(JSON.stringify([
      pr.headRefOid.toLowerCase(), state,
      failed.map((check) => JSON.stringify(check.fingerprint)).sort(),
    ])).digest('hex');
    return { state, summary: `${summary} ${conflict ? 'has merge conflicts' : 'checks failed'}`,
      ...prDiff(pr), display: { strikethrough: false, color: 'error' },
      notification: { key: `pr:${owner}/${repo}:${number}:${fingerprint}`, message: conflict ? 'PR has merge conflicts' : 'PR checks failed' },
      recheckAfterSeconds: 60 };
  }
  const result = (pending, text) => ({ state: pending ? 'pending' : 'passing', summary: `${summary} ${text}`,
    ...prDiff(pr), display: { strikethrough: false, color: pending ? 'warning' : 'success' }, recheckAfterSeconds: 60 });
  if (!checks.length && pr.mergeable === 'MERGEABLE') {
    // Checks may not have been queued yet. Only the same empty observation of this head on two consecutive checks means there are none.
    const head = `(head ${pr.headRefOid.toLowerCase().slice(0, 12)})`;
    const previous = event.previousResult?.items ? event.previousResult.items.find((item) => item.url === url) : event.previousResult;
    const confirmed = [`${summary} awaiting checks ${head}`, `${summary} has no checks ${head}`].includes(previous?.summary);
    return confirmed ? result(false, `has no checks ${head}`) : result(true, `awaiting checks ${head}`);
  }
  const pending = pr.mergeable === 'UNKNOWN' || checks.some((check) => check.pending);
  return result(pending, pending ? 'checks pending' : 'checks passing');
}

// import.meta.main needs Node 22.18/24.2; Node runs the entry point from its real path.
const main = import.meta.main ?? (() => { try { return import.meta.filename === realpathSync(process.argv[1]); } catch { return false; } })();
if (main) {
  let event;
  try {
    let input = '';
    // Decoded as one stream: a multibyte character can span two reads.
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) {
      input += chunk;
      if (Buffer.byteLength(input) > 1024 * 1024) throw new Error('Input too large');
    }
    process.stdout.write(`${JSON.stringify(await handleFieldEvent(event = JSON.parse(input)))}\n`);
  } catch {
    process.stderr.write('PR field handler failed\n');
    process.stdout.write(`${JSON.stringify(withInterval(event, errorResult()))}\n`);
  }
}
