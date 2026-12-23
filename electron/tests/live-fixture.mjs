// Optional part of android-e2e: real Kitty, real Pi TUI and the worktree extension.
// Only the model is simulated. No user's credentials, settings or provider calls.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';

export async function liveFixture(root, env, bridge) {
  const project = join(root, 'project'), bin = join(root, 'bin');
  await mkdir(project); await mkdir(bin);
  assert.equal(bridge('create_tag', { name:'pinote', folder:project }).tag, 'pinote');
  const prompts = [];
  let photoPrompt;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const last = JSON.parse(body).messages.at(-1);
    const text = typeof last.content === 'string' ? last.content : last.content[0].text;
    if (prompts.length === 1) {
      const url = last.content.find(part => part.type === 'image_url')?.image_url.url;
      assert.match(url, /^data:image\/webp;base64,/);
      const hash = createHash('sha256').update(Buffer.from(url.split(',')[1], 'base64')).digest('hex');
      photoPrompt = 'Check again\n![image](pinote:sha256-' + hash + ')';
    }
    prompts.push(text);
    if (prompts.at(-1) === 'Finish on the PC') {
      const task = bridge('snapshot', { view:'active' }).notes.find(t => t.text === '# Fix reminder delays');
      assert.ok(bridge('transition', { id:task.id, state:task.state, revision:task.updated_at, action:'done' }).changed);
    }
    const event = (delta, finish_reason = null) => 'data: ' + JSON.stringify({
      id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1000, model: 'demo',
      choices: [{index:0, delta, finish_reason}],
    }) + '\n\n';
    res.writeHead(200, { 'Content-Type':'text/event-stream' });
    res.write(event({ role:'assistant', content:'Pinote ' }));
    if (prompts.length === 2) {
      // Keep streaming until the phone interrupts this turn. The queued reply must still run.
      res.write(event({ content:'is checking **reminders**…' }));
      return;
    }
    const content = prompts.length === 1 ? 'checked **reminders** in `Reminder.kt`. Should I change anything?' : 'received the follow-up.';
    res.end(event({ content }) + event({}, 'stop') + 'data: [DONE]\n\n');
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  server.unref();
  await writeFile(join(env.PI_CODING_AGENT_DIR, 'models.json'), JSON.stringify({ providers: {
    livefixture: { api:'openai-completions', apiKey:'mock', baseUrl:'http://127.0.0.1:' + server.address().port + '/v1',
      models:[{ id:'demo', name:'demo', input:['text','image'], contextWindow:128000, maxTokens:2048 }] },
  } }));
  await writeFile(join(env.PI_CODING_AGENT_DIR, 'settings.json'), JSON.stringify({ quietStartup:true }));
  env.PATH = bin + ':' + env.PATH;
  env.LIBGL_ALWAYS_SOFTWARE = '1';
  env.TEST_PI = resolve('../pi/node_modules/.bin/pi');
  env.TEST_EXTENSION = resolve('../pi/index.ts');
  await writeFile(join(bin, 'pi'), `#!/bin/sh
exec env -i PATH="$PATH" HOME="$HOME" TERM="$TERM" LANG=C.UTF-8 PI_OFFLINE=1 \\
  XDG_DATA_HOME="$XDG_DATA_HOME" XDG_STATE_HOME="$XDG_STATE_HOME" PI_CODING_AGENT_DIR="$PI_CODING_AGENT_DIR" \\
  PINOTE_LAUNCH_TASK="$PINOTE_LAUNCH_TASK" PINOTE_NOTE_COMMAND="$PINOTE_NOTE_COMMAND" \\
  "$TEST_PI" --no-approve --no-tools --no-extensions -e "$TEST_EXTENSION" --model livefixture/demo
`, { mode:0o700 });
  // Exercise tab reuse. Own the test Kitty separately so it cannot hold Playwright's pipes open.
  const address = 'unix:' + join(root, 'kitty.sock');
  const kitty = spawn('kitty', ['--session=none', '--listen-on=' + address, '--override=allow_remote_control=socket-only',
    '/bin/sleep', '120'], { env, stdio:'ignore' });
  kitty.unref();
  process.once('exit', () => kitty.kill());
  for (let i = 0; ; i++) {
    try { await promisify(execFile)('kitty', ['@','--to',address,'ls'], {env}); break; }
    catch (error) { if (i >= 30) throw error; await delay(200); }
  }
  env.KITTY_LISTEN_ON = address;
  return async (page, dataDir, destination) => {
    const toggle = page.getByRole('checkbox', { name:'Allow live tasks' });
    await toggle.click(); await toggle.and(page.locator(':enabled:checked')).waitFor();
    const { port, key } = JSON.parse(await readFile(join(dataDir, 'phone.json'), 'utf8'));
    const uri = 'pinote://pair?' + new URLSearchParams({v:'2', h:'10.0.2.2', p:String(port), k:key, n:'Desktop'});
    // Keep the event loop free for the local provider.
    const { stdout } = await promisify(execFile)('adb', ['shell','am','instrument','-w','-e','class',
      'io.github.kvidzibo.pinote.LiveEndToEndTest','-e','additionalTestOutputDir',destination,'-e','livePairing',
      "'" + uri + "'",'io.github.kvidzibo.pinote.test/androidx.test.runner.AndroidJUnitRunner'], { timeout:90000 });
    server.close();
    kitty.kill();
    assert.match(stdout, /^OK \(1 test\)$/m, stdout);
    assert.deepEqual(prompts, ['# Fix reminder delays', photoPrompt, 'Keep the fallback', 'Finish on the PC']);
    for (const name of ['start', 'list', 'output', 'photo', 'working', 'reply']) {
      await promisify(execFile)('adb', ['pull', destination + '/live-' + name + '.png', join(root, 'live-' + name + '.png')]);
    }
    await toggle.click(); await toggle.and(page.locator(':enabled:not(:checked)')).waitFor();
  };
}
