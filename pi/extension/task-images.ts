import { fromMarkdown } from 'mdast-util-from-markdown';

/** Use syntax positions, never a search for the image spelling: it can also appear in code or titles. */
export function taskImages(source: string) {
  const images: { start: number; end: number; hash: string }[] = [];
  if (!source.includes('pinote:sha256-')) return images;
  // Like the desktop and CLI, treat HTML examples as text, not raw HTML blocks.
  const root = fromMarkdown(source, { extensions: [{ disable: { null: ['htmlFlow', 'htmlText'] } }] });
  const definitions = new Map<string, string>();
  const nodes = [];
  const stack = [...root.children].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if ('children' in node) stack.push(...node.children.slice().reverse());
    if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    if (node.type === 'image' || node.type === 'imageReference') nodes.push(node);
  }
  for (const node of nodes) {
    const url = node.type === 'image' ? node.url : definitions.get(node.identifier);
    const start = node.position?.start.offset, end = node.position?.end.offset;
    if (url && start !== undefined && end !== undefined && /^pinote:sha256-[0-9a-f]{64}$/.test(url) && source.includes(url))
      images.push({ start, end, hash: url.slice(-64) });
  }
  return images;
}

/** Only separate, trailing preview paragraphs are attachments, not command arguments. */
export function launchDescription(text: string): string {
  let end = text.length;
  for (const image of taskImages(text).reverse()) {
    if (image.end !== end || image.start < 3 || text.slice(image.start - 2, image.start) !== '\n\n') break;
    // Do not treat arbitrary reference-style links or multiline content as CLI previews.
    if (!/^!\[[^\[\]\\\n]+\]\(pinote:sha256-[0-9a-f]{64}\)$/.test(text.slice(image.start, end))) break;
    end = image.start - 2;
  }
  return text.slice(0, end);
}
