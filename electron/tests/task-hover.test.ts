import { test } from 'node:test';
import assert from 'node:assert/strict';
import { taskHover } from '../src/task-hover.ts';

test('hovering over a task shows the list right under its title, or the whole text without one', () => {
  const details = '\n\nCause: one thread draws all four.\n\n- Kitchen: 6.3 s';
  assert.equal(taskHover('Preview a place faster\n- Draw scenes in parallel\n- Skip duplicate pictures' + details),
    'Preview a place faster\n- Draw scenes in parallel\n- Skip duplicate pictures');
  assert.equal(taskHover('Title\n\n1. First,\n   on two lines\n2. Second' + details), 'Title\n1. First,\n   on two lines\n2. Second');
  for (const text of ['Title', 'Title' + details, 'Title\n**Bold** start\n- Later list']) assert.equal(taskHover(text), text);
});
