// Starts the built app for a suite, with the two waits that every suite sits out again and again made shorter
// and `fill` made safe for the text editors.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import './diagnostics.mjs';
import { _electron } from 'playwright';
import { closeApp } from './close-app.mjs';

// Playwright looks for an element again after 20, 50, 100 and 100 ms, then only every 500 ms, unless the call may take
// less than 2.5 s in all: then every 100 ms. Waiting in such short calls, up to the same limit, ends sooner.
const STEP = 2400;
let patched = false;
function patchLocators(locator) {
  if (patched) return;
  patched = true;
  const prototype = Object.getPrototypeOf(locator), { waitFor, fill } = prototype;
  prototype.waitFor = async function (options = {}) {
    const deadline = performance.now() + (options.timeout ?? 30_000);
    for (;;) {
      const left = deadline - performance.now();
      // The last step reports the failure.
      if (left <= STEP) return waitFor.call(this, { ...options, timeout: Math.max(1, left) });
      try { return await waitFor.call(this, { ...options, timeout: STEP }); }
      catch (error) { if (error.name !== 'TimeoutError') throw error; }
    }
  };
  // `fill` selects the old text, then presses Delete or inserts the new text. CodeMirror puts its own selection back
  // 10 ms after the focus changed: in between, the old text would stay. A timer set after CodeMirror's fires after it.
  prototype.fill = async function (value, options = {}) {
    await this.evaluate(node => {
      if (!node.isContentEditable) return;
      node.focus();
      return new Promise(done => setTimeout(done, 10));
    }, undefined, { timeout: options.timeout });
    return fill.call(this, value, options);
  };
}

export async function launchApp({ args = ['--class=pinote-electron'], ...options }) {
  const app = await _electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: ['-r', resolve('tests/hold.cjs'), ...args, resolve('dist/main.cjs')], chromiumSandbox: true, timeout: 20000, ...options });
  try {
    await app.context().addInitScript(() => {
      const { setInterval, setTimeout, clearTimeout } = window, undo = new Map();
      // The list looks for changes made elsewhere once a second; most checks make such a change and wait for it.
      window.setInterval = (run, ms, ...rest) => setInterval(run, ms === 1000 ? 200 : ms, ...rest);
      // For `skipUndo`.
      window.setTimeout = (run, ms, ...rest) => {
        // Until then: on a busy machine, a suite could take longer than 5 s to get to Undo.
        const id = setTimeout((...values) => { undo.delete(id); run(...values); }, ms === 5000 ? 2 ** 31 - 1 : ms, ...rest);
        if (ms === 5000) undo.set(id, run);
        return id;
      };
      window.clearTimeout = id => { undo.delete(id); clearTimeout(id); };
      window.__skipUndo = () => { for (const [id, run] of undo) { window.clearTimeout(id); run(); } };
    });
    await app.evaluate(() => globalThis.__open());
    patchLocators((await app.firstWindow()).locator('body'));
  } catch (error) { await closeApp(app); throw error; }
  return app;
}

// Ends the 5 seconds for which a finished task keeps its row, with Undo, and a notice stays. Only this ends them.
export const skipUndo = page => page.evaluate(() => window.__skipUndo());
