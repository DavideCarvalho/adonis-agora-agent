import { keywordTerms } from '../rag/lexical-query.js';
import { cosineSimilarity } from '../rag/memory-vector-store.js';
import { type EmbeddingProvider, embedCountingUsage } from '../spi/embedding-provider.js';
import type { Reranker } from '../spi/reranker.js';
import { RecallDeadline } from './deadline.js';
import { entityAsMentioned, nameCandidates, normalizeEntityName } from './entity-names.js';
import {
  type MemoryBudget,
  type MemoryEntity,
  type MemoryMentalModel,
  type MemoryNetwork,
  MemoryScopeError,
  type MemoryStore,
  type MemoryUnit,
  type MemoryUsageEvent,
  type RecallableNetwork,
  type RecallHit,
  type RecallInput,
  type RecallResult,
  type RecallScopeFilter,
} from './types.js';
import type { MemoryVectorIndex } from './vector-index.js';

const RRF_K = 60;
/** How many candidates each database-side leg (vector, text, time) brings to the fusion. */
const CANDIDATES_PER_LEG = 100;
/** Without a vector index, recall ranks this many of the bank's most recent units in process. */
const SCAN_WINDOW = 500;
/** Mental models ranked per recall, the most recently written the caller can see. */
const MENTAL_MODEL_WINDOW = 200;
/** Units taken per recall for the entities the query names, newest first. */
const NAMED_UNITS = 200;
/** How many of the closest units in meaning the graph is followed from. */
const GRAPH_SEEDS = 5;
/** Fusion weight of a unit found that way (1.1 for one about someone the query names). */
const RELATED_WEIGHT = 0.5;
/** Smooths the mix of the reranker's order with the fusion's (lower = the top counts more). */
const RERANK_K = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Approximate token count (conservative 4 chars/token) for budget enforcement. */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Hard scope-tag gate applied BEFORE ranking so cross-channel/tenant data never leaks. No `filter` =
 * no restriction: `hybridRecall` only gets there from an explicit `scopeFilter: 'all'`.
 */
export function matchesScopeFilter(
  unitScopeTags: readonly string[],
  filter?: RecallScopeFilter,
): boolean {
  if (!filter) return true;
  if (filter.deniedTags && filter.deniedTags.length > 0) {
    const denied = new Set(filter.deniedTags);
    for (const tag of unitScopeTags) {
      if (denied.has(tag)) return false;
    }
  }
  if (unitScopeTags.length === 0) {
    return filter.strictTagsOnly !== true;
  }
  if (!filter.allowedTags) {
    // Fail-closed: tagged units require an explicit `allowedTags` list to be visible.
    return false;
  }
  const allowed = new Set(filter.allowedTags);
  return unitScopeTags.some((tag) => allowed.has(tag));
}

/**
 * Lightweight bilingual (PT-BR + EN) temporal cue parser for the 4th retrieval channel.
 * Detects relative windows ("ontem", "semana passada", "last month", "hoje") and ISO dates.
 */
export function inferTemporalRange(
  query: string,
  now: Date = new Date(),
): { from?: string; to?: string } | null {
  const lower = query.toLowerCase();
  const isoMatch = /\b(\d{4})-(\d{2})(?:-(\d{2}))?\b/.exec(lower);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]) - 1;
    if (isoMatch[3]) {
      const day = Number(isoMatch[3]);
      const start = new Date(Date.UTC(year, month, day, 0, 0, 0));
      const end = new Date(Date.UTC(year, month, day, 23, 59, 59, 999));
      return { from: start.toISOString(), to: end.toISOString() };
    }
    const start = new Date(Date.UTC(year, month, 1, 0, 0, 0));
    const end = new Date(Date.UTC(year, month + 1, 0, 23, 59, 59, 999));
    return { from: start.toISOString(), to: end.toISOString() };
  }

  const nowMs = now.getTime();
  if (/\b(hoje|today)\b/.test(lower)) {
    return { from: new Date(nowMs - DAY_MS).toISOString(), to: now.toISOString() };
  }
  if (/\b(ontem|yesterday)\b/.test(lower)) {
    return {
      from: new Date(nowMs - 2 * DAY_MS).toISOString(),
      to: new Date(nowMs).toISOString(),
    };
  }
  if (/\b(semana passada|última semana|ultima semana|last week|past week)\b/.test(lower)) {
    return { from: new Date(nowMs - 10 * DAY_MS).toISOString(), to: now.toISOString() };
  }
  if (/\b(mês passado|mes passado|último mês|ultimo mes|last month|past month)\b/.test(lower)) {
    return { from: new Date(nowMs - 35 * DAY_MS).toISOString(), to: now.toISOString() };
  }
  return null;
}

