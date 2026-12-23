import type { ModelProvider } from '../spi/model-provider.js';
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
  /**
   * The vector, when the engine stores it on the unit (`vectorIndex: 'scan'`). With a vector index
   * (pgvector, a custom one) it lives there and this is `null`.
   */
  embedding: number[] | null;
  /** The embedding model that produced this unit's vector (`null` = not embedded). */
  embeddingModel: string | null;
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

/** A name one unit uses for an entity. Which units use a name decides who may see it. */
export interface MemoryEntityMention {
  entityId: string;
  unitId: string;
  name: string;
  /** `name` as names are compared (see `normalizeEntityName`). */
  normalized: string;
  /** The name in the fact itself, not an alias given beside it. */
  primary: boolean;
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
  /** The model that produced `embedding`; recall skips it when the engine now uses another. */
  embeddingModel?: string | null;
  autoRefresh: boolean;
  /**
   * The tags of the units it was built from; recall applies the caller's `scopeFilter` to them, like
   * a unit's. Omitted on a write = `[]`, bank-wide. `null` = built before models carried tags, from
   * units of unknown tags: only `scopeFilter: 'all'` shows it, until consolidation rewrites it.
   */
  scopeTags?: string[] | null;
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

/** The extraction model did not answer with usable JSON, even when asked again. */
export class MemoryExtractionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryExtractionError';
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
   * What came right before `content` (the previous messages), so a reply like "yes, the second one"
   * can be understood. The extraction model reads it but takes no facts from it.
   */
  precedingText?: string;
  /**
   * Stable container id (e.g. `thread:<id>` or `meeting:<id>`). Re-retaining with the same
   * `documentId` replaces previously extracted units for that document (Hindsight upsert pattern).
   */
  documentId?: string | null;
  /** Optional idempotency key to skip duplicate extraction on retries. */
  idempotencyKey?: string | null;
  occurredAt?: string | Date;
  /** Defaults to `{ type: 'document' }` with a `documentId`, else `{ type: 'manual' }`. */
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
  /** Trigger background consolidation after extraction finishes (default `true` when queued,
   * `false` when it runs inline). */
  consolidate?: boolean;
}

/**
 * A fact written as-is, without the extraction model: what a person (or a tool) states
 * explicitly ("lembra que sou alérgica a dipirona"), or memory imported from another system.
 *
 * Keyed: a new `remember` with the same `key` and the same `scopeTags` SUPERSEDES the previous
 * one (`validUntil` / `supersededBy`) — recall only returns
 * the newest, and `includeSuperseded` lists the history.
 */
export interface RememberInput {
  bankId: string;
  tenantId?: string | null;
  /** Stable subject of the fact (e.g. `alergia`, `horario_preferido`). */
  key: string;
  content: string;
  /** Short origin summary shown next to the fact. */
  context?: string | null;
  /** Defaults to `'world'`. */
  kind?: MemoryNetwork;
  scopeTags?: string[];
  /** Defaults to `{ type: 'manual' }`. */
  source?: RetainSource;
  documentId?: string | null;
  actorRef?: string | null;
  occurredAt?: string | Date;
  pinned?: boolean;
  confidence?: number;
  /** Optional bank metadata auto-created if the bank does not exist yet. */
  bank?: Omit<UpsertMemoryBankInput, 'id' | 'tenantId'>;
}

export interface RememberResult {
  unit: MemoryUnit;
  /** The unit this one replaced (same key and scope tags), if any. */
  superseded: MemoryUnit | null;
  /** `true` when the same content was already the current fact: nothing was written. */
  unchanged: boolean;
}

export interface RetainFileInput
  extends Omit<RetainInput, 'content' | 'precedingText' | 'documentId' | 'source'> {
  /** Stable id of the file: retaining it again replaces the file and its facts. Default: new. */
  id?: string;
  name: string;
  contentType: string;
  bytes: Uint8Array;
}

export interface RetainFileResult extends RetainResult {
  fileId: string;
  /** `source.id` of its facts, what `openFile` takes: `file:<fileId>`. */
  sourceId: string;
}

export interface OpenFileInput {
  bankId: string;
  tenantId?: string | null;
  /** `sourceId` of a recalled fact, or `file:<fileId>`. */
  sourceId: string;
  /** Fail-closed, like `recall`: omitted, only files without tags. */
  scopeFilter?: RecallScope;
}

