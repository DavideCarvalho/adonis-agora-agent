import type { ApplicationService } from '@adonisjs/core/types';
import type {
  MediaAttachmentsOptions,
  MediaResumableLike,
  MediaStorageLike,
  MediaStoreLike,
} from '../media/media-attachment-staging.js';
import type { HybridRetrieverOptions } from '../rag/hybrid-retriever.js';
import type { IngestDocument } from '../rag/ingest.js';
import type {
  PgFullTextOptions,
  PgVectorColumns,
  PgVectorMetric,
  PgVectorStoreOptions,
} from '../rag/pg-vector-store.js';
import type { QdrantClientLike, QdrantMetric } from '../rag/qdrant-store.js';
import type { RedisStreamClient } from '../redis-stream-client.js';
import type { ActorDirectory } from '../spi/actor-directory.js';
import type { AgentStore } from '../spi/agent-store.js';
import type {
  AttachmentStagingDescription,
  AttachmentStagingStore,
} from '../spi/attachment-staging.js';
import type { EmbeddingProvider } from '../spi/embedding-provider.js';
import type { AgentGovernanceQueries } from '../spi/governance-queries.js';
import type { AgentPricingStore } from '../spi/pricing-store.js';
import type { Retriever } from '../spi/retriever.js';
import type { TokenStreamSink } from '../spi/token-stream-sink.js';
import { describeStackUse, refineLucidUse, type StackUse, stackUsesOf } from '../stack.js';
import type { LucidDatabaseLike } from './lucid.js';

/**
 * Runtime context a {@link StoreFactory} thunk receives when the agent provider builds the configured
 * store at boot. Carries the booted application so a driver can resolve a peer's service if it needs to.
 */
export interface StoreContext {
  app: ApplicationService;
  /**
   * The top-level `schema` of `config/agent.ts`: the database schema every SQL-backed piece puts its
   * tables in unless it names its own. Absent → none (each connection's current schema).
   */
  schema?: string;
  /**
   * Built for another app's federated console, which only reads that app's tables: nothing is
   * created or altered (`autoCreateTables` is ignored).
   */
  readOnly?: boolean;
}

/** `autoCreateTables` as a factory passes it on: always off for a read-only (federated) reader. */
function autoCreateOf(own: boolean | undefined, ctx: StoreContext): { autoCreateTables?: boolean } {
  if (ctx.readOnly === true) return { autoCreateTables: false };
  return own === undefined ? {} : { autoCreateTables: own };
}

/** The schema a factory uses: its own `schema` option, else the config's top-level one. */
function schemaOf(own: string | undefined, ctx: StoreContext): { schema?: string } {
  const schema = own ?? ctx.schema;
  return schema === undefined ? {} : { schema };
}

/**
 * A configured agent store: a thunk the agent provider calls at boot to build the {@link AgentStore}.
 * Each factory lazily imports its peer dependency (`@adonisjs/lucid`) inside the thunk, so the driver
 * is only loaded when it is actually selected — keeping that package optional.
 */
export type StoreFactory = (ctx: StoreContext) => Promise<AgentStore>;

/**
 * Resolve the Lucid `Database` from the IoC container instead of `@adonisjs/lucid/services/db`'s
 * default export.
 *
 * The agent provider builds these store thunks during its own `boot()`, but `services/db` assigns its
 * default only inside `await app.booted(...)` — which runs after every provider's `boot()`. So at the
 * moment a thunk runs, that default is still `undefined` and `db.connection(...)` throws a `TypeError`,
 * failing the whole app boot. The `'lucid.db'` alias is registered in the database provider's
 * `register()` (which runs before any `boot()`) and is the exact binding `services/db` itself resolves,
 * so it is available here. Resolved lazily by string alias, so `@adonisjs/lucid` stays an optional peer.
 */
/**
 * The Lucid connection manager the factories resolve: a {@link LucidDatabaseLike} (usable directly as
 * the default connection) that also exposes `.connection(name)` for a named one.
 */
interface LucidConnectionManagerLike extends LucidDatabaseLike {
  connection(name?: string): LucidDatabaseLike;
}

async function resolveLucidDatabase(app: ApplicationService): Promise<LucidConnectionManagerLike> {
  return (await app.container.make('lucid.db')) as unknown as LucidConnectionManagerLike;
}

/**
 * Marker carrying a `stores.lucid()` factory's configured connection, so the provider can default
 * `pricingStore`/`governanceQueries` to the SAME Lucid connection as the main store. `null` means the
 * app's default connection (no `connection` was passed).
 */
const LUCID_STORE_CONNECTION = Symbol.for('@adonis-agora/agent:lucid-store-connection');
/** Marker carrying a `stores.lucid()` factory's own `schema` option, mirrored the same way. */
const LUCID_STORE_SCHEMA = Symbol.for('@adonis-agora/agent:lucid-store-schema');

function tagLucidStore(
  factory: StoreFactory,
  connection: string | undefined,
  schema: string | undefined,
): StoreFactory {
  Object.defineProperty(factory, LUCID_STORE_CONNECTION, {
    value: connection ?? null,
    enumerable: false,
  });
  Object.defineProperty(factory, LUCID_STORE_SCHEMA, { value: schema, enumerable: false });
  return factory;
}

/**
 * If `factory` is a `stores.lucid()` store factory with its own `schema`, that schema; otherwise
 * `undefined` (the provider then mirrors the config's top-level one, like every factory).
 */
export function lucidStoreSchema(factory: unknown): string | undefined {
  if (typeof factory !== 'function') return undefined;
  return (factory as unknown as Record<symbol, string | undefined>)[LUCID_STORE_SCHEMA];
}

/**
 * If `factory` is a `stores.lucid()` store factory, returns its connection (`null` = the app's default
 * connection); otherwise `undefined`. The provider uses this to mirror the main store's Lucid
 * connection when `pricingStore`/`governanceQueries` are left at their defaults.
 */
export function lucidStoreConnection(factory: unknown): string | null | undefined {
  if (typeof factory !== 'function') return undefined;
  const value = (factory as unknown as Record<symbol, unknown>)[LUCID_STORE_CONNECTION];
  return value === undefined ? undefined : (value as string | null);
}

