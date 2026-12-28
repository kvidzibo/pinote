import type { ExtensionContext, ToolExecutionStartEvent, ToolExecutionUpdateEvent, ToolExecutionEndEvent } from '@earendil-works/pi-coding-agent';
import type { WorkerUsage } from './worker-usage.ts';

type ToolEvent = ToolExecutionStartEvent | ToolExecutionUpdateEvent | ToolExecutionEndEvent;
type Price = Pick<WorkerUsage, 'cost' | 'partial'>;
const positiveInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

// Only live tool events establish membership in a launch. On same-process
// reload the binding hands this accumulator over, not the transcript. In
// particular, pi-review entries also include /review runs and checkpoints.
export class WorkerMetrics {
  private children = new Map<number, Price | undefined>();
  private missingRows = 0;
  private boundary?: string | null;
  private reviewCall?: string;
  private runs = 0;
  usage: WorkerUsage = { light: 0, standard: 0, cost: 0, partial: false, review: 'none', rounds: 0 };

  private update(change: Partial<WorkerUsage>) {
    if (Object.entries(change).every(([key, value]) => this.usage[key as keyof WorkerUsage] === value)) return false;
    this.usage = { ...this.usage, ...change };
    return true;
  }

  tool(event: ToolEvent, aborted: boolean) {
    if (event.toolName === 'pi_child' && event.type === 'tool_execution_end' && !event.isError) {
      // Pi Child 0.49 dropped tiers; count its children with the former Standard ones.
      const { taskId, tier = 'standard' }: { taskId?: unknown; tier?: unknown } = event.result?.details ?? {};
      if (!positiveInt(taskId) || (tier !== 'light' && tier !== 'standard') || this.children.has(taskId)) return false;
      this.children.set(taskId, undefined);
      this.missingRows++;
      const cost = this.children.size === 1 ? null : this.usage.cost;
      return this.update({ [tier]: this.usage[tier] + 1, cost, partial: true });
    }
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

  get waitingForCosts() { return this.boundary !== undefined && this.missingRows > 0; }

  collectCosts(manager: ExtensionContext['sessionManager'], settled: boolean) {
    if (!this.children.size || !settled && !this.waitingForCosts) return;
    const branch = manager.getBranch();
    if (settled) this.boundary = branch.at(-1)?.id ?? null;
    const anchor = this.boundary === null ? -1 : branch.findIndex(entry => entry.id === this.boundary);
    if (this.boundary !== null && anchor === -1) return; // No pickup on a different branch.
    // pi-child may append its snapshot after our settlement handler, but it
    // must be before the next turn. Do not account for any later private run.
    const next = branch.findIndex((entry, index) => index > anchor && entry.type === 'message');
    const seen = new Set<number>();
    for (let i = (next === -1 ? branch.length : next) - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry.type !== 'custom' || entry.customType !== 'pi-child-stats') continue;
      const tasks = (entry.data as { tasks?: unknown } | undefined)?.tasks;
      if (!Array.isArray(tasks)) continue;
      for (const row of tasks) {
        const id = row?.taskId;
        if (!this.children.has(id) || seen.has(id)) continue;
        seen.add(id);
        if (!this.children.get(id)) this.missingRows--;
        const cost = typeof row.cost === 'number' && Number.isFinite(row.cost) && row.cost >= 0 ? row.cost : null;
        this.children.set(id, { cost, partial: cost === null || row.partial === true });
      }
      if (seen.size === this.children.size) break;
    }
    let cost: number | null = null, partial = false;
    for (const price of this.children.values()) {
      partial ||= !price || price.partial;
      if (price?.cost == null) continue;
      const sum: number = (cost ?? 0) + price.cost;
      if (Number.isFinite(sum)) cost = sum;
      else partial = true;
    }
    this.update({ cost, partial });
  }
}
