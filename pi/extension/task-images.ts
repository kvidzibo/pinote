import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table';
import { gfmTable } from 'micromark-extension-gfm-table';

// Like the desktop and CLI, parse tables (including their header references)
// and treat HTML examples as text, not raw HTML blocks.
const parse = (source: string) => fromMarkdown(source, {
  extensions: [gfmTable(), { disable: { null: ['htmlFlow', 'htmlText'] } }],
  mdastExtensions: [gfmTableFromMarkdown()],
});
type TaskImage = { start: number; end: number; hash: string };

/** Stored images the text shows, or with `link` the hashes it links. Use syntax positions, never a search for the image spelling: it can also appear in code or titles. */
export function taskImages(source: string, kind: 'image' | 'link' = 'image'): TaskImage[] {
  if (!source.includes('pinote:sha256-')) return [];
  const root = parse(source), split = source.indexOf('\n');
  // Match parsePreview in the CLI/desktop: a plain first line is a separate
  // Markdown document and cannot resolve references against the body.
  if (split >= 0 && root.children[0]?.type === 'paragraph') {
    const first = source.slice(0, split);
    if (!/^\s*(?:[#>*+-]|\d+[.)])\s/.test(first) && !/^\s*!\[/.test(first)) {
      return [...sectionImages(parse(first), source, 0, kind), ...sectionImages(parse(source.slice(split + 1)), source, split + 1, kind)];
    }
  }
  return sectionImages(root, source, 0, kind);
}

function sectionImages(root: ReturnType<typeof parse>, source: string, offset: number, kind: 'image' | 'link'): TaskImage[] {
  const definitions = new Map<string, string>();
  const nodes = [];
  const stack = [...root.children].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if ('children' in node) stack.push(...node.children.slice().reverse());
    if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    if ((node.type === 'image' || node.type === 'imageReference') && kind === 'image' || (node.type === 'link' || node.type === 'linkReference') && kind === 'link') nodes.push(node);
  }
  const images: TaskImage[] = [];
  for (const node of nodes) {
    const url = 'url' in node ? node.url : definitions.get(node.identifier);
    const start = node.position?.start.offset, end = node.position?.end.offset;
    if (url && start !== undefined && end !== undefined && /^pinote:sha256-[0-9a-f]{64}$/.test(url) && source.includes(url))
      images.push({ start: offset + start, end: offset + end, hash: url.slice(-64) });
  }
  return images;
}

/** Only ignore suffixes explicitly marked by the CLI. Ordinary images can follow non-final commands. */
export function launchDescription(text: string): string {
  if (!text.includes('"pinote:preview')) return text;
  let end = text.length;
  for (const image of taskImages(text).reverse()) {
    if (image.end !== end || image.start < 3 || text.slice(image.start - 2, image.start) !== '\n\n') break;
    const preview = /^!\[[^\[\]\\\n]+\]\(pinote:sha256-[0-9a-f]{64} "pinote:preview(:fence)?"\)$/.exec(text.slice(image.start, end));
    if (!preview) break;
    let before = image.start - 2;
    if (preview[1]) {
      const line = text.lastIndexOf('\n', before - 1);
      if (line < 0 || !/^(?:`{3,}|~{3,})$/.test(text.slice(line + 1, before))) break;
      before = line;
    }
    end = before;
  }
  return text.slice(0, end);
}
