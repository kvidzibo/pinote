import { caseFold } from 'unicode-case-folding';
import type { Tag } from './protocol.ts';

// Store.registerTag prefers an exact name. Migrated tags can also tie under
// case folding; Store.tags breaks those ties by code point, not by last use.
export function matchingTag(tags: readonly Tag[], name: string): Tag | undefined {
  const exact = tags.find(tag => tag.name === name);
  if (exact) return exact;
  const folded = caseFold(name);
  return tags.filter(tag => caseFold(tag.name) === folded).sort((a, b) => {
    const left = [...a.name], right = [...b.name];
    for (let i = 0; i < Math.min(left.length, right.length); i++) {
      const diff = left[i].codePointAt(0)! - right[i].codePointAt(0)!;
      if (diff) return diff;
    }
    return left.length - right.length;
  })[0];
}