/** A file could not become memories: nothing can read its type, or it has no text. */
export class MemoryFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryFileError';
  }
}

export interface PersonMemories {
  units: MemoryUnit[];
  mentalModels: MemoryMentalModel[];
  files: import('./files.js').MemoryFile[];
}

export interface ErasePersonResult {
  banks: number;
  units: number;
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

/**
 * What a recall may see. Omitted: only untagged (bank-wide) units, the same as `{}`. `'all'`: every
 * unit whatever its tags — for a reader allowed to see the whole bank (an admin screen, a job).
 */
export type RecallScope = RecallScopeFilter | 'all';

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
  /** Fail-closed: omitted, tagged units are hidden. See {@link RecallScope}. */
  scopeFilter?: RecallScope;
  timeRange?: RecallTimeRange;
  includeSuperseded?: boolean;
  limit?: number;
  maxTokens?: number;
  /** Rerank or not, whatever the `budget`. `true` needs a `reranker`. */
  rerank?: boolean;
  /**
   * How long to search, in milliseconds. A leg (meaning, text, time) still running then is left out
   * and named in `timedOut`; the others answer. Following
   * the entity graph, loading and reranking come on top.
   */
  timeoutMs?: number;
  actorRef?: string | null;
}

/** The searches a `timeoutMs` can cut short. */
export type RecallLeg = 'semantic' | 'lexical' | 'temporal';

/** What `memory.maintain()` covers. */
export interface MaintainInput {
  /** Only this bank. */
  bankId?: string;
  /** Consolidate the banks with a fact this recent. Default 24, for a daily run. */
  changedWithinHours?: number;
}

export interface MaintainResult {
  reembedded: number;
  mentalModels: number;
  /** Banks consolidated. */
  consolidated: string[];
  /** Banks whose consolidation failed; the error is logged. */
  failed: string[];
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
  /** The searches left out because `timeoutMs` ran out. Empty when everything answered. */
  timedOut: RecallLeg[];
}

export interface ReflectInput {
  bankId: string;
  tenantId?: string | null;
  query: string;
  budget?: MemoryBudget;
  /** Fail-closed: omitted, tagged units are hidden. See {@link RecallScope}. */
  scopeFilter?: RecallScope;
  timeRange?: RecallTimeRange;
  maxTokens?: number;
  /** As in `recall`: how long to search. The answer is written with what was found by then. */
  timeoutMs?: number;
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
  /**
   * Only the units with exactly these tags (`[]` = the untagged ones). Omitted: every group of tags
   * among the bank's most recent units, one model call each.
   */
  scopeTags?: string[];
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
  /** A document, with every part of it. */
  documentId?: string;
  /**
   * When forgetting single units (`unitId`) that were extracted from a document (a conversation,
   * a meeting), remember that they were forgotten so a later `retain` of the SAME document does
   * not extract them again. Default `true`. Only a hash and the vector are kept — never the text.
   */
  suppress?: boolean;
}

/**
 * A forgotten fact of a document: re-retaining the document skips facts matching it (same
 * normalized text, or a vector this close). Holds no text — only a hash and the vector.
 */
export interface MemorySuppression {
  bankId: string;
  documentId: string;
  contentHash: string;
  scopeTags: string[];
  embedding: number[] | null;
  embeddingModel: string | null;
  createdAt: string;
}

/** A unit reference across banks (what tag-wide operations touch). */
export interface MemoryUnitRef {
  bankId: string;
  id: string;
}

export interface RetagInput {
  /** Limit to one bank; omitted = every bank. */
  bankId?: string;
  /** The tag to replace (exact). */
  from: string;
  to: string;
  /** Also move `actorRef` of the retagged units from one actor to another (an account split). */
  actorRef?: { from: string; to: string };
}

export interface ForgetByTagInput {
  /** Limit to one bank; omitted = every bank. */
  bankId?: string;
  tag: string;
}

