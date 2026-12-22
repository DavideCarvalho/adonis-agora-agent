import { randomUUID } from 'node:crypto';
import { type EmbeddingProvider, embedCountingUsage } from '../spi/embedding-provider.js';
import type { ModelProvider } from '../spi/model-provider.js';
import { entityAsMentioned } from './entity-names.js';
import { NOOP_SINK, parseJsonObject } from './extraction.js';
import { normalizeScopeTags, sameScopeTags } from './scope-tags.js';
import type {
  ConsolidateInput,
  ConsolidateResult,
  MemoryBank,
  MemoryEntity,
  MemoryMentalModel,
  MemoryStore,
  MemoryUnit,
  MemoryUsageEvent,
} from './types.js';
import type { MemoryVectorIndex } from './vector-index.js';

export interface ConsolidateDeps {
  store: MemoryStore;
  modelProvider?: ModelProvider | undefined;
  modelId?: string | undefined;
  embedder?: (() => Promise<EmbeddingProvider | undefined>) | undefined;
  /** Id of the model `embedder` uses, read after it resolves. */
  embeddingModel?: (() => string | undefined) | undefined;
  vectorIndex?: MemoryVectorIndex | undefined;
  onUsage?: ((event: MemoryUsageEvent) => void | Promise<void>) | undefined;
}

function buildConsolidationPrompt(mission: string | null): string {
  const missionHint = mission ? `Bank mission: ${mission}\n` : '';
  return [
    'You are a memory consolidation engine (Hindsight-style).',
    missionHint,
    'Given active memory units, tracked entities, and existing mental models in one memory bank:',
    '1. Detect contradictions/updates where a newer unit supersedes an older unit (emit `supersedes`).',
    '2. Synthesize or refresh concise 1-2 sentence summaries for key entities (`entitySummaries`).',
    '3. Synthesize or update durable high-level beliefs / mental models (`mentalModels`) backed by specific `sourceUnitIds`.',
    'Write in the SAME language as the memory units.',
    '',
    'Return ONLY a valid JSON object with this exact shape:',
    '{',
    '  "supersedes": [',
    '    { "olderUnitId": "id-of-old-unit", "newerUnitId": "id-of-new-unit", "reason": "short explanation" }',
    '  ],',
    '  "entitySummaries": [',
    '    { "entityId": "entity-id", "summary": "Concise factual summary of this entity" }',
    '  ],',
    '  "mentalModels": [',
    '    {',
    '      "key": "stable-kebab-key",',
    '      "title": "Short descriptive title",',
    '      "content": "Concise synthesis grounded strictly in the cited units",',
    '      "confidence": 0.85,',
    '      "sourceUnitIds": ["unit-id-1", "unit-id-2"]',
    '    }',
    '  ]',
    '}',
  ]
    .filter(Boolean)
    .join('\n');
}

type Counts = Pick<
  ConsolidateResult,
  'entitiesUpdated' | 'supersededCount' | 'mentalModelsUpdated'
>;

/**
 * Runs background consolidation over one bank, one group of units at a time: the units with exactly
 * the same scope tags. What a group's facts say never reaches another audience — not as a mental
 * model (it carries the group's tags), and not by superseding a fact others can still see.
 *
 * In each group:
 * - Resolves same-key unit updates deterministically (newer unit supersedes older unit with same `key`)
 * - Uses LLM synthesis (when `modelProvider` is configured) to detect semantic contradictions,
 *   update entity summaries (untagged group only: summaries have no tags), and refresh
 *   `mental_models` with traceable evidence ids + embeddings.
 */
export async function consolidateBank(
  input: ConsolidateInput,
  deps: ConsolidateDeps,
): Promise<ConsolidateResult> {
  const totals: Counts = { entitiesUpdated: 0, supersededCount: 0, mentalModelsUpdated: 0 };
  // A bank can hold units of another tenant than its own; the units below are the caller's tenant's.
  const bank = await deps.store.getBank(input.bankId);
  if (!bank) return { bankId: input.bankId, queued: false, ...totals };

  const only = input.scopeTags === undefined ? undefined : normalizeScopeTags(input.scopeTags);
  const [unitPage, existingModels] = await Promise.all([
    deps.store.listUnits({
      bankId: input.bankId,
      ...(input.tenantId !== undefined ? { tenantId: input.tenantId } : {}),
      ...(only !== undefined ? { exactScopeTags: only } : {}),
      includeSuperseded: false,
      limit: 120,
    }),
    deps.store.listMentalModels(input.bankId, input.tenantId),
  ]);

  const groups: Array<{ scopeTags: string[]; units: MemoryUnit[] }> = [];
  for (const unit of unitPage.items) {
    // A custom store may not know `exactScopeTags`.
    if (only !== undefined && !sameScopeTags(unit.scopeTags, only)) continue;
    const group = groups.find((entry) => sameScopeTags(entry.scopeTags, unit.scopeTags));
    if (group) group.units.push(unit);
    else groups.push({ scopeTags: unit.scopeTags, units: [unit] });
  }

  for (const group of groups) {
    const entities = await entitiesOfGroup(deps.store, input.bankId, group.units);
    const counts = await consolidateGroup(
      input,
      bank,
      {
        ...group,
        entities,
        existingModels: existingModels.filter(
          (model) => model.scopeTags != null && sameScopeTags(model.scopeTags, group.scopeTags),
        ),
      },
      deps,
    );
    totals.entitiesUpdated += counts.entitiesUpdated;
    totals.supersededCount += counts.supersededCount;
    totals.mentalModelsUpdated += counts.mentalModelsUpdated;
  }
  return { bankId: input.bankId, queued: false, ...totals };
}

