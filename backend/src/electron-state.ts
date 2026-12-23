// Shared by the CLI and Electron (including the sandboxed renderer).
export const MAX_STATE_PAYLOAD_BYTES = 1024 * 1024;
// JSON escaping can use six bytes per warning code unit; reserve it separately from drafts.
export const MAX_STATE_FILE_BYTES = MAX_STATE_PAYLOAD_BYTES + 4096 * 6;

export const validTagBaseFolder = (value: string) => value.length <= 4096 && value.startsWith('/') && !/[\p{Cc}\p{Cs}]/u.test(value);
/** The name the backend saves for a new tag (its validate_tag: strip, NFC, 64 code points); null if rejected. */
export function savedTagName(tag: string): string | null {
  if (/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(tag)) return null;
  const name = tag.replace(/^[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/gu, '').normalize('NFC');
  return name && Array.from(name).length <= 64 ? name : null;
}
/** A new tag's default folder inside the base folder, named after the tag ("/" becomes "-"); null when the name cannot be a tag or folder. */
export function tagFolderPath(base: string, tag: string): string | null {
  const name = savedTagName(tag)?.replaceAll('/', '-');
  return name && name !== '.' && name !== '..' ? `${base.replace(/\/+$/, '')}/${name}` : null;
}
