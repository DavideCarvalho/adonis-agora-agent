import type { MemoryEntity, MemoryEntityMention } from './types.js';

/** How entity names are compared: no accents, case or repeated spaces. Fits its column. */
export function normalizeEntityName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 255);
}

const MAX_NAME_WORDS = 5;
const MAX_CANDIDATES = 400;
/** Scripts written without spaces between words: a name there is a run of characters. */
const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Khmer}\p{Script=Lao}]+/gu;

/**
 * Every run of whole words in `text` that could be an entity's name, normalized. Whole words, so
 * "Ana" is not in "semana", and a list, so a store can look the names up by index.
 */
export function nameCandidates(text: string): string[] {
  const normalized = normalizeText(text);
  const out = new Set<string>();
  const add = (value: string) => {
    if (value.length >= 2 && value.length <= 255 && out.size < MAX_CANDIDATES) out.add(value);
  };
  // As written ("gpt-4o", "acme, inc."), then by words only ("ana/bo" -> "ana", "bo").
  for (const words of [normalized.split(' '), normalized.split(/[^\p{L}\p{N}]+/u)].map((list) =>
    list.filter(Boolean),
  )) {
    for (let size = 1; size <= MAX_NAME_WORDS; size++) {
      for (let start = 0; start + size <= words.length; start++) {
        const phrase = words.slice(start, start + size).join(' ');
        add(phrase);
        const bare = phrase.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
        add(bare);
        add(bare.replace(/['’]s$/u, ''));
      }
    }
  }
  for (const [run] of normalized.matchAll(UNSPACED)) {
    for (let size = 2; size <= 8; size++) {
      for (let start = 0; start + size <= run.length; start++) add(run.slice(start, start + size));
    }
  }
  return [...out];
}

function normalizeText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * `entity` under the names `mentions` use, which are the ones its reader may see: a name that only
 * other units use (another audience's, a forgotten one's) is left out. `null` when they use none.
 */
export function entityAsMentioned(
  entity: MemoryEntity,
  mentions: readonly MemoryEntityMention[],
): MemoryEntity | null {
  const own = mentions.filter((mention) => mention.entityId === entity.id);
  const canonical = normalizeEntityName(entity.canonicalName);
  const shown =
    own.find((mention) => mention.normalized === canonical) ??
    own.find((mention) => mention.primary) ??
    own[0];
  if (!shown) return null;
  const aliases = new Map<string, string>();
  for (const mention of own) {
    if (mention.normalized !== shown.normalized) aliases.set(mention.normalized, mention.name);
  }
  return { ...entity, canonicalName: shown.name, aliases: [...aliases.values()] };
}
