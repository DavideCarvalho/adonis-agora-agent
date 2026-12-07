import type { EmbeddingProvider } from '../spi/embedding-provider.js';
import type { ModelProvider } from '../spi/model-provider.js';
import type { Reranker } from '../spi/reranker.js';
import type { LucidRawRunner } from '../stores/lucid.js';

/** The three stored fact/observation networks (mental models live in their own table). */
export type MemoryNetwork = 'world' | 'experience' | 'observation';

/** All four recallable networks in Hindsight-style memory. */
export type RecallableNetwork = MemoryNetwork | 'mental_model';

export type MemoryBankKind = 'group' | 'project' | 'user' | 'agent' | 'custom';

export type MemoryEntityType = 'person' | 'project' | 'concept' | 'artifact' | 'org' | 'other';

export type MemoryLinkType = 'entity' | 'temporal' | 'causal' | 'supersedes' | 'supports';

export type MemorySourceType = 'thread' | 'meeting' | 'document' | 'manual' | 'system';

export type MemoryBudget = 'low' | 'mid' | 'high';

export type AutoRetainMode = 'debounced' | 'after_turn' | 'manual';

/** Optional personality/epistemic parameters that shape `reflect()` synthesis. */
export interface MemoryDisposition {
  /** 1..5 — how cautious/skeptical when weighing conflicting facts. */
  skepticism?: number;
  /** 1..5 — preference for literal evidence vs. broad inference. */
  literalism?: number;
  /** 1..5 — sensitivity to human/relational context in experiences. */
  empathy?: number;
}

/** One isolated memory bank (e.g. a research group, a project, a patient, or a user). */
export interface MemoryBank {
  id: string;
  tenantId: string | null;
  slug: string;
  name: string;
  kind: MemoryBankKind;
  mission: string | null;
  disposition: MemoryDisposition | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertMemoryBankInput {
  id: string;
  tenantId?: string | null;
  slug?: string;
  name?: string;
  kind?: MemoryBankKind;
  mission?: string | null;
  disposition?: MemoryDisposition | null;
  metadata?: Record<string, unknown>;
}

/** One atomic unit of memory with bitemporal tracking and fail-closed scope tags. */
export interface MemoryUnit {
  id: string;
  bankId: string;
  tenantId: string | null;
  kind: MemoryNetwork;
  /** Stable optional key for keyed overrides/upserts (bridges with legacy `MemoryRecord.key`). */
  key: string | null;
  content: string;
  /** Short origin summary (e.g. "Reunião de 07/12 · #projeto-tese"). */
  context: string | null;
  /** Hard isolation tags (e.g. `["channel:geral"]`, `["project:p1"]`). Empty = bank-wide. */
  scopeTags: string[];
  sourceType: MemorySourceType;
  sourceId: string | null;
  /** Stable container id for Hindsight-style upserts (e.g. `thread:<id>` or `meeting:<id>`). */
  documentId: string | null;
  actorRef: string | null;
  /** When the remembered event actually happened (ISO-8601). */
  occurredAt: string;
  /** When the memory engine recorded it (ISO-8601). */
  observedAt: string;
  /** Start of fact validity (ISO-8601). */
  validFrom: string;
  /** End of fact validity when superseded/invalidated; `null` = currently valid. */
  validUntil: string | null;
  /** Id of the newer unit that superseded this one. */
  supersededBy: string | null;
  confidence: number;
  pinned: boolean;
  embedding: number[] | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface MemoryEntity {
  id: string;
  bankId: string;
  tenantId: string | null;
  canonicalName: string;
  entityType: MemoryEntityType;
  aliases: string[];
  summary: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  mentionCount: number;
}

export interface MemoryLink {
  id: string;
  bankId: string;
  fromUnitId: string;
  toUnitId: string;
  linkType: MemoryLinkType;
  weight: number;
  createdAt: string;
}

/** Consolidated high-level belief / mental model backed by traceable unit ids. */
export interface MemoryMentalModel {
  id: string;
  bankId: string;
  tenantId: string | null;
  key: string;
  title: string;
  content: string;
  confidence: number;
  sourceUnitIds: string[];
  embedding: number[] | null;
  autoRefresh: boolean;
  lastRefreshedAt: string;
  updatedAt: string;
}

export interface MemoryBankStats {
  bank: MemoryBank;
  unitCounts: {
    total: number;
    world: number;
    experience: number;
    observation: number;
    superseded: number;
  };
  entityCount: number;
  mentalModelCount: number;
  lastObservedAt: string | null;
}

/** Fail-closed error thrown when a bank id or required scope boundary is missing. */
export class MemoryScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryScopeError';
  }
}