/**
 * A built-in factory's stable identity across live config reloads: two `stores.lucid({ connection:
 * 'pg' })` thunks created by separate `configProvider` resolutions compare equal even though they are
 * different function objects, while a change of options compares unequal.
 */
const FACTORY_DESCRIPTOR = Symbol.for('@adonis-agora/agent:factory-descriptor');

function tagFactory<T extends (...args: never[]) => unknown>(factory: T, description: string): T {
  Object.defineProperty(factory, FACTORY_DESCRIPTOR, {
    value: description,
    enumerable: false,
    configurable: true,
  });
  return factory;
}

/** The descriptor of a built-in factory (`stores.*`, `pricingStores.*`, `governanceQueries.*`), if any. */
export function factoryDescriptorOf(factory: unknown): string | undefined {
  if (typeof factory !== 'function') return undefined;
  const value = (factory as unknown as Record<symbol, unknown>)[FACTORY_DESCRIPTOR];
  return typeof value === 'string' ? value : undefined;
}

/** Stable JSON for a factory's config options, with object keys sorted. */
function descriptorOptions(config: unknown): string {
  const sort = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sort);
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(
        Object.keys(value as Record<string, unknown>)
          .sort()
          .map((key) => [key, sort((value as Record<string, unknown>)[key])]),
      );
    }
    return value;
  };
  try {
    return JSON.stringify(sort(config ?? {}));
  } catch {
    return '[unserializable]';
  }
}

/** Options for the Lucid-backed persistent store. */
export interface LucidStoreConfig {
  /** Lucid connection name to use. Defaults to the `Database` default connection. */
  connection?: string;
  /**
   * Provision the agent tables on first use — the lib manages its own schema (the ecosystem
   * convention, mirroring durable/authz). Default `true`. Set `false` to run the published migration
   * instead. Governs the pricing store and governance read-model too, which share these tables.
   */
  autoCreateTables?: boolean;
  /**
   * The database schema (a Postgres schema, a MySQL database) the tables live in, e.g. `'agent'` →
   * `"agent"."agent_thread"`. Every statement names it — never `SET search_path`. Default: the
   * top-level `schema` of `config/agent.ts`, else none (the connection's current schema). Created at
   * boot when `autoCreateTables` is on. Refused on SQLite.
   */
  schema?: string;
}

/** Options for the in-memory store (single-process, non-durable). */
export type MemoryStoreConfig = Record<string, never>;

/**
 * The store factory namespace used in `config/agent.ts`:
 *
 * ```ts
 * import { defineConfig, stores } from '@adonis-agora/agent'
 *
 * export default defineConfig({
 *   store: 'lucid',
 *   stores: {
 *     memory: stores.memory(),
 *     lucid: stores.lucid({ connection: 'pg' }),
 *   },
 * })
 * ```
 *
 * Each factory returns a {@link StoreFactory} — a lazy thunk. Calling it in the config file costs
 * nothing; the peer dependency is only imported when the provider builds the selected store at boot.
 */
export const stores = {
  /** In-memory store — single-process, non-durable. Handy for tests and scratch/dev apps. */
  memory(_config: MemoryStoreConfig = {}): StoreFactory {
    return tagFactory(async () => {
      const { InMemoryAgentStore } = await import('../testing/in-memory-store.js');
      return new InMemoryAgentStore();
    }, 'stores:memory');
  },

  /** Persist threads/messages/tool-calls/usage in SQL via `@adonisjs/lucid`. */
  lucid(config: LucidStoreConfig = {}): StoreFactory {
    const factory: StoreFactory = async (ctx) => {
      const db = await resolveLucidDatabase(ctx.app);
      refineLucidUse(factory, db, config.connection, 'chat history');
      const { LucidAgentStore } = await import('./lucid.js');
      const client = (config.connection !== undefined
        ? db.connection(config.connection)
        : db) as unknown as LucidDatabaseLike;
      return new LucidAgentStore(client, {
        ...(config.autoCreateTables !== undefined
          ? { autoCreateTables: config.autoCreateTables }
          : {}),
        ...schemaOf(config.schema, ctx),
      });
    };
    // Tag with the connection and schema so the provider can mirror them for pricing/governance.
    describeStackUse(factory, sqlUse(config.connection, 'chat history'));
    return tagLucidStore(
      tagFactory(factory, `stores:lucid:${descriptorOptions(config)}`),
      config.connection,
      config.schema,
    );
  },
};

// ── Pricing factories ────────────────────────────────────────────────────────

/** Runtime context a {@link PricingFactory} thunk receives — the booted application. */
export type PricingContext = StoreContext;

/** A configured pricing store: a lazy thunk the agent provider calls at boot. */
export type PricingFactory = (
  ctx: PricingContext,
) => AgentPricingStore | Promise<AgentPricingStore>;

/** Options for the Lucid-backed pricing store. */
export interface LucidPricingConfig {
  /** Lucid connection name to use. Defaults to the `Database` default connection. */
  connection?: string;
  /**
   * Provision the shared agent tables on first use. Default `true` (the ecosystem convention) — this
   * is what lets a pricing seed run before the first agent run. Set `false` to run the migration.
   */
  autoCreateTables?: boolean;
  /**
   * The database schema (a Postgres schema, a MySQL database) the tables live in, e.g. `'agent'` →
   * `"agent"."agent_thread"`. Every statement names it — never `SET search_path`. Default: the
   * top-level `schema` of `config/agent.ts`, else none (the connection's current schema). Created at
   * boot when `autoCreateTables` is on. Refused on SQLite.
   */
  schema?: string;
}

/**
 * The pricing factory namespace used in `config/agent.ts`, mirroring {@link stores}:
 *
 * ```ts
 * export default defineConfig({
 *   pricingStore: pricingStores.lucid(),
 * })
 * ```
 *
 * Seed model prices once (e.g. in a command) with `seedModelPrices(store, [...])`.
 */
