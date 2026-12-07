import { InProcessMemoryDispatcher } from './dispatchers.js';
import { InMemoryMemoryStore } from './in-memory-store.js';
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
  type ExtractedEntity,
  type ExtractedFact,
  type ExtractedLink,
  type ExtractionOutput,
  type ExtractMemoriesArgs,
  extractMemoriesFromContent,
  parseJsonObject,
} from './extraction.js';
export {
  createGovernanceMemoryHandlers,
  type GovernanceMemoryHttpResponse,
} from './governance-routes.js';
export { InMemoryMemoryStore } from './in-memory-store.js';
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
export * from './types.js';

/**
 * Convenience factory for `config/agent.ts`:
 *
 * ```ts
 * export default defineConfig({
 *   memoryEngine: structuredMemory({
 *     embedder: openAiEmbeddings({ model: 'text-embedding-3-small' }),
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

  const service = new MemoryService({
    store,
    embedder: options.embedder,
    modelProvider: options.modelProvider,
    extractionModel: options.extractionModel,
    reflectionModel: options.reflectionModel,
    reranker: options.reranker,
    maxExtractFacts: options.maxExtractFacts,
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