export interface ListUnitsFilter {
  bankId: string;
  tenantId?: string | null;
  kind?: MemoryNetwork;
  documentId?: string;
  /** With `documentId`: also the units of its later parts (a long conversation is kept in parts). */
  documentParts?: boolean;
  /** Only units with exactly these tags, in any order (`[]` = untagged). */
  exactScopeTags?: readonly string[];
  /** Only units with this exact `key` (keyed facts written by `MemoryService.remember`). */
  key?: string;
  /** Only units from this source id. */
  sourceId?: string;
  includeSuperseded?: boolean;
  /** Omitted: no tag filter (an administrative read), unlike `recall`. */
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
/** Filters shared by the candidate legs of recall. */
export interface MemoryCandidateQuery {
  bankId: string;
  tenantId?: string | null | undefined;
  kinds: readonly MemoryNetwork[];
  includeSuperseded: boolean;
  scopeFilter?: RecallScopeFilter | undefined;
  limit: number;
  /** Time left for this leg. Recall stops waiting then; a store that can should stop the query. */
  timeoutMs?: number | undefined;
}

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
  /** Replaces a document's units; `removedIds` are the ids it deleted (to drop from a vector index). */
  replaceDocumentUnits(
    bankId: string,
    documentId: string,
    units: Array<Omit<MemoryUnit, 'createdAt' | 'updatedAt' | 'deletedAt'>>,
  ): Promise<{ units: MemoryUnit[]; removedIds: string[] }>;
  listUnits(filter: ListUnitsFilter): Promise<ListUnitsResult>;
  getUnitsByIds(bankId: string, ids: readonly string[]): Promise<MemoryUnit[]>;
  supersedeUnit(
    bankId: string,
    unitId: string,
    supersededByUnitId: string,
    validUntil: string,
  ): Promise<void>;
  /** Deletes the matching units; returns the deleted ids (to drop from a vector index). */
  deleteUnits(input: ForgetInput): Promise<string[]>;

  /**
   * Stamps units with the model of their vector; `embedding` is stored on the unit only when the
   * engine has no vector index (`'scan'`), otherwise pass `null`.
   */
  setUnitEmbeddings(
    bankId: string,
    items: ReadonlyArray<{ id: string; embedding: number[] | null; model: string | null }>,
  ): Promise<void>;
  /** Live units not embedded with `model` (stale or never embedded), oldest first — for `reembed`. */
  listUnitsForReembed(input: {
    model: string;
    bankId?: string | undefined;
    limit: number;
  }): Promise<MemoryUnit[]>;

