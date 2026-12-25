import { marked } from 'marked';

/** Use Pi's Markdown lexer so quotes of an image in code stay literal and titles work. */
export function taskImages(source: string) {
  const images: { start: number; end: number; hash: string }[] = [];
  if (!source.includes('pinote:sha256-')) return images;
  let offset = 0;
  for (const block of marked.lexer(source)) {
    // A code example (even inside a blockquote) can be identical to a later image.
    let from = source.indexOf(block.raw, offset);
    if (from < 0) continue;
    offset = from + block.raw.length;
    marked.walkTokens([block], token => {
      if (!['code', 'codespan', 'escape', 'image'].includes(token.type)) return;
      const start = source.indexOf(token.raw, from);
      if (start < 0 || start + token.raw.length > offset) return;
      from = start + token.raw.length;
      if (token.type !== 'image') return;
      const match = /^pinote:sha256-([0-9a-f]{64})$/.exec(token.href);
      if (match && source.includes(token.href)) images.push({ start, end: from, hash: match[1] });
    });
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
