// No Node imports: the desktop's renderer bundles this file too.
/** A handoff field holds Markdown text or a list of single-line items. */
export type FieldValue = string | string[];
export const fieldTypes = ['text', 'list', 'unique-list', 'choice', 'checkbox'] as const;
export type FieldType = typeof fieldTypes[number];
/** Whether a type holds entries, one per line. Text, choice and checkbox hold one value. */
export const isListType = (type: FieldType): boolean => type === 'list' || type === 'unique-list';
/** One option of a choice field: tasks store the value and show the label, where it has one. */
export type FieldOption = { value: string; label?: string };
/** The desktop editor and shared config reader accept the same single-line checked value. */
export function checkboxValue(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || /[\x00-\x1f\x7f-\x9f\u2028\u2029\p{Cs}]/u.test(raw)) return undefined;
  const value = raw.normalize('NFC').trim();
  return value && Array.from(value).length <= 256 ? value : undefined;
}
/** The values a composer control or field tool may set. Unchecking removes the field. */
export function fieldOptions(field: { type?: FieldType; checkedValue?: string; options?: FieldOption[] }): FieldOption[] | undefined {
  if (field.type === 'checkbox') return field.checkedValue ? [{ value: field.checkedValue }] : [];
  return field.type === 'choice' ? field.options ?? [] : undefined;
}
export const optionLabel = (options: readonly FieldOption[] | undefined, value: string): string =>
  options?.find((option) => option.value === value)?.label || value;

/** A field's type when its definition names none. */
export const defaultFieldType = (name: string): FieldType =>
  name === 'PRs' || name === 'PR' || name === 'Worktrees' ? 'unique-list' : 'text';
export const fieldType = (field: { name: string; type?: FieldType }): FieldType => field.type ?? defaultFieldType(field.name);

export function formatPlaceholders(name: string): string[] {
  const tokens = ['<value>', '<url>', '<number>'];
  if (name === 'PRs' || name === 'PR') tokens.push('<diff>');
  return tokens;
}

/** Remove optional diff tokens before substituting any saved field values. */
export function withoutDiff(format: string): string {
  return format.includes('<diff>') ? format.replace(/(?<= )<diff> *|<diff>/g, '').trim() : format;
}

/** A value's text form: a list is its items, one per line. */
export const fieldText = (value: FieldValue): string => Array.isArray(value) ? value.join('\n') : value;
export const fieldTexts = (notes: Record<string, FieldValue> = {}): Record<string, string> =>
  Object.fromEntries(Object.entries(notes).map(([name, value]) => [name, fieldText(value)]));
/** A value's items: its nonblank lines, trimmed. */
export function fieldItems(value: FieldValue | undefined, unique = false): string[] {
  const items = (Array.isArray(value) ? value : [value ?? '']).flatMap((entry) => entry.split(/\r?\n/))
    .map((line) => line.trim()).filter(Boolean);
  return unique ? [...new Set(items)] : items;
}
