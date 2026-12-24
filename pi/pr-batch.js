import { createHash } from 'node:crypto';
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
// Carry the retry cursor by URL in the interrupted or skipped item's error summary.
// Both watchers run in fresh processes and the result schema has no private fields.
const resumeSummary = 'PR check deferred by batch deadline; first on retry';
/** Shared bounded execution and alert identity for the two trusted PR watchers.
 * @returns {Promise<import('./field-events.ts').FieldResult>} */
export async function checkPRBatch(event, requests, check, errorResult) {
    const signal = AbortSignal.timeout(25_000);
    const items = new Array(requests.length);
    const resume = event.previousResult?.items?.find((item) => item.state === 'error' && item.summary === resumeSummary);
    const start = Math.max(0, requests.findIndex((request) => request.url === resume?.url));
    function unavailable(url) {
        const previous = event.previousResult?.items?.find((item) => item.url === url);
        // Retain failure identity through outages, never an actionable error.
        return { url, ...errorResult(), ...(previous?.notification ? { notification: previous.notification } : {}) };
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
            catch {
                items[index] = unavailable(request.url);
                // The first wave already had the full budget. Give later checks cut short
                // by the deadline priority in launch order, not abort callback order.
                if (signal.aborted && position >= workers) interrupted = Math.min(interrupted, position);
            }
        }
    }
    await Promise.all(Array.from({ length: workers }, worker));
    for (let i = next; i < requests.length; i++) {
        const index = (start + i) % requests.length;
        items[index] = unavailable(requests[index].url);
    }
    const retry = Math.min(interrupted, next);
    if (retry < requests.length) items[(start + retry) % requests.length].summary = resumeSummary;
    const result = { state: 'multiple', items };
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
