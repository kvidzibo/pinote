#!/usr/bin/env node
// Trusted instances live in pi-note.json; tokens stay in the scheduler's environment.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getAgentDir } from '../config-path.js';
import { instanceURL, parseInstances } from '../forgejo-instances.js';
import { CheckError, checkPRBatch, headOnly, prDiff, runPRWatcher, withInterval } from '../pr-batch.js';
import { watcherPullRequests } from '../pull-requests.js';

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const errorResult = () => ({ state: 'error', summary: 'Unable to check Forgejo PR status', recheckAfterSeconds: 120 });
const unsafe = /[\s\\\u0000-\u001f\u007f-\u009f]/u;
const sha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i;
const states = new Set(['pending', 'success', 'error', 'failure', 'warning', 'skipped']);
const failures = new Set(['error', 'failure', 'warning']);
const fullSHA = (value) => typeof value === 'string' && sha.test(value) ? value.toLowerCase() : undefined;
const digest = (rows) => createHash('sha256').update(JSON.stringify(rows.map((row) => JSON.stringify(row)).sort())).digest('hex');
const scalar = (value) => ['string', 'number', 'boolean'].includes(typeof value) ? value : null;
const fields = (row, ...keys) => keys.map((key) => scalar(row[key]));

async function instances() {
  try {
    const root = JSON.parse(await readFile(join(getAgentDir(), 'pi-note.json'), 'utf8'));
    if (!object(root)) throw new Error('Invalid configuration');
    return parseInstances(root.forgejoInstances === undefined ? [] : root.forgejoInstances);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new CheckError('configuration', 'Invalid configuration');
  }
}

const statusCause = (status) => status === 401 || status === 403 ? 'authentication' : status === 404 ? 'not found'
  : status === 429 ? 'rate limit' : status === 408 || status === 504 ? 'timeout' : status >= 500 ? 'server error' : 'other';
/** fetch reports connection failures, interrupted bodies and refused redirects as a TypeError. */
function fetchFailure(error) {
  if (!(error instanceof TypeError)) return error;
  const category = error.cause?.message === 'unexpected redirect' ? 'invalid response'
    : /TIMEOUT|ETIMEDOUT/.test(error.cause?.code ?? '') ? 'timeout' : 'network';
  return new CheckError(category, 'Request failed');
}

function validatePR(pr) {
  if (!object(pr) || !['open', 'closed'].includes(pr.state) || typeof pr.merged !== 'boolean'
    || pr.draft !== undefined && typeof pr.draft !== 'boolean') throw new CheckError('invalid response', 'Invalid PR');
  // Deleted source branches can leave terminal PRs without a resolvable head.
  if (!pr.merged && pr.state === 'open' && (typeof pr.mergeable !== 'boolean'
    || !object(pr.head) || typeof pr.head.sha !== 'string' || !sha.test(pr.head.sha))) throw new CheckError('invalid response', 'Invalid PR');
  return pr;
}

export async function handleFieldEvent(event) {
  if (!object(event) || event.version !== 1 || !['added', 'changed', 'removed', 'check'].includes(event.event)
    || !Number.isSafeInteger(event.taskId) || event.taskId < 1 || typeof event.field !== 'string'
    || !(event.value === null || typeof event.value === 'string')
    || !(event.previousValue === null || typeof event.previousValue === 'string')
    || typeof event.eventId !== 'string'
    || (event.previousResult !== undefined && !object(event.previousResult))) throw new Error('Invalid event');
  if (!['PR', 'PRs'].includes(event.field) || event.event === 'removed') return {};
  const manager = event.managerPR === true;
  const value = event.value?.trim() ?? '';
  if (event.field === 'PRs' || value.includes('\n')) {
    const parsed = watcherPullRequests(value);
    if (!parsed.length) return {};
    const trusted = await instances();
    const requests = parsed.filter((request) => matchRequest(request.url, trusted));
    if (!requests.length) return {};
    const batch = await checkPRBatch(event, requests, (request, signal) => checkPR(matchRequest(request.url, trusted),
      event.previousResult?.items?.find((item) => item.url === request.url), manager, event.reportMerge === true, signal), errorResult);
    if (!manager) batch.items = batch.items.map(headOnly);
    return batch;
  }
  const entry = value.replace(/^-\s+/, '');
  const raw = /^\[[^\]\r\n]*\]\(([^\s()]+)\)$/.exec(entry)?.[1] ?? entry;
  // Preserve legacy validation before loading configuration.
  try { instanceURL(raw); } catch { return {}; }
  const request = matchRequest(raw, await instances());
  return request ? withInterval(event, await checkPR(request, event.previousResult, manager, event.reportMerge === true)) : {};
}

