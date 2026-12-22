/** Trimmed, without blanks or repeats, in the order given. */
export function normalizeScopeTags(tags: readonly string[] | null | undefined): string[] {
  return [...new Set((tags ?? []).map((tag) => tag.trim()).filter(Boolean))];
}

/** Same tags in any order: the audience a unit, a keyed fact or a mental model belongs to. */
export function sameScopeTags(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((tag) => b.includes(tag));
}

/**
 * Long sources are retained in parts, each its own document, so a new version of the end does not
 * replace what the beginning taught. Part 1 is the plain document id.
 */
const PART_INFIX = '#part-';

export function documentPartId(documentId: string, part: number): string {
  return part <= 1 ? documentId : `${documentId}${PART_INFIX}${part}`;
}

/** What every part of `documentId` but the first starts with. */
export function documentPartPrefix(documentId: string): string {
  return `${documentId}${PART_INFIX}`;
}
