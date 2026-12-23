import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { piPromptNames } from '../src/pi-prompts.ts';

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'pinote-prompts-'));
  const agent = join(home, 'agent');
  const restore = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  t.after(async () => {
    for (const [key, value] of Object.entries(restore)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
  });
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.HOME = process.env.USERPROFILE = home;
  async function file(name: string, contents = '') {
    const path = join(agent, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
  }
  return { home, agent, file };
}

test('personal prompts are safe direct Markdown filenames, even without valid settings', async t => {
  const { file } = await fixture(t);
  assert.deepEqual(await piPromptNames(), []);
  for (const name of ['review.md', 'check.v2.md', 'řeš.md', 'nested/more.md', 'dir.md/child.md', '.hidden.md', 'space here.md', 'other.MD', 'notes.txt', `${'a'.repeat(129)}.md`]) {
    await file(`prompts/${name}`, '---\nname: ignored\n---');
  }
  await file('settings.json', '{');
  assert.deepEqual(await piPromptNames(), ['check.v2', 'review', 'řeš']);
  await file('settings.json', JSON.stringify({ prompts: ['!review.md'], padding: 'x'.repeat(1024 * 1024) }));
  assert.deepEqual(await piPromptNames(), ['check.v2', 'review', 'řeš']);
});

test('user settings add absolute, relative and home paths without scanning packages, globs or projects', async t => {
  const { home, file } = await fixture(t);
  for (const path of ['prompts/base.md', '../AI/settings/pi/prompts/base.md', '../AI/settings/pi/prompts/extra.md',
    '../AI/settings/pi/prompts/nested/no.md', 'local/one.md', 'local/two.md', 'other/three.md', '../shared/four.md',
    'package/prompts/no.md', '.pi/prompts/no.md', 'glob/no.md']) await file(path);
  await file('settings.json', JSON.stringify({
    prompts: [null, 42, '', 'missing', join(home, 'AI/settings/pi/prompts'), 'local/one.md', './other', '~/shared', 'glob/*.md'],
    packages: ['./package'],
  }));
  assert.deepEqual(await piPromptNames(), ['base', 'extra', 'four', 'one', 'three']);
});

test('exclusions and exact overrides filter discovered files, not entire names', async t => {
  const { file } = await fixture(t);
  for (const path of ['prompts/skip.md', 'more/skip.md', 'more/tmp-a.md', 'more/tmp-b.md', 'more/tmp-c.md', 'prompts/private.md']) await file(path);
  await file('settings.json', JSON.stringify({ prompts: ['more', '!tmp-*.md', '+more/tmp-b.md', '+more/tmp-c.md', '-more/tmp-c.md', '!./prompts/private.md', '-prompts/skip.md'] }));
  assert.deepEqual(await piPromptNames(), ['skip', 'tmp-b']);
});

test('file symlinks work but broken links and linked subdirectories are ignored', async t => {
  const { agent, file } = await fixture(t);
  await file('other/source.md');
  await mkdir(join(agent, 'prompts'));
  await symlink('../missing', join(agent, 'prompts/broken.md'));
  await symlink('../other', join(agent, 'prompts/folder.md'), 'dir');
  await symlink('../other/source.md', join(agent, 'prompts/link.md'));
  assert.deepEqual(await piPromptNames(), ['link']);
});