export const pricingStores = {
  /** In-memory pricing table — for tests and the offline demo. */
  memory(): PricingFactory {
    return tagFactory(async () => {
      const { InMemoryPricingStore } = await import('../testing/in-memory-pricing.js');
      return new InMemoryPricingStore();
    }, 'pricing:memory');
  },

  /** Persist per-model prices in SQL (the `agent_model_pricing` table) via `@adonisjs/lucid`. */
  lucid(config: LucidPricingConfig = {}): PricingFactory {
    const factory: PricingFactory = async (ctx) => {
      const db = await resolveLucidDatabase(ctx.app);
      refineLucidUse(factory, db, config.connection, 'model pricing');
      const { LucidPricingStore } = await import('./lucid-pricing.js');
      const client = (config.connection !== undefined
        ? db.connection(config.connection)
        : db) as unknown as LucidDatabaseLike;
      return new LucidPricingStore(client, {
        ...autoCreateOf(config.autoCreateTables, ctx),
        ...schemaOf(config.schema, ctx),
      });
    };
    return tagFactory(
      describeStackUse(factory, sqlUse(config.connection, 'model pricing')),
      `pricing:lucid:${descriptorOptions(config)}`,
    );
  },
};

// ── Governance-queries factories ─────────────────────────────────────────────

/**
 * Runtime context a {@link GovernanceQueriesFactory} thunk receives — the {@link StoreContext} plus the
 * already-resolved {@link AgentPricingStore} (when the app configured one), so the read-model prices its
 * cost rollups against the SAME live prices the loop's cost fold uses. The provider resolves pricing
 * first, then the governance queries, then passes it here (the way a store-reading factory is handed the
 * built store). `pricingStore` is absent when the app configured none → the read-model reports 0 cost.
 */
export interface GovernanceQueriesContext extends StoreContext {
  pricingStore?: AgentPricingStore;
}

/**
 * A configured governance read-model: a lazy thunk the agent provider calls at boot to build the
 * {@link AgentGovernanceQueries} the optional `/agent/governance/*` read routes serve from. Each factory
 * lazily imports its peer inside the thunk (like {@link stores}), so nothing loads until governance is
 * actually selected.
 */
export type GovernanceQueriesFactory = (
  ctx: GovernanceQueriesContext,
) => AgentGovernanceQueries | Promise<AgentGovernanceQueries>;

/** Options for the Lucid-backed governance read-model. */
export interface LucidGovernanceConfig {
  /** Lucid connection name to use. Defaults to the `Database` default connection. */
  connection?: string;
  /**
   * Provision the shared agent tables on first use. Default `true` (the ecosystem convention) — lets
   * the governance routes / dashboard answer on a fresh deploy before the first agent run. Set
   * `false` to run the migration.
   */
  autoCreateTables?: boolean;
  /**
   * The database schema (a Postgres schema, a MySQL database) the tables live in, e.g. `'agent'` →
   * `"agent"."agent_thread"`. Every statement names it — never `SET search_path`. Default: the
   * top-level `schema` of `config/agent.ts`, else none (the connection's current schema). Created at
   * boot when `autoCreateTables` is on. Refused on SQLite.
   */
  schema?: string;
}

/**
 * The governance-queries factory namespace used in `config/agent.ts`, mirroring {@link pricingStores}:
 *
 * ```ts
 * export default defineConfig({
 *   pricingStore: pricingStores.lucid(),
 *   governanceQueries: governanceQueries.lucid(),
 * })
 * ```
 *
 * The Lucid read-model aggregates the same five agent tables the store writes and prices cost against
 * the configured `pricingStore`; wiring it mounts the `/agent/governance/*` read routes.
 */
export const governanceQueries = {
  /** Aggregate the five agent tables in SQL via `@adonisjs/lucid`, priced against the pricing store. */
  lucid(config: LucidGovernanceConfig = {}): GovernanceQueriesFactory {
    const factory: GovernanceQueriesFactory = async (ctx) => {
      const db = await resolveLucidDatabase(ctx.app);
      refineLucidUse(factory, db, config.connection, 'governance');
      const { LucidGovernanceQueries } = await import('./lucid-governance-queries.js');
      const client = (config.connection !== undefined
        ? db.connection(config.connection)
        : db) as unknown as LucidDatabaseLike;
      return new LucidGovernanceQueries(client, ctx.pricingStore, {
        ...autoCreateOf(config.autoCreateTables, ctx),
        ...schemaOf(config.schema, ctx),
      });
    };
    return tagFactory(
      describeStackUse(factory, sqlUse(config.connection, 'governance')),
      `governance:lucid:${descriptorOptions(config)}`,
    );
  },
};

// ── Retriever factories ──────────────────────────────────────────────────────

/** Runtime context a {@link RetrieverFactory} thunk receives — the booted application. */
export type RetrieverContext = StoreContext;

/**
 * A configured retriever: a lazy thunk the agent provider calls at boot to build the {@link Retriever}
 * wired into inject-mode retrieval. Each factory imports the RAG stack inside the thunk, so nothing is
 * loaded until a retriever is actually selected — mirroring {@link stores}.
 */
export type RetrieverFactory = (ctx: RetrieverContext) => Retriever | Promise<Retriever>;

/** A lazy {@link EmbeddingProvider} factory, so an embedding SDK peer imports only when the config loads. */
export type EmbeddingFactory = () => EmbeddingProvider | Promise<EmbeddingProvider>;

/** Options for the in-memory embedding retriever (cosine over a Map, no infra). */
export interface MemoryRetrieverConfig {
  /** The embedding provider (query + ingestion), or a lazy factory so its SDK peer loads lazily. */
  embedder: EmbeddingProvider | EmbeddingFactory;
  /** Documents to ingest at boot (chunk → embed → index). Omit to ingest separately at runtime. */
  documents?: IngestDocument[];
  /** Target max characters per chunk. Default 800. */
  chunkSize?: number;
  /** Characters of overlap between chunks. Default 100. */
  overlap?: number;
}

