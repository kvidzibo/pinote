#!/usr/bin/env node
// Configure this executable as a field-event handler. Requires authenticated `gh`.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { appendFileSync, lstatSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { watcherPullRequests } from '../pull-requests.js';
import { CheckError, checkPRBatch, headOnly, prDiff, runPRWatcher, withInterval } from '../pr-batch.js';

const run = promisify(execFile);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const errorResult = () => ({ state: 'error', summary: 'Unable to check PR status', recheckAfterSeconds: 120 });
const fullSha = (value) => typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(value);
const prFields = 'state,mergeable,statusCheckRollup,headRefOid,baseRefName,additions,deletions';
const managerFields = 'baseRefOid,isDraft,reviewDecision,reviewRequests,comments,reviews';
const decisions = new Map([['APPROVED', 'approved'], ['CHANGES_REQUESTED', 'changes_requested'], ['REVIEW_REQUIRED', 'review_required'], ['', 'none'], [null, 'none']]);

function validateResponse(pr) {
  if (!object(pr) || !['OPEN', 'CLOSED', 'MERGED'].includes(pr.state)
    || !['MERGEABLE', 'CONFLICTING', 'UNKNOWN'].includes(pr.mergeable)
    || !fullSha(pr.headRefOid)
    || !Array.isArray(pr.statusCheckRollup)) throw new CheckError('invalid response', 'Invalid response');
  return pr.statusCheckRollup.map((check) => {
    if (!object(check)) throw new CheckError('invalid response', 'Invalid check');
    if (check.__typename === 'CheckRun') {
      if (typeof check.name !== 'string' || !check.name
        || !['COMPLETED', 'IN_PROGRESS', 'QUEUED', 'REQUESTED', 'WAITING', 'PENDING'].includes(check.status)
        || !(check.conclusion === null || ['', 'SUCCESS', 'NEUTRAL', 'SKIPPED', 'FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STALE', 'STARTUP_FAILURE'].includes(check.conclusion))
        || (check.status === 'COMPLETED' && !check.conclusion)
        || (check.status !== 'COMPLETED' && check.conclusion)) throw new CheckError('invalid response', 'Invalid check run');
      const failed = check.status === 'COMPLETED' && !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(check.conclusion);
      return { failed, pending: check.status !== 'COMPLETED', fingerprint: ['CheckRun', check.name, check.status, check.conclusion] };
    }
    if (check.__typename === 'StatusContext') {
      if (typeof check.context !== 'string' || !check.context
        || !['EXPECTED', 'ERROR', 'FAILURE', 'PENDING', 'SUCCESS'].includes(check.state)) throw new CheckError('invalid response', 'Invalid status context');
      return { failed: ['ERROR', 'FAILURE'].includes(check.state), pending: ['EXPECTED', 'PENDING'].includes(check.state), fingerprint: ['StatusContext', check.context, check.state] };
    }
    throw new CheckError('invalid response', 'Unknown check type');
  });
}

// Sort serialized tuples, not API objects: collection order and object key order
// are not evidence of a change. Feedback text is only used as hash input.
const digest = (rows) => createHash('sha256').update(JSON.stringify(rows.map((row) => JSON.stringify(row)).sort())).digest('hex');
const scalar = (value) => ['string', 'number', 'boolean'].includes(typeof value) ? value : null;
const pick = (record, ...keys) => keys.map((key) => scalar(record[key]));
const records = (value) => Array.isArray(value) && value.every(object);

function counts(checks) {
  const pending = checks.filter((check) => check.pending).length;
  const failed = checks.filter((check) => check.failed).length;
  return { pending, failed, passed: checks.length - pending - failed };
}