function normalizeDateBound(value?: string | Date): number | null {
  if (value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeForMatch(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();
}

/** The entities whose canonical name or alias is in `query`, as whole words. */
export function matchQueryEntities(
  query: string,
  entities: readonly MemoryEntity[],
): MemoryEntity[] {
  const candidates = new Set(nameCandidates(query));
  return entities.filter((entity) =>
    [entity.canonicalName, ...entity.aliases].some((name) =>
      candidates.has(normalizeEntityName(name)),
    ),
  );
}

/** Cosine similarity, or 0 for a vector of another model or width. */
function similarityTo(
  query: number[],
  embedded: { embedding: number[] | null; embeddingModel?: string | null },
  model: string | undefined,
): number {
  if (!embedded.embedding || embedded.embedding.length !== query.length) return 0;
  if (model !== undefined && embedded.embeddingModel != null && embedded.embeddingModel !== model) {
    return 0;
  }
  return cosineSimilarity(query, embedded.embedding);
}

/** BM25-style IDF-weighted lexical match over candidate texts using `keywordTerms`. */
function lexicalScores(
  queryTerms: readonly string[],
  docs: ReadonlyArray<{ id: string; text: string }>,
): Map<string, number> {
  const scores = new Map<string, number>();
  if (queryTerms.length === 0 || docs.length === 0) return scores;

  const normalizedTerms = queryTerms.map(normalizeForMatch);
  const docTokens = docs.map((doc) => ({
    id: doc.id,
    normalized: normalizeForMatch(doc.text),
  }));

  const df = new Map<string, number>();
  for (const term of normalizedTerms) {
    let count = 0;
    for (const doc of docTokens) {
      if (doc.normalized.includes(term)) count++;
    }
    df.set(term, count);
  }

  const totalDocs = docs.length;
  for (const doc of docTokens) {
    let score = 0;
    for (const term of normalizedTerms) {
      const freq = df.get(term) ?? 0;
      if (freq === 0) continue;
      if (doc.normalized.includes(term)) {
        const idf = Math.log(1 + (totalDocs - freq + 0.5) / (freq + 0.5));
        score += Math.max(0.1, idf);
      }
    }
    if (score > 0) scores.set(doc.id, score);
  }
  return scores;
}

function rankMap(scores: ReadonlyMap<string, number>): Map<string, number> {
  const sorted = [...scores.entries()].filter(([, value]) => value > 0).sort((a, b) => b[1] - a[1]);
  const ranks = new Map<string, number>();
  for (let idx = 0; idx < sorted.length; idx++) {
    const entry = sorted[idx];
    if (entry) ranks.set(entry[0], idx + 1);
  }
  return ranks;
}

function budgetSettings(budget: MemoryBudget): {
  defaultLimit: number;
  maxHops: number;
  useReranker: boolean;
} {
  if (budget === 'low') return { defaultLimit: 8, maxHops: 1, useReranker: false };
  if (budget === 'high') return { defaultLimit: 24, maxHops: 2, useReranker: true };
  return { defaultLimit: 14, maxHops: 2, useReranker: true };
}

export interface HybridRecallDeps {
  store: MemoryStore;
  embedder?: () => Promise<EmbeddingProvider | undefined>;
  /** The model id stamped on vectors by `embedder`: only same-model vectors are compared. */
  embeddingModel?: string | undefined;
  /**
   * Where unit vectors live. With one, every leg selects its candidates in the database and only
   * those are loaded; without one, the bank's {@link SCAN_WINDOW} most recent units are ranked.
   */
  vectorIndex?: MemoryVectorIndex | undefined;
  reranker?: Reranker;
  defaultMaxTokens?: number;
  onUsage?: (event: MemoryUsageEvent) => void | Promise<void>;
  now?: () => Date;
}

/** Ids of the entities the query names, by a name some unit the caller can see uses. */
async function entitiesNamed(
  input: RecallInput,
  store: MemoryStore,
  bankId: string,
  scopeFilter: RecallScopeFilter | undefined,
): Promise<string[]> {
  if (!store.entityMentions) {
    return matchQueryEntities(input.query, await store.listEntities(bankId, input.tenantId)).map(
      (entity) => entity.id,
    );
  }
  const normalized = nameCandidates(input.query);
  if (normalized.length === 0) return [];
  const mentions = await store.entityMentions({
    bankId,
    tenantId: input.tenantId,
    normalized,
    scopeFilter,
    includeSuperseded: input.includeSuperseded ?? false,
  });
  return [...new Set(mentions.map((mention) => mention.entityId))];
}

/** The matched entities under the names that `unitIds` (units the caller sees) use for them. */
async function namedForReader(
  store: MemoryStore,
  bankId: string,
  entityIds: readonly string[],
  unitIds: readonly string[],
  scopeFilter: RecallScopeFilter | undefined,
): Promise<MemoryEntity[]> {
  if (entityIds.length === 0) return [];
  const entities = store.getEntitiesByIds
    ? await store.getEntitiesByIds(bankId, entityIds)
    : (await store.listEntities(bankId)).filter((entity) => entityIds.includes(entity.id));
  if (scopeFilter === undefined) return entities;
  if (store.entityMentions) {
    const mentions = await store.entityMentions({ bankId, unitIds });
    return entities
      .map((entity) => entityAsMentioned(entity, mentions))
      .filter((entity): entity is MemoryEntity => entity !== null)
      .map((entity) => (scopeFilter.strictTagsOnly ? { ...entity, summary: null } : entity));
  }
  // This store cannot say which unit uses which name, so aliases stay out.
  const names = new Set([...(await store.getUnitEntityNames(bankId, unitIds)).values()].flat());
  return entities
    .filter((entity) => names.has(entity.canonicalName))
    .map((entity) => ({ ...entity, aliases: [], summary: null }));
}

/**
 * 4-way parallel hybrid recall (semantic + lexical + entity graph + temporal) fused with RRF,
 * optional cross-encoder reranking, and strict fail-closed bank + scope-tag isolation.
 */
export async function hybridRecall(
  input: RecallInput,
  deps: HybridRecallDeps,
): Promise<RecallResult> {
  const bankId = input.bankId?.trim();
  if (!bankId) {
    throw new MemoryScopeError('memory.recall requires a non-empty bankId');
  }

  const budget: MemoryBudget = input.budget ?? 'mid';
  const { defaultLimit, maxHops, ...settings } = budgetSettings(budget);
  const useReranker = input.rerank ?? settings.useReranker;
  const limit = Math.max(1, input.limit ?? defaultLimit);
  const maxTokens = input.maxTokens ?? deps.defaultMaxTokens ?? 1200;
  const now = deps.now ? deps.now() : new Date();
  const deadline = new RecallDeadline(input.timeoutMs);

  const requestedKinds: ReadonlySet<RecallableNetwork> = new Set(
    input.kinds && input.kinds.length > 0
      ? input.kinds
      : (['world', 'experience', 'observation', 'mental_model'] as const),
  );
  const wantUnits =
    requestedKinds.has('world') ||
    requestedKinds.has('experience') ||
    requestedKinds.has('observation');
  const wantMentalModels = requestedKinds.has('mental_model');

  const inferredTime = input.timeRange ? null : inferTemporalRange(input.query, now);
  const fromMs = normalizeDateBound(input.timeRange?.from ?? inferredTime?.from);
  const toMs = normalizeDateBound(input.timeRange?.to ?? inferredTime?.to);

  const unitKinds = (['world', 'experience', 'observation'] as const).filter((kind) =>
    requestedKinds.has(kind),
  ) as MemoryNetwork[];
  const includeSuperseded = input.includeSuperseded ?? false;
  // Fail-closed: a caller that names no scope sees untagged units only. Stores and vector indexes
  // read `undefined` as "no filter", so only an explicit 'all' reaches them that way.
  const scopeFilter: RecallScopeFilter | undefined =
    input.scopeFilter === 'all' ? undefined : (input.scopeFilter ?? {});
  const candidateQuery = {
    bankId,
    ...(input.tenantId !== undefined ? { tenantId: input.tenantId } : {}),
    kinds: unitKinds,
    includeSuperseded,
    ...(scopeFilter !== undefined ? { scopeFilter } : {}),
    limit: CANDIDATES_PER_LEG,
  };
  const terms = keywordTerms(input.query, 24);

  // Entities named in the query, mental models and the query embedding are needed by every path.
  const [named, allMentalModels, queryEmbedding] = await Promise.all([
    entitiesNamed(input, deps.store, bankId, scopeFilter),
    wantMentalModels
      ? deps.store.visibleMentalModels
        ? deps.store.visibleMentalModels({
            bankId,
            tenantId: input.tenantId,
            scopeFilter,
            limit: MENTAL_MODEL_WINDOW,
          })
        : deps.store.listMentalModels(bankId, input.tenantId)
      : Promise.resolve([] as MemoryMentalModel[]),
    // The embedder's call counts: without its vector there is no search by meaning.
    deadline.leg<number[] | null>('semantic', null, async () => {
      if (!deps.embedder || !input.query.trim()) return null;
      const provider = await deps.embedder();
      if (!provider) return null;
      const res = await embedCountingUsage(provider, [input.query]);
      if (res.usage && deps.onUsage) {
        await deps.onUsage({
          feature: 'memory_embed',
          actorRef: input.actorRef ?? null,
          tenantId: input.tenantId ?? null,
          bankId,
          ...(res.usage.modelId !== undefined ? { modelId: res.usage.modelId } : {}),
          inputTokens: res.usage.inputTokens,
          outputTokens: 0,
        });
      }
      return res.vectors[0] ?? null;
    }),
  ]);

  // Channel 3: Entity graph seeds + 1-2 hop traversal
  const entityUnitIds =
    named.length > 0
      ? await deps.store.getUnitIdsByEntityIds(bankId, named, {
          ...candidateQuery,
          limit: NAMED_UNITS,
        })
      : [];

  const graphWeights =
    entityUnitIds.length > 0
      ? await deps.store.getLinkedUnitIds(bankId, entityUnitIds, maxHops)
      : new Map<string, number>();

  // Direct entity mentions receive score 1.0; 1-hop neighbors keep decayed link weight.
  const graphScores = new Map<string, number>();
  for (const unitId of entityUnitIds) {
    graphScores.set(unitId, 1.0);
  }
  for (const [unitId, weight] of graphWeights.entries()) {
    graphScores.set(unitId, Math.max(graphScores.get(unitId) ?? 0, weight));
  }

  // Channel 1 (units): semantic scores, from the vector index or computed in process below.
  const semanticScores = new Map<string, number>();
  let loadedUnits: MemoryUnit[] = [];

  // From what the question resembles to what it is about: the closest units, then those sharing
  // their entities or linked to them. A guess at what the query is about, so it is ranked on its own
  // and weighs less than a unit about someone the query names.
  const relatedScores = new Map<string, number>();
  // Only when a reranker sorts out the good guesses: without one they push better answers down
  // (bench/memory-eval.md).
  const followFrom = async (closest: readonly string[]): Promise<void> => {
    if (!useReranker || !deps.reranker) return;
    const seeds = (await deps.store.getUnitsByIds(bankId, closest.slice(0, GRAPH_SEEDS * 2)))
      .filter((unit) => matchesScopeFilter(unit.scopeTags, scopeFilter))
      .sort((a, b) => (semanticScores.get(b.id) ?? 0) - (semanticScores.get(a.id) ?? 0))
      .slice(0, GRAPH_SEEDS)
      .map((unit) => unit.id);
    if (seeds.length === 0) return;
    const [related, linked] = await Promise.all([
      deps.store.relatedUnitIds?.(seeds, { ...candidateQuery, limit: CANDIDATES_PER_LEG }),
      deps.store.getLinkedUnitIds(bankId, seeds, 1),
    ]);
    for (const [unitId, score] of [...(related ?? []), ...linked]) {
      if (graphScores.has(unitId)) continue;
      relatedScores.set(unitId, Math.max(relatedScores.get(unitId) ?? 0, Math.min(1, score)));
    }
  };

  if (wantUnits && deps.vectorIndex) {
    const { store, vectorIndex, embeddingModel } = deps;
    const fromIso = fromMs !== null ? new Date(fromMs).toISOString() : undefined;
    const toIso = toMs !== null ? new Date(toMs).toISOString() : undefined;
    const [vectorHits, lexicalIds, temporalIds] = await Promise.all([
      queryEmbedding && embeddingModel
        ? deadline.leg('semantic', [], (left) =>
            vectorIndex.search({
              ...candidateQuery,
              ...left,
              model: embeddingModel,
              vector: queryEmbedding,
              topK: CANDIDATES_PER_LEG,
            }),
          )
        : Promise.resolve([]),
      store.lexicalCandidateIds
        ? deadline.leg<string[] | null>('lexical', [], (left) =>
            // Checked right above; a store's legs do not come and go.
            store.lexicalCandidateIds!({ ...candidateQuery, ...left, terms }),
          )
        : Promise.resolve(null),
      store.temporalCandidateIds
        ? deadline.leg<string[]>('temporal', [], (left) =>
            store.temporalCandidateIds!({ ...candidateQuery, ...left, from: fromIso, to: toIso }),
          )
        : Promise.resolve([] as string[]),
    ]);
    for (const hit of vectorHits) {
      if (hit.score > 0) semanticScores.set(hit.unitId, hit.score);
    }
    await followFrom([...semanticScores.keys()]);
    const ids = new Set<string>([
      ...vectorHits.map((hit) => hit.unitId),
      ...(lexicalIds ?? []),
      ...temporalIds,
      ...graphScores.keys(),
      ...relatedScores.keys(),
    ]);
    loadedUnits = await deps.store.getUnitsByIds(bankId, [...ids]);
    if (lexicalIds === null) {
      // The store cannot search text (SQLite, MySQL): the lexical leg scans the recent window.
      const recent = await deps.store.listUnits({
        bankId,
        ...(input.tenantId !== undefined ? { tenantId: input.tenantId } : {}),
        includeSuperseded,
        ...(scopeFilter !== undefined ? { scopeFilter } : {}),
        limit: SCAN_WINDOW,
      });
      const seen = new Set(loadedUnits.map((unit) => unit.id));
      loadedUnits.push(...recent.items.filter((unit) => !seen.has(unit.id)));
    }
  } else if (wantUnits) {
    loadedUnits = (
      await deps.store.listUnits({
        bankId,
        ...(input.tenantId !== undefined ? { tenantId: input.tenantId } : {}),
        includeSuperseded,
        ...(scopeFilter !== undefined ? { scopeFilter } : {}),
        limit: SCAN_WINDOW,
      })
    ).items;
    if (queryEmbedding) {
      for (const unit of loadedUnits) {
        const similarity = similarityTo(queryEmbedding, unit, deps.embeddingModel);
        if (similarity > 0) semanticScores.set(unit.id, similarity);
      }
      await followFrom([...rankMap(semanticScores).keys()]);
    }
    // The graph reaches units older than the window.
    const loaded = new Set(loadedUnits.map((unit) => unit.id));
    const older = [...graphScores.keys(), ...relatedScores.keys()].filter((id) => !loaded.has(id));
    if (older.length > 0) {
      loadedUnits.push(...(await deps.store.getUnitsByIds(bankId, [...new Set(older)])));
    }
  }

  // Hard filter units by bank, tenant, kind & scopeFilter (defense in depth: a vector index or a
  // store may filter loosely, never leak).
  const candidateUnits = loadedUnits.filter(
    (unit) =>
      unit.bankId === bankId &&
      unit.deletedAt === null &&
      (input.tenantId === undefined || unit.tenantId === input.tenantId) &&
      requestedKinds.has(unit.kind) &&
      (includeSuperseded || unit.validUntil === null) &&
      matchesScopeFilter(unit.scopeTags, scopeFilter),
  );

  // A model carries the tags of the units it summarizes and is gated like them. One of unknown
  // origin (no tags recorded) only reaches a caller who asked for the whole bank.
  const candidateModels = allMentalModels.filter(
    (model) =>
      scopeFilter === undefined ||
      (model.scopeTags != null && matchesScopeFilter(model.scopeTags, scopeFilter)),
  );

  const mentions = new Set(entityUnitIds);
  const matchedEntities = await namedForReader(
    deps.store,
    bankId,
    named,
    candidateUnits.filter((unit) => mentions.has(unit.id)).map((unit) => unit.id),
    scopeFilter,
  );

  // Build unified candidate list (units + mental models)
  type Candidate =
    | {
        id: string;
        type: 'unit';
        unit: MemoryUnit;
        text: string;
        occurredAt: string;
        embedding: number[] | null;
      }
    | {
        id: string;
        type: 'mental_model';
        model: MemoryMentalModel;
        text: string;
        occurredAt: string;
        embedding: number[] | null;
      };

  const candidates: Candidate[] = [
    ...candidateUnits.map((unit) => ({
      id: unit.id,
      type: 'unit' as const,
      unit,
      text: unit.context ? `${unit.content} ${unit.context}` : unit.content,
      occurredAt: unit.occurredAt,
      embedding: unit.embedding,
    })),
    ...candidateModels.map((model) => ({
      id: `mm:${model.id}`,
      type: 'mental_model' as const,
      model,
      text: `${model.title}: ${model.content}`,
      occurredAt: model.lastRefreshedAt,
      embedding: model.embedding,
    })),
  ];

  // Channel 1: Semantic similarity for what the index did not score (mental models, scan mode).
  if (queryEmbedding) {
    for (const candidate of candidates) {
      if (semanticScores.has(candidate.id)) continue;
      if (candidate.type === 'unit' && deps.vectorIndex) continue;
      const sim = similarityTo(
        queryEmbedding,
        candidate.type === 'unit' ? candidate.unit : candidate.model,
        deps.embeddingModel,
      );
      if (sim > 0) semanticScores.set(candidate.id, sim);
    }
  }

  // Channel 2: Lexical search
  const lexScores = lexicalScores(
    terms,
    candidates.map((c) => ({ id: c.id, text: c.text })),
  );

  // Channel 4: Temporal match + recency
  const temporalScores = new Map<string, number>();
  const nowMs = now.getTime();
  for (const candidate of candidates) {
    const ts = Date.parse(candidate.occurredAt);
    if (!Number.isFinite(ts)) continue;
    if (fromMs !== null || toMs !== null) {
      const inFrom = fromMs === null || ts >= fromMs;
      const inTo = toMs === null || ts <= toMs;
      if (inFrom && inTo) {
        temporalScores.set(candidate.id, 1.0);
      } else {
        const distDays = Math.min(
          fromMs !== null && ts < fromMs ? (fromMs - ts) / DAY_MS : Number.POSITIVE_INFINITY,
          toMs !== null && ts > toMs ? (ts - toMs) / DAY_MS : Number.POSITIVE_INFINITY,
        );
        const decay = 1 / (1 + distDays / 7);
        if (decay > 0.1) temporalScores.set(candidate.id, decay * 0.4);
      }
    } else {
      const ageDays = Math.max(0, (nowMs - ts) / DAY_MS);
      // Gentle recency tie-breaker (half-life ~30 days)
      temporalScores.set(candidate.id, 1 / (1 + ageDays / 30));
    }
  }

  // Reciprocal Rank Fusion (RRF) across all 4 channels
  const semRanks = rankMap(semanticScores);
  const lexRanks = rankMap(lexScores);
  const graphRanks = rankMap(graphScores);
  const relatedRanks = rankMap(relatedScores);
  const tempRanks = rankMap(temporalScores);

  const scored: Array<{
    candidate: Candidate;
    hasContentMatch: boolean;
    scores: {
      semantic: number;
      lexical: number;
      graph: number;
      temporal: number;
      rrf: number;
      rerank?: number;
    };
  }> = candidates.map((candidate) => {
    const semR = semRanks.get(candidate.id);
    const lexR = lexRanks.get(candidate.id);
    const graphR = graphRanks.get(candidate.id);
    const relatedR = relatedRanks.get(candidate.id);
    const tempR = tempRanks.get(candidate.id);

    const hasContentMatch =
      semR !== undefined ||
      lexR !== undefined ||
      graphR !== undefined ||
      relatedR !== undefined ||
      !input.query.trim();

    let rrf = 0;
    if (semR !== undefined) rrf += 1.2 / (RRF_K + semR);
    if (lexR !== undefined) rrf += 1.0 / (RRF_K + lexR);
    if (graphR !== undefined) rrf += 1.1 / (RRF_K + graphR);
    if (relatedR !== undefined) rrf += RELATED_WEIGHT / (RRF_K + relatedR);
    // Temporal boost adds strongly when an explicit/inferred time range was requested, otherwise tie-breaks.
    if (tempR !== undefined) {
      const weight = fromMs !== null || toMs !== null ? 0.9 : 0.25;
      rrf += weight / (RRF_K + tempR);
    }

    // Pinned units always surface cleanly
    if (candidate.type === 'unit' && candidate.unit.pinned) {
      rrf += 0.05;
    }

    return {
      candidate,
      hasContentMatch,
      scores: {
        semantic: semanticScores.get(candidate.id) ?? 0,
        lexical: lexScores.get(candidate.id) ?? 0,
        graph: graphScores.get(candidate.id) ?? relatedScores.get(candidate.id) ?? 0,
        temporal: temporalScores.get(candidate.id) ?? 0,
        rrf,
      },
    };
  });

  // Keep relevant candidates (or all when query is empty / temporal-only)
  const relevant = scored
    .filter((entry) => {
      if (entry.candidate.type === 'unit' && entry.candidate.unit.pinned) return true;
      if (entry.hasContentMatch) return true;
      if (fromMs !== null || toMs !== null) return entry.scores.temporal >= 0.9;
      return false;
    })
    .sort((a, b) => b.scores.rrf - a.scores.rrf);

  let topSlice = relevant.slice(0, Math.min(relevant.length, limit * 2));

  // Optional cross-encoder reranker on mid/high budgets, or when asked for
  if (useReranker && deps.reranker && input.query.trim() && topSlice.length > 1) {
    const passages = topSlice.map((entry) => ({
      id: entry.candidate.id,
      text: entry.candidate.text,
      score: entry.scores.rrf,
    }));
    const reranked = await deps.reranker.rerank(input.query, passages, {
      topK: passages.length,
    });
    const byId = new Map(topSlice.map((entry) => [entry.candidate.id, entry]));
    const ordered: typeof topSlice = [];
    for (const passage of reranked) {
      const found = byId.get(passage.id ?? '');
      if (found) {
        ordered.push({
          ...found,
          scores: {
            ...found.scores,
            ...(passage.score !== undefined ? { rerank: passage.score } : {}),
          },
        });
      }
    }
    if (ordered.length > 0) {
      // Both orders count: a reranker reads the words of one passage, and cannot know that it is
      // about the same person or project as the others the way the fusion does.
      const fused = new Map(topSlice.map((entry, index) => [entry.candidate.id, index]));
      const position = new Map(
        ordered.map((entry, index) => [
          entry.candidate.id,
          1 / (RERANK_K + index) + 1 / (RERANK_K + fused.get(entry.candidate.id)!),
        ]),
      );
      topSlice = ordered.sort(
        (a, b) => position.get(b.candidate.id)! - position.get(a.candidate.id)!,
      );
    }
  }

  // Fetch entity names for the winning units
  const winningUnitIds = topSlice
    .filter((entry) => entry.candidate.type === 'unit')
    .map((entry) => entry.candidate.id);
  const entityNamesByUnit =
    winningUnitIds.length > 0
      ? await deps.store.getUnitEntityNames(bankId, winningUnitIds)
      : new Map<string, string[]>();

  // Enforce limit + token budget
  const hits: RecallHit[] = [];
  let usedTokens = 0;
  let truncatedByTokens = false;

  for (const entry of topSlice) {
    if (hits.length >= limit) break;
    const hit: RecallHit =
      entry.candidate.type === 'unit'
        ? {
            type: 'unit',
            id: entry.candidate.unit.id,
            kind: entry.candidate.unit.kind,
            content: entry.candidate.unit.content,
            context: entry.candidate.unit.context,
            occurredAt: entry.candidate.unit.occurredAt,
            validUntil: entry.candidate.unit.validUntil,
            supersededBy: entry.candidate.unit.supersededBy,
            confidence: entry.candidate.unit.confidence,
            sourceType: entry.candidate.unit.sourceType,
            sourceId: entry.candidate.unit.sourceId,
            scopeTags: entry.candidate.unit.scopeTags,
            entities: entityNamesByUnit.get(entry.candidate.unit.id) ?? [],
            scores: entry.scores,
          }
        : {
            type: 'mental_model',
            id: entry.candidate.model.id,
            kind: 'mental_model',
            content: `${entry.candidate.model.title}: ${entry.candidate.model.content}`,
            context: `mental_model:${entry.candidate.model.key}`,
            occurredAt: entry.candidate.model.lastRefreshedAt,
            validUntil: null,
            supersededBy: null,
            confidence: entry.candidate.model.confidence,
            sourceType: 'mental_model',
            sourceId: entry.candidate.model.key,
            scopeTags: entry.candidate.model.scopeTags ?? [],
            entities: [],
            scores: entry.scores,
          };

    const cost = estimateTokens(hit.content);
    if (hits.length > 0 && usedTokens + cost > maxTokens) {
      truncatedByTokens = true;
      break;
    }
    usedTokens += cost;
    hits.push(hit);
  }

  return {
    bankId,
    query: input.query,
    budget,
    inferredTimeRange: inferredTime,
    matchedEntities,
    hits,
    totalCandidates: candidates.length,
    truncatedByTokens,
    timedOut: deadline.timedOut,
  };
}
