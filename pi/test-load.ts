import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { crc32, deflateSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { ENTRY_TYPE, SCOPE } from './extension/session.ts';
import { createEventBus, ExtensionRunner } from '@earendil-works/pi-coding-agent';

const root = dirname(fileURLToPath(import.meta.url));
test('default package loads through Pi and two sessions share real local notes', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'pinote-http-load-'));
  const original = { ...process.env };
  const entries: any[] = [], otherEntries: any[] = [];
  const notices: string[] = [];
  const extensions: any[] = [];
  const buses = new Map<any, ReturnType<typeof createEventBus>>();
  Object.assign(process.env, {
    PINOTE_NOTE_COMMAND: resolve(root, '../backend/bin/note'), PI_CODING_AGENT_DIR: join(temp, 'agent'),
    XDG_DATA_HOME: join(temp, 'data'), XDG_STATE_HOME: join(temp, 'state') });
  mkdirSync(join(temp, 'agent'));
  const event = async (extension: any, name: string, ctx: any, data = {}) => {
    const results = [];
    for (const handler of extension.handlers.get(name) ?? []) results.push(await handler(data, ctx));
    return results;
  };
  let modelMessages: any[] = [], otherMessages: any[] = []; // What Pi would send to the model on the next run.
  const activeTools = new Map<any[], () => string[]>();
  const context = (branch: any[], id: string) => ({ cwd: temp, mode: 'rpc', hasUI: false, isIdle: () => true,
    sessionManager: { getSessionFile: () => join(temp, `${id}.jsonl`), getSessionId: () => id, getBranch: () => branch, buildSessionProjection: () => ({ messages: branch === entries ? modelMessages : otherMessages }) },
    ui: { notify: (message: string) => notices.push(message) } });
  const ctx = context(entries, randomUUID()), otherCtx = context(otherEntries, randomUUID());
  try {
    const task = JSON.parse(execFileSync(process.env.PINOTE_NOTE_COMMAND!, ['--no-notify', 'add', '--json', '--', 'Shared task'], { encoding: 'utf8' }));
    entries.push({ type: 'custom', customType: ENTRY_TYPE, data: { scope: SCOPE, contextId: 'accepted-selection', state: { selectedId: task.id } } });
    const piEntry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
    const { loadExtensions } = await import(pathToFileURL(join(dirname(piEntry), 'core/extensions/loader.js')).href);
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    assert.deepEqual(manifest.pi.extensions, ['./index.ts']);
    const load = async (branch: any[], shell = false) => {
      const bus = createEventBus();
      const loaded = await loadExtensions(manifest.pi.extensions.map((path: string) => join(root, path)), temp, bus);
      assert.deepEqual(loaded.errors, []);
      loaded.runtime.appendEntry = (customType: string, data: unknown) => branch.push({ type: 'custom', customType, data });
      let active = shell ? ['read', 'bash'] : ['read'];
      if (shell) loaded.runtime.getAllTools = () => [{ name: 'bash', sourceInfo: { source: 'builtin' } }];
      loaded.runtime.getActiveTools = () => [...active];
      loaded.runtime.setActiveTools = (names: string[]) => { active = [...names]; };
      // Pi appends an idle message at once.
      loaded.runtime.sendMessage = (message: any) => {
        branch.push({ type: 'custom_message', ...message });
        (branch === entries ? modelMessages : otherMessages).push({ role: 'custom', ...message });
      };
      activeTools.set(branch, () => active);
      const extension = loaded.extensions[0]; extensions.push(extension); buses.set(extension, bus);
      return { extension, setActive: loaded.runtime.setActiveTools, runner: new ExtensionRunner(loaded.extensions, loaded.runtime, temp, {} as any, {} as any) };
    };
    const { extension: first, runner } = await load(entries), { extension: other } = await load(otherEntries);
    const settingsPath = join(temp, 'agent', 'pi-note.json');
    const settings = { footer: { fields: [{ name: 'Next', enabled: true, instructions: 'Save the next step.' }] } };
    writeFileSync(settingsPath, JSON.stringify(settings));
    await event(first, 'session_start', ctx); await event(other, 'session_start', otherCtx);
    assert.deepEqual([...first.commands.keys()], ['pinote']);
    assert.deepEqual([...first.tools.keys()], ['pinote_create_follow_up', 'pinote_list_tags', 'pinote_get_image', 'pinote_set_next']);
    assert.deepEqual(activeTools.get(entries)!(), ['read', 'pinote_create_follow_up', 'pinote_list_tags', 'pinote_set_next'], 'A selected task offers linked follow-ups and field tools');
    assert.deepEqual(activeTools.get(otherEntries)!(), ['read', 'pinote_list_tags'], 'No direct proposal tool without Bash');
    const call = (extension: any, name: string, args: any, context: any) => extension.tools.get(`pinote_${name}`).definition.execute(name, args, undefined, undefined, context);
    const parsed = (result: any) => JSON.parse(result.content[0].text);
    // The selected task reached the model at session start; the unselected session got nothing.
    assert.equal(modelMessages.length, 1);
    assert.deepEqual(JSON.parse(modelMessages[0].content), { service: 'pinote', task: { id: task.id, text: task.text, tag: null, state: 'active', fields: {} } });
    assert.deepEqual(otherMessages, []);
    let queried: Promise<unknown> | undefined;
    buses.get(first)!.emit('pinote:query-current', { signal: new AbortController().signal, respond: (reply: any) => { queried = reply.result; } });
    assert.ok(queried, 'Sibling extensions can query the current task');
    assert.equal(parsed(await queried).id, task.id);
    assert.equal((await queried as any)._meta['pinote/database'], join(temp, 'data/pinote/notes.db'));
    // A task's pasted image reaches the model as an image block, read through the real CLI.
    // Its base64 exceeds 4 MiB and it is wider than Pi shows, so it must arrive whole and scaled down.
    const chunk = (type: string, body: Buffer) => { const data = Buffer.concat([Buffer.from(type), body]), out = Buffer.alloc(body.length + 12); out.writeUInt32BE(body.length); data.copy(out, 4); out.writeUInt32BE(crc32(data), body.length + 8); return out; };
    const png = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', Buffer.from([0, 0, 8, 152, 0, 0, 2, 8, 8, 2, 0, 0, 0])), chunk('IDAT', deflateSync(Buffer.alloc(520 * (1 + 2200 * 3)), { level: 0 })), chunk('IEND', Buffer.alloc(0))]);
    const hash = createHash('sha256').update(png).digest('hex'), db = new DatabaseSync(join(temp, 'data/pinote/notes.db'));
    db.exec('CREATE TABLE IF NOT EXISTS images (hash TEXT PRIMARY KEY NOT NULL, mime TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, bytes BLOB NOT NULL, created_at TEXT NOT NULL)');
    db.prepare('INSERT INTO images VALUES (?,?,?,?,?,?)').run(hash, 'image/png', 2200, 520, png, '2026-01-01T00:00:00+00:00'); db.close();
    const image = (await call(first, 'get_image', { hash }, ctx)).content;
    assert.ok(png.length * 4 / 3 > 4 * 1024 * 1024);
    assert.match(image[0].text, /original 2200x520, displayed at 2000x473/);
    assert.equal(image[1].type, 'image'); assert.ok(image[1].data.length > 0 && image[1].data.length < png.length);
    assert.match((await call(first, 'get_image', { hash: '0'.repeat(64) }, ctx)).content[0].text, /not found/);
    // Render Pi's actual rules, not just the tool registration. Policy and remotes can change between runs.
    const { buildSystemPrompt } = await import(pathToFileURL(join(dirname(piEntry), 'core/system-prompt.js')).href);
    const guidance = async (taskOfferPolicy?: string, overrides = {}) => {
      writeFileSync(settingsPath, JSON.stringify({ ...settings, taskOfferPolicy }));
      const systemPromptOptions = { cwd: temp, selectedTools: activeTools.get(otherEntries)!(), ...overrides };
      await event(other, 'before_agent_start', otherCtx, { systemPromptOptions });
      const prompt = buildSystemPrompt(systemPromptOptions);
      assert.doesNotMatch(prompt, /new multi-step work|Keep working meanwhile|private-token/);
      return prompt;
    };
    const offerRule = /While no Pinote task is selected/, explicitOnly = /Do not offer Pinote tasks.*explicitly/;
    assert.doesNotMatch(await guidance(), offerRule);
    assert.doesNotMatch(await guidance('always'), offerRule);
    assert.doesNotMatch(await guidance('always', { customPrompt: 'Custom.' }), offerRule);
    assert.doesNotMatch(await guidance('always', { forceSystemPrompt: 'Forced.' }), offerRule);
    assert.match(await guidance('never'), explicitOnly);
    assert.match(await guidance('github-remote'), explicitOnly, 'Outside Git');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: temp });
    git('init', '-q');
    assert.match(await guidance('github-remote'), explicitOnly, 'No remote');
    git('remote', 'add', 'origin', 'https://example.com/github.com/user/repo');
    git('remote', 'add', 'upstream', 'https://example.org/user/repo');
    for (const url of ['https://github.com.example.org/user/repo', '/tmp/github.com/user/repo', 'https://github.com@example.org/user/repo']) {
      git('remote', 'set-url', 'upstream', url);
      assert.match(await guidance('github-remote'), explicitOnly, url);
    }
    for (const url of ['https://private-token@github.com/user/repo', 'ssh://git@github.com:22/user/repo', 'git@github.com:user/repo']) {
      git('remote', 'set-url', 'upstream', url);
      assert.doesNotMatch(await guidance('github-remote'), offerRule, url);
    }
    assert.match(await guidance('never', { forceSystemPrompt: 'Forced.' }), explicitOnly);
    assert.match(await guidance('never', { customPrompt: 'Custom.' }), explicitOnly);
    assert.match(await guidance('never'), explicitOnly);
    // A later extension can freeze this prompt before the user deselects the task.
    const selected = { cwd: temp, selectedTools: activeTools.get(entries)!() };
    await event(first, 'before_agent_start', ctx, { systemPromptOptions: selected });
    assert.match(buildSystemPrompt(selected), /While no Pinote task is selected: Do not offer Pinote tasks/);
    assert.deepEqual(parsed(await call(other, 'list_tags', {}, otherCtx)), []);
    execFileSync(process.env.PINOTE_NOTE_COMMAND!, ['--no-notify', 'agent', 'create', '--text=Tagged task', '--tag=Later', '--pi-session-id=fixture']);
    assert.deepEqual(parsed(await call(other, 'list_tags', {}, otherCtx)), ['Later'], 'Tags added after session start are available immediately');
    assert.deepEqual(parsed(await call(first, 'list_tags', {}, ctx)), ['Later'], 'Selected sessions can discover follow-up tags');
    const followUp = { title: 'Check backups', description: 'Keep **Markdown**', tag: 'Later' };
    await assert.rejects(call(other, 'create_follow_up', followUp, otherCtx), /No Pinote task is selected/);
    await assert.rejects(call(first, 'create_follow_up', { title: 'No tag' }, ctx), /No task created.*Invalid/);
    await assert.rejects(call(first, 'create_follow_up', { ...followUp, tag: 'Unsaved' }, ctx), /No task created.*saved tag/);
    await assert.rejects(call(first, 'create_follow_up', { ...followUp, tag: '\u0000' }, ctx), /No task created.*Invalid/);
    const created = parsed(await call(first, 'create_follow_up', followUp, ctx));
    const child = JSON.parse(execFileSync(process.env.PINOTE_NOTE_COMMAND!, ['--no-notify', 'agent', 'get', String(created.id)], { encoding: 'utf8' }));
    assert.deepEqual(created, { id: child.id, related_task_id: task.id });
    assert.equal(child.related_task_id, task.id);
    assert.equal(child.creator_session, ctx.sessionManager.getSessionId());
    assert.equal(child.text, 'Check backups\n\nKeep **Markdown**');
    assert.deepEqual([child.tag, child.state, child.agent_origin, child.agent_status], ['Later', 'active', 'agent', null]);
    const selection = () => entries.filter(entry => entry.customType === ENTRY_TYPE).at(-1).data.state.selectedId;
    assert.equal(selection(), task.id, 'Creating a follow-up keeps the parent selected');
    // BOM is part of the tag name in Pinote even though JavaScript trim() would drop it.
    const exact = '\uFEFFWork';
    execFileSync(process.env.PINOTE_NOTE_COMMAND!, ['--no-notify', 'agent', 'create', '--text=Exact tag', '--tag=' + exact, '--pi-session-id=fixture']);
    const tagged = parsed(await call(first, 'create_follow_up', { ...followUp, tag: exact }, ctx));
    assert.equal(JSON.parse(execFileSync(process.env.PINOTE_NOTE_COMMAND!, ['--no-notify', 'agent', 'get', String(tagged.id)], { encoding: 'utf8' })).tag, exact);
    assert.deepEqual(parsed(await call(first, 'list_tags', {}, ctx)), ['Later', exact]);
    // The context a run start adds: sent like every other sync, so Pi stores it before the prompt.
    const turnContext = async () => {
      const prompt = { systemPromptOptions: { sections: {} as Record<string, string> } }, before = modelMessages.length;
      assert.deepEqual(await event(first, 'before_agent_start', ctx, prompt), [undefined], 'Sent, not returned');
      assert.deepEqual(prompt.systemPromptOptions.sections, {}, 'No system prompt section');
      const added = modelMessages.slice(before);
      assert.ok(added.length <= 1);
      return added[0];
    };
    assert.equal(await turnContext(), undefined, 'Unchanged task state already in the model context is not sent again');
    modelMessages = []; // Compaction summarized the snapshot.
    const restored = await turnContext();
    assert.equal(restored.customType, 'pinote-context');
    assert.equal(restored.display, false);
    assert.equal(JSON.parse(restored.content).task.id, task.id);
    assert.equal(JSON.parse(restored.content).task.text, undefined, 'Compaction does not replay the request');

    // The field tool writes without a revision; the change is stored once the run settles.
    assert.equal(parsed(await call(first, 'set_next', { value: 'Continue elsewhere' }, ctx)), 'Continue elsewhere');
    assert.equal(JSON.parse(execFileSync(process.env.PINOTE_NOTE_COMMAND!, ['--no-notify', 'agent', 'get', String(task.id)], { encoding: 'utf8' })).agent_notes.Next, 'Continue elsewhere');
    await event(first, 'agent_settled', ctx, { aborted: false });
    assert.equal(modelMessages.length, 2);
    assert.equal(JSON.parse(modelMessages[1].content).task.fields.Next, 'Continue elsewhere');
    assert.equal(JSON.parse(modelMessages[1].content).task.text, undefined);
    assert.deepEqual(await runner.emitContext(modelMessages), modelMessages, 'Pi keeps earlier snapshots by default');
    writeFileSync(settingsPath, JSON.stringify({ ...settings, taskContextUpdates: 'latest-only' }));
    assert.deepEqual(await runner.emitContext(modelMessages), modelMessages, 'The mode stays fixed within a run');
    assert.equal(await turnContext(), undefined);
    assert.deepEqual(await runner.emitContext(modelMessages), [modelMessages[1]], 'Pi sends only the newest snapshot in latest-only mode');
    assert.equal(modelMessages.length, 2, 'Both snapshots remain in session history');
    const internal = { footer: { fields: [{ ...settings.footer.fields[0], internal: true }] } };
    writeFileSync(settingsPath, JSON.stringify(internal));
    assert.doesNotMatch(JSON.stringify(await runner.emitContext(modelMessages)), /Continue elsewhere/, 'Latest-only hides the old value before a fresh snapshot');
    assert.deepEqual(JSON.parse((await turnContext()).content).task.fields, {});
    assert.deepEqual(activeTools.get(entries)!(), ['read', 'pinote_create_follow_up', 'pinote_list_tags']);
    const hidden = await runner.emitContext(modelMessages);
    assert.equal(hidden.length, modelMessages.length);
    assert.ok(hidden.every((message: any) => !message.content.includes('Continue elsewhere')));
    assert.equal(JSON.parse(modelMessages[1].content).task.fields.Next, 'Continue elsewhere');
    await assert.rejects(call(first, 'set_next', { value: 'Should not write' }, ctx));
    writeFileSync(settingsPath, JSON.stringify(settings));
    assert.equal(JSON.parse((await turnContext()).content).task.fields.Next, 'Continue elsewhere');
    writeFileSync(settingsPath, JSON.stringify({ footer: { fields: [{ ...settings.footer.fields[0], disabled: true }] } }));
    assert.deepEqual(JSON.parse((await turnContext()).content).task.fields, {});
    assert.deepEqual(activeTools.get(entries)!(), ['read', 'pinote_create_follow_up', 'pinote_list_tags'], 'A running Pi stops offering the disabled tool');
    const filtered = await runner.emitContext(modelMessages);
    assert.equal(filtered.length, modelMessages.length, 'Append-only still keeps the previous snapshots');
    assert.ok(filtered.every((message: any) => !message.content.includes('Continue elsewhere')));
    assert.equal(JSON.parse(modelMessages[1].content).task.fields.Next, 'Continue elsewhere', 'Redaction does not rewrite history');
    await assert.rejects(call(first, 'set_next', { value: 'Should not write' }, ctx));
    // Direct tools use the session's live saved tags and leave creation to the acceptance UI.
    writeFileSync(settingsPath, JSON.stringify({ ...settings, agentInterface: 'tools' }));
    const { extension: direct } = await load(otherEntries, true);
    await event(direct, 'session_start', otherCtx);
    assert.deepEqual(activeTools.get(otherEntries)!(), ['read', 'bash', 'pinote_propose', 'pinote_list_tags']);
    const propose = (args: unknown) => call(direct, 'propose', args, otherCtx);
    assert.deepEqual(parsed(await call(direct, 'list_tags', {}, otherCtx)), ['Later', exact]);
    const suggestion = { title: 'Review backups', description: 'Keep **Markdown**', tag: exact };
    assert.match(parsed(await propose(suggestion)).status, /No task is created or selected until accepted/);
    const pending = otherEntries.at(-1).data.state;
    assert.equal(pending.selectedId, null);
    assert.equal(pending.proposal.text, 'Review backups\n\nKeep **Markdown**');
    assert.equal(pending.proposal.tag, exact);
    assert.equal(pending.proposal.creatorSession, otherCtx.sessionManager.getSessionId());
    await assert.rejects(propose({ ...suggestion, title: 'Two\nlines' }), /title/);
    await assert.rejects(propose({ ...suggestion, description: 'x'.repeat(3997) }), /4000/);
    await assert.rejects(propose({ ...suggestion, tag: 'Unsaved' }), /saved tag/);
    assert.deepEqual(otherEntries.at(-1).data.state, pending);
    await event(direct, 'session_shutdown', otherCtx, { reason: 'quit' });
    extensions.pop();
    // Load a shell-enabled session against the same profile and a real CLI.
    if (process.platform !== 'win32') {
      const fields = [{ name: 'PRs', enabled: true }, { name: 'Worktrees', enabled: true }, ...settings.footer.fields];
      writeFileSync(settingsPath, JSON.stringify({ footer: { fields } }));
      const command = (cli: string, sessionId: string) => async (args: string[], session = sessionId) => {
        const { stdout } = await promisify(execFile)('bash', ['-c', cli + ' "$@"', '--', ...args], {
          cwd: temp, env: { ...process.env, PI_SESSION_ID: session }, timeout: 20_000,
        });
        return JSON.parse(stdout);
      };
      const { extension: unselected } = await load(otherEntries, true);
      const proposalCtx = { ...otherCtx, signal: new AbortController().signal };
      await event(unselected, 'session_start', proposalCtx);
      const proposalOptions = { cwd: temp, selectedTools: activeTools.get(otherEntries)!() };
      assert.deepEqual(proposalOptions.selectedTools, ['read', 'bash']);
      await event(unselected, 'before_agent_start', proposalCtx, { systemPromptOptions: proposalOptions });
      const proposalPrompt = buildSystemPrompt(proposalOptions);
      assert.match(proposalPrompt, /propose TITLE DESCRIPTION TAG.*saved tag required/);
      const sessionId = proposalCtx.sessionManager.getSessionId();
      const runUnselected = command(proposalPrompt.match(/Pinote: (node .*?) COMMAND/)![1], sessionId);
      await assert.rejects(runUnselected(['propose']), /Usage/);
      await assert.rejects(runUnselected(['propose', 'Task', '', 'Later', 'extra']), /Usage/);
      await assert.rejects(runUnselected(['propose', 'x'.repeat(61), '', 'Later']), /title/);
      await assert.rejects(runUnselected(['propose', 'Task', '', 'Fresh']), /saved tag/);
      execFileSync(process.env.PINOTE_NOTE_COMMAND!, ['--no-notify', 'agent', 'create', '--text=New tag', '--tag=Fresh', '--pi-session-id=fixture']);
      assert.match((await runUnselected(['propose', 'Task', '', exact])).status, /No task is created or selected until accepted/);
      assert.equal(otherEntries.at(-1).data.state.proposal.tag, exact);
      const description = 'Preserve the full description.\n\n- Keep **Markdown**';
      await runUnselected(['propose', 'Review task formatting', description, 'Fresh']);
      const pending = otherEntries.at(-1).data.state;
      assert.equal(pending.selectedId, null);
      assert.equal(pending.proposal.text, 'Review task formatting\n\n' + description);
      assert.equal(pending.proposal.tag, 'Fresh');
      assert.equal(pending.proposal.creatorSession, sessionId);
      await assert.rejects(runUnselected(['propose', 'Replacement']), /Usage: propose TITLE DESCRIPTION TAG/);
      await assert.rejects(runUnselected(['propose', 'Replacement', 'Details']), /Usage/);
      await assert.rejects(runUnselected(['propose', 'Replacement', '', '']), /saved tag/);
      await assert.rejects(runUnselected(['propose', 'Replacement', '', 'Unsaved']), /saved tag/);
      assert.deepEqual(otherEntries.at(-1).data.state, pending, 'Invalid tags cannot replace pending suggestions');
      await event(unselected, 'session_shutdown', proposalCtx, { reason: 'quit' });
      extensions.pop();

      const { extension: shell, setActive } = await load(entries, true);
      const shellCtx = { ...ctx, signal: new AbortController().signal };
      await event(shell, 'session_start', shellCtx);
      const options = { cwd: temp, selectedTools: activeTools.get(entries)!() };
      assert.deepEqual(options.selectedTools, ['read', 'bash', 'pinote_set_next']);
      await event(shell, 'before_agent_start', shellCtx, { systemPromptOptions: options });
      const prompt = buildSystemPrompt(options);
      assert.match(prompt, /follow-up ID TITLE DESCRIPTION TAG.*explicit user approval.*pr ID VALUE.*worktree ID VALUE/);
      assert.doesNotMatch(prompt, /pinote_(create_follow_up|list_tags|add_prs|add_worktrees)|While no Pinote task is selected/);
      const cli = prompt.match(/Pinote: (node .*?) COMMAND/)![1];
      setActive(['read', 'pinote_set_next']);
      await event(shell, 'before_agent_start', shellCtx, { systemPromptOptions: {} });
      assert.deepEqual(activeTools.get(entries)!(), ['read', 'pinote_set_next', 'pinote_create_follow_up', 'pinote_list_tags', 'pinote_add_prs', 'pinote_add_worktrees']);
      setActive([...activeTools.get(entries)!(), 'bash']);
      await event(shell, 'before_agent_start', shellCtx, { systemPromptOptions: {} });
      assert.deepEqual(activeTools.get(entries)!(), ['read', 'pinote_set_next', 'bash']);
      const run = command(cli, ctx.sessionManager.getSessionId());
      const id = String(task.id);
      assert.deepEqual(await run(['tags']), ['Fresh', 'Later', exact]);
      await assert.rejects(run(['propose', 'Wrong selection', '', 'Fresh']), /already selected/);
      await assert.rejects(run(['tags'], otherCtx.sessionManager.getSessionId()), /active bash/);
      await assert.rejects(run(['follow-up', '999', 'Wrong parent']), /active Pinote task changed/);
      await assert.rejects(run(['follow-up', id, 'Task']), /Usage: follow-up ID TITLE DESCRIPTION TAG/);
      await assert.rejects(run(['follow-up', id, 'Task', 'Details']), /Usage/);
      await assert.rejects(run(['follow-up', id, 'x'.repeat(61), '', 'Fresh']), /title must/);
      await assert.rejects(run(['follow-up', id, 'No such tag', '', 'Missing']), /saved tag/);
      const receipt = await run(['follow-up', id, 'Test shell', 'Line one\nLine two', exact]);
      assert.equal(receipt.related_task_id, task.id);
      const get = (id: number) => JSON.parse(execFileSync(process.env.PINOTE_NOTE_COMMAND!, ['agent', 'get', String(id)], { encoding: 'utf8' }));
      assert.equal(get(receipt.id).creator_session, ctx.sessionManager.getSessionId());
      assert.equal(get(receipt.id).tag, exact);
      assert.equal(get(receipt.id).text, 'Test shell\n\nLine one\nLine two');
      assert.equal(selection(), task.id);
      const url = 'https://example.org/pull/2';
      await assert.rejects(run(['pr', id, 'a\nb']), /single|one nonblank line/);
      await run(['pr', id, url]);
      await run(['pr', id, url]);
      await run(['worktree', id, '/tmp/path with spaces']);
      assert.deepEqual(get(task.id).agent_notes.PRs, [url]);
      assert.deepEqual(get(task.id).agent_notes.Worktrees, ['/tmp/path with spaces']);
      const shown = modelMessages;
      modelMessages = [];
      await assert.rejects(run(['pr', id, 'not shown']), /active Pinote task changed/);
      modelMessages = shown;
      writeFileSync(settingsPath, JSON.stringify({ footer: { fields: [{ ...fields[0], internal: true }, ...fields.slice(1)] } }));
      const hiddenOptions = { cwd: temp, selectedTools: activeTools.get(entries)!() };
      await event(shell, 'before_agent_start', shellCtx, { systemPromptOptions: hiddenOptions });
      assert.doesNotMatch(buildSystemPrompt(hiddenOptions), /pr ID VALUE/);
      await assert.rejects(run(['pr', id, 'hidden']));
      assert.deepEqual(get(task.id).agent_notes.PRs, [url]);
      await event(shell, 'session_shutdown', shellCtx, { reason: 'quit' });
      await assert.rejects(run(['tags']), /unavailable/);
      extensions.pop();
    }
    // Growing a field moves the cut point, but only a real edit (even beyond it) is a new request.
    writeFileSync(settingsPath, JSON.stringify(settings));
    const editLong = (suffix: string) => execFileSync(process.env.PINOTE_NOTE_COMMAND!,
      ['--no-notify', 'edit', String(task.id), '<'.repeat(12_000) + suffix]);
    editLong('A');
    const long = await turnContext();
    assert.ok(JSON.parse(long.content).task.textTruncated);
    assert.doesNotMatch(long.content, /requestHash/);
    await call(first, 'set_next', { value: 'Longer handoff to move the text cutoff' }, ctx);
    modelMessages = [];
    const metadata = JSON.parse((await turnContext()).content).task;
    assert.equal(metadata.text, undefined);
    assert.equal(metadata.fields.Next, 'Longer handoff to move the text cutoff');
    editLong('B');
    assert.ok(JSON.parse((await turnContext()).content).task.textTruncated);
    process.env.PINOTE_NOTE_COMMAND = join(temp, 'missing-note');
    const unavailable = await turnContext();
    assert.match(unavailable.content, /UNAVAILABLE/);
    assert.ok(!unavailable.content.includes(task.text));
    assert.deepEqual(await turnContext(), unavailable, 'Every failed read is reported');
  } finally {
    for (let i = 0; i < extensions.length; i++) await event(extensions[i], 'session_shutdown', i === 0 ? ctx : otherCtx);
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
    rmSync(temp, { recursive: true, force: true });
  }
});