  /** Units carrying `tag` (all banks unless `bankId`). Needed by `forgetByTag`. */
  unitRefsByTag?(input: ForgetByTagInput): Promise<MemoryUnitRef[]>;
  /** Replaces a tag on every unit carrying it; returns the touched units. Needed by `retag`. */
  retagUnits?(input: RetagInput): Promise<MemoryUnit[]>;
  /** Moves everything of a bank to a new id. Needed by `renameBank`. */
  renameBank?(from: string, to: string): Promise<boolean>;
  /** Forgotten-fact suppressions (see {@link MemorySuppression}). */
  recordSuppressions?(rows: readonly Omit<MemorySuppression, 'createdAt'>[]): Promise<void>;
  listSuppressions?(bankId: string, documentId: string): Promise<MemorySuppression[]>;
  /** Drops the suppressions carrying `tag` (erasure). */
  deleteSuppressionsByTag?(input: ForgetByTagInput): Promise<number>;
  /**
   * OPTIONAL database-side candidate selection for recall. A store that implements these lets
   * recall rank only the matches instead of the bank's most recent units.
   * `lexicalCandidateIds` returns `null` when the store cannot search text (e.g. SQLite).
   */
  lexicalCandidateIds?(
    input: MemoryCandidateQuery & { terms: readonly string[] },
  ): Promise<string[] | null>;
  /** Units inside the time range, plus pinned units. */
  temporalCandidateIds?(
    input: MemoryCandidateQuery & { from?: string | undefined; to?: string | undefined },
  ): Promise<string[]>;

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
    entries: Array<{
      unitId: string;
      entityId: string;
      role?: string;
      /** The names the unit uses for the entity, the one in the fact first (default: its name). */
      names?: readonly string[];
    }>,
  ): Promise<void>;
  getUnitEntityNames(bankId: string, unitIds: readonly string[]): Promise<Map<string, string[]>>;
  /** Units mentioning these entities. With `candidates`: the newest that pass its filters. */
  getUnitIdsByEntityIds(
    bankId: string,
    entityIds: readonly string[],
    candidates?: MemoryCandidateQuery,
  ): Promise<string[]>;
  /**
   * Units that share entities with `seedUnitIds`, with a score that is higher the more they share
   * and the rarer those entities are. Lets recall follow what the question resembles to what it is
   * about, without the question naming anyone.
   */
  relatedUnitIds?(
    seedUnitIds: readonly string[],
    candidates: MemoryCandidateQuery,
  ): Promise<Map<string, number>>;

  insertLinks(links: Array<Omit<MemoryLink, 'createdAt'>>): Promise<void>;
  getLinkedUnitIds(
    bankId: string,
    seedUnitIds: readonly string[],
    maxHops?: number,
  ): Promise<Map<string, number>>;

  /** One model per (`bankId`, `key`, set of `scopeTags`). */
  upsertMentalModel(model: Omit<MemoryMentalModel, 'updatedAt'>): Promise<MemoryMentalModel>;
  listMentalModels(bankId: string, tenantId?: string | null): Promise<MemoryMentalModel[]>;
  /** Files behind memories. Needed for `memoryEngine.files`. */
  saveFile?(file: import('./files.js').MemoryFile): Promise<void>;
  listFiles?(filter: {
    bankId?: string;
    ids?: readonly string[];
    /** What the file store calls them. */
    refs?: readonly string[];
    tag?: string;
  }): Promise<import('./files.js').MemoryFile[]>;
  deleteFile?(bankId: string, id: string): Promise<void>;
  /** The models a caller may see, newest first: what recall ranks. */
  visibleMentalModels?(input: {
    bankId: string;
    tenantId?: string | null | undefined;
    scopeFilter?: RecallScopeFilter | undefined;
    limit: number;
  }): Promise<MemoryMentalModel[]>;
  /** Replaces vectors, skipping a model rewritten since it was read. Needed to `reembed` them. */
  setMentalModelEmbeddings?(
    bankId: string,
    items: ReadonlyArray<{
      id: string;
      updatedAt: string;
      embedding: number[] | null;
      model: string;
    }>,
  ): Promise<void>;
  /** Deletes the models with `key`: every audience's, or only the one with exactly `scopeTags`. */
  deleteMentalModel(
    bankId: string,
    key: string,
    scopeTags?: readonly string[] | null,
  ): Promise<boolean>;

  /**
   * The names units use for entities: those of `unitIds`, or the units a caller may see that use one
   * of `normalized`. A store without it is matched on canonical names only, from `listEntities`.
   */
  entityMentions?(input: {
    bankId: string;
    unitIds?: readonly string[];
    normalized?: readonly string[];
    tenantId?: string | null | undefined;
    scopeFilter?: RecallScopeFilter | undefined;
    includeSuperseded?: boolean;
    limit?: number;
  }): Promise<MemoryEntityMention[]>;
  getEntitiesByIds?(bankId: string, ids: readonly string[]): Promise<MemoryEntity[]>;
  /** Gives a bank without a tenant to `tenantId`; one that has a tenant keeps it. */
  claimBank?(bankId: string, tenantId: string): Promise<void>;
  /** Entities these units mention. Needed, with `pruneEntities`, to forget names too. */
  entityIdsOfUnits?(bankId: string, unitIds: readonly string[]): Promise<string[]>;
  /**
   * Of these entities, deletes those no unit mentions; the others keep only the names their
   * remaining units use, and lose their summary.
   */
  pruneEntities?(bankId: string, entityIds: readonly string[]): Promise<void>;
}

