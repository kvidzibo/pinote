// Loaded into the app's main process by `launchApp`: holds the app back until `__open()` is called, after the page's
// initial script is added. On a busy machine the window could otherwise open, without it, before a test is connected.
const { app } = require('electron');
const ready = app.whenReady(), open = new Promise(resolve => { globalThis.__open = resolve; });
app.whenReady = () => open.then(() => ready);