function observePR(pr, checks, inline) {
  const { pending, failed, passed } = counts(checks);
  const attempts = pr.statusCheckRollup.map((check, i) => [
    ...checks[i].fingerprint,
    // gh exposes timestamps and (for Actions) job URLs that can distinguish reruns.
    ...pick(check, 'workflowName', 'createdAt', 'startedAt', 'completedAt', 'detailsUrl', 'targetUrl', 'id', 'databaseId', 'runAttempt'),
  ]);
  const observation = {
    head: pr.headRefOid.toLowerCase(),
    mergeable: { MERGEABLE: 'yes', CONFLICTING: 'no', UNKNOWN: 'unknown' }[pr.mergeable],
    checks: digest(attempts),
    ...(failed && { failures: digest(attempts.filter((_, i) => checks[i].failed)) }),
    pending, failed, passed,
  };
  if (fullSha(pr.baseRefOid)) observation.base = pr.baseRefOid.toLowerCase();
  if (typeof pr.baseRefName === 'string') observation.target = pr.baseRefName.slice(0, 256);
  if (typeof pr.isDraft === 'boolean') observation.draft = pr.isDraft;
  if (decisions.has(pr.reviewDecision)) observation.decision = decisions.get(pr.reviewDecision);
  if (records(pr.reviewRequests)) observation.requests = digest(pr.reviewRequests.map((request) => [
    ...pick(request, '__typename', 'id', 'login', 'slug'), scalar(request.organization?.login),
  ]));
  if (records(pr.comments)) observation.comments = digest(pr.comments.map((comment) =>
    pick(comment, 'id', 'body', 'createdAt', 'updatedAt', 'lastEditedAt', 'includesCreatedEdit')));
  // Inline comments are review feedback. Don't hash an unavailable page as an
  // empty set: that would look like the comments were deleted and then restored.
  if (records(pr.reviews)) observation.reviews = digest(pr.reviews.map((review) =>
    [...pick(review, 'id', 'state', 'body', 'submittedAt', 'updatedAt', 'lastEditedAt', 'includesCreatedEdit'), scalar(review.commit?.oid)]));
  if (inline !== undefined) observation.inline = digest(inline);
  if (inline?.length || pr.comments?.length || records(pr.reviews) && pr.reviews.some(review =>
    review.body || review.state === 'COMMENTED')) observation.hasFeedback = true;
  return observation;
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
  const batch = await checkPRBatch(event, requests, (request, signal) => checkPullRequest(request, signal, event), errorResult);
  // The batch helper can carry forward an already confirmed merge on deadline.
  if (event.managerPR !== true) batch.items = batch.items.map(headOnly);
  return batch;
}

// Log actual PR lookup starts, not scheduled checks or items that missed the batch deadline.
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

/** gh reports API failures only as text. It is matched here and never leaves this process. */
function ghFailure(error) {
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return error;
  const stderr = String(error.stderr ?? '');
  const category = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'invalid response'
    : error.killed ? 'timeout'
    : typeof error.code === 'string' ? 'configuration' // gh could not be started.
    : /rate limit|HTTP 429/i.test(stderr) ? 'rate limit'
    : /Could not resolve to a|HTTP 404/.test(stderr) ? 'not found'
    : error.code === 4 || /HTTP 40[13]|gh auth login|Resource not accessible|SAML/.test(stderr) ? 'authentication'
    : /timeout|timed out|deadline exceeded|HTTP (?:408|504)/i.test(stderr) ? 'timeout'
    : /HTTP 5\d\d|Something went wrong while executing your query/.test(stderr) ? 'server error'
    : /error connecting to|dial tcp|no such host|connection re(?:fused|set)|network is unreachable|\bEOF\b|tls:|x509:/.test(stderr) ? 'network'
    : 'other';
  return new CheckError(category, 'gh failed');
}

