// Evidence for a suite that fails, hangs or runs slowly where it cannot be watched, as on CI.
import { writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

// With E2E_LOG_DIR set, Playwright logs every call there with its time, selector and outcome, one file per suite:
// the last lines show what a hung suite waited on, the times which waits were slow. Playwright reads these
// variables when it loads, so the suites import this module before it.
if (process.env.E2E_LOG_DIR) {
  process.env.DEBUG = 'pw:api'; // Replaces any filter: an inherited one could exclude the calls.
  // Arguments name the file but never a path.
  process.env.DEBUG_FILE = join(process.env.E2E_LOG_DIR, `${[basename(process.argv[1], '.mjs'), ...process.argv.slice(2)].join('').replace(/[^\w=-]/g, '_')}.api.log`);
}

// Saves what each window showed when the suite failed: a screenshot, the focused element and the visible text.
// A window that no longer answers is skipped after `ms` and nothing here throws, so the report neither holds up
// nor replaces the failure.
export async function saveFailure(app, root, ms = 5000) {
  const within = promise => { let timer; return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(reject, ms, new Error('no answer')); })]).finally(() => clearTimeout(timer)); };
  for (const [index, page] of (app?.windows() ?? []).entries()) {
    const name = join(root, `failure${index || ''}`);
    await page.screenshot({ path: `${name}.png`, timeout: ms }).catch(() => {});
    await within(page.evaluate(() => `Focused: ${document.activeElement?.outerHTML.slice(0, 300)}\n\n${document.body.innerText}`))
      .then(text => writeFile(`${name}.txt`, text)).catch(() => {});
  }
}
