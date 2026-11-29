import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exportFileName, exportImageName, exportMarkdown, linkExportedImages, validExportNote } from '../src/export.ts';

const note = { id: 671, text: '# Export: each note → md file\n- draft', tag: 'pinote', state: 'in_progress', created_at: '2026-11-29T09:14:02Z', updated_at: '2026-11-29T10:41:37.123+00:00' };

test('a note exports as front matter and its text, under a name from its id and first line', () => {
  assert.equal(exportFileName(note), '671-export-each-note-md-file.md');
  assert.equal(exportFileName({ id: 5, text: '\n  Žalia ŽOLĖ / 2.0  \nrest' }), '5-žalia-žolė-2-0.md');
  assert.equal(exportFileName({ id: 6, text: `![image](pinote:sha256-${'a'.repeat(64)})` }), '6-image.md');
  assert.equal(exportFileName({ id: 7, text: '—' }), '7.md');
  assert.equal(exportFileName({ id: 8, text: 'word '.repeat(20) }), '8-word-word-word-word-word-word-word-word.md');
  assert.equal(exportMarkdown(note), '---\nid: 671\ntag: pinote\nstate: in_progress\ncreated: 2026-11-29T09:14:02Z\nupdated: 2026-11-29T10:41:37.123+00:00\n---\n\n# Export: each note → md file\n- draft');
  // The text is written as it is, trailing newlines included.
  assert.ok(exportMarkdown({ ...note, text: 'edited\n\n\n' }).endsWith('---\n\nedited\n\n\n'));
  // Values YAML would read as something else are quoted; an untagged note has no tag line.
  assert.equal(exportMarkdown({ ...note, tag: 'true', text: 'x\n\n' }).split('\n')[2], 'tag: "true"');
  assert.equal(exportMarkdown({ ...note, tag: 'a: "b" #c' }).split('\n')[2], 'tag: "a: \\"b\\" #c"');
  assert.equal(exportMarkdown({ ...note, tag: '2026' }).split('\n')[2], 'tag: "2026"');
  assert.equal(exportMarkdown({ ...note, tag: note.created_at }).split('\n')[2], `tag: "${note.created_at}"`);
  assert.equal(exportMarkdown({ ...note, tag: null }).split('\n')[2], 'state: in_progress');
});

test('exported images are linked by relative path and missing ones keep their reference', () => {
  const kept = 'a'.repeat(64), missing = 'b'.repeat(64);
  assert.equal(exportImageName(kept, 'image/jpeg'), `${'a'.repeat(16)}.jpg`);
  assert.equal(linkExportedImages(`![one](pinote:sha256-${kept}) ![two](pinote:sha256-${missing}) ![again](pinote:sha256-${kept})`, 'my note (1).assets', new Map([[kept, 'a.png']])),
    `![one](my%20note%20%281%29.assets/a.png) ![two](pinote:sha256-${missing}) ![again](my%20note%20%281%29.assets/a.png)`);
});

test('only a complete, bounded note is exported', () => {
  assert.ok(validExportNote(note) && validExportNote({ ...note, tag: null }));
  for (const value of [null, [], {}, { ...note, id: 0 }, { ...note, id: '1' }, { ...note, text: 1 }, { ...note, text: 'x'.repeat(65537) }, { ...note, tag: undefined },
    { ...note, state: null }, { ...note, path: '/tmp/x.md' }, (({ updated_at, ...rest }) => rest)(note)]) assert.ok(!validExportNote(value), JSON.stringify(value));
});