function matchRequest(raw, trusted) {
  let url;
  try { url = instanceURL(raw).href.replace(/\/$/, ''); } catch { return; }
  const instance = trusted.find((entry) => url.startsWith(`${entry.url}/`));
  if (!instance) return;
  const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pulls\/([1-9][0-9]*)$/.exec(url.slice(instance.url.length));
  if (!match || !Number.isSafeInteger(Number(match[3]))) return;
  const [, owner, repo, number] = match;
  return { instance, owner, repo, number };
}

async function commitStatuses(request, head, manager) {
  const checks = [];
  const contexts = new Set();
  // JSON total_count/state describe only the current page on some Forgejo versions.
  // Continue to an empty page rather than trusting totals or a server-capped limit.
  for (let page = 1; ; page++) {
    if (page > 20) throw new CheckError('invalid response', 'Too many status pages');
    const combined = await request(`commits/${head}/status?page=${page}&limit=50`);
    if (!object(combined) || !Number.isSafeInteger(combined.total_count) || combined.total_count < 0
      || !(Array.isArray(combined.statuses) || combined.total_count === 0 && combined.statuses === null)) throw new CheckError('invalid response', 'Invalid statuses');
    const statuses = combined.statuses ?? [];
    if (statuses.length > 50 || combined.total_count < statuses.length || !statuses.length && combined.total_count !== 0) throw new CheckError('invalid response', 'Invalid status count');
    if (!statuses.length) break;
    if (fullSHA(combined.sha) !== head.toLowerCase()) throw new CheckError('invalid response', 'Unexpected commit');
    for (const check of statuses) {
      if (!object(check) || typeof check.context !== 'string' || !check.context || check.context.length > 1000
        || !states.has(check.status) || contexts.has(check.context)) throw new CheckError('invalid response', 'Invalid status');
      contexts.add(check.context);
      checks.push({ context: check.context, status: check.status,
        ...(manager && { attempt: fields(check, 'id', 'created_at', 'updated_at', 'run_id', 'run_attempt', 'attempt', 'rerun_count', 'target_url') }) });
    }
  }
  return checks;
}

async function metadataList(request, path) {
  const rows = new Map();
  for (let page = 1; page <= 20; page++) {
    const list = await request(`${path}?page=${page}&limit=50`);
    if (!Array.isArray(list) || list.length > 50) throw new Error('Invalid metadata page');
    if (!list.length) return [...rows.values()];
    for (const row of list) {
      if (!object(row) || !Number.isSafeInteger(row.id) || row.id < 1 || rows.has(row.id)) throw new Error('Invalid metadata row');
      rows.set(row.id, row);
    }
  }
  throw new Error('Too many metadata pages');
}

const commentFields = (comment) => fields(comment, 'id', 'body', 'created_at', 'updated_at');
const reviewer = (actor) => object(actor) ? fields(actor, 'id', 'login', 'name').find((value) => value !== null) ?? null : null;
const requested = (review) => review.state === 'REQUEST_REVIEW';
const active = (review) => review.stale !== true && review.dismissed !== true;
const submitted = (review) => typeof review.submitted_at === 'string' ? Date.parse(review.submitted_at) || 0 : 0;