async function github(args, signal, timeout, onSpawn) {
  signal.throwIfAborted();
  const execution = run('gh', args, { timeout, signal, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, encoding: 'utf8' });
  if (onSpawn) execution.child.once('spawn', onSpawn);
  // execFile's signal cancellation uses SIGTERM independently of its timeout killSignal.
  const abort = () => execution.child.kill('SIGKILL');
  signal.addEventListener('abort', abort, { once: true });
  try {
    return (await execution).stdout;
  } catch (error) {
    throw ghFailure(error);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function inlineComments(owner, repo, number, signal) {
  try {
    // gh pr view's comments are conversation comments, not inline review comments.
    // Use JSON lines to consume all pages without retaining diff hunks or URLs.
    const stdout = await github(['api', `repos/${owner}/${repo}/pulls/${number}/comments?per_page=100`,
      '--hostname', 'github.com', '--paginate', '--jq', '.[] | [.node_id, .pull_request_review_id, .updated_at, .body] | @json'], signal, 4_000);
    const rows = stdout.trim() ? stdout.trim().split('\n').map((line) => JSON.parse(line)) : [];
    if (rows.every((row) => Array.isArray(row) && row.length === 4 && row.every((value) => value === scalar(value)))) return rows;
  } catch { /* Optional metadata; never disclose gh's output or fail the main snapshot. */ }
}

async function checkPullRequest({ url, number, item }, signal, event) {
  const [, owner, repo] = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\//.exec(url);
  const manager = event.managerPR === true;
  const merged = event.reportMerge === true && !manager;
  const fields = merged ? `${prFields},mergeCommit` : manager ? `${prFields},${managerFields}` : prFields;
  const pr = JSON.parse(await github(['pr', 'view', number, '--repo', `github.com/${owner}/${repo}`, '--json', fields], signal, 20_000, () => logRequest(event, item)));
  const checks = validateResponse(pr);
  const summary = `PR #${number}`;
  const metadata = prDiff(pr);
  // An older scheduler refuses what it does not know.
  metadata.observation = !manager ? { head: pr.headRefOid.toLowerCase(), ...(typeof pr.baseRefName === 'string' && { target: pr.baseRefName.slice(0, 256) }), ...(merged && pr.state === 'MERGED' && fullSha(pr.mergeCommit?.oid) && { merge: pr.mergeCommit.oid.toLowerCase(), ...counts(checks) }) } : observePR(pr, checks, records(pr.reviews) ? await inlineComments(owner, repo, number, signal) : undefined);
  if (pr.state === 'MERGED') return { state: 'merged', summary: `${summary} merged`, ...metadata, display: { strikethrough: false, color: 'accent' } };
  if (pr.state === 'CLOSED') return { state: 'closed', summary: `${summary} closed`, ...metadata, display: { strikethrough: false, color: 'muted' } };
  const failed = checks.filter((check) => check.failed);
  const alertKey = (state) => `pr:${owner}/${repo}:${number}:${createHash('sha256').update(JSON.stringify([
    pr.headRefOid.toLowerCase(), state,
    failed.map((check) => JSON.stringify(check.fingerprint)).sort(),
  ])).digest('hex')}`;
  const previous = event.previousResult?.items ? event.previousResult.items.find((item) => item.url === url) : event.previousResult;
  // GitHub reports UNKNOWN while it recalculates: that is no recovery from the same conflict on the same commit.
  const conflict = pr.mergeable === 'CONFLICTING' || pr.mergeable === 'UNKNOWN' && previous?.notification?.key === alertKey('conflict');
  if (conflict || failed.length) {
    const state = conflict ? 'conflict' : 'failed';
    return { state, summary: `${summary} ${conflict ? 'has merge conflicts' : 'checks failed'}`,
      ...metadata, display: { strikethrough: false, color: 'error' },
      notification: { key: alertKey(state), message: conflict ? 'PR has merge conflicts' : 'PR checks failed' },
      recheckAfterSeconds: 60 };
  }
  const result = (pending, text) => ({ state: pending ? 'pending' : 'passing', summary: `${summary} ${text}`,
    ...metadata, display: { strikethrough: false, color: pending ? 'warning' : 'success' }, recheckAfterSeconds: 60 });
  if (!checks.length && pr.mergeable === 'MERGEABLE') {
    // Checks may not have been queued yet. Only the same empty observation of this head on two consecutive checks means there are none.
    const head = `(head ${pr.headRefOid.toLowerCase().slice(0, 12)})`;
    const confirmed = [`${summary} awaiting checks ${head}`, `${summary} has no checks ${head}`].includes(previous?.summary);
    return confirmed ? result(false, `has no checks ${head}`) : result(true, `awaiting checks ${head}`);
  }
  if (!checks.length || checks.some((check) => check.pending)) return result(true, 'checks pending');
  return pr.mergeable === 'UNKNOWN' ? result(true, 'checking mergeability') : result(false, 'checks passing');
}

await runPRWatcher(import.meta, handleFieldEvent, errorResult, 'PR field handler failed');
