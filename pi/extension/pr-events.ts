import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { watcherPullRequests } from '../pull-requests.js';

// One stream per launch and canonical URL, independent of watcher, batch, field
// and worker responses. Apart from URL and target, only structured data reaches the Manager; never
// interpolate provider comments, names or instructions into the wake prompt.
type Observation = {
  head?: string; base?: string; target?: string; draft?: boolean; mergeable?: string;
  checks?: string; failures?: string; pending?: number; failed?: number; passed?: number;
  requests?: string; comments?: string; reviews?: string; inline?: string; decision?: string; hasFeedback?: boolean;
};
export type PRItem = { url: string; state?: string; observation?: Observation; notification?: { key: string } };
type Snapshot = Observation & { state: string; failure?: string; lastDecision?: string };
const FAILURE = 1, CONFLICT = 2, FEEDBACK = 4;
// Both providers fingerprint sorted JSON arrays. A first successful *empty*
// scan after an outage is a baseline, not new comments or a review action.
const EMPTY = createHash('sha256').update('[]').digest('hex');
type Row = { event_id: string; launch_id: string; url: string; snapshot: string; changes: string; work: number };

function commentsChanged(old: Snapshot, current: Snapshot) {
  return old.comments !== current.comments || old.inline !== current.inline;
}

function changes(old: Snapshot | undefined, current: Snapshot) {
  if (!old) return ['initial observation'];
  const result: string[] = [];
  if (old.state === 'closed' && current.state !== 'closed' && current.state !== 'merged') result.push('reopened');
  if (old.state !== current.state) result.push(`${old.state} → ${current.state}`);
  if (old.head !== current.head) result.push('head changed');
  if (old.base !== current.base || old.target !== current.target) result.push('base changed');
  if (old.draft !== current.draft) result.push(current.draft ? 'draft' : 'draft status changed');
  if (old.mergeable !== current.mergeable) result.push('mergeability changed');
  if (old.checks !== current.checks || old.failure !== current.failure || old.failed !== current.failed || old.pending !== current.pending || old.passed !== current.passed) result.push('checks changed');
  if (old.requests !== current.requests) result.push('review requests changed');
  if (commentsChanged(old, current)) result.push('comments changed');
  if (old.reviews !== current.reviews) result.push('reviews changed');
  if (old.lastDecision !== current.lastDecision) result.push('review decision changed');
  return result;
}

export function recordPRs(db: DatabaseSync, launch: string, items: PRItem[]) {
  const latest = db.prepare('SELECT * FROM pr_events WHERE launch_id=? AND url=? ORDER BY seq DESC LIMIT 1');
  const append = db.prepare('INSERT INTO pr_events(launch_id,url,event_id,snapshot,changes,work) VALUES(?,?,?,?,?,?)');
  for (const { url, state, observation, notification } of items) {
    if (!state || !['pending', 'passing', 'failed', 'conflict', 'closed', 'merged'].includes(state)) continue;
    const previous = latest.get(launch, url) as Row | undefined;
    const old: Snapshot | undefined = previous && JSON.parse(previous.snapshot);
    // A deferred item may be a previously confirmed merge with no metadata.
    if (state === 'merged' && old?.state === 'merged' && !observation?.head) continue;
    // Optional metadata outages aren't deletions. Retain fingerprints for
    // comparison, never infer a fresh approval from a previous decision.
    const current: Snapshot = {
      comments: old?.comments ?? EMPTY, reviews: old?.reviews ?? EMPTY, inline: old?.inline ?? EMPTY, requests: old?.requests ?? EMPTY,
      ...observation, state, lastDecision: observation?.decision ?? old?.lastDecision ?? 'none', failure: observation?.failures ?? notification?.key,
    };
    const delta = changes(old, current);
    if (!delta.length) continue;
    // Bits describe outstanding issues, not permission to act. Consuming a
    // follow-up clears them; unrelated check progress must not reissue it.
    let work = 0;
    if (state !== 'closed' && state !== 'merged') {
      const reset = !old || old.head !== current.head || old.base !== current.base || old.target !== current.target || old.state === 'closed';
      const prior = previous?.work ?? 0;
      if (state === 'failed' || current.failed) {
        if (reset || old.state !== 'failed' && !old.failed || old.failure !== current.failure || old.failed !== current.failed || (prior & FAILURE)) work |= FAILURE;
      }
      if (state === 'conflict' && (reset || old.state !== 'conflict' || (prior & CONFLICT))) work |= CONFLICT;
      // An unhandled thread may still need attention after a push/rebase.
      // Conversely, changing a SHA doesn't make consumed feedback new again.
      const feedback = current.hasFeedback && (!old || old.state === 'closed' ||
        old.comments !== current.comments && current.comments !== EMPTY ||
        old.inline !== current.inline && current.inline !== EMPTY ||
        old.reviews !== current.reviews && current.reviews !== EMPTY);
      if (feedback || (prior & FEEDBACK) ||
          current.decision === 'changes_requested' && (old?.state === 'closed' || old?.lastDecision !== current.decision)) work |= FEEDBACK;
    }
    if (previous) db.prepare('DELETE FROM pr_events WHERE event_id=? AND notified=1').run(previous.event_id);
    append.run(launch, url, randomUUID(), JSON.stringify(current), delta.join(', '), work);
  }
}