/** Options for the pgvector-backed retriever (production RAG over `@adonisjs/lucid` + pgvector). */
export interface PgVectorRetrieverConfig {
  /** The embedding provider (query + ingestion), or a lazy factory so its SDK peer loads lazily. */
  embedder: EmbeddingProvider | EmbeddingFactory;
  /**
   * A structural Lucid DB handle (bring-your-own). Omit to resolve `@adonisjs/lucid`'s default `db`
   * service lazily inside the thunk (optionally on `connection`), keeping the peer optional.
   */
  db?: LucidDatabaseLike;
  /** Lucid connection name (used only when `db` is omitted). Defaults to the `Database` default. */
  connection?: string;
  /** Chunk table name. Default `agent_rag_chunks`. Validated against a strict identifier regex. */
  table?: string;
  /**
   * The database schema the chunk table lives in (`"rag"."agent_rag_chunks"`). Default: the
   * top-level `schema` of `config/agent.ts`, else none. Postgres only. `ensureSchema` creates it.
   */
  schema?: string;
  /**
   * Embedding width — must match the model (e.g. 1536 for text-embedding-3-small). Default 1536. A list
   * makes a mixed-dimension table (one partial HNSW index per width); see `PgVectorStoreOptions`.
   */
  dimension?: number | readonly number[];
  /** Similarity metric / distance operator (`cosine` default, `l2`, `inner`). */
  metric?: PgVectorMetric;
  /** Override the physical column names (each validated). */
  columns?: PgVectorColumns;
  /** Allow chunks without an embedding (`embedding: []` → `NULL`). Default `false`. */
  nullableEmbeddings?: boolean;
  /** pgvector ≥ 0.8 iterative index scan for filtered searches. Default off. */
  iterativeScan?: PgVectorStoreOptions['iterativeScan'];
  /** `hnsw.ef_search` for searches. */
  efSearch?: number;
  /** Rows per multi-row upsert statement. Default 100. */
  upsertBatchSize?: number;
  /**
   * Add a Postgres full-text leg: the store becomes a `PgLexicalVectorStore` and the retriever a
   * `HybridRetriever` fusing vector + full-text search with reciprocal rank fusion (`{}` for the
   * defaults: `simple` config over `to_tsvector(text)`). Needs the GIN index — `ensureSchema` or the
   * migration creates it. Default off (vector search only). `minScore` then applies to neither leg: a
   * fused rank is not a similarity.
   */
  fullText?: PgFullTextOptions & { hybrid?: HybridRetrieverOptions };
  /**
   * Provision the `vector` extension, table, and index at boot (idempotent DDL). Handy for tests/scripts;
   * production should run the bundled migration instead. Default `false`.
   */
  ensureSchema?: boolean;
  /** Documents to ingest at boot (chunk → embed → upsert). Omit to ingest separately at runtime. */
  documents?: IngestDocument[];
  /** Target max characters per chunk. Default 800. */
  chunkSize?: number;
  /** Characters of overlap between chunks. Default 100. */
  overlap?: number;
}

/** Options for the Qdrant-backed retriever (production RAG over a managed vector DB, e.g. GuaraCloud). */
export interface QdrantRetrieverConfig {
  /** Embedder (or a lazy factory) — the same shape as `pgvector`/`memory`. */
  embedder: EmbeddingProvider | (() => Promise<EmbeddingProvider>);
  /** Qdrant URL, used when no `client` is passed. Default `http://localhost:6333`. */
  url?: string;
  /** Qdrant API key (optional). */
  apiKey?: string;
  /** A ready structural client — for programmatic use and tests; absent → built from `url`/`apiKey`. */
  client?: QdrantClientLike;
  /** Collection name. Default `agent_rag_chunks`. */
  collection?: string;
  /** Embedding width — must match the model. Default 1536. */
  dimension?: number;
  /** Similarity metric. Default `cosine`. */
  metric?: QdrantMetric;
  /** Provision the collection (dimension + metric) at boot — handy for tests and ingestion. */
  ensureCollection?: boolean;
  /** Documents to ingest at boot (optional, same shape as `pgvector`). */
  documents?: IngestDocument[];
  /** Target max characters per chunk. Default 800. */
  chunkSize?: number;
  /** Characters of overlap between chunks. Default 100. */
  overlap?: number;
}

/**
 * The retriever factory namespace used in `config/agent.ts`, mirroring {@link stores}:
 *
 * ```ts
 * export default defineConfig({
 *   model: () => aiSdkModel(openai('gpt-4o-mini')),
 *   retriever: retrievers.memory({ embedder: myEmbedder, documents: [...] }),
 *   retrievalTopK: 5,
 * })
 * ```
 *
 * Use `retrievers.pgvector({...})` for the production pgvector/Lucid store or `retrievers.qdrant({...})`
 * for a managed Qdrant collection; `retrievers.memory` covers tests and small/embedded corpora.
 */
