import { test } from 'node:test';
import assert from 'node:assert/strict';
import { taskHover } from '../src/task-hover.ts';

test('hovering over a task shows the list right under its title, or the whole text without one', () => {
  const details = '\n\nCause: one thread draws all four.\n\n- Kitchen: 6.3 s\n- Forest: 12.8 s';
  assert.equal(taskHover('Preview a place faster\n- Draw scenes in parallel\n- Skip duplicate pictures' + details),
    'Preview a place faster\n- Draw scenes in parallel\n- Skip duplicate pictures');
  assert.equal(taskHover('Title\n\n1. First,\n   on two lines\n2. Second\n## Details\nMore'), 'Title\n1. First,\n   on two lines\n2. Second');
  // Blank lines between items leave open where a short list ends: hide nothing.
  for (const text of ['Title', 'Title' + details, 'Title\n**Bold** start\n- Later\n- List', 'Title\n- One\n\n- Two' + details, 'Title\n* * *' + details])
    assert.equal(taskHover(text), text);
});
