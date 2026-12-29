import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findFolded, folded, searchLines } from '../src/search-text.ts';

test('a search ignores case and dots, and finds its place in the unchanged text', () => {
  const found = (text: string, typed: string) => { const at = findFolded(text, folded(typed)); return at && text.slice(...at); };
  // A decomposed dotted I is two characters, and one letter of the search.
  for (const dotted of ['I\u0307', 'i\u0307', '\u0130', 'i']) {
    const text = `Gezi: ${dotted}stanbul, SAH${dotted}L yolu`;
    for (const typed of ['istanbul', 'I\u0307STANBUL', '\u0130stanbul']) assert.equal(found(text, typed), dotted + 'stanbul');
    assert.equal(found(text, 'gezi'), 'Gezi');
    assert.equal(found(text, 'sahil'), `SAH${dotted}L`);
    assert.equal(found(text, 'yolu'), 'yolu');
    assert.equal(found(text, 'i'), 'i', 'the first match, before any dotted I');
  }
  assert.equal(found('ΟΔΟΣ οδός', 'οδος'), 'ΟΔΟΣ');
  assert.equal(found('😀 HI\u0307 😀', '😀'), '😀');
  assert.equal(findFolded('Ankara', 'z'), undefined);
});

test('a long address shared by many lines is kept whole once, by a line that shows it', () => {
  const url = 'https://example.com/' + 'a'.repeat(400) + '/end', block = (text: string) => ({ text, heading: false });
  const lines = searchLines([block('\0' + '0\0'), block(' \n \0' + '1\0'), ...Array.from({ length: 50 }, (_, i) => block(`Log ${i}\0${i + 2}\0`))], Array(52).fill(url));
  assert.equal(lines.length, 50);
  assert.deepEqual([lines[0].text, lines[0].links], ['Log 0', url]);
  assert.deepEqual(lines.filter(line => line.search.includes('/end')).map(line => line.text), ['Log 0']);
  assert.ok(lines.slice(1).every(line => line.links === url.slice(0, 300)));
});
