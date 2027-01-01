import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
/** Fixed cause categories for failed checks: the only error detail that leaves a watcher. */
export const FAILURE_CAUSES = /** @type {const} */ (['timeout', 'authentication', 'rate limit', 'network', 'not found', 'server error', 'invalid response', 'configuration', 'other']);
export class CheckError extends Error {
    /** @param {typeof FAILURE_CAUSES[number]} category @param {string} message */
    constructor(category, message) {
        super(message);
        this.category = category;
    }
}
function failureCause(error) {
    if (error instanceof CheckError) return error.category;
    if (['AbortError', 'TimeoutError'].includes(error?.name)) return 'timeout';
    return error instanceof SyntaxError ? 'invalid response' : 'other';
}
/** Only report a complete pair from a single PR snapshot. */
export function prDiff({ additions, deletions }) {
    return Number.isSafeInteger(additions) && additions >= 0 && Number.isSafeInteger(deletions) && deletions >= 0
        ? { diff: { additions, deletions } } : {};
}
/** Managers get the whole observation; other results only name the commit they are about, its target branch and, once merged, how. */
export function headOnly({ observation, ...result }) {
    if (!observation?.head && !observation?.merge) return result;
    const { head, target, merge, pending, failed, passed } = observation;
    return { ...result, observation: { ...(head && { head }), ...(target && { target }), ...(merge && { merge, pending, failed, passed }) } };
}
/** Seconds between checks: the watcher's `interval` setting, kept within the scheduler's 10–86,400 range. */
export function recheckSeconds(event) {
    const interval = event?.params?.interval;
    return Number.isFinite(interval) ? Math.min(86_400, Math.max(10, Math.round(interval))) : 60;
}
/** Applies the configured interval to a single PR result that asks for another check; errors never retry sooner than their own delay. */
export function withInterval(event, result) {
    if (!result.recheckAfterSeconds) return result;
    const seconds = recheckSeconds(event);
    return { ...result, recheckAfterSeconds: result.state === 'error' ? Math.max(result.recheckAfterSeconds, seconds) : seconds };
}
// Watchers run in fresh processes. Keep the retry position in the batch summary,
// not the per-PR summaries used to confirm consecutive observations of a head.
const resumeSummary = (index) => `Batch deadline reached; next check starts with item ${index + 1}`;
/** Shared bounded execution and alert identity for the two trusted PR watchers.
 * @returns {Promise<import('./field-events.ts').FieldResult>} */
export async function checkPRBatch(event, requests, check, errorResult) {
    const signal = AbortSignal.timeout(25_000);
    const items = new Array(requests.length);
    const resume = event.previousResult?.items?.find((_, index) => event.previousResult.summary === resumeSummary(index));
    const start = Math.max(0, requests.findIndex((request) => request.url === resume?.url));
    function unavailable(url, deferred, cause) {
        const previous = event.previousResult?.items?.find((item) => item.url === url);
        // A merge is final. Large batches may never fit in one pass: a deadline
        // must not erase a confirmed merge for this exact URL. Closed can reopen.
        if (deferred && previous?.state === 'merged')
            return previous;
        // Don't present a stale state or make a retained failure notification actionable.
        return { url, ...errorResult(), cause,
            ...(deferred && previous?.summary ? { summary: previous.summary } : {}),
            ...(previous?.notification ? { notification: previous.notification } : {}) };
    }
    const workers = Math.min(4, requests.length);
    let next = 0, interrupted = requests.length;
    async function worker() {
        while (!signal.aborted && next < requests.length) {
            const position = next++;
            const index = (start + position) % requests.length;
            const request = requests[index];
            try {
                items[index] = { url: request.url, ...await check(request, signal) };
            }
            catch (error) {
                items[index] = unavailable(request.url, signal.aborted, failureCause(error));
                // The first wave already had the full budget. Give later checks cut short
                // by the deadline priority in launch order, not abort callback order.
                if (signal.aborted && position >= workers) interrupted = Math.min(interrupted, position);
            }
        }
    }
    await Promise.all(Array.from({ length: workers }, worker));
    for (let i = next; i < requests.length; i++) {
        const index = (start + i) % requests.length;
        items[index] = unavailable(requests[index].url, true, 'timeout');
    }
    const retry = Math.min(interrupted, next);
    const result = { state: 'multiple', items };
    if (retry < requests.length) result.summary = resumeSummary((start + retry) % requests.length);
    if (items.some((item) => !['merged', 'closed'].includes(item.state ?? '')))
        result.recheckAfterSeconds = recheckSeconds(event);
    const failures = items.filter((item) => ['failed', 'conflict'].includes(item.state ?? ''));
    const knownFailures = items.filter((item) => item.notification);
    if (knownFailures.length) {
        const fingerprint = createHash('sha256').update(JSON.stringify(knownFailures.map((item) => [item.url, item.notification.key]).sort((a, b) => a[0].localeCompare(b[0])))).digest('hex');
        result.notification = {
            key: `prs:${fingerprint}`,
            message: failures.length
                ? failures.map((item) => `PR #${item.url.split('/').at(-1)} ${item.url}: ${item.notification.message}`).join('\n').slice(0, 1000)
                : event.previousResult?.notification?.message ?? 'PR checks unavailable',
        };
    }
    return result;
}
/** Runs a PR watcher when its module is the command: one event on stdin, one result on stdout. Importing it runs nothing. */
export async function runPRWatcher(meta, handleFieldEvent, errorResult, failure) {
    // import.meta.main needs Node 22.18/24.2; Node runs the entry point from its real path.
    if (!(meta.main ?? (() => { try { return meta.filename === realpathSync(process.argv[1]); } catch { return false; } })())) return;
    let event;
    // Older schedulers reject unknown result properties, so causes are sent only on request.
    const write = (result) => process.stdout.write(`${JSON.stringify(result, (key, value) => key === 'cause' && event?.reportCause !== true ? undefined : value)}\n`);
    try {
        let input = '';
        // Decoded as one stream: a multibyte character can span two reads.
        process.stdin.setEncoding('utf8');
        for await (const chunk of process.stdin) {
            input += chunk;
            if (Buffer.byteLength(input) > 1024 * 1024) throw new Error('Input too large');
        }
        write(await handleFieldEvent(event = JSON.parse(input)));
    } catch (error) {
        process.stderr.write(`${failure}\n`);
        write(withInterval(event, { ...errorResult(), cause: failureCause(error) }));
    }
}
