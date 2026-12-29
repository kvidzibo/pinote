import type { ToolExecutionStartEvent, ToolExecutionUpdateEvent, ToolExecutionEndEvent } from '@earendil-works/pi-coding-agent';
import type { WorkerUsage } from './worker-usage.ts';

type ToolEvent = ToolExecutionStartEvent | ToolExecutionUpdateEvent | ToolExecutionEndEvent;
const positiveInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

// Only live tool events establish membership in a launch. On same-process
// reload the binding hands this accumulator over, not the transcript. In
// particular, pi-review entries also include /review runs and checkpoints.
export class WorkerMetrics {
  private reviewCall?: string;
  private runs = 0;
  // Older clients require the Pi Child values. LocalStore.recordChildren keeps the real ones.
  usage: WorkerUsage = { light: 0, standard: 0, cost: null, partial: true, review: 'none', rounds: 0 };

  private update(change: Partial<WorkerUsage>) {
    if (Object.entries(change).every(([key, value]) => this.usage[key as keyof WorkerUsage] === value)) return false;
    this.usage = { ...this.usage, ...change };
    return true;
  }

  tool(event: ToolEvent, aborted: boolean) {
    if (event.toolName !== 'review') return false;
    if (event.type === 'tool_execution_start') {
      // Setup (argument validation, git range, etc.) can fail before a
      // reviewer runs. Preserve the previous verdict until there is evidence.
      this.reviewCall = event.toolCallId;
      return false;
    }
    if (this.reviewCall !== event.toolCallId) return false;
    if (event.type === 'tool_execution_update') {
      const details = event.partialResult?.details;
      // TUI progress reports the worktree's attempt number, which can start
      // above one. Once done, show the number of runs in this launch instead.
      return details?.status === 'running' && positiveInt(details.round) && this.update({ review: 'running', rounds: details.round });
    }
    const { status, outcome } = event.result?.details ?? event.result?.structuredContent ?? {};
    const review = status === 'cancelled' ? 'cancelled' : status === 'completed' &&
      (outcome === 'clean' || outcome === 'changes_required' || outcome === 'incomplete' || outcome === 'failed')
      ? outcome : aborted && status !== 'failed' ? 'cancelled' : 'failed';
    return this.endReview(review, status === 'completed' || status === 'cancelled' || status === 'failed');
  }

  endReview(review: Exclude<WorkerUsage['review'], 'running' | 'none'>, hasResult = false) {
    this.reviewCall = undefined;
    if (!hasResult && this.usage.review !== 'running') return false;
    return this.update({ review, rounds: ++this.runs });
  }
}
