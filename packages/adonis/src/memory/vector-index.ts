import type { MemoryNetwork, RecallScopeFilter } from './types.js';

/** One memory unit's vector, as the engine hands it to a {@link MemoryVectorIndex}. */
export interface MemoryVectorRecord {
  unitId: string;
  bankId: string;
  tenantId: string | null;
  kind: MemoryNetwork;
  scopeTags: readonly string[];
  /** The embedding model id (`local:Xenova/multilingual-e5-small`): only same-model vectors compare. */
  model: string;
  vector: number[];
}

/** A semantic search over one bank. */
export interface MemoryVectorQuery {
  bankId: string;
  /** `undefined` = any tenant; `null` = tenant-less units only. */
  tenantId?: string | null | undefined;
  kinds: readonly MemoryNetwork[];
  includeSuperseded: boolean;
  scopeFilter?: RecallScopeFilter | undefined;
  model: string;
  vector: number[];
  topK: number;
  /** Time left for this search. Recall stops waiting then; an index that can should stop it. */
  timeoutMs?: number | undefined;
}

export interface MemoryVectorHit {
  unitId: string;
  /** Similarity, higher is better (cosine similarity for the built-in pgvector index). */
  score: number;
}

/**
 * Where memory vectors live and how the semantic leg of `recall` finds the nearest ones — the
 * storage plug point. The engine ships {@link import('./pgvector-index.js').PgvectorMemoryIndex}
 * (vectors in the units table, HNSW per dimension); implement this interface to use Pinecone,
 * Qdrant, Turbopuffer, etc.
 *
 * Contract:
 * - The units table stays the source of truth. `search` returns unit ids; the engine loads them
 *   from the store and re-applies every filter (bank, tenant, kind, superseded, scope tags,
 *   deleted) before ranking. An index that cannot filter on something may ignore it and
 *   over-fetch — it can never leak a unit, only waste a slot.
 * - Pre-filtering in the index is still what keeps recall good: a scoped search over an index that
 *   ignores `scopeFilter` can return K vectors the caller is not allowed to see and nothing else.
 * - `remove` / `removeBank` are called when units are forgotten, replaced (document upsert) or a
 *   bank is purged. A missed removal leaves a dangling vector, which `search` results drop.
 */
export interface MemoryVectorIndex {
  /** Shown in logs and the console (`'pgvector'`, `'pinecone'`…). */
  readonly name: string;
  /** Create whatever the index needs. Called once at boot; must be idempotent. */
  ensure?(): Promise<void>;
  upsert(records: readonly MemoryVectorRecord[]): Promise<void>;
  remove(bankId: string, unitIds: readonly string[]): Promise<void>;
  removeBank(bankId: string): Promise<void>;
  /** Scope tags changed (`memory.retag`); an index that stores tags must update its copies. */
  retag?(
    records: ReadonlyArray<{ bankId: string; unitId: string; scopeTags: string[] }>,
  ): Promise<void>;
  /** A bank moved to a new id (`memory.renameBank`); an index keyed by bank must follow. */
  renameBank?(from: string, to: string): Promise<void>;
  /** Superseded units leave default recall; an index that stores validity can drop them here. */
  markSuperseded?(bankId: string, unitId: string): Promise<void>;
  search(query: MemoryVectorQuery): Promise<MemoryVectorHit[]>;
}

/**
 * The `vectorIndex` setting of `memoryEngine`:
 * - `'auto'` (default): `'pgvector'` when the store is Lucid on PostgreSQL, otherwise `'scan'`.
 * - `'pgvector'`: vectors in the units table + HNSW (fails at boot without the `vector` extension).
 * - `'scan'`: vectors stored as JSON on the unit; recall ranks the bank's 500 most recent units in
 *   process. Fine for SQLite, tests and small banks — older units are never semantically found.
 * - a {@link MemoryVectorIndex} for any other vector database.
 */
export type MemoryVectorIndexSetting = 'auto' | 'pgvector' | 'scan' | MemoryVectorIndex;
