import type { EmbeddingProvider } from '../spi/embedding-provider.js';
import { InProcessMemoryDispatcher } from './dispatchers.js';
import { InMemoryMemoryStore } from './in-memory-store.js';
import { isLocalReranker, localReranker } from './local-reranker.js';
import { LucidMemoryStore } from './lucid-store.js';
import { MemoryService } from './memory-service.js';
import type { MemoryEngineOptions, MemoryStore } from './types.js';

export { type ConsolidateDeps, consolidateBank } from './consolidation.js';
export {
  InProcessMemoryDispatcher,
  type InProcessMemoryDispatcherOptions,
  type MemoryDispatcherContext,
  type MemoryDispatcherSetting,
  type MemoryJobDispatcher,
  memoryDispatchers,
} from './dispatchers.js';
export {
  DEFAULT_LOCAL_EMBEDDING_MODEL,
  DEFAULT_REMOTE_EMBEDDING_MODEL,
  hasLocalEmbeddingRuntime,
  type LocalEmbeddingsOptions,
  localEmbeddings,
  MemoryEmbeddingsConfigError,
  type MemoryEmbeddingsSetting,
  type RemoteEmbeddingsOptions,
  type ResolvedMemoryEmbeddings,
  resolveMemoryEmbeddings,
} from './embeddings.js';
export { resolveMemoryVectorIndex } from './engine-setup.js';
export {
  type ExtractedEntity,
  type ExtractedFact,
  type ExtractedLink,
  type ExtractionOutput,
  type ExtractMemoriesArgs,
  extractMemoriesFromContent,
  parseJsonObject,
  splitForExtraction,
} from './extraction.js';
export {
  type MemoryDiskLike,
  type MemoryFile,
  type MemoryFileContents,
  type MemoryFileStore,
  type MemoryFilesContext,
  type MemoryFilesSetting,
  memoryFiles,
} from './files.js';
export {
  createGovernanceMemoryHandlers,
  type GovernanceMemoryHttpResponse,
} from './governance-routes.js';
export { InMemoryMemoryStore } from './in-memory-store.js';
export {
  DEFAULT_LOCAL_RERANKER_MODEL,
  type LocalRerankerOptions,
  localReranker,
  type MemoryRerankerSetting,
  resolveMemoryReranker,
} from './local-reranker.js';
export { LucidMemoryStore, type LucidMemoryStoreOptions } from './lucid-store.js';
export {
  type AsMemoryProviderOptions,
  type CreateMemoryToolsOptions,
  type DurableMemoryDispatcher,
  formatRecallBlock,
  MemoryService,
  type MemoryServiceDeps,
  type MemoryToolEntry,
  type MemoryToolScope,
} from './memory-service.js';
export {
  type EmitterLike,
  erasePeopleOn,
  type MemoryEraseOn,
  type MemoryPersonConfig,
} from './person-erasure.js';
export { isPostgresDb, pgScopeClause } from './pg-sql.js';
export {
  PgvectorMemoryIndex,
  type PgvectorMemoryIndexOptions,
  type PgvectorMemoryType,
} from './pgvector-index.js';
export {
  type AdonisQueueModuleLike,
  QueueMemoryDispatcher,
  type QueueMemoryDispatcherOptions,
} from './queue-dispatcher.js';
export {
  estimateTokens,
  type HybridRecallDeps,
  hybridRecall,
  inferTemporalRange,
  matchesScopeFilter,
  matchQueryEntities,
} from './retrieval.js';
export {
  ensureMemoryTables,
  MEMORY_TABLES,
  type MemoryTableKey,
  memoryTableStatements,
  memoryTables,
  memoryTablesSql,
} from './schema.js';
export {
  type MemoryPermissionCheck,
  type MemoryScopeContext,
  type MemoryScopeOptions,
  memoryScope,
} from './scope.js';
export {
  type MemoryAction,
  type MemoryActions,
  type MemoryCmsEvent,
  type MemoryCmsOptions,
  type MemoryCollaborationOptions,
  type MemoryPaymentsOptions,
  type MemorySource,
  type MemorySourceContext,
  type MemorySourceTarget,
  type MemorySubscriptionEvent,
  memorySources,
  startMemorySources,
} from './sources.js';
export * from './types.js';
export type {
  MemoryVectorHit,
  MemoryVectorIndex,
  MemoryVectorIndexSetting,
  MemoryVectorQuery,
  MemoryVectorRecord,
} from './vector-index.js';