function counts(statuses) {
  const pending = statuses.filter(({ status }) => status === 'pending').length;
  const failed = statuses.filter(({ status }) => failures.has(status)).length;
  return { pending, failed, passed: statuses.length - pending - failed };
}

async function observePR(request, number, pr, checks, terminal) {
  const head = fullSHA(pr.head?.sha);
  const base = fullSHA(pr.base?.sha);
  const observation = {
    ...(head && { head }), ...(base && { base }),
    ...(typeof pr.base?.ref === 'string' && { target: pr.base.ref.slice(0, 256) }),
    ...(typeof pr.draft === 'boolean' && { draft: pr.draft }),
    mergeable: pr.mergeable === true ? 'yes' : pr.mergeable === false ? 'no' : 'unknown',
  };
  // A separate, shared budget lets optional metadata fail without discarding status or merge evidence.
  const deadline = AbortSignal.timeout(2_000);
  const get = (path) => request(path, deadline);
  const pull = `pulls/${number}`;
  const [statuses, comments, reviews] = await Promise.all([
    checks ?? (terminal && head ? commitStatuses(get, head, true).catch(() => undefined) : undefined),
    metadataList(get, `issues/${number}/comments`).catch(() => undefined),
    metadataList(get, `${pull}/reviews`).catch(() => undefined),
  ]);
  if (statuses) {
    const { pending, failed, passed } = counts(statuses);
    const attempts = statuses.map(({ context, status, attempt }) => [context, status, attempt]);
    Object.assign(observation, { pending, failed, passed, checks: digest(attempts) });
    if (failed) observation.failures = digest(attempts.filter(([, status]) => failures.has(status)));
  }
  if (comments) observation.comments = digest(comments.map(commentFields));
  if (comments?.length) observation.hasFeedback = true;

  const requests = [];
  for (const [type, actors] of [['user', pr.requested_reviewers], ['team', pr.requested_reviewers_teams ?? pr.requested_teams]]) {
    if (Array.isArray(actors)) requests.push(actors.map((actor) => [type, reviewer(actor)]));
  }
  if (reviews) {
    requests.push(reviews.filter((review) => requested(review) && active(review))
      .map((review) => [review.id, reviewer(review.user), reviewer(review.team), scalar(review.submitted_at)]));
    const decisions = new Map();
    for (const review of [...reviews].sort((a, b) => submitted(b) - submitted(a) || b.id - a.id)) {
      if (!['APPROVED', 'REQUEST_CHANGES', 'DISMISSED'].includes(review.state)) continue;
      const user = reviewer(review.user), team = reviewer(review.team);
      const key = JSON.stringify([user, team, user === null && team === null ? review.id : null]);
      if (!decisions.has(key)) decisions.set(key, review);
    }
    // A summary of visible reviews, not a branch-protection or merge authorization decision.
    // A push may invalidate an approval, but isn't dismissal of requested changes.
    const effective = [...decisions.values()].filter(review => review.official !== false && !review.dismissed
      && (!review.stale || review.state === 'REQUEST_CHANGES'));
    observation.decision = effective.some((review) => review.state === 'REQUEST_CHANGES') ? 'changes_requested'
      : effective.some((review) => review.state === 'APPROVED') ? 'approved'
        : requests.some((source) => source.length) ? 'review_required' : 'none';

    const submittedReviews = reviews.filter((review) => !requested(review));
    const withFeedback = submittedReviews.filter((review) => Number.isSafeInteger(review.comments_count) && review.comments_count > 0);
    if (withFeedback.length || submittedReviews.some(review => review.body || review.state === 'COMMENT')) observation.hasFeedback = true;
    if (withFeedback.length <= 20) {
      try {
        const inline = [];
        // Sort local work too so the deadline does not favor the server's response order.
        for (const review of withFeedback.sort((a, b) => a.id - b.id)) {
          // Unlike the reviews list, Forgejo serves a review's inline comments as one response.
          const feedback = await get(`${pull}/reviews/${review.id}/comments`);
          if (!Array.isArray(feedback) || !feedback.every(object)) throw new Error('Invalid review feedback');
          inline.push([review.id, digest(feedback.map(commentFields))]);
        }
        observation.inline = digest(inline);
      } catch { /* Never fingerprint a partial scan of inline feedback. */ }
    }
    observation.reviews = digest(submittedReviews.map((review) => [
      // A push can toggle stale and updated_at without new human feedback.
      fields(review, 'id', 'state', 'body', 'commit_id', 'submitted_at', 'dismissed', 'official', 'comments_count'),
      reviewer(review.user), reviewer(review.team),
    ]));
    // A partial set without REQUEST_REVIEW rows cannot be compared with a complete scan.
    observation.requests = digest(requests.flat());
  }
  return observation;
}

