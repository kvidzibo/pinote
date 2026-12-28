import { execFile } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { parse } from 'node:path';
import MarkdownIt, { type Token } from 'markdown-it';
import { PNG } from 'pngjs';
import { NoteError, validate_text } from './compat.ts';
import { parsePreview } from './preview-markdown.ts';
import { imageInfo, MAX_IMAGE_BYTES } from './images.ts';
import { cancellationSignal, checkCancelled, expandHome, findExecutable } from './runtime.ts';

export type Preview = { bytes: Uint8Array; alt: string; attach(text: string, hash: string): string };

function attach(text: string, hash: string, alt: string, marked = true): string {
  const markdown = new MarkdownIt();
  const src = `pinote:sha256-${hash}`;
  const { heading, body } = parsePreview(markdown, text);
  const sameImage = (token: Token) => token.type === 'image' && token.attrGet('src') === src;
  if (heading?.some(sameImage) || body.some(t => t.type === 'inline' && t.children?.some(sameImage))) {
    // A new literal reference would also enable the encoded image in Electron.
    // Don't rewrite the user's Markdown or store bytes pruning would discard.
    if (!text.includes(src)) throw new NoteError(`This image already has an encoded URL. Use the literal URL ${src} before attaching it.`);
    return text;
  }

  // The Markdown title distinguishes CLI previews from ordinary pasted or --image images.
  // Pi ignores just this suffix for Kitty launch matching, including any fence
  // we had to close to keep the preview visible.
  const append = (fence = '') => `${text}${fence ? '\n' + fence : ''}\n\n![${alt}](${src}${marked ? ` "pinote:preview${fence ? ':fence' : ''}"` : ''})`;
  const appended = append();
  const last = parsePreview(markdown, appended).body.at(-1);
  return validate_text(last?.type === 'fence' ? append(last.markup) : appended);
}

// Read a bounded snapshot before taking the display or database lock.
function readSource(path: string): Buffer {
  const fd = openSync(expandHome(path), constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > MAX_IMAGE_BYTES)
      throw new NoteError('Use a nonempty image file of at most 4 MiB.');
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const count = readSync(fd, data, offset, data.length - offset, null);
      if (!count) throw new NoteError('Image file changed while reading.');
      offset += count;
    }
    return data;
  } finally { closeSync(fd); }
}

async function decodePng(bytes: Buffer): Promise<void> {
  // pngjs's sync inflater can return uninitialized pixels for a missing IDAT.
  // Its streaming parser explicitly rejects a PNG without an image data stream.
  try {
    await new Promise<void>((resolve, reject) => {
      new PNG().on('error', reject).on('parsed', () => resolve()).parse(bytes);
    });
  } catch { throw new NoteError('Could not decode the PNG image.'); }
}

// Skip metadata segments first: an embedded thumbnail has its own end marker.
function jpegEnds(bytes: Buffer): boolean {
  for (let i = 2; i + 4 <= bytes.length && bytes[i] === 0xff;) {
    if (bytes[i + 1] === 0xff) { i++; continue; }
    if (bytes[i + 1] === 0xda) return bytes.includes(Buffer.from([0xff, 0xd9]), i);
    i += 2 + bytes.readUInt16BE(i + 2);
  }
  return false;
}

/** An ordinary image in any stored format, labelled by its file name. */
export async function readImage(path: string): Promise<Preview> {
  checkCancelled();
  const bytes = readSource(path), { mime } = imageInfo(bytes);
  // Only PNG has a decoder here; for the others, detect files cut short.
  if (mime === 'image/png') await decodePng(bytes);
  else if (mime === 'image/gif' ? bytes.at(-1) !== 0x3b
    : mime === 'image/jpeg' ? !jpegEnds(bytes)
    : bytes.readUInt32LE(4) + 8 > bytes.length) throw new NoteError('The image file is incomplete.');
  const alt = parse(path).name.replace(/[\[\]\\`<\p{C}\p{Zl}\p{Zp}]/gu, ' ').trim() || 'Image';
  return { bytes, alt, attach: (text, hash) => attach(text, hash, alt, false) };
}

export async function readPreview(path: string, alt = 'Preview'): Promise<Preview> {
  alt = alt.trim();
  if (!alt || /[\[\]\\\p{Cc}\p{Zl}\p{Zp}]/u.test(alt))
    throw new NoteError('Use a single-line preview label without brackets or backslashes.');
  let bytes = readSource(path);
  if (/\.svg$/i.test(path)) {
    // No file base URI for external resources. Bound the viewport, output and runtime.
    const renderer = findExecutable('rsvg-convert');
    if (!renderer) throw new NoteError('SVG previews require rsvg-convert on PATH. Alternatively, supply a PNG.');
    checkCancelled();
    const render = promisify(execFile)(renderer, ['--keep-aspect-ratio', '--width', '2048', '--height', '2048'],
      { encoding: 'buffer', maxBuffer: MAX_IMAGE_BYTES, timeout: 15000, killSignal: 'SIGKILL', signal: cancellationSignal });
    try {
      const [result] = await Promise.all([render, pipeline([bytes], render.child.stdin!)]);
      bytes = result.stdout;
    } catch {
      checkCancelled();
      throw new NoteError('Could not render SVG. Check rsvg-convert or supply a PNG up to 4 MiB.');
    }
  }
  if (imageInfo(bytes).mime !== 'image/png') throw new NoteError('Expected a PNG or a self-contained .svg preview.');
  await decodePng(bytes);
  return { bytes, alt, attach: (text, hash) => attach(text, hash, alt) };
}