/** The entities these units mention, under the names these units use. */
async function entitiesOfGroup(
  store: MemoryStore,
  bankId: string,
  units: readonly MemoryUnit[],
): Promise<MemoryEntity[]> {
  const unitIds = units.map((unit) => unit.id);
  if (store.entityMentions && store.getEntitiesByIds) {
    const mentions = await store.entityMentions({ bankId, unitIds });
    const ids = [...new Set(mentions.map((mention) => mention.entityId))];
    return (await store.getEntitiesByIds(bankId, ids))
      .map((entity) => entityAsMentioned(entity, mentions))
      .filter((entity): entity is MemoryEntity => entity !== null);
  }
  const names = new Set([...(await store.getUnitEntityNames(bankId, unitIds)).values()].flat());
  return (await store.listEntities(bankId))
    .filter((entity) => names.has(entity.canonicalName))
    .map((entity) => ({ ...entity, aliases: [] }));
}

async function consolidateGroup(
  input: ConsolidateInput,
  bank: MemoryBank,
  group: {
    scopeTags: string[];
    units: MemoryUnit[];
    entities: MemoryEntity[];
    existingModels: MemoryMentalModel[];
  },
  deps: ConsolidateDeps,
): Promise<Counts> {
  const { units: activeUnits, entities, existingModels, scopeTags } = group;
  let supersededCount = 0;
  let entitiesUpdated = 0;
  let mentalModelsUpdated = 0;

  // Deterministic pass: if multiple active units share a non-null `key`, newest supersedes older.
  const byKey = new Map<string, typeof activeUnits>();
  for (const unit of activeUnits) {
    if (!unit.key) continue;
    const list = byKey.get(unit.key) ?? [];
    list.push(unit);
    byKey.set(unit.key, list);
  }
  const supersededIds = new Set<string>();
  const deterministicLinks: Parameters<MemoryStore['insertLinks']>[0] = [];
  for (const group of byKey.values()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
    const newest = sorted[0];
    if (!newest) continue;
    for (const older of sorted.slice(1)) {
      await deps.store.supersedeUnit(input.bankId, older.id, newest.id, newest.occurredAt);
      await deps.vectorIndex?.markSuperseded?.(input.bankId, older.id);
      deterministicLinks.push({
        id: randomUUID(),
        bankId: input.bankId,
        fromUnitId: newest.id,
        toUnitId: older.id,
        linkType: 'supersedes',
        weight: 1.0,
      });
      supersededIds.add(older.id);
      supersededCount++;
    }
  }
  if (deterministicLinks.length > 0) await deps.store.insertLinks(deterministicLinks);

  const remainingUnits = activeUnits.filter((unit) => !supersededIds.has(unit.id));
  if (!deps.modelProvider || remainingUnits.length === 0) {
    return { entitiesUpdated, supersededCount, mentalModelsUpdated };
  }

  const unitIdSet = new Set(remainingUnits.map((u) => u.id));
  const unitById = new Map(remainingUnits.map((u) => [u.id, u]));
  const entityIdSet = new Set(entities.map((e) => e.id));

  const payload = {
    units: remainingUnits.slice(0, 80).map((u) => ({
      id: u.id,
      kind: u.kind,
      occurredAt: u.occurredAt,
      content: u.content,
      context: u.context,
    })),
    entities: entities.slice(0, 40).map((e) => ({
      id: e.id,
      name: e.canonicalName,
      type: e.entityType,
      summary: e.summary,
      mentions: e.mentionCount,
    })),
    existingMentalModels: existingModels.map((m) => ({
      key: m.key,
      title: m.title,
      content: m.content,
      autoRefresh: m.autoRefresh,
    })),
    requestedMentalModelKeys: input.mentalModelKeys ?? [],
  };

  const turn = await deps.modelProvider.runTurn({
    system: buildConsolidationPrompt(bank.mission),
    messages: [{ role: 'user', content: JSON.stringify(payload, null, 2) }],
    tools: [],
    sink: NOOP_SINK,
    ...(deps.modelId !== undefined ? { model: deps.modelId } : {}),
  });

  if (deps.onUsage) {
    const usedModel = turn.modelId ?? deps.modelId;
    await deps.onUsage({
      feature: 'memory_consolidate',
      actorRef: input.actorRef ?? null,
      tenantId: bank.tenantId,
      bankId: input.bankId,
      ...(usedModel !== undefined ? { modelId: usedModel } : {}),
      inputTokens: turn.usage.inputTokens,
      outputTokens: turn.usage.outputTokens,
      ...(turn.costUsd !== undefined ? { costUsd: turn.costUsd } : {}),
    });
  }

  const parsed = parseJsonObject(turn.text);
  if (!parsed) {
    return { entitiesUpdated, supersededCount, mentalModelsUpdated };
  }

  // 1. Apply semantic supersessions
  const rawSupersedes = Array.isArray(parsed.supersedes) ? parsed.supersedes : [];
  const semanticLinks: Parameters<MemoryStore['insertLinks']>[0] = [];
  for (const item of rawSupersedes) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const olderId = typeof obj.olderUnitId === 'string' ? obj.olderUnitId : '';
    const newerId = typeof obj.newerUnitId === 'string' ? obj.newerUnitId : '';
    if (!olderId || !newerId || olderId === newerId) continue;
    if (!unitIdSet.has(olderId) || !unitIdSet.has(newerId)) continue;
    if (supersededIds.has(olderId)) continue;

    const newerUnit = unitById.get(newerId);
    const validUntil = newerUnit?.occurredAt ?? new Date().toISOString();
    await deps.store.supersedeUnit(input.bankId, olderId, newerId, validUntil);
    await deps.vectorIndex?.markSuperseded?.(input.bankId, olderId);
    semanticLinks.push({
      id: randomUUID(),
      bankId: input.bankId,
      fromUnitId: newerId,
      toUnitId: olderId,
      linkType: 'supersedes',
      weight: 1.0,
    });
    supersededIds.add(olderId);
    supersededCount++;
  }
  if (semanticLinks.length > 0) await deps.store.insertLinks(semanticLinks);

  // 2. Apply entity summaries
  // A summary has no tags of its own, so only untagged facts may write one.
  const rawEntitySummaries =
    scopeTags.length === 0 && Array.isArray(parsed.entitySummaries) ? parsed.entitySummaries : [];
  for (const item of rawEntitySummaries) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const entityId = typeof obj.entityId === 'string' ? obj.entityId : '';
    const summary = typeof obj.summary === 'string' ? obj.summary.trim() : '';
    if (!entityId || !summary || !entityIdSet.has(entityId)) continue;
    await deps.store.updateEntitySummary(input.bankId, entityId, summary);
    entitiesUpdated++;
  }

  // 3. Upsert refreshed mental models (respecting `autoRefresh: false` on existing models unless explicitly requested)
  const existingByKey = new Map(existingModels.map((m) => [m.key, m]));
  const requestedKeys = input.mentalModelKeys ? new Set(input.mentalModelKeys) : null;
  const rawModels = Array.isArray(parsed.mentalModels) ? parsed.mentalModels : [];

  const toSave: Array<{
    key: string;
    title: string;
    content: string;
    confidence: number;
    sourceUnitIds: string[];
  }> = [];

  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const key = typeof obj.key === 'string' ? obj.key.trim() : '';
    const title = typeof obj.title === 'string' ? obj.title.trim() : '';
    const content = typeof obj.content === 'string' ? obj.content.trim() : '';
    if (!key || !title || !content) continue;

    const prev = existingByKey.get(key);
    if (prev && !prev.autoRefresh && !requestedKeys?.has(key)) {
      continue;
    }

    const sourceUnitIds = Array.isArray(obj.sourceUnitIds)
      ? obj.sourceUnitIds.filter((id): id is string => typeof id === 'string' && unitIdSet.has(id))
      : [];
    const confidence = Number(obj.confidence);
    toSave.push({
      key,
      title,
      content,
      confidence: Number.isFinite(confidence) ? Math.max(0.05, Math.min(1, confidence)) : 0.8,
      sourceUnitIds,
    });
  }

  let modelVectors: number[][] = [];
  if (toSave.length > 0 && deps.embedder) {
    const provider = await deps.embedder();
    if (provider) {
      const embedded = await embedCountingUsage(
        provider,
        toSave.map((m) => `${m.title}: ${m.content}`),
      );
      modelVectors = embedded.vectors;
      if (embedded.usage && deps.onUsage) {
        await deps.onUsage({
          feature: 'memory_embed',
          actorRef: input.actorRef ?? null,
          tenantId: bank.tenantId,
          bankId: input.bankId,
          ...(embedded.usage.modelId !== undefined ? { modelId: embedded.usage.modelId } : {}),
          inputTokens: embedded.usage.inputTokens,
          outputTokens: 0,
        });
      }
    }
  }

  const now = new Date().toISOString();
  for (let i = 0; i < toSave.length; i++) {
    const item = toSave[i];
    if (!item) continue;
    await deps.store.upsertMentalModel({
      id: randomUUID(),
      bankId: input.bankId,
      tenantId: bank.tenantId,
      key: item.key,
      title: item.title,
      content: item.content,
      confidence: item.confidence,
      sourceUnitIds: item.sourceUnitIds,
      embedding: modelVectors[i] ?? null,
      embeddingModel: modelVectors[i] ? (deps.embeddingModel?.() ?? null) : null,
      autoRefresh: true,
      scopeTags,
      lastRefreshedAt: now,
    });
    mentalModelsUpdated++;
  }

  return { entitiesUpdated, supersededCount, mentalModelsUpdated };
}