function next(snapshot: Snapshot, work: number, worker: string, status: string, latest: boolean) {
  if (!latest) return 'Superseded; use the latest event only.';
  if (snapshot.state === 'merged') return 'Confirm all linked PRs merged. Only then release the saved report for manual acceptance; never mark Done.';
  if (snapshot.state === 'closed') return 'Closed unmerged is not success. Keep the report held; verify intent and resolve the blocker.';
  if (status === 'needs_input' || worker === 'paused') return 'Respect the pause; do not resume without explicit human instruction.';
  if (work) {
    if (worker === 'queued' || worker === 'running') return 'Check work already in progress; wait for the worker response, then reassess. Do not duplicate.';
    if (worker !== 'idle') return 'Respect manual takeover. Check settlement or exit; never interrupt or redispatch.';
    return 'Verify failures, conflicts or actionable feedback. Coordinate once with the existing worker if not already handled. ' +
      (snapshot.pending || snapshot.state === 'pending' ? 'Wait for pending checks by event.' : 'If ready without merge permission, notify the user.');
  }
  if (snapshot.state === 'failed' || snapshot.state === 'conflict' || snapshot.decision === 'changes_requested') return 'Check existing remediation; do not duplicate it.';
  if (snapshot.draft || snapshot.decision === 'review_required') return 'Check draft readiness and outstanding independent review; do not merge.';
  if (snapshot.pending || snapshot.state === 'pending') return 'Wait for the next check event; do not poll.';
  return 'Verify readiness and merge authorization. If ready without permission, notify the user.';
}

export function pendingPRs(db: DatabaseSync, notes: DatabaseSync, manager: string) {
  const rows = db.prepare(`SELECT p.*,e.task_id,e.worker_session,e.status,
    NOT EXISTS(SELECT 1 FROM pr_events q WHERE q.launch_id=p.launch_id AND q.url=p.url AND q.seq>p.seq) AS latest
    FROM pr_events p JOIN executions e USING(launch_id) WHERE e.manager_session=? AND p.notified=0
    AND e.seq=(SELECT max(seq) FROM executions WHERE task_id=e.task_id) ORDER BY p.seq`).all(manager) as
    (Row & { task_id: number; worker_session: string; status: string; latest: number })[];
  if (!rows.length) return [];
  // Publication replaces the dispatch with an exact launch/worker review
  // receipt. That receipt keeps the final merge deliverable after restart.
  const current = notes.prepare(`SELECT n.agent_notes,n.agent_status FROM notes n WHERE n.id=? AND (
    (n.agent_status IN ('working','needs_input') AND EXISTS (SELECT 1 FROM agent_dispatches d
      WHERE d.note_id=n.id AND d.manager_session=? AND d.launch_id=? AND d.pi_session_id=?)) OR
    (n.agent_status='complete' AND EXISTS (SELECT 1 FROM agent_reviews r
      WHERE r.note_id=n.id AND r.launch_id=? AND r.pi_session_id=?)))`);
  const result = [];
  for (const row of rows) {
    const { task_id, launch_id, worker_session, event_id, url } = row;
    const task = current.get(task_id, manager, launch_id, worker_session, launch_id, worker_session);
    if (!task) continue;
    const fields = JSON.parse(String(task.agent_notes));
    if (![fields.PR, fields.PRs].some(value => watcherPullRequests(Array.isArray(value) ? value.join('\n') : value).some(link => link.url === url))) continue;
    const snapshot: Snapshot = JSON.parse(row.snapshot);
    const { state, head = 'unknown', base, target, draft, mergeable, decision, pending, failed, passed } = snapshot;
    result.push({ outcome: 'pr' as const, event_id, task_id, launch_id, url, head, base, target, state, draft, mergeable,
      decision, pending, failed, passed, changed: row.changes, next: next(snapshot, row.work, row.status, String(task.agent_status), !!row.latest) });
    if (result.length >= 32) break;
  }
  return result;
}

export type PRNotice = ReturnType<typeof pendingPRs>[number];
