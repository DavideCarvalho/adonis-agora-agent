import type { ModelProvider } from '../spi/model-provider.js';
import type { SinkWriter } from '../spi/token-stream-sink.js';
import {
  type MemoryEntityType,
  MemoryExtractionError,
  type MemoryLinkType,
  type MemoryNetwork,
  type MemoryUsageEvent,
} from './types.js';

export interface ExtractedEntity {
  name: string;
  type: MemoryEntityType;
  aliases: string[];
}

export interface ExtractedFact {
  kind: MemoryNetwork;
  content: string;
  context: string | null;
  occurredAt: string | null;
  confidence: number;
  entities: string[];
  key?: string | null;
}

export interface ExtractedLink {
  fromIndex: number;
  toIndex: number;
  type: MemoryLinkType;
  weight: number;
}

export interface ExtractionOutput {
  facts: ExtractedFact[];
  entities: ExtractedEntity[];
  links: ExtractedLink[];
}

export const NOOP_SINK: SinkWriter = {
  write() {},
  end() {},
};

const VALID_KINDS = new Set<MemoryNetwork>(['world', 'experience', 'observation']);
const VALID_ENTITY_TYPES = new Set<MemoryEntityType>([
  'person',
  'project',
  'concept',
  'artifact',
  'org',
  'other',
]);
const VALID_LINK_TYPES = new Set<MemoryLinkType>([
  'entity',
  'temporal',
  'causal',
  'supersedes',
  'supports',
]);

/** Extracts the first JSON object from an LLM reply (tolerating markdown code fences). */
export function parseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenceMatch?.[1]?.trim() ?? trimmed;

  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(candidate.slice(start, end + 1));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function normalizeIsoDate(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function clampConfidence(value: unknown, fallback = 0.85): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0.05, Math.min(1, n));
}

function buildExtractionSystemPrompt(maxFacts: number, mission: string | null): string {
  const missionLine = mission
    ? `\nBank mission / focus: ${mission}\nPrioritize facts, decisions, and experiences relevant to this mission.`
    : '';
  return [
    'You are a structured memory extraction engine (Hindsight-style).',
    'Extract durable, atomic, self-contained memory units from the input content.',
    'Write facts in the SAME language as the input (e.g. Portuguese if the input is in Portuguese).',
    'Resolve pronouns using explicit names so each unit stands alone without the original transcript.',
    'Skip filler, greetings, small talk, and transient noise.',
    missionLine,
    '',
    'Classify each unit into one of:',
    '- "world": objective facts, decisions, deadlines, specifications, preferences, or constraints.',
    '- "experience": actions taken, meetings held, tasks completed, or events involving participants.',
    '- "observation": recurring patterns or cautious inferences supported by the input.',
    '',
    `Extract at most ${maxFacts} high-signal facts.`,
    'Return ONLY a single valid JSON object with this exact shape:',
    '{',
    '  "facts": [',
    '    {',
    '      "kind": "world" | "experience" | "observation",',
    '      "content": "Concise, self-contained fact (1-2 sentences)",',
    '      "context": "Optional brief context or null",',
    '      "occurredAt": "ISO-8601 timestamp if explicitly mentioned, else null",',
    '      "confidence": 0.9,',
    '      "entities": ["Canonical Entity Name"],',
    '      "key": "optional.stable.key or null"',
    '    }',
    '  ],',
    '  "entities": [',
    '    { "name": "Canonical Entity Name", "type": "person|project|concept|artifact|org|other", "aliases": ["Optional Alias"] }',
    '  ],',
    '  "links": [',
    '    { "fromIndex": 0, "toIndex": 1, "type": "causal|temporal|supports|supersedes", "weight": 0.8 }',
    '  ]',
    '}',
  ]
    .filter(Boolean)
    .join('\n');
}