export const retrievers = {
  /** In-memory embedding retriever — cosine over a Map, single-process. Handy for tests and dev apps. */
  memory(config: MemoryRetrieverConfig): RetrieverFactory {
    const factory: RetrieverFactory = async () => {
      const { MemoryVectorStore } = await import('../rag/memory-vector-store.js');
      const { EmbeddingRetriever } = await import('../rag/embedding-retriever.js');
      const { ingestDocuments } = await import('../rag/ingest.js');
      const embedder =
        typeof config.embedder === 'function' ? await config.embedder() : config.embedder;
      const store = new MemoryVectorStore();
      if (config.documents !== undefined && config.documents.length > 0) {
        await ingestDocuments(config.documents, {
          embedder,
          store,
          ...(config.chunkSize !== undefined ? { chunkSize: config.chunkSize } : {}),
          ...(config.overlap !== undefined ? { overlap: config.overlap } : {}),
        });
      }
      return new EmbeddingRetriever(embedder, store);
    };
    return describeStackUse(factory, embedderUses(config.embedder));
  },

  /**
   * Production pgvector retriever — cosine/L2/inner similarity over a `vector(N)` column via
   * `@adonisjs/lucid` (raw SQL for the pgvector operators; the embedding is a `?::vector` binding). The
   * Lucid peer is imported lazily inside the thunk (unless a structural `db` is passed), so it stays
   * optional. Pass `ensureSchema: true` to provision the extension/table/index at boot for tests.
   */
  pgvector(config: PgVectorRetrieverConfig): RetrieverFactory {
    const factory: RetrieverFactory = async (ctx) => {
      const { PgLexicalVectorStore, PgVectorStore, PgVectorRetriever } = await import(
        '../rag/pg-vector-store.js'
      );
      const { ingestDocuments } = await import('../rag/ingest.js');
      const embedder =
        typeof config.embedder === 'function' ? await config.embedder() : config.embedder;
      const db =
        config.db ??
        (await (async () => {
          const dbService = await resolveLucidDatabase(ctx.app);
          refineLucidUse(
            factory,
            dbService,
            config.connection,
            'vector store',
            embedderUses(config.embedder),
          );
          return (config.connection !== undefined
            ? dbService.connection(config.connection)
            : dbService) as unknown as LucidDatabaseLike;
        })());
      const storeOptions: PgVectorStoreOptions = {
        ...(config.table !== undefined ? { table: config.table } : {}),
        ...schemaOf(config.schema, ctx),
        ...(config.dimension !== undefined ? { dimension: config.dimension } : {}),
        ...(config.metric !== undefined ? { metric: config.metric } : {}),
        ...(config.columns !== undefined ? { columns: config.columns } : {}),
        ...(config.nullableEmbeddings !== undefined
          ? { nullableEmbeddings: config.nullableEmbeddings }
          : {}),
        ...(config.iterativeScan !== undefined ? { iterativeScan: config.iterativeScan } : {}),
        ...(config.efSearch !== undefined ? { efSearch: config.efSearch } : {}),
        ...(config.upsertBatchSize !== undefined
          ? { upsertBatchSize: config.upsertBatchSize }
          : {}),
      };
      const { hybrid: hybridOptions, ...fullText } = config.fullText ?? {};
      const lexical =
        config.fullText !== undefined
          ? new PgLexicalVectorStore(db, { ...storeOptions, fullText })
          : undefined;
      const store = lexical ?? new PgVectorStore(db, storeOptions);
      if (config.ensureSchema === true) {
        await store.ensureSchema();
      }
      if (config.documents !== undefined && config.documents.length > 0) {
        await ingestDocuments(config.documents, {
          embedder,
          store,
          ...(config.chunkSize !== undefined ? { chunkSize: config.chunkSize } : {}),
          ...(config.overlap !== undefined ? { overlap: config.overlap } : {}),
        });
      }
      if (lexical !== undefined) {
        const { HybridRetriever } = await import('../rag/hybrid-retriever.js');
        const { LexicalRetriever } = await import('../rag/lexical-retriever.js');
        return new HybridRetriever(
          [new PgVectorRetriever(embedder, lexical), new LexicalRetriever(lexical)],
          hybridOptions,
        );
      }
      return new PgVectorRetriever(embedder, store);
    };
    return describeStackUse(factory, [
      config.db === undefined
        ? sqlUse(config.connection, 'vector store')
        : { tech: 'postgres', label: config.table ?? 'agent_rag_chunks', purpose: 'vector store' },
      ...embedderUses(config.embedder),
    ]);
  },

  /**
   * Production Qdrant retriever — cosine/dot/euclid via `@qdrant/js-client-rest`. The client is
   * imported LAZILY inside the thunk (unless a structural `client` is passed), so the package stays an
   * OPTIONAL peer. Pass `ensureCollection: true` to provision the collection at boot.
   */
  qdrant(config: QdrantRetrieverConfig): RetrieverFactory {
    const factory: RetrieverFactory = async () => {
      const { QdrantStore, QdrantRetriever } = await import('../rag/qdrant-store.js');
      const { ingestDocuments } = await import('../rag/ingest.js');
      const embedder =
        typeof config.embedder === 'function' ? await config.embedder() : config.embedder;
      const client =
        config.client ??
        (await (async () => {
          const mod = await import('@qdrant/js-client-rest');
          return new mod.QdrantClient({
            url: config.url ?? 'http://localhost:6333',
            ...(config.apiKey !== undefined ? { apiKey: config.apiKey } : {}),
          }) as unknown as QdrantClientLike;
        })());
      const store = new QdrantStore(client, {
        ...(config.collection !== undefined ? { collection: config.collection } : {}),
        ...(config.dimension !== undefined ? { dimension: config.dimension } : {}),
        ...(config.metric !== undefined ? { metric: config.metric } : {}),
      });
      if (config.ensureCollection === true) {
        await store.ensureCollection();
      }
      if (config.documents !== undefined && config.documents.length > 0) {
        await ingestDocuments(config.documents, {
          embedder,
          store,
          ...(config.chunkSize !== undefined ? { chunkSize: config.chunkSize } : {}),
          ...(config.overlap !== undefined ? { overlap: config.overlap } : {}),
        });
      }
      return new QdrantRetriever(embedder, store);
    };
    return describeStackUse(factory, [
      {
        tech: 'qdrant',
        label: config.collection ?? 'agent_rag_chunks',
        purpose: 'vector store',
        ...hostOf(
          config.url ?? (config.client === undefined ? 'http://localhost:6333' : undefined),
        ),
      },
      ...embedderUses(config.embedder),
    ]);
  },
};

// ── Attachment-staging factories ─────────────────────────────────────────────

/**
 * Runtime context an {@link AttachmentStagingFactory} thunk receives — the booted application, and
 * the agent store the provider built (what `attachmentStores.media()` asks which media a live
 * message of the actor carries).
 */
export interface AttachmentStagingContext extends StoreContext {
  agentStore?: AgentStore;
}

/**
 * A configured attachment-staging store: a lazy thunk the agent provider calls at boot to build the
 * {@link AttachmentStagingStore} the optional `POST /agent/attachments` upload route stages through.
 * Each factory imports its impl inside the thunk (like {@link stores}), so nothing is loaded until a
 * staging store is actually selected.
 */
export type AttachmentStagingFactory = (
  ctx: AttachmentStagingContext,
) => AttachmentStagingStore | Promise<AttachmentStagingStore>;

/**
 * The attachment-store factory namespace used in `config/agent.ts`:
 *
 * ```ts
 * export default defineConfig({
 *   model,
 *   attachments: attachmentStores.media(), // uploads on @adonis-agora/media, any Drive disk
 * })
 * ```
 *
 * Bring your own storage by passing an {@link AttachmentStagingStore} instance instead.
 */