/**
 * Convenience factory for `config/agent.ts`:
 *
 * ```ts
 * export default defineConfig({
 *   memoryEngine: structuredMemory({
 *     // The engine embeds on its own: 'auto' (default) = local ONNX model when
 *     // @huggingface/transformers is installed, else OPENAI_API_KEY. Or 'openai' | 'openrouter' |
 *     // { provider: 'tei', url } | your EmbeddingProvider | false.
 *     embeddings: 'auto',
 *     // 'auto' (default) = pgvector on PostgreSQL, 'scan' elsewhere; or a MemoryVectorIndex.
 *     vectorIndex: 'auto',
 *     extractionModel: 'gpt-4o-mini',
 *     // Mirrors @adonis-agora/payments & @adonis-agora/flags:
 *     // 'auto' (default) | 'durable' | 'in-process' | 'sync' | custom MemoryJobDispatcher
 *     dispatcher: 'auto',
 *     autoRetain: 'debounced',
 *     debounceMs: 30_000,
 *   }),
 * })
 * ```
 */
export function structuredMemory(options: MemoryEngineOptions = {}): MemoryEngineOptions {
  return { ...options };
}

/** Instantiates a standalone {@link MemoryService} outside `AgentProvider` (e.g. scripts or tests). */
export function createMemoryService(options: MemoryEngineOptions = {}): MemoryService {
  let store: MemoryStore;
  if (options.store && typeof options.store === 'object') {
    store = options.store;
  } else if (options.store === 'lucid' && options.lucidDb) {
    store = new LucidMemoryStore(options.lucidDb, {
      schema: options.schema,
      autoCreateTables: options.autoCreateTables,
    });
  } else {
    store = new InMemoryMemoryStore();
  }

  // Synchronous, so it cannot resolve 'auto' / 'local' / 'openai' (they may import or probe):
  // pass an EmbeddingProvider or `{ provider: 'custom', embedder, model }`, or resolve first with
  // `await resolveMemoryEmbeddings(setting)`. Same for `vectorIndex` (`resolveMemoryVectorIndex`).
  const embeddings = options.embeddings;
  if (typeof embeddings === 'string') {
    throw new Error(
      `createMemoryService cannot resolve embeddings '${embeddings}' synchronously — pass an EmbeddingProvider, or resolve it first with resolveMemoryEmbeddings().`,
    );
  }
  if (typeof options.vectorIndex === 'string' && options.vectorIndex !== 'scan') {
    throw new Error(
      `createMemoryService cannot provision vectorIndex '${options.vectorIndex}' synchronously — pass a MemoryVectorIndex (await resolveMemoryVectorIndex(...)) or 'scan'.`,
    );
  }
  const custom =
    embeddings && typeof embeddings === 'object' && 'provider' in embeddings
      ? embeddings.provider === 'custom'
        ? embeddings
        : undefined
      : undefined;
  if (embeddings && typeof embeddings === 'object' && 'provider' in embeddings && !custom) {
    throw new Error(
      `createMemoryService cannot resolve embeddings { provider: '${String(embeddings.provider)}' } synchronously — resolve it first with resolveMemoryEmbeddings().`,
    );
  }

  if (options.eraseOn !== undefined) {
    throw new Error(
      'createMemoryService does not listen for deleted accounts: `eraseOn` is for config/agent.ts. Call erasePeopleOn(eraseOn, memory) yourself.',
    );
  }
  if (options.sources?.length) {
    throw new Error(
      'createMemoryService does not follow `sources`: they are for config/agent.ts. Call startMemorySources(sources, memory) yourself.',
    );
  }
  if (typeof options.files === 'function') {
    throw new Error(
      'createMemoryService cannot build `files` synchronously — pass a MemoryFileStore, e.g. await memoryFiles.drive({ disk })({}).',
    );
  }

  const service = new MemoryService({
    store,
    embedder:
      custom !== undefined
        ? custom.embedder
        : embeddings === false || embeddings === undefined
          ? undefined
          : (embeddings as
              | EmbeddingProvider
              | (() => EmbeddingProvider | Promise<EmbeddingProvider>)),
    ...(custom !== undefined ? { embeddingModel: `custom:${custom.model}` } : {}),
    ...(typeof options.vectorIndex === 'object' ? { vectorIndex: options.vectorIndex } : {}),
    modelProvider: options.modelProvider,
    extractionModel: options.extractionModel,
    reflectionModel: options.reflectionModel,
    reranker:
      options.reranker && isLocalReranker(options.reranker)
        ? localReranker(options.reranker === 'local' ? {} : options.reranker)
        : options.reranker,
    maxExtractFacts: options.maxExtractFacts,
    retainChunkSize: options.retainChunkSize,
    files: options.files,
    fileText: options.fileText,
    person: options.person,
    defaultMaxTokens: options.defaultMaxTokens,
    autoRetain: options.autoRetain,
    debounceMs: options.debounceMs,
    onUsage: options.onUsage,
  });

  if (options.dispatcher === 'in-process') {
    service.setDispatcher(new InProcessMemoryDispatcher(service));
  } else if (options.dispatcher && typeof options.dispatcher === 'object') {
    service.setDispatcher(options.dispatcher);
  }

  return service;
}
