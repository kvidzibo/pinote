import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { NoteError } from './compat.ts';
import { imageInfo, MAX_IMAGE_BYTES } from './images.ts';
import { expandHome } from './runtime.ts';

export type Preview = { bytes: Uint8Array; alt: string };
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex'); // Empty IEND chunk and its CRC.

// Read a bounded snapshot before taking the display or database lock.
function readSource(path: string): Buffer {
  const fd = openSync(expandHome(path), constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > MAX_IMAGE_BYTES)
      throw new NoteError('Use a nonempty preview file of at most 4 MiB.');
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const count = readSync(fd, data, offset, data.length - offset, null);
      if (!count) throw new NoteError('Preview file changed while reading.');
      offset += count;
    }
    return data;
  } finally { closeSync(fd); }
}

export function readPreview(path: string, alt = 'Preview'): Preview {
  alt = alt.trim();
  if (!alt || /[\[\]\\\p{Cc}\p{Zl}\p{Zp}]/u.test(alt))
    throw new NoteError('Use a single-line preview label without brackets or backslashes.');
  let bytes = readSource(path);
  if (/\.svg$/i.test(path)) {
    // No file base URI for external resources. Bound the viewport, output and runtime.
    const result = spawnSync('rsvg-convert', ['--keep-aspect-ratio', '--width', '2048', '--height', '2048'],
      { input: bytes, maxBuffer: MAX_IMAGE_BYTES, timeout: 15000, killSignal: 'SIGKILL' });
    if (result.error || result.status !== 0)
      throw new NoteError('Could not render SVG. Check rsvg-convert or supply a PNG up to 4 MiB.');
    bytes = result.stdout;
  }
  if (!bytes.subarray(-pngEnd.length).equals(pngEnd) || imageInfo(bytes).mime !== 'image/png')
    throw new NoteError('Expected a complete PNG or a self-contained .svg preview.');
  return { bytes, alt };
}