export const attachmentStores = {
  /**
   * Uploads stored through `@adonis-agora/media` (register `@adonis-agora/media/media_provider`
   * and configure `config/media.ts`): media rows in their own collection, one owner per actor, on
   * any Drive disk. The url the model fetches is minted per request — signed and short-lived by
   * default — so it is never taken from the client. See `MediaAttachmentsOptions`.
   */
  media(options: MediaAttachmentsOptions = {}): AttachmentStagingFactory {
    return async ({ app, agentStore }) => {
      // A variable specifier: `@adonis-agora/media` is an optional peer, loaded only when selected.
      const mediaPackage = '@adonis-agora/media';
      const media = (await import(mediaPackage)) as {
        MediaManager: abstract new (...args: never[]) => unknown;
      };
      const manager = (await app.container.make(media.MediaManager as never)) as {
        storage: MediaStorageLike;
        store: MediaStoreLike;
        hasResumable?: boolean;
        resumable?: MediaResumableLike;
      };
      const { MediaAttachmentStaging } = await import('../media/media-attachment-staging.js');
      return new MediaAttachmentStaging(
        {
          storage: manager.storage,
          store: manager.store,
          ...(agentStore !== undefined ? { agentStore } : {}),
          // `uploads.resumable` in config/media.ts → resumable (tus) uploads, else multipart only.
          uploads: manager.hasResumable === true ? (manager.resumable ?? null) : null,
        },
        options,
      );
    };
  },

  /**
   * In memory — the uploaded bytes become a `data:` url the model reads inline. Single-process and
   * lost on restart: tests and demos. `limits` sets the size cap / content types it declares.
   */
  memory(limits: AttachmentStagingDescription = {}): AttachmentStagingFactory {
    return async () => {
      const { InMemoryAttachmentStagingStore } = await import(
        '../testing/in-memory-attachment-staging.js'
      );
      return new InMemoryAttachmentStagingStore(limits);
    };
  },
};

// ── Token-sink / stream-transport factories ──────────────────────────────────

/**
 * A configured {@link TokenStreamSink}: a lazy thunk the agent provider calls at boot to build the live
 * token transport (the "data plane"). Each factory imports its impl — and, for Redis, its optional
 * driver — inside the thunk, so nothing loads until the sink is actually selected. Assignable to the
 * `sink` field's `SinkFactory`.
 */
export type TokenSinkFactory = (ctx: StoreContext) => TokenStreamSink | Promise<TokenStreamSink>;

/** Options for the Redis multi-replica token-stream sink. */
export interface RedisTokenSinkConfig {
  /** `@adonisjs/redis` connection name. Omit for the default connection. */
  connection?: string;
  /** Key/channel namespace. Defaults to `agent:stream`. */
  keyPrefix?: string;
  /**
   * TTL (seconds) for a run's replay keys so they self-expire — the framework never calls the sink's
   * `close()`, so without a TTL the buffer would accumulate in Redis forever. Sliding window refreshed
   * on every write. Defaults to 3600 (1h). Set `0` to disable (retain until manual cleanup).
   */
  ttlSeconds?: number;
  /**
   * Bring-your-own {@link RedisStreamClient} adapter (over `ioredis`, `node-redis`, ...). When set, the
   * `@adonisjs/redis` peer is NOT imported — the factory uses this client directly. Handy for tests and
   * non-Adonis Redis drivers.
   */
  client?: RedisStreamClient;
}

/** Options for the Lucid (SQL) multi-replica token-stream sink — several replicas, no Redis. */
export interface LucidTokenSinkConfig {
  /** Lucid connection name to use. Defaults to the `Database` default connection. */
  connection?: string;
  /** The frame table. Defaults to `agent_stream_frame`. */
  tableName?: string;
  /**
   * The database schema the frame table lives in. Default: the top-level `schema` of
   * `config/agent.ts`, else none (the connection's current schema). Refused on SQLite.
   */
  schema?: string;
  /**
   * Gap (ms) between two reads of a run a subscriber is following — the most a frame waits before a
   * browser sees it. Defaults to 250.
   */
  pollIntervalMs?: number;
  /**
   * Gap (ms) between two reads once the run has been quiet for five seconds (parked on a human, a
   * slow tool). Defaults to 1000.
   */
  idlePollIntervalMs?: number;
  /**
   * Window (ms) consecutive `text` frames are gathered over and written as one row, so a streamed
   * answer is a handful of inserts rather than one per token. Defaults to 50; `0` writes every frame.
   */
  flushMs?: number;
  /**
   * TTL (seconds) of a run's rows, counted from its last write; `purgeExpired()` deletes what has
   * lapsed. Defaults to 3600 (1h). Set `0` to retain until manual cleanup.
   */
  ttlSeconds?: number;
  /**
   * Purge lapsed runs as a side effect of ending a run, at most once a minute per replica. Default
   * `true`. Set `false` to purge only from your own schedule (`sink.purgeExpired()`).
   */
  autoPurge?: boolean;
  /**
   * Create the frame table when the app starts. Default `true`. Set `false` to run the published
   * migration (`createAgentTables`, which creates it too) instead.
   */
  autoCreateTables?: boolean;
  /**
   * Bring-your-own Lucid database (or any {@link LucidDatabaseLike}). When set, `'lucid.db'` is NOT
   * resolved from the container and `connection` is ignored. Handy for tests and scripts.
   */
  db?: LucidDatabaseLike;
}

/**
 * The token-sink factory namespace used in `config/agent.ts`, mirroring {@link stores}:
 *
 * ```ts
 * import { defineConfig, tokenSinks } from '@adonis-agora/agent'
 *
 * export default defineConfig({
 *   model: () => aiSdkModel(openai('gpt-4o-mini')),
 *   sink: tokenSinks.redis({ connection: 'main' }), // multi-replica; any pod serves any run's SSE
 * })
 * ```
 *
 * Omitting `sink` entirely keeps the in-process sink (single replica); `tokenSinks.memory()` selects it
 * explicitly. `tokenSinks.redis()` fans a run's tokens across replicas over Redis pub/sub + a replayable
 * list, keeping the SSE envelope byte-identical. The `@adonisjs/redis` peer is imported ONLY inside the
 * `redis` thunk, so it stays fully optional. `tokenSinks.lucid()` is the multi-replica sink for a
 * deployment WITHOUT Redis: frames are rows in the app's SQL database, read by polling.
 */
