import { withoutDiff } from '../../pi/field-values.ts';

/** The review adds watcher counts separately. Strip placeholders before substituting saved values. */
export function previewChipText(format: string, item: string, parts: Record<string, string | undefined>): string {
  const plain = withoutDiff(format);
  if (format && !plain) return item;
  // An entry the format cannot show (no URL or number) stays as written.
  return [...plain.matchAll(/<(value|url|number)>/g)].every(match => parts[match[1]] !== undefined)
    ? plain.replace(/<(value|url|number)>/g, (_match, key: string) => parts[key]!) : item;
}
