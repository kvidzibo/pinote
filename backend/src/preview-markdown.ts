import type MarkdownIt from 'markdown-it';

// Electron treats a plain first line as a separate heading. The CLI must see
// the same inline images and code fences when it attaches a preview.
export function parsePreview(markdown: InstanceType<typeof MarkdownIt>, text: string, firstLineHeading = true) {
  const parsed = markdown.parse(text, {});
  const first = text.split('\n')[0] ?? '';
  if (firstLineHeading && parsed[0]?.type === 'paragraph_open' && !/^\s*(?:[#>*+-]|\d+[.)])\s/.test(first) && !/^\s*!\[/.test(first)) {
    const heading = markdown.parse(first, {}).find(t => t.type === 'inline')?.children ?? [];
    const split = text.indexOf('\n');
    return { heading, body: split < 0 ? [] : markdown.parse(text.slice(split + 1), {}) };
  }
  return { body: parsed };
}