function fallbackHeuristicExtract(
  content: string,
  defaultContext: string | null,
  maxFacts: number,
): ExtractionOutput {
  const lines = content
    .split(/\n+/)
    .map((line) => line.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter((line) => line.length >= 8)
    .slice(0, maxFacts);

  if (lines.length === 0 && content.trim()) {
    lines.push(content.trim());
  }

  return {
    facts: lines.map((line) => ({
      kind: 'world',
      content: line,
      context: defaultContext,
      occurredAt: null,
      confidence: 0.75,
      entities: [],
      key: null,
    })),
    entities: [],
    links: [],
  };
}

export interface ExtractMemoriesArgs {
  content: string;
  /** Read by the model to understand `content`; no facts come from it. */
  precedingText?: string | null | undefined;
  /** Longest text one call reads. Default 8000 characters. */
  chunkSize?: number | undefined;
  bankId: string;
  tenantId: string | null;
  actorRef: string | null;
  mission: string | null;
  sourceLabel: string | null;
  defaultOccurredAt: string;
  maxFacts: number;
  modelProvider?: ModelProvider | undefined;
  modelId?: string | undefined;
  onUsage?: ((event: MemoryUsageEvent) => void | Promise<void>) | undefined;
}

const DEFAULT_CHUNK_SIZE = 8000;
/** How much of the text before a chunk the model sees, in characters. */
const CONTEXT_SIZE = 1000;
/** Chunks extracted at once. */
const CONCURRENCY = 3;
/** Calls per chunk before giving up on its reply. */
const ATTEMPTS = 2;
/** A chunk longer than this is cut in two when its replies stay unusable (often: cut off). */
const MIN_SPLIT_SIZE = 1500;

/** Cuts `text` at paragraphs, else lines, else sentences, else spaces, into parts up to `size`. */
export function splitForExtraction(text: string, size: number = DEFAULT_CHUNK_SIZE): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > size) {
    const head = rest.slice(0, size);
    // Not in the first half, or a stray early break would make many tiny parts.
    const cut =
      ['\n\n', '\n', '. ', ' ']
        .map((mark) => head.lastIndexOf(mark) + mark.length)
        .find((at) => at > size / 2) ?? size;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

/** The end of `text`, from a line start when there is one. */
export function tailOf(text: string, size: number = CONTEXT_SIZE): string {
  const trimmed = text.trim();
  if (trimmed.length <= size) return trimmed;
  const tail = trimmed.slice(-size);
  const line = tail.indexOf('\n');
  return (line >= 0 && line < size / 2 ? tail.slice(line) : tail).trim();
}

/**
 * Extracts structured facts, entities, and semantic links from raw text or a conversation transcript.
 * Long text is read in parts, each with the end of the one before it as context. Falls back to
 * line-based extraction when no `ModelProvider` is configured; a model that never gives a usable
 * reply throws {@link MemoryExtractionError}, so a queue can retry and nothing half-read is stored.
 */
export async function extractMemoriesFromContent(
  args: ExtractMemoriesArgs,
): Promise<ExtractionOutput> {
  const trimmed = args.content.trim();
  if (!trimmed) {
    return { facts: [], entities: [], links: [] };
  }

  if (!args.modelProvider) {
    return fallbackHeuristicExtract(trimmed, args.sourceLabel, args.maxFacts);
  }

  const chunks = splitForExtraction(trimmed, Math.max(500, args.chunkSize ?? DEFAULT_CHUNK_SIZE));
  const results: ExtractionOutput[] = [];
  for (let start = 0; start < chunks.length; start += CONCURRENCY) {
    results.push(
      ...(await Promise.all(
        chunks
          .slice(start, start + CONCURRENCY)
          .map((chunk, offset) =>
            extractChunk(args, chunk, chunks[start + offset - 1] ?? args.precedingText ?? ''),
          ),
      )),
    );
  }
  return mergeExtractions(results);
}

/** One list of facts out of several, without repeats; links are renumbered to match. */
function mergeExtractions(results: readonly ExtractionOutput[]): ExtractionOutput {
  if (results.length === 1) return results[0]!;
  const merged: ExtractionOutput = { facts: [], entities: [], links: [] };
  const seen = new Map<string, number>();
  const entities = new Map<string, ExtractedEntity>();
  for (const result of results) {
    const positions = result.facts.map((fact) => {
      const key = fact.content.toLowerCase().replace(/\s+/g, ' ');
      const known = seen.get(key);
      if (known !== undefined) return known;
      seen.set(key, merged.facts.length);
      return merged.facts.push(fact) - 1;
    });
    for (const link of result.links) {
      const fromIndex = positions[link.fromIndex]!;
      const toIndex = positions[link.toIndex]!;
      if (fromIndex !== toIndex) merged.links.push({ ...link, fromIndex, toIndex });
    }
    for (const entity of result.entities) {
      const known = entities.get(entity.name.toLowerCase());
      if (!known) entities.set(entity.name.toLowerCase(), { ...entity });
      else {
        known.aliases = [...new Set([...known.aliases, ...entity.aliases])];
        if (known.type === 'other') known.type = entity.type;
      }
    }
  }
  merged.entities = [...entities.values()];
  return merged;
}

async function extractChunk(
  args: ExtractMemoriesArgs,
  chunk: string,
  before: string,
): Promise<ExtractionOutput> {
  let refused = '';
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const { text, parsed } = await askForFacts(args, chunk, before, refused);
    if (parsed) return readExtraction(args, parsed);
    refused = text;
  }
  if (chunk.length > MIN_SPLIT_SIZE) {
    const [first, ...others] = splitForExtraction(chunk, Math.ceil(chunk.length * 0.6));
    if (others.length > 0) {
      const second = others.join('\n');
      return mergeExtractions([
        await extractChunk(args, first!, before),
        await extractChunk(args, second, first!),
      ]);
    }
  }
  throw new MemoryExtractionError(
    `memory.retain: the extraction model did not answer with a JSON object holding "facts" after ${ATTEMPTS} attempts (bank "${args.bankId}", ${chunk.length} characters). Nothing was stored.`,
  );
}