export interface RetainSource {
  type: MemorySourceType;
  id?: string | null;
  label?: string | null;
}

export interface RetainInput {
  bankId: string;
  tenantId?: string | null;
  /** Raw text or formatted chronological conversation to extract memories from. */
  content: string;
  /**
   * Stable container id (e.g. `thread:<id>` or `meeting:<id>`). Re-retaining with the same
   * `documentId` replaces previously extracted units for that document (Hindsight upsert pattern).
   */
  documentId?: string | null;
  /** Optional idempotency key to skip duplicate extraction on retries. */
  idempotencyKey?: string | null;
  occurredAt?: string | Date;
  source?: RetainSource;
  /**
   * Hard isolation tags attached to every extracted unit (e.g. `["channel:privado"]`).
   * Callers without matching allowed tags cannot recall these units.
   */
  scopeTags?: string[];
  /** Actor who pays for extraction/embedding tokens in the usage ledger. */
  actorRef?: string | null;
  /** Optional bank metadata auto-created if the bank does not exist yet. */
  bank?: Omit<UpsertMemoryBankInput, 'id' | 'tenantId'>;
  /** Run extraction inline (`false`) or enqueue via durable workflow (`true`, default when durable is wired). */
  async?: boolean;
  /** Optional debounce window (ms) when dispatched asynchronously by `documentId`. */
  debounceMs?: number;
  /** Trigger background consolidation after extraction finishes (default `true`). */
  consolidate?: boolean;
}

export interface RetainResult {
  bankId: string;
  documentId: string | null;
  queued: boolean;
  runId?: string;
  skipped?: boolean;
  unitsCreated: number;
  entitiesTouched: number;
  linksCreated: number;
  units: MemoryUnit[];
}

export interface RecallScopeFilter {
  /**
   * Hard allow-list of scope tags the caller may see. Units with empty `scopeTags` are bank-wide
   * and visible unless `strictTagsOnly` is true; units WITH `scopeTags` require at least one tag
   * to be in `allowedTags` (and none in `deniedTags`).
   */
  allowedTags?: readonly string[];
  deniedTags?: readonly string[];
  /** When true, even bank-wide (untagged) units are excluded unless matched by `allowedTags`. */
  strictTagsOnly?: boolean;
}

export interface RecallTimeRange {
  from?: string | Date;
  to?: string | Date;
}

export interface RecallInput {
  bankId: string;
  tenantId?: string | null;
  query: string;
  budget?: MemoryBudget;
  kinds?: readonly RecallableNetwork[];
  scopeFilter?: RecallScopeFilter;
  timeRange?: RecallTimeRange;
  includeSuperseded?: boolean;
  limit?: number;
  maxTokens?: number;
  actorRef?: string | null;
}

export interface RecallChannelScores {
  semantic: number;
  lexical: number;
  graph: number;
  temporal: number;
  rrf: number;
  rerank?: number;
}

export interface RecallHit {
  type: 'unit' | 'mental_model';
  id: string;
  kind: RecallableNetwork;
  content: string;
  context: string | null;
  occurredAt: string;
  validUntil: string | null;
  supersededBy: string | null;
  confidence: number;
  sourceType: MemorySourceType | 'mental_model';
  sourceId: string | null;
  scopeTags: string[];
  entities: string[];
  scores: RecallChannelScores;
}