export const tokenSinks = {
  /** The in-process sink — per-run in-memory buffers, single replica. The default when `sink` is omitted. */
  memory(): TokenSinkFactory {
    return async () => {
      const { InProcessTokenStreamSink } = await import('../in-process-sink.js');
      return new InProcessTokenStreamSink();
    };
  },

  /**
   * The Redis multi-replica sink: any pod can serve any run's SSE stream. Builds a
   * {@link RedisStreamClient} over `@adonisjs/redis` (imported lazily here), or uses `config.client` when
   * provided. Requires `@adonisjs/redis` installed + configured (`config/redis.ts`) unless a `client` is
   * passed.
   */
  redis(config: RedisTokenSinkConfig = {}): TokenSinkFactory {
    const factory: TokenSinkFactory = async (ctx) => {
      const { RedisTokenStreamSink } = await import('../redis-token-stream-sink.js');
      const client = config.client ?? (await buildAdonisRedisClient(ctx.app, config.connection));
      if (config.client === undefined && config.connection === undefined) {
        // The default connection, named once `config/redis.ts` is readable.
        const name = ctx.app.config?.get?.('redis.connection');
        if (typeof name === 'string' && name !== '') {
          describeStackUse(factory, { tech: 'redis', connection: name, purpose: 'token stream' });
        }
      }
      return new RedisTokenStreamSink(client, {
        ...(config.keyPrefix !== undefined ? { keyPrefix: config.keyPrefix } : {}),
        ...(config.ttlSeconds !== undefined ? { ttlSeconds: config.ttlSeconds } : {}),
      });
    };
    return describeStackUse(factory, {
      tech: 'redis',
      ...(config.connection !== undefined ? { connection: config.connection } : {}),
      purpose: 'token stream',
    });
  },

  /**
   * The Lucid (SQL) multi-replica sink: any pod can serve any run's SSE stream, with no Redis — a
   * run's frames are rows of `agent_stream_frame` on the app's database, which subscribers poll.
   * Slower to deliver than Redis (up to `pollIntervalMs`) and it writes to your database on every
   * streamed answer; pick {@link tokenSinks.redis} when Redis is already there. Requires
   * `@adonisjs/lucid` installed + configured unless a `db` is passed.
   */
  lucid(config: LucidTokenSinkConfig = {}): TokenSinkFactory {
    const factory: TokenSinkFactory = async (ctx) => {
      const { LucidTokenStreamSink } = await import('../lucid-token-stream-sink.js');
      const { connection, db: ownDb, schema, ...options } = config;
      const manager = ownDb === undefined ? await resolveLucidDatabase(ctx.app) : undefined;
      if (manager !== undefined) refineLucidUse(factory, manager, connection, 'token stream');
      const db =
        ownDb ??
        ((connection !== undefined
          ? manager?.connection(connection)
          : manager) as unknown as LucidDatabaseLike);
      return new LucidTokenStreamSink(db, {
        ...Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)),
        ...schemaOf(schema, ctx),
      });
    };
    return describeStackUse(factory, sqlUse(config.connection, 'token stream'));
  },
};

/** The minimal `ioredis`-shaped surface the `@adonisjs/redis` adapter drives. Duck-typed (peer is optional). */
interface IoRedisLike {
  rpush(key: string, value: string): Promise<number>;
  lrange(key: string, start: number, stop: number): Promise<string[]>;
  set(key: string, value: string): Promise<unknown>;
  get(key: string): Promise<string | null>;
  publish(channel: string, message: string): Promise<number>;
  del(...keys: string[]): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  pipeline(): IoRedisPipelineLike;
  duplicate(): IoRedisLike;
  subscribe(channel: string): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
  on(event: 'message', listener: (channel: string, message: string) => void): unknown;
  off(event: 'message', listener: (channel: string, message: string) => void): unknown;
  quit(): Promise<unknown>;
}

/** An `ioredis` pipeline: queued commands, sent together on `exec()` (no MULTI/EXEC wrapper). */
interface IoRedisPipelineLike {
  rpush(key: string, value: string): IoRedisPipelineLike;
  set(key: string, value: string, ...args: (string | number)[]): IoRedisPipelineLike;
  expire(key: string, seconds: number): IoRedisPipelineLike;
  publish(channel: string, message: string): IoRedisPipelineLike;
  /** Each command's `[error, result]`, or `null` when the pipeline could not be sent. */
  exec(): Promise<[Error | null, unknown][] | null>;
}

/** The `@adonisjs/redis` manager surface used to reach a connection's underlying `ioredis` client. */
interface RedisManagerLike {
  connection(name?: string): { ioConnection: IoRedisLike };
}

/**
 * Resolve `@adonisjs/redis` from the app container (`app.container.make('redis')`) and adapt its
 * connection to a {@link RedisStreamClient}. Uses the container — NOT `@adonisjs/redis/services/main` —
 * because that service singleton reads its own module-level `app`, which is `undefined` when the sink is
 * built during `AgentProvider.boot` (throws `Cannot read properties of undefined (reading 'booted')`).
 * The `app` handed in here is the live application, so it resolves correctly. The container binding is
 * only reached when the Redis sink is selected, so `@adonisjs/redis` stays a runtime-only peer (cast the
 * container access since the peer's `redis` binding type may be absent at build time). Subscribes on
 * ONE duplicated connection shared by every open subscription of this sink (a subscribed Redis
 * connection can't run other commands), closed when the last subscription lets go.
 */
async function buildAdonisRedisClient(
  app: ApplicationService,
  connection?: string,
): Promise<RedisStreamClient> {
  const container = app.container as unknown as {
    make(binding: string): Promise<RedisManagerLike>;
  };
  const redis = await container.make('redis');
  const conn = connection !== undefined ? redis.connection(connection) : redis.connection();
  return adaptIoRedis(conn.ioConnection);
}