async function askForFacts(
  args: ExtractMemoriesArgs,
  chunk: string,
  before: string,
  refused: string,
): Promise<{ text: string; parsed: Record<string, unknown> | null }> {
  const context = tailOf(before);
  const userPrompt = [
    `Reference timestamp: ${args.defaultOccurredAt}`,
    args.sourceLabel ? `Source context: ${args.sourceLabel}` : null,
    ...(context
      ? [
          '',
          'What came right before (read it only to understand the content; do NOT extract facts from it):',
          context,
        ]
      : []),
    '',
    'Content to retain:',
    chunk,
    ...(refused
      ? [
          '',
          'Your previous reply could not be read. Reply with ONLY the JSON object, starting with { and holding a "facts" array (empty when there is nothing to keep).',
        ]
      : []),
  ]
    .filter((line) => line !== null)
    .join('\n');

  const turn = await args.modelProvider!.runTurn({
    system: buildExtractionSystemPrompt(args.maxFacts, args.mission),
    messages: [{ role: 'user', content: userPrompt }],
    tools: [],
    sink: NOOP_SINK,
    ...(args.modelId !== undefined ? { model: args.modelId } : {}),
  });

  if (args.onUsage) {
    const usedModel = turn.modelId ?? args.modelId;
    await args.onUsage({
      feature: 'memory_retain',
      actorRef: args.actorRef,
      tenantId: args.tenantId,
      bankId: args.bankId,
      ...(usedModel !== undefined ? { modelId: usedModel } : {}),
      inputTokens: turn.usage.inputTokens,
      outputTokens: turn.usage.outputTokens,
      ...(turn.costUsd !== undefined ? { costUsd: turn.costUsd } : {}),
    });
  }

  const parsed = parseJsonObject(turn.text);
  return { text: turn.text || '(empty)', parsed: Array.isArray(parsed?.facts) ? parsed : null };
}

function readExtraction(
  args: ExtractMemoriesArgs,
  parsed: Record<string, unknown>,
): ExtractionOutput {
  const rawFacts = Array.isArray(parsed.facts) ? parsed.facts : [];
  const facts: ExtractedFact[] = [];
  for (const item of rawFacts.slice(0, args.maxFacts)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const content = typeof obj.content === 'string' ? obj.content.trim() : '';
    if (!content) continue;
    const kind =
      typeof obj.kind === 'string' && VALID_KINDS.has(obj.kind as MemoryNetwork)
        ? (obj.kind as MemoryNetwork)
        : 'world';
    const entities = Array.isArray(obj.entities)
      ? obj.entities
          .filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
          .map((e) => e.trim())
      : [];
    facts.push({
      kind,
      content,
      context:
        typeof obj.context === 'string' && obj.context.trim()
          ? obj.context.trim()
          : args.sourceLabel,
      occurredAt: normalizeIsoDate(obj.occurredAt),
      confidence: clampConfidence(obj.confidence, 0.85),
      entities,
      key: typeof obj.key === 'string' && obj.key.trim() ? obj.key.trim() : null,
    });
  }

  const rawEntities = Array.isArray(parsed.entities) ? parsed.entities : [];
  const entityMap = new Map<string, ExtractedEntity>();
  for (const item of rawEntities) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    if (!name) continue;
    const type =
      typeof obj.type === 'string' && VALID_ENTITY_TYPES.has(obj.type as MemoryEntityType)
        ? (obj.type as MemoryEntityType)
        : 'other';
    const aliases = Array.isArray(obj.aliases)
      ? obj.aliases
          .filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
          .map((a) => a.trim())
      : [];
    entityMap.set(name.toLowerCase(), { name, type, aliases });
  }

  // Ensure every entity referenced on a fact is also present in the entities list.
  for (const fact of facts) {
    for (const entName of fact.entities) {
      if (!entityMap.has(entName.toLowerCase())) {
        entityMap.set(entName.toLowerCase(), { name: entName, type: 'other', aliases: [] });
      }
    }
  }

  const rawLinks = Array.isArray(parsed.links) ? parsed.links : [];
  const links: ExtractedLink[] = [];
  for (const item of rawLinks) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const fromIndex = Number(obj.fromIndex);
    const toIndex = Number(obj.toIndex);
    if (
      !Number.isInteger(fromIndex) ||
      !Number.isInteger(toIndex) ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= facts.length ||
      toIndex >= facts.length ||
      fromIndex === toIndex
    ) {
      continue;
    }
    const type =
      typeof obj.type === 'string' && VALID_LINK_TYPES.has(obj.type as MemoryLinkType)
        ? (obj.type as MemoryLinkType)
        : 'causal';
    links.push({
      fromIndex,
      toIndex,
      type,
      weight: clampConfidence(obj.weight, 0.8),
    });
  }

  return {
    facts,
    entities: [...entityMap.values()],
    links,
  };
}