export interface RecallResult {
  bankId: string;
  query: string;
  budget: MemoryBudget;
  inferredTimeRange: { from?: string; to?: string } | null;
  matchedEntities: MemoryEntity[];
  hits: RecallHit[];
  totalCandidates: number;
  truncatedByTokens: boolean;
}

export interface ReflectInput {
  bankId: string;
  tenantId?: string | null;
  query: string;
  budget?: MemoryBudget;
  scopeFilter?: RecallScopeFilter;
  timeRange?: RecallTimeRange;
  maxTokens?: number;
  actorRef?: string | null;
}

export interface ReflectCitation {
  id: string;
  type: 'unit' | 'mental_model';
  kind: RecallableNetwork;
  content: string;
  occurredAt: string;
  sourceType: MemorySourceType | 'mental_model';
  sourceId: string | null;
}

export interface ReflectResult {
  bankId: string;
  answer: string;
  citations: ReflectCitation[];
  recall: RecallResult;
}

export interface ConsolidateInput {
  bankId: string;
  tenantId?: string | null;
  actorRef?: string | null;
  /** Optional explicit mental-model keys to refresh. */
  mentalModelKeys?: string[];
  async?: boolean;
}

export interface ConsolidateResult {
  bankId: string;
  queued: boolean;
  runId?: string;
  entitiesUpdated: number;
  supersededCount: number;
  mentalModelsUpdated: number;
}

export interface ForgetInput {
  bankId: string;
  tenantId?: string | null;
  unitId?: string;
  sourceId?: string;
  documentId?: string;
}

export interface ListUnitsFilter {
  bankId: string;
  tenantId?: string | null;
  kind?: MemoryNetwork;
  includeSuperseded?: boolean;
  scopeFilter?: RecallScopeFilter;
  query?: string;
  limit?: number;
  offset?: number;
}

export interface ListUnitsResult {
  items: MemoryUnit[];
  total: number;
}

export interface MemoryUsageEvent {
  feature: 'memory_retain' | 'memory_consolidate' | 'memory_reflect' | 'memory_embed';
  actorRef: string | null;
  tenantId: string | null;
  bankId: string;
  modelId?: string;
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
}

/** Persistence contract implemented by both `InMemoryMemoryStore` and `LucidMemoryStore`. */
export interface MemoryStore {
  upsertBank(input: UpsertMemoryBankInput): Promise<MemoryBank>;
  getBank(bankId: string, tenantId?: string | null): Promise<MemoryBank | null>;
  listBanks(filter?: { tenantId?: string | null }): Promise<MemoryBankStats[]>;
  purgeBank(bankId: string, tenantId?: string | null): Promise<boolean>;

  hasIngested(bankId: string, idempotencyKey: string): Promise<boolean>;
  recordIngest(bankId: string, idempotencyKey: string, documentId: string | null): Promise<void>;

  insertUnits(
    units: Array<Omit<MemoryUnit, 'createdAt' | 'updatedAt' | 'deletedAt'>>,
  ): Promise<MemoryUnit[]>;
  replaceDocumentUnits(
    bankId: string,
    documentId: string,
    units: Array<Omit<MemoryUnit, 'createdAt' | 'updatedAt' | 'deletedAt'>>,
  ): Promise<MemoryUnit[]>;
  listUnits(filter: ListUnitsFilter): Promise<ListUnitsResult>;
  getUnitsByIds(bankId: string, ids: readonly string[]): Promise<MemoryUnit[]>;
  supersedeUnit(
    bankId: string,
    unitId: string,
    supersededByUnitId: string,
    validUntil: string,
  ): Promise<void>;
  deleteUnits(input: ForgetInput): Promise<number>;

  upsertEntities(
    bankId: string,
    tenantId: string | null,
    entities: Array<{
      canonicalName: string;
      entityType: MemoryEntityType;
      aliases?: string[];
      summary?: string | null;
      seenAt: string;
    }>,
  ): Promise<MemoryEntity[]>;
  listEntities(bankId: string, tenantId?: string | null): Promise<MemoryEntity[]>;
  updateEntitySummary(bankId: string, entityId: string, summary: string): Promise<void>;

