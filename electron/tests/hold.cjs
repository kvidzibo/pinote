// Loaded into the app's main process by `launchApp`. Holds the app back until `__open()` is called, after the page's
// initial script is added. On a busy machine the window could otherwise open, without it, before a test is connected.
const { app } = require('electron');
const ready = app.whenReady(), open = new Promise(resolve => { globalThis.__open = resolve; });
app.whenReady = () => open.then(() => ready);
// Alerts are routed every second instead of every 5 seconds: the checks that nothing is sent wait for that.
const { setInterval } = globalThis;
globalThis.setInterval = (run, ms, ...rest) => setInterval(run, ms === 5000 ? 1000 : ms, ...rest);