/** Configuration for `structuredMemory(...)` / `config/agent.ts` (`memoryEngine`). */
export interface MemoryEngineOptions {
  /** Store adapter or `'lucid'` / `'memory'`. Default: `'lucid'` when the agent's store is a Lucid one, else `'memory'`. */
  store?: 'lucid' | 'memory' | MemoryStore;
  /** Lucid connection for the Lucid store (default: the agent store's, else the app's default). */
  connection?: string;
  /** Optional database schema for `agent_memory_*` tables (Postgres/MySQL). */
  schema?: string;
  /**
   * Auto-create `agent_memory_*` tables on first use (default `true`). `false` also keeps the pgvector
   * index from running any DDL: create both in a migration (`ensureMemoryTables`,
   * `new PgvectorMemoryIndex(db).ensure()`).
   */
  autoCreateTables?: boolean;
  /**
   * Who embeds memories (default `'auto'`): the engine owns embeddings, like Hindsight — local ONNX
   * model when `@huggingface/transformers` is installed, `'openai'` / `'openrouter'` /
   * `{ provider: 'tei', url }`, your own `EmbeddingProvider`, or `false` to recall without
   * semantic search. See {@link import('./embeddings.js').MemoryEmbeddingsSetting}.
   */
  embeddings?: import('./embeddings.js').MemoryEmbeddingsSetting;
  /**
   * Where vectors live and how the semantic leg searches them (default `'auto'`: pgvector on
   * PostgreSQL, `'scan'` elsewhere). Pass a `MemoryVectorIndex` for Pinecone, Qdrant, etc.
   * See {@link import('./vector-index.js').MemoryVectorIndexSetting}.
   */
  vectorIndex?: import('./vector-index.js').MemoryVectorIndexSetting;
  /**
   * How the built-in pgvector index holds vectors: `'vector'` (default) or `'halfvec'`, half the
   * size and up to 4000 dimensions. On a bank that already has many vectors, create the new index
   * before switching: the app builds it when it starts otherwise.
   */
  vectorType?: import('./pgvector-index.js').PgvectorMemoryType;
  /** Model id in the agent's `ModelCatalog` used for fact/entity extraction & consolidation. */
  extractionModel?: string;
  /** Model id in the agent's `ModelCatalog` used for `reflect()`. */
  reflectionModel?: string;
  /**
   * Reorders `mid`/`high` recalls: `'local'` (a cross-encoder in this process) or any `Reranker`, such
   * as `HttpReranker`. With one, recall also follows the entities of the closest facts.
   */
  reranker?: import('./local-reranker.js').MemoryRerankerSetting;
  /**
   * How async `retain` / `consolidate` jobs are dispatched (mirrors `@adonis-agora/payments` & `@adonis-agora/flags`):
   * - `'auto'` (default): `@adonis-agora/durable` → `@adonisjs/queue` → `'in-process'`
   * - `'durable'`: requires `@adonis-agora/durable` (throws at boot if missing)
   * - `'queue'` (or `memoryDispatchers.queue({ queue, adapter, maxRetries, backoff })`): requires `@adonisjs/queue`
   * - `'in-process'`: in-process debounced timers (zero external dependencies)
   * - `'sync'`: execute inline without background queueing
   * - custom `MemoryJobDispatcher` (or factory) for BullMQ, pg-boss, SQS, etc.
   */
  dispatcher?: import('./dispatchers.js').MemoryDispatcherSetting;
  /** Default auto-retain mode for agents that opt into structured memory (default `'debounced'`). */
  autoRetain?: AutoRetainMode;
  /** Default debounce window in ms for conversation `retain` by `documentId` (default `30_000`). */
  debounceMs?: number;
  /**
   * Longest text, in characters, one extraction call reads (default `8000`). A longer `retain` is cut
   * between paragraphs or lines and extracted in several calls.
   */
  retainChunkSize?: number;
  /** Max facts extracted per retain chunk (default `25`). */
  maxExtractFacts?: number;
  /** Default token budget for `recall()` (default `1200`). */
  defaultMaxTokens?: number;
  /**
   * Keeps the files given to `memory.retainFile`: `memoryFiles.drive()`, `memoryFiles.media()` or a
   * `MemoryFileStore` of your own. Omitted: only their text is used.
   */
  files?: import('./files.js').MemoryFilesSetting;
  /** Text out of files, for `retainFile`. Default: text, HTML and JSON; register others (PDF…). */
  fileText?: import('../rag-media/text-extractor.js').TextExtractor;
  /** Where one person's memories are, for `memory.erasePerson(id)`. */
  person?: import('./person-erasure.js').MemoryPersonConfig;
  /** Erase a person when their account is deleted: `'authkit'`, or an event your app emits. */
  eraseOn?: import('./person-erasure.js').MemoryEraseOn;
  /** What else in the app memory follows: `memorySources.*`, or your own. */
  sources?: readonly import('./sources.js').MemorySource[];
  /** Optional direct LLM provider override (mainly for standalone usage and tests). */
  modelProvider?: ModelProvider;
  /** Optional Lucid runner override (for standalone usage and tests). */
  lucidDb?: LucidRawRunner;
  /** Optional usage callback (wired to `agent_token_usage` automatically by `AgentProvider`). */
  onUsage?: (event: MemoryUsageEvent) => void | Promise<void>;
}