  linkUnitEntities(
    bankId: string,
    entries: Array<{ unitId: string; entityId: string; role?: string }>,
  ): Promise<void>;
  getUnitEntityNames(bankId: string, unitIds: readonly string[]): Promise<Map<string, string[]>>;
  getUnitIdsByEntityIds(bankId: string, entityIds: readonly string[]): Promise<string[]>;

  insertLinks(links: Array<Omit<MemoryLink, 'createdAt'>>): Promise<void>;
  getLinkedUnitIds(
    bankId: string,
    seedUnitIds: readonly string[],
    maxHops?: number,
  ): Promise<Map<string, number>>;

  upsertMentalModel(model: Omit<MemoryMentalModel, 'updatedAt'>): Promise<MemoryMentalModel>;
  listMentalModels(bankId: string, tenantId?: string | null): Promise<MemoryMentalModel[]>;
  deleteMentalModel(bankId: string, key: string): Promise<boolean>;
}

/** Configuration for `structuredMemory(...)` / `config/agent.ts` (`memoryEngine`). */
export interface MemoryEngineOptions {
  /** Store adapter or `'lucid'` / `'memory'`. Default: `'lucid'` when Lucid is configured, else `'memory'`. */
  store?: 'lucid' | 'memory' | MemoryStore;
  /** Optional Lucid connection name when `store: 'lucid'` (defaults to the agent's connection). */
  connection?: string;
  /** Optional database schema for `agent_memory_*` tables (Postgres/MySQL). */
  schema?: string;
  /** Auto-create `agent_memory_*` tables on first use (default `true`). */
  autoCreateTables?: boolean;
  /** Pluggable embedding provider (e.g. `openAiEmbeddings(...)` or custom ZDR embedder). */
  embedder?: EmbeddingProvider | (() => EmbeddingProvider | Promise<EmbeddingProvider>);
  /** Model id in the agent's `ModelCatalog` used for fact/entity extraction & consolidation. */
  extractionModel?: string;
  /** Model id in the agent's `ModelCatalog` used for `reflect()`. */
  reflectionModel?: string;
  /** Optional cross-encoder / HTTP reranker (e.g. `HttpReranker`) for `mid`/`high` recall budgets. */
  reranker?: Reranker;
  /**
   * How async `retain` / `consolidate` jobs are dispatched:
   * - `'inline'` (default when `@adonis-agora/durable` is not active): in-process debounced timers
   * - `'durable'` (auto when `durable: true` is active): `@adonis-agora/durable` workflows
   * - `'sync'`: execute inline without background queueing
   * - custom `MemoryJobDispatcher` (or factory) for BullMQ, `@adonisjs/queue`, pg-boss, SQS, etc.
   */
  dispatcher?: import('./dispatchers.js').MemoryDispatcherSetting;
  /**
   * Shorthand to opt into/out of `@adonis-agora/durable` workflows when `dispatcher` is not set.
   * Defaults to `true` only when the agent itself runs with `durable: true`, else `'inline'`.
   */
  durable?: boolean;
  /** Default auto-retain mode for agents that opt into structured memory (default `'debounced'`). */
  autoRetain?: AutoRetainMode;
  /** Default debounce window in ms for conversation `retain` by `documentId` (default `30_000`). */
  debounceMs?: number;
  /** Max facts extracted per retain chunk (default `25`). */
  maxExtractFacts?: number;
  /** Default token budget for `recall()` (default `1200`). */
  defaultMaxTokens?: number;
  /** Optional direct LLM provider override (mainly for standalone usage and tests). */
  modelProvider?: ModelProvider;
  /** Optional Lucid runner override (for standalone usage and tests). */
  lucidDb?: LucidRawRunner;
  /** Optional usage callback (wired to `agent_token_usage` automatically by `AgentProvider`). */
  onUsage?: (event: MemoryUsageEvent) => void | Promise<void>;
}