// Forgejo's API reduces conflicts, merge-check errors and checking to mergeable=false, and Actions may not have
// queued its runs yet. Only the same ambiguous observation on two consecutive checks is treated as final.
async function checkPR({ instance, owner, repo, number }, previous, manager, reportMerge, batchSignal) {
  const headers = { Accept: 'application/json' };
  if (instance.tokenEnv !== undefined) {
    const token = process.env[instance.tokenEnv];
    if (!token || unsafe.test(token)) throw new CheckError('authentication', 'Missing token');
    headers.Authorization = `token ${token}`;
  }
  const timeout = AbortSignal.timeout(20_000);
  const signal = batchSignal ? AbortSignal.any([timeout, batchSignal]) : timeout;
  const api = `${instance.url}/api/v1/repos/${owner}/${repo}`;
  async function request(path, deadline) {
    // Never follow API redirects or URLs returned by the server with credentials.
    const response = await fetch(path ? `${api}/${path}` : api, { headers, redirect: 'error',
      signal: deadline ? AbortSignal.any([signal, deadline]) : signal }).catch((error) => { throw fetchFailure(error); });
    if (!response.ok) throw new CheckError(statusCause(response.status), 'API request failed');
    let body = '';
    let size = 0;
    const decoder = new TextDecoder();
    try {
      for await (const chunk of response.body ?? []) {
        size += chunk.byteLength;
        if (size > 1024 * 1024) throw new CheckError('invalid response', 'Response too large');
        body += decoder.decode(chunk, { stream: true });
      }
    } catch (error) { throw fetchFailure(error); }
    return JSON.parse(body + decoder.decode());
  }
  const pr = validatePR(await request(`pulls/${number}`));
  const summary = `PR #${number}`;
  function terminal(current) {
    if (current.merged) return { state: 'merged', summary: `${summary} merged`, ...prDiff(current), display: { strikethrough: false, color: 'accent' } };
    if (current.state === 'closed') return { state: 'closed', summary: `${summary} closed`, ...prDiff(current), display: { strikethrough: false, color: 'muted' } };
  }
  const done = terminal(pr);
  if (done) return finish(done, pr, !manager && reportMerge && pr.merged && fullSHA(pr.head?.sha)
    // How the checks ended is only shown: a merge counts without it.
    ? await commitStatuses((path) => request(path, AbortSignal.timeout(5_000)), pr.head.sha, false).catch(() => undefined) : undefined);
  const checks = await commitStatuses(request, pr.head.sha, manager);
  // Failures here matter only if the final snapshot still needs this evidence; their own
  // deadlines leave time for the final read.
  let repository, runs;
  if (!checks.length && pr.mergeable && !pr.draft) {
    repository = await request('', AbortSignal.timeout(5_000)).catch((error) => error);
    // Actions publishes each queued job as a commit status; also look for runs that have yet to queue one.
    // An unavailable runs API is no evidence.
    if (repository?.has_actions === true) runs = await request(`actions/runs?head_sha=${pr.head.sha}`
      + '&status=unknown&status=waiting&status=running&status=blocked&limit=1', AbortSignal.timeout(5_000)).catch(() => undefined);
  }
  // Evidence describes the head it was collected for; decisions use this later snapshot.
  const current = validatePR(await request(`pulls/${number}`));
  const sameHead = fullSHA(current.head?.sha) === fullSHA(pr.head.sha);
  const finished = terminal(current);
  if (finished) return finish(finished, current, sameHead ? checks : undefined);
  function finish(result, snapshot, statuses) {
    return manager ? observePR(request, number, snapshot, statuses, ['merged', 'closed'].includes(result.state))
      .then((observation) => ({ ...result, observation })) : headOnly({ ...result, observation: { head: fullSHA(snapshot.head?.sha),
        ...(reportMerge && { merge: fullSHA(snapshot.merge_commit_sha), ...(statuses && counts(statuses)) }) } });
  }
  const resultForHead = (result) => finish(result, current, sameHead ? checks : undefined);
  const pending = (text) => resultForHead({ state: 'pending', summary: `${summary} ${text}`, ...prDiff(current), display: { strikethrough: false, color: 'warning' }, recheckAfterSeconds: 60 });
  const passing = (text) => resultForHead({ state: 'passing', summary: `${summary} ${text}`, ...prDiff(current), display: { strikethrough: false, color: 'success' }, recheckAfterSeconds: 60 });
  if (!sameHead) return pending('head changed; checks pending');
  const failed = checks.filter((check) => failures.has(check.status));
  if (failed.length) {
    const fingerprint = createHash('sha256').update(JSON.stringify([
      instance.url, owner, repo, number, pr.head.sha.toLowerCase(),
      failed.map((check) => JSON.stringify([check.context, check.status])).sort(),
    ])).digest('hex');
    return resultForHead({ state: 'failed', summary: `${summary} checks failed`, ...prDiff(current), display: { strikethrough: false, color: 'error' },
      notification: { key: `forgejo-pr:${fingerprint}`, message: 'PR checks failed' }, recheckAfterSeconds: 60 });
  }
  // One-time observations name their head, so a later check confirms them only for the same commit.
  const head = `(head ${pr.head.sha.toLowerCase().slice(0, 12)})`;
  if (checks.some((check) => check.status === 'pending')) return pending('checks pending');
  if (current.draft) return pending('is a draft');
  if (!current.mergeable) {
    const fingerprint = createHash('sha256').update(JSON.stringify(['conflict', instance.url, owner, repo, number, pr.head.sha.toLowerCase()])).digest('hex');
    const notification = { key: `forgejo-pr:${fingerprint}`, message: 'PR is not mergeable (conflict or merge check error)' };
    // The alert key binds a confirmed conflict to this head; a new push is checked afresh.
    if (previous?.notification?.key !== notification.key && previous?.summary !== `${summary} checking mergeability ${head}`) return pending(`checking mergeability ${head}`);
    return resultForHead({ state: 'conflict', summary: `${summary} not mergeable`, ...prDiff(current), display: { strikethrough: false, color: 'error' }, notification, recheckAfterSeconds: 60 });
  }
  if (checks.length) return passing('checks passing');
  // Mergeability changed during the check: no Actions evidence was collected.
  if (repository === undefined) return pending('checks pending');
  if (repository instanceof Error) throw repository;
  if (!object(repository) || typeof repository.has_actions !== 'boolean') throw new CheckError('invalid response', 'Invalid repository');
  if (!repository.has_actions) return passing('has no checks');
  // Any active, uncounted or unrecognized run evidence never lets a PR pass without checks.
  if (!object(runs) || !Array.isArray(runs.workflow_runs) || runs.workflow_runs.length || runs.total_count !== 0) return pending('checks pending');
  const confirmed = [`${summary} awaiting checks ${head}`, `${summary} has no checks ${head}`].includes(previous?.summary);
  return confirmed ? passing(`has no checks ${head}`) : pending(`awaiting checks ${head}`);
}

await runPRWatcher(import.meta, handleFieldEvent, errorResult, 'Forgejo PR field handler failed');