/**
 * Adapt an `ioredis`-shaped client to {@link RedisStreamClient}. Subscribers share ONE duplicated
 * connection (a subscribed connection can't run other commands) for as long as at least one
 * subscription is open, instead of duplicating a connection per SSE attach; it is unsubscribed
 * channel by channel and closed when the last one lets go.
 */
function adaptIoRedis(io: IoRedisLike): RedisStreamClient {
  let subscriber: IoRedisLike | null = null;
  let connecting: Promise<IoRedisLike> | null = null;
  const handlers = new Map<string, Set<(message: string) => void>>();
  const getSubscriber = (): Promise<IoRedisLike> => {
    if (subscriber !== null) return Promise.resolve(subscriber);
    if (connecting !== null) return connecting;
    const next = io.duplicate();
    next.on('message', (incoming: string, message: string) => {
      for (const handler of handlers.get(incoming) ?? []) handler(message);
    });
    const pending = Promise.resolve(next).then((connected) => {
      subscriber = connected;
      connecting = null;
      return connected;
    });
    connecting = pending;
    return pending;
  };
  return {
    rpush: async (key, value) => {
      await io.rpush(key, value);
    },
    lrange: (key, start, stop) => io.lrange(key, start, stop),
    set: async (key, value) => {
      await io.set(key, value);
    },
    get: (key) => io.get(key),
    publish: async (channel, message) => {
      await io.publish(channel, message);
    },
    subscribe: async (channel, onMessage) => {
      const connected = await getSubscriber();
      let channelHandlers = handlers.get(channel);
      if (channelHandlers === undefined) {
        channelHandlers = new Set();
        handlers.set(channel, channelHandlers);
      }
      channelHandlers.add(onMessage);
      try {
        await connected.subscribe(channel);
      } catch (error) {
        channelHandlers.delete(onMessage);
        if (channelHandlers.size === 0) handlers.delete(channel);
        throw error;
      }
      return async () => {
        const current = handlers.get(channel);
        if (current === undefined || !current.delete(onMessage)) return;
        if (current.size > 0) return;
        handlers.delete(channel);
        if (subscriber === null) return;
        const closing = subscriber;
        try {
          await closing.unsubscribe(channel);
          if (handlers.size === 0 && subscriber === closing) {
            subscriber = null;
            await closing.quit();
          }
        } catch {
          // The connection is gone: forget it so the next subscription duplicates a fresh one.
          if (subscriber === closing) subscriber = null;
        }
      };
    },
    del: async (...keys) => {
      await io.del(...keys);
    },
    expire: async (key, seconds) => {
      await io.expire(key, seconds);
    },
    append: async (key, value, ttlSeconds, channel, message) => {
      const pipeline = io.pipeline().rpush(key, value);
      if (ttlSeconds > 0) pipeline.expire(key, ttlSeconds);
      const replies = await pipeline.publish(channel, message).exec();
      // A pipeline resolves even when a command in it failed; the failure is in that command's reply.
      for (const [error] of replies ?? []) {
        if (error !== null) throw error;
      }
    },
    finish: async (stateKey, state, chunksKey, channel, ttlSeconds, message) => {
      const pipeline = io.pipeline();
      if (ttlSeconds > 0) {
        pipeline.set(stateKey, state, 'EX', ttlSeconds);
        pipeline.expire(chunksKey, ttlSeconds);
      } else {
        pipeline.set(stateKey, state);
      }
      const replies = await pipeline.publish(channel, message).exec();
      for (const [error] of replies ?? []) {
        if (error !== null) throw error;
      }
    },
  };
}

// ── Actor-directory factories ────────────────────────────────────────────────

/**
 * A configured {@link ActorDirectory}: a lazy thunk the agent provider calls at boot to build the
 * read-side `actorRef → label` lookup governance/dashboard surfaces resolve display names through. Each
 * factory imports its impl inside the thunk (like {@link stores}).
 */
export type ActorDirectoryFactory = (ctx: StoreContext) => ActorDirectory | Promise<ActorDirectory>;

/** Options for the in-memory actor directory. */
export interface MemoryActorDirectoryConfig {
  /** Seed `actorRef → display label` mappings. */
  labels?: Record<string, string>;
}

/**
 * The actor-directory factory namespace used in `config/agent.ts`, mirroring {@link stores}:
 *
 * ```ts
 * export default defineConfig({
 *   actorDirectory: actorDirectories.memory({ labels: { u_1: 'Ada Lovelace' } }),
 * })
 * ```
 *
 * Omit `actorDirectory` → governance surfaces render raw opaque refs. A real deployment binds its own
 * directory over the host's user table by passing an instance; `actorDirectories.memory` covers tests,
 * the offline demo, and small fixed label tables.
 */
export const actorDirectories = {
  /** In-memory `actorRef → label` map — single-process. Handy for tests and dev apps. */
  memory(config: MemoryActorDirectoryConfig = {}): ActorDirectoryFactory {
    return async () => {
      const { InMemoryActorDirectory } = await import('../testing/in-memory-actor-directory.js');
      return new InMemoryActorDirectory(config.labels ?? {});
    };
  },
};

// ── Stack descriptors ────────────────────────────────────────────────────────

/**
 * A SQL use before boot: the engine is not known until the factory resolves the `Database` (it
 * then completes the use, see `refineLucidUse`), the connection is when the config names one.
 */
function sqlUse(connection: string | undefined, purpose: string): StackUse {
  return { tech: 'sql', ...(connection !== undefined ? { connection } : {}), purpose };
}

/** The uses an embedder (or a lazy embedder factory) carries, e.g. `openAiEmbeddings(...)`'s. */
function embedderUses(embedder: unknown): StackUse[] {
  return stackUsesOf(embedder);
}

/** `{ host }` of a server url, for the descriptor only — never the url itself (it may hold a key). */
function hostOf(url: string | undefined): { host?: string } {
  if (url === undefined) return {};
  try {
    const host = new URL(url).host;
    return host === '' ? {} : { host };
  } catch {
    return {};
  }
}
