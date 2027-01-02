import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { createEventBus, initTheme, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { getKeybindings } from '@earendil-works/pi-tui';
import pinote from '../index.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export function kittySession(t: TestContext) {
  initTheme('dark', false);
  const temp = mkdtempSync(join(tmpdir(), 'pinote-kitty-'));
  const original = { ...process.env };
  delete process.env.KITTY_LISTEN_ON; // No live terminal controls in the mocked UI test.
  let exec: (command: string, args: string[]) => Promise<unknown> = async () => assert.fail('completion must not run Git, even with an unavailable upstream');
  const clients: { handlers: Map<string, Function>; ctx: any; entries: any[]; notices: string[] }[] = [];
  Object.assign(process.env, {
    PINOTE_NOTE_COMMAND: join(root, 'backend/bin/note'), PI_CODING_AGENT_DIR: join(temp, 'agent'),
    XDG_DATA_HOME: join(temp, 'data'), XDG_STATE_HOME: join(temp, 'state'), TMPDIR: temp,
  });
  mkdirSync(join(temp, 'agent'));
  execFileSync('git', ['init', '--quiet', '--initial-branch=completion-test', temp]);
  execFileSync('git', ['-C', temp, 'remote', 'add', 'origin', join(temp, 'upstream')]);
  execFileSync('git', ['-C', temp, 'config', 'branch.completion-test.remote', 'origin']);
  execFileSync('git', ['-C', temp, 'config', 'branch.completion-test.merge', 'refs/heads/main']);
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.env.PINOTE_NOTE_COMMAND!, ['--no-notify', ...args],
    { encoding: 'utf8',
      // Only the user can start tasks, outside the agent shell.
      env: args[0] === 'add' || ['start', 'create'].includes(args[1]) ? { ...process.env, PI_SESSION_ID: undefined } : process.env }));
  const open = async (request: unknown, entries: any[] = [], reason = 'startup', draft = '', mode = 'tui', sessionId = randomUUID(), startupTurn?: 'busy' | 'finished') => {
    const previous = clients.at(-1);
    if (previous) await previous.handlers.get('session_shutdown')!({ reason: reason === 'reload' || reason === 'new' ? reason : 'quit' }, previous.ctx);
    if (request === undefined) delete process.env.PINOTE_LAUNCH_TASK;
    else process.env.PINOTE_LAUNCH_TASK = typeof request === 'string' ? request : JSON.stringify(request);
    const handlers = new Map<string, Function>(), commands = new Map<string, any>(), notices: string[] = [];
    const choices: unknown[] = [], sent: string[] = [];
    const userMessages: Parameters<ExtensionAPI['sendUserMessage']>[] = [];
    const getCommands: ExtensionAPI['getCommands'] = () => ['shadowed', 'audit', 'review', 'shadowed', 'project-only'].map((name, index) => ({
      name, source: index === 0 ? 'extension' : 'prompt',
      sourceInfo: { path: join(temp, `${name}.md`), source: 'local', scope: name === 'project-only' ? 'project' : 'user', origin: 'top-level' },
    }));
    let shutdowns = 0, idle = true, createEditor: any;
    let activeTools: string[] = [];
    const pi: any = {
      exec: (command: string, args: string[]) => exec(command, args),
      on: (name: string, handler: Function) => {
        const previous = handlers.get(name);
        handlers.set(name, async (...args: any[]) => { await previous?.(...args); return handler(...args); });
      },
      events: createEventBus(), registerTool() {}, registerCommand: (name: string, command: any) => commands.set(name, command), registerShortcut() {}, registerEntryRenderer() {},
      appendEntry: (customType: string, data: unknown) => entries.push({ type: 'custom', customType, data }),
      sendMessage: (message: any, options: any) => entries.push({ type: 'custom_message', ...message, options }),
      sendUserMessage: (...args: Parameters<ExtensionAPI['sendUserMessage']>) => {
        userMessages.push(args);
        sent.push(`${args[0]} after ${entries.at(-1)?.customType}`);
      },
      getCommands, getActiveTools: () => activeTools, setActiveTools: (names: string[]) => { activeTools = names; },
    };
    pinote(pi);
    assert.equal(process.env.PINOTE_LAUNCH_TASK, undefined);
    const editor = { text: draft, writes: [] as string[] };
    /** Compactions this session was asked for. It stays busy until the test ends one. */
    const compactions: { onComplete(result?: unknown): void; onError(error: Error): void }[] = [];
    const ctx: any = { cwd: temp, mode, hasUI: mode === 'tui', isIdle: () => idle, compact: (options: any) => { compactions.push(options); idle = false; }, shutdown: () => { shutdowns++; },
      sessionManager: { getBranch: () => entries, getEntries: () => entries, getSessionId: () => sessionId, getLeafId: () => 'leaf', getSessionFile: () => join(temp, `${sessionId}.jsonl`),
        buildSessionProjection: () => ({ messages: entries.filter(entry => entry.type === 'custom_message').map(entry => ({ ...entry, role: 'custom' })) }) },
      ui: { theme: { fg: (_color: string, text: string) => text }, setWidget() {}, setStatus() {}, getEditorComponent() {}, setEditorComponent: (component: any) => { createEditor = component; },
        notify: (message: string) => notices.push(message),
        custom: async (factory: any) => {
          let component: any;
          try { return await new Promise((resolve) => {
            component = factory({ terminal: { rows: 40, columns: 120 }, requestRender() {} },
              { fg: (_color: string, text: string) => text }, getKeybindings(), resolve);
            component.render(120);
            if (!component.handleInput) return; // Loader resolves only after real task work.
            const choice = choices.shift() as string | undefined;
            if (choice === undefined) { component.handleInput('\x1b'); return; }
            for (let i = 0; i < 80; i++) {
              if (component.render(120).some((row: string) => row.includes('→') && row.includes(choice))) {
                component.handleInput('\r'); return;
              }
              component.handleInput('\x1b[B');
            }
            assert.fail(`Menu choice not found: ${choice}`);
          }); } finally { component?.dispose(); }
        },
        select: async (_title: string, values: string[]) => {
          assert.equal(values[0], 'Cancel');
          assert.match(values[1], /^Complete task/);
          return values[1];
        },
        getEditorText: () => editor.text,
        setEditorText: (text: string) => { editor.text = text; editor.writes.push(text); } } };
    const cards = () => entries.filter((entry) => entry.customType === 'pinote-startup-task').map((entry) => entry.data);
    const waits: number[] = [];
    const discover = async (reason: 'startup' | 'reload') => {
      const before = cards().length, sentBefore = sent.length;
      // Hold only the startup timer. A mocked session timer would outlive the mock, and clearing it later breaks a test's own mock clock.
      const startup: (() => void)[] = [], schedule = globalThis.setTimeout;
      const held = t.mock.method(globalThis, 'setTimeout', ((run: () => void, ms?: number, ...args: []) => {
        if (ms !== 250 && ms !== 1000) return schedule(run, ms, ...args);
        startup.push(run); waits.push(ms);
        return { unref() { return this; } };
      }) as typeof setTimeout);
      try {
        await handlers.get('resources_discover')!({ reason }, ctx);
        assert.equal(cards().length, before, 'The task waits for late startup output');
        assert.equal(sent.length, sentBefore, 'Launch messages wait for the card');
        entries.push({ type: 'custom', customType: 'other-startup' });
        if (startupTurn && reason === 'startup') {
          await handlers.get('agent_start')!({}, ctx);
          idle = startupTurn === 'finished';
        }
        for (const run of startup) run();
      } finally { held.mock.restore(); }
    };
    /** Types into Pi's editor. */
    const type = (text: string) => {
      const input = createEditor({ terminal: { rows: 40, columns: 120 }, requestRender() {} }, { borderColor: (text: string) => text, selectList: {} }, getKeybindings());
      for (const key of text) input.handleInput(key);
    };
    const client = { type, compactions, handlers, events: pi.events, ctx, entries, notices, editor, sent, userMessages, cards, discover, waits,
      selection: () => entries.filter((entry) => entry.customType === 'pinote-remote-v1').at(-1).data.state,
      get shutdowns() { return shutdowns; }, setIdle: (value: boolean) => { idle = value; },
      choose: async (...values: unknown[]) => { choices.push(...values); await commands.get('pinote').handler('', ctx); } };
    clients.push(client);
    await handlers.get('session_start')!({ reason, previousSessionFile: previous?.ctx.sessionManager.getSessionFile() }, ctx);
    await discover('startup');
    return client;
  };
  t.after(async () => {
    try {
      for (const client of clients) await client.handlers.get('session_shutdown')!({}, client.ctx);
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
      Object.assign(process.env, original);
      rmSync(temp, { recursive: true, force: true });
    }
  });
  return { cli, open, temp, clients, setExec: (run: typeof exec) => { exec = run; } };
}

export function launchFixture(t: TestContext) {
  const session = kittySession(t);
  const { cli, temp } = session;
  const request = (text: string, startCommand?: string | { prompt: string }) => {
    const task = cli('add', '--json', '--', text);
    const started = cli('agent', 'start', String(task.id), '--expected-updated-at', task.updated_at);
    return { task_id: task.id, updated_at: started.updated_at, ...(startCommand ? { startCommand } : { prompt: 'is task clear?' }) };
  };
  const configure = (value: object) => writeFileSync(join(temp, 'agent', 'pi-note.json'), JSON.stringify(value));
  return { ...session, request, configure };
}

export function contextTexts(client: { entries: { customType: string; content: string }[] }): string[] {
  return client.entries.filter(entry => entry.customType === 'pinote-context').map(entry => JSON.parse(entry.content).task.text);
}
