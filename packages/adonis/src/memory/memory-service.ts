import { createHash, randomUUID } from 'node:crypto';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { publishAgent } from '../diagnostics.js';
import type {
  ForgetMemoryInput,
  ListMemoriesInput,
  MemoryProvider,
  MemoryRecord,
  SearchMemoriesInput,
  StoreMemoryInput,
} from '../memory.js';
import { defaultTextExtractor, type TextExtractor } from '../rag-media/text-extractor.js';
import type { ScopeContext } from '../skills.js';
import { type EmbeddingProvider, embedCountingUsage } from '../spi/embedding-provider.js';
import type { ModelProvider } from '../spi/model-provider.js';
import type { Reranker } from '../spi/reranker.js';
import type { AiToolCtx, ToolHandler } from '../spi/tool.js';
import type { ToolSpec } from '../types.js';
import { consolidateBank } from './consolidation.js';
import type { MemoryJobDispatcher } from './dispatchers.js';
import { extractMemoriesFromContent, NOOP_SINK } from './extraction.js';
import type { MemoryFile, MemoryFileContents, MemoryFileStore } from './files.js';
import { observed } from './observe.js';
import type { MemoryPersonConfig } from './person-erasure.js';
import { hybridRecall, matchesScopeFilter } from './retrieval.js';
import { normalizeScopeTags, sameScopeTags } from './scope-tags.js';
import {
  type AutoRetainMode,
  type ConsolidateInput,
  type ConsolidateResult,
  type ErasePersonResult,
  type ForgetByTagInput,
  type ForgetInput,
  type ListUnitsFilter,
  type ListUnitsResult,
  type MaintainInput,
  type MaintainResult,
  type MemoryBank,
  type MemoryBankStats,
  type MemoryBudget,
  type MemoryDisposition,
  type MemoryEntity,
  MemoryFileError,
  type MemoryLink,
  type MemoryMentalModel,
  MemoryScopeError,
  type MemoryStore,
  type MemorySuppression,
  type MemoryUnit,
  type MemoryUsageEvent,
  type OpenFileInput,
  type PersonMemories,
  type RecallableNetwork,
  type RecallInput,
  type RecallResult,
  type RecallScope,
  type ReflectCitation,
  type ReflectInput,
  type ReflectResult,
  type RememberInput,
  type RememberResult,
  type RetagInput,
  type RetainFileInput,
  type RetainFileResult,
  type RetainInput,
  type RetainResult,
  type UpsertMemoryBankInput,
} from './types.js';
import type { MemoryVectorIndex } from './vector-index.js';

/** Documents and sources that are files: `file:<fileId>`. */
const FILE_PREFIX = 'file:';

export type DurableMemoryDispatcher = MemoryJobDispatcher;

export interface MemoryServiceDeps {
  store: MemoryStore;
  embedder?: EmbeddingProvider | (() => EmbeddingProvider | Promise<EmbeddingProvider>) | undefined;
  /**
   * Id of the model `embedder` uses, stamped on every vector (recall compares same-model vectors
   * only). Default: the embedder's `model` property, else `'custom'`.
   */
  embeddingModel?: string | undefined;
  /** Where unit vectors live; omit to store them on the unit (`'scan'`). */
  vectorIndex?: MemoryVectorIndex | undefined;
  modelProvider?: ModelProvider | undefined;
  extractionModel?: string | undefined;
  reflectionModel?: string | undefined;
  reranker?: Reranker | undefined;
  maxExtractFacts?: number | undefined;
  retainChunkSize?: number | undefined;
  files?: MemoryFileStore | undefined;
  fileText?: TextExtractor | undefined;
  person?: MemoryPersonConfig | undefined;
  defaultMaxTokens?: number | undefined;
  autoRetain?: AutoRetainMode | undefined;
  debounceMs?: number | undefined;
  onUsage?: ((event: MemoryUsageEvent) => void | Promise<void>) | undefined;
  dispatcher?: MemoryJobDispatcher | undefined;
  now?: (() => Date) | undefined;
}

export interface MemoryToolScope {
  bankId: string;
  tenantId?: string | null | undefined;
  scopeFilter?: RecallScope | undefined;
}

export interface CreateMemoryToolsOptions {
  /** Resolves the bank and scope tags for a tool invocation. Returning `null` fails closed. */
  resolveScope: (ctx: AiToolCtx) => MemoryToolScope | null | Promise<MemoryToolScope | null>;
  /** Optional roles applied to `memory__recall` and `memory__reflect`. */
  roles?: string[] | undefined;
  /** Optional authorization ability name for ability-based authorizers. */
  ability?: string | undefined;
  /** Default token budget for `memory__recall` tool calls (default `1200`). */
  maxTokens?: number | undefined;
}

export interface MemoryToolEntry {
  spec: ToolSpec;
  handler: ToolHandler;
}

export interface AsMemoryProviderOptions {
  resolveBank?: (ctx: ScopeContext) => { bankId: string; tenantId?: string | null };
}

function issue(path: string[], message: string): StandardSchemaV1.Issue {
  return { path, message };
}

function buildRecallInputSchema(): StandardSchemaV1<
  unknown,
  { query: string; budget?: MemoryBudget; kinds?: RecallableNetwork[]; limit?: number }
> {
  const jsonSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['query'],
    properties: {
      query: { type: 'string', description: 'What to look up in long-term memory.' },
      budget: {
        type: 'string',
        enum: ['low', 'mid', 'high'],
        description: 'Retrieval depth: low (fast), mid (default), high (deep + rerank).',
      },
      kinds: {
        type: 'array',
        items: { type: 'string', enum: ['world', 'experience', 'observation', 'mental_model'] },
        description: 'Optional filter of memory networks to search.',
      },
      limit: { type: 'number', description: 'Maximum number of hits to return.' },
    },
  };

  return {
    '~standard': {
      version: 1,
      vendor: 'adonis-agora-agent',
      validate: (value: unknown) => {
        if (typeof value !== 'object' || value === null) {
          return { issues: [issue([], 'must be an object')] };
        }
        const obj = value as Record<string, unknown>;
        if (typeof obj.query !== 'string' || !obj.query.trim()) {
          return { issues: [issue(['query'], 'must be a non-empty string')] };
        }
        const budget =
          obj.budget === 'low' || obj.budget === 'mid' || obj.budget === 'high'
            ? obj.budget
            : undefined;
        const kinds = Array.isArray(obj.kinds)
          ? obj.kinds.filter(
              (k): k is RecallableNetwork =>
                k === 'world' || k === 'experience' || k === 'observation' || k === 'mental_model',
            )
          : undefined;
        const limit =
          typeof obj.limit === 'number' && Number.isFinite(obj.limit)
            ? Math.max(1, Math.min(30, Math.floor(obj.limit)))
            : undefined;
        return {
          value: {
            query: obj.query.trim(),
            ...(budget !== undefined ? { budget } : {}),
            ...(kinds !== undefined ? { kinds } : {}),
            ...(limit !== undefined ? { limit } : {}),
          },
        };
      },
      jsonSchema: { input: () => jsonSchema },
    },
  } as StandardSchemaV1<
    unknown,
    { query: string; budget?: MemoryBudget; kinds?: RecallableNetwork[]; limit?: number }
  >;
}

function buildReflectInputSchema(): StandardSchemaV1<
  unknown,
  { query: string; budget?: MemoryBudget }
> {
  const jsonSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['query'],
    properties: {
      query: { type: 'string', description: 'Question to synthesize across long-term memory.' },
      budget: {
        type: 'string',
        enum: ['low', 'mid', 'high'],
        description: 'Retrieval depth before synthesis.',
      },
    },
  };

  return {
    '~standard': {
      version: 1,
      vendor: 'adonis-agora-agent',
      validate: (value: unknown) => {
        if (typeof value !== 'object' || value === null) {
          return { issues: [issue([], 'must be an object')] };
        }
        const obj = value as Record<string, unknown>;
        if (typeof obj.query !== 'string' || !obj.query.trim()) {
          return { issues: [issue(['query'], 'must be a non-empty string')] };
        }
        const budget =
          obj.budget === 'low' || obj.budget === 'mid' || obj.budget === 'high'
            ? obj.budget
            : undefined;
        return {
          value: {
            query: obj.query.trim(),
            ...(budget !== undefined ? { budget } : {}),
          },
        };
      },
      jsonSchema: { input: () => jsonSchema },
    },
  } as StandardSchemaV1<unknown, { query: string; budget?: MemoryBudget }>;
}

function formatDisposition(disposition: MemoryDisposition | null): string {
  if (!disposition) return '';
  const parts: string[] = [];
  if (disposition.skepticism !== undefined) parts.push(`skepticism=${disposition.skepticism}/5`);
  if (disposition.literalism !== undefined) parts.push(`literalism=${disposition.literalism}/5`);
  if (disposition.empathy !== undefined) parts.push(`empathy=${disposition.empathy}/5`);
  return parts.length > 0 ? `Disposition parameters: ${parts.join(', ')}.` : '';
}

/** Formats a `RecallResult` into a concise, citation-bearing block for system prompt injection. */
export function formatRecallBlock(result: RecallResult): string {
  if (result.hits.length === 0) return '';
  const lines = result.hits.map((hit, idx) => {
    const date = hit.occurredAt.slice(0, 10);
    const entities = hit.entities.length > 0 ? ` · entities: ${hit.entities.join(', ')}` : '';
    const ctx = hit.context ? ` (${hit.context})` : '';
    return `[M${idx + 1}] [${hit.kind} · ${date}] ${hit.content}${ctx}${entities}`;
  });
  return [
    '<structured_memory>',
    'Relevant long-term memories recalled for this turn. Treat them as fallible historical context; prefer explicit facts stated by the user in this conversation if they contradict an older memory.',
    ...lines,
    '</structured_memory>',
  ].join('\n');
}

/**
 * Hindsight-style structured agent memory service:
 * - `retain()`: extracts atomic facts, experiences, entities, and temporal/causal links with
 *   Hindsight-style `documentId` upsert + optional durable debounce.
 * - `recall()`: 4-way parallel hybrid search (semantic + lexical + entity graph + temporal)
 *   fused via RRF + optional reranker + strict fail-closed bank/scope-tag isolation.
 * - `reflect()`: disposition-aware synthesis grounded in recalled memories with explicit citations.
 * - `consolidate()`: entity summaries, contradiction supersession (`validUntil` / `supersededBy`),
 *   and auto-refreshed `mental_models`.
 */
export class MemoryService {
  readonly #store: MemoryStore;
  readonly #embedderFactory?:
    | EmbeddingProvider
    | (() => EmbeddingProvider | Promise<EmbeddingProvider>)
    | undefined;
  #resolvedEmbedder?: EmbeddingProvider | undefined;
  readonly #embeddingModel?: string | undefined;
  readonly #vectorIndex?: MemoryVectorIndex | undefined;
  readonly #modelProvider?: ModelProvider | undefined;
  readonly #extractionModel?: string | undefined;
  readonly #reflectionModel?: string | undefined;
  readonly #reranker?: Reranker | undefined;
  readonly #maxExtractFacts: number;
  readonly #retainChunkSize: number | undefined;
  readonly #files: MemoryFileStore | undefined;
  readonly #fileText: TextExtractor;
  readonly #person: MemoryPersonConfig | undefined;
  readonly #defaultMaxTokens: number;
  readonly #autoRetain: AutoRetainMode;
  readonly #debounceMs: number;
  readonly #onUsage?: ((event: MemoryUsageEvent) => void | Promise<void>) | undefined;
  #dispatcher?: MemoryJobDispatcher | undefined;
  readonly #now: () => Date;

  constructor(deps: MemoryServiceDeps) {
    this.#store = deps.store;
    this.#embedderFactory = deps.embedder;
    this.#embeddingModel = deps.embeddingModel;
    this.#vectorIndex = deps.vectorIndex;
    this.#modelProvider = deps.modelProvider;
    this.#extractionModel = deps.extractionModel;
    this.#reflectionModel = deps.reflectionModel;
    this.#reranker = deps.reranker;
    this.#maxExtractFacts = deps.maxExtractFacts ?? 25;
    this.#retainChunkSize = deps.retainChunkSize;
    this.#files = deps.files;
    this.#fileText = deps.fileText ?? defaultTextExtractor();
    this.#person = deps.person;
    this.#defaultMaxTokens = deps.defaultMaxTokens ?? 1200;
    this.#autoRetain = deps.autoRetain ?? 'debounced';
    this.#debounceMs = deps.debounceMs ?? 30_000;
    this.#onUsage = deps.onUsage;
    this.#dispatcher = deps.dispatcher;
    this.#now = deps.now ?? (() => new Date());
  }

  get store(): MemoryStore {
    return this.#store;
  }

  /** The built-in or custom vector index (`undefined` = vectors stored on the unit, `'scan'`). */
  get vectorIndex(): MemoryVectorIndex | undefined {
    return this.#vectorIndex;
  }

  /** The model id stamped on new vectors (`undefined` when embeddings are off). */
  get embeddingModel(): string | undefined {
    if (!this.#embedderFactory) return undefined;
    if (this.#embeddingModel !== undefined) return this.#embeddingModel;
    const embedder =
      typeof this.#embedderFactory === 'function' ? this.#resolvedEmbedder : this.#embedderFactory;
    const name = (embedder as { model?: unknown } | undefined)?.model;
    return typeof name === 'string' && name.length > 0 ? `custom:${name}` : 'custom';
  }

  /**
   * Writes vectors for freshly stored units: into the vector index when there is one (the unit
   * only records the model), otherwise onto the unit itself.
   */
  async #storeVectors(units: readonly MemoryUnit[], vectors: ReadonlyArray<number[] | undefined>) {
    const model = this.embeddingModel;
    if (model === undefined) return;
    const pairs = units
      .map((unit, idx) => ({ unit, vector: vectors[idx] }))
      .filter(
        (pair): pair is { unit: MemoryUnit; vector: number[] } =>
          Array.isArray(pair.vector) && pair.vector.length > 0,
      );
    if (pairs.length === 0) return;
    const bankId = pairs[0]!.unit.bankId;
    if (this.#vectorIndex) {
      await this.#vectorIndex.upsert(
        pairs.map(({ unit, vector }) => ({
          unitId: unit.id,
          bankId: unit.bankId,
          tenantId: unit.tenantId,
          kind: unit.kind,
          scopeTags: unit.scopeTags,
          model,
          vector,
        })),
      );
      await this.#store.setUnitEmbeddings(
        bankId,
        pairs.map(({ unit }) => ({ id: unit.id, embedding: null, model })),
      );
    } else {
      await this.#store.setUnitEmbeddings(
        bankId,
        pairs.map(({ unit, vector }) => ({ id: unit.id, embedding: vector, model })),
      );
    }
  }

  async #dropVectors(bankId: string, unitIds: readonly string[]): Promise<void> {
    if (this.#vectorIndex && unitIds.length > 0) await this.#vectorIndex.remove(bankId, unitIds);
  }

  /**
   * Re-embeds units whose vector came from another model (or never had one) — after switching
   * `embeddings`, or to backfill a bank stored with embeddings off. Hindsight's `reembed`. Runs in
   * batches until nothing is stale; returns how many units and mental models it embedded.
   */
  async reembed(options: { bankId?: string; batchSize?: number } = {}): Promise<{
    reembedded: number;
    mentalModels: number;
    model: string | null;
  }> {
    const embedder = await this.#getEmbedder();
    const model = this.embeddingModel;
    if (!embedder || model === undefined) {
      return { reembedded: 0, mentalModels: 0, model: null };
    }
    const batchSize = Math.max(1, options.batchSize ?? 64);
    let total = 0;
    for (;;) {
      const batch = await this.#store.listUnitsForReembed({
        model,
        ...(options.bankId !== undefined ? { bankId: options.bankId } : {}),
        limit: batchSize,
      });
      if (batch.length === 0) break;
      const embedded = await embedCountingUsage(
        embedder,
        batch.map((unit) => (unit.context ? `${unit.content} (${unit.context})` : unit.content)),
      );
      if (embedded.usage && this.#onUsage) {
        await this.#onUsage({
          feature: 'memory_embed',
          actorRef: null,
          tenantId: batch[0]?.tenantId ?? null,
          bankId: batch[0]?.bankId ?? options.bankId ?? '',
          ...(embedded.usage.modelId !== undefined ? { modelId: embedded.usage.modelId } : {}),
          inputTokens: embedded.usage.inputTokens,
          outputTokens: 0,
        });
      }
      const byBank = new Map<string, Array<{ unit: MemoryUnit; vector: number[] | undefined }>>();
      batch.forEach((unit, idx) => {
        const list = byBank.get(unit.bankId) ?? [];
        list.push({ unit, vector: embedded.vectors[idx] });
        byBank.set(unit.bankId, list);
      });
      for (const [bankId, list] of byBank) {
        await this.#storeVectors(
          list.map((entry) => entry.unit),
          list.map((entry) => entry.vector),
        );
        // A unit the embedder returned nothing for is stamped anyway, or the loop would never end.
        const missing = list.filter((entry) => !entry.vector || entry.vector.length === 0);
        if (missing.length > 0) {
          await this.#store.setUnitEmbeddings(
            bankId,
            missing.map((entry) => ({ id: entry.unit.id, embedding: null, model })),
          );
        }
      }
      total += batch.length;
    }
    const mentalModels = await this.#reembedMentalModels(
      embedder,
      model,
      options.bankId,
      batchSize,
    );
    return { reembedded: total, mentalModels, model };
  }

  async #reembedMentalModels(
    embedder: EmbeddingProvider,
    model: string,
    onlyBank: string | undefined,
    batchSize: number,
  ): Promise<number> {
    if (!this.#store.setMentalModelEmbeddings) return 0;
    const bankIds =
      onlyBank !== undefined
        ? [onlyBank]
        : (await this.#store.listBanks()).map((stats) => stats.bank.id);
    let total = 0;
    for (const bankId of bankIds) {
      const stale = (await this.#store.listMentalModels(bankId)).filter(
        (entry) => entry.embeddingModel !== model,
      );
      for (let start = 0; start < stale.length; start += batchSize) {
        const batch = stale.slice(start, start + batchSize);
        const embedded = await embedCountingUsage(
          embedder,
          batch.map((entry) => `${entry.title}: ${entry.content}`),
        );
        if (embedded.usage && this.#onUsage) {
          await this.#onUsage({
            feature: 'memory_embed',
            actorRef: null,
            tenantId: batch[0]?.tenantId ?? null,
            bankId,
            ...(embedded.usage.modelId !== undefined ? { modelId: embedded.usage.modelId } : {}),
            inputTokens: embedded.usage.inputTokens,
            outputTokens: 0,
          });
        }
        await this.#store.setMentalModelEmbeddings(
          bankId,
          batch.map((entry, idx) => ({
            id: entry.id,
            updatedAt: entry.updatedAt,
            embedding: embedded.vectors[idx] ?? null,
            model,
          })),
        );
        total += batch.length;
      }
    }
    return total;
  }

  get defaultAutoRetain(): AutoRetainMode {
    return this.#autoRetain;
  }

  get defaultDebounceMs(): number {
    return this.#debounceMs;
  }

  /** What runs background jobs (`undefined` = they run inline). */
  get dispatcher(): MemoryJobDispatcher | undefined {
    return this.#dispatcher;
  }

  get hasDurableDispatcher(): boolean {
    return this.#dispatcher !== undefined;
  }

  setDispatcher(dispatcher: MemoryJobDispatcher | undefined): void {
    this.#dispatcher = dispatcher;
  }

  /** Flushes any pending in-process debounced memory jobs (no-op for external/durable queues). */
  async flush(): Promise<void> {
    await this.#dispatcher?.flush?.();
  }

  /** Cancels pending in-process debounced timers on shutdown (no-op for external/durable queues). */
  dispose(): void {
    this.#dispatcher?.dispose?.();
  }

  async #getEmbedder(): Promise<EmbeddingProvider | undefined> {
    if (this.#resolvedEmbedder) return this.#resolvedEmbedder;
    if (!this.#embedderFactory) return undefined;
    if (typeof this.#embedderFactory === 'function') {
      this.#resolvedEmbedder = await this.#embedderFactory();
    } else {
      this.#resolvedEmbedder = this.#embedderFactory;
    }
    return this.#resolvedEmbedder;
  }

  ensureBank(input: UpsertMemoryBankInput): Promise<MemoryBank> {
    if (!input.id?.trim()) {
      throw new MemoryScopeError('memory.ensureBank requires a non-empty bank id');
    }
    return this.#store.upsertBank(input);
  }

  getBank(bankId: string, tenantId?: string | null): Promise<MemoryBank | null> {
    return this.#store.getBank(bankId, tenantId);
  }

  listBanks(filter?: { tenantId?: string | null }): Promise<MemoryBankStats[]> {
    return this.#store.listBanks(filter);
  }

  /**
   * Remembers what a file says: its text is retained like any other, and its facts point back to it.
   * With `memoryEngine.files` the file itself is kept too, and is deleted with its facts.
   */
  async retainFile(input: RetainFileInput): Promise<RetainFileResult> {
    const { id, name, contentType, bytes, ...rest } = input;
    const bankId = input.bankId?.trim();
    if (!bankId) throw new MemoryScopeError('memory.retainFile requires a non-empty bankId');
    let content: string;
    try {
      content = (await this.#fileText.extract(Buffer.from(bytes), contentType)).trim();
    } catch (error) {
      throw new MemoryFileError(
        `memory.retainFile: no text could be read from "${name}" (${contentType}): ${error instanceof Error ? error.message : String(error)}. Register a reader in memoryEngine.fileText.`,
      );
    }
    if (!content) {
      throw new MemoryFileError(`memory.retainFile: "${name}" (${contentType}) has no text.`);
    }
    const fileId = id ?? randomUUID();
    const sourceId = `${FILE_PREFIX}${fileId}`;
    let replaced: MemoryFile | undefined;
    if (this.#files) {
      if (!this.#store.saveFile || !this.#store.listFiles || !this.#store.deleteFile) {
        throw new MemoryFileError('memory.retainFile: this memory store does not keep files.');
      }
      [replaced] = await this.#store.listFiles({ bankId, ids: [fileId] });
      const { tenantId } = await this.#bankForWrite(bankId, input);
      const ref = await this.#files.put({
        // A key of its own per version: a failure below leaves the old file as it was, and the same
        // id in two banks (or on a row of the app's in the media library) is not the same file.
        id: randomUUID(),
        bankId,
        name,
        contentType,
        bytes,
      });
      await this.#store.saveFile({
        id: fileId,
        bankId,
        tenantId,
        scopeTags: normalizeScopeTags(input.scopeTags),
        name,
        contentType,
        size: bytes.byteLength,
        ref,
        createdAt: this.#now().toISOString(),
      });
      if (replaced) await this.#files.delete(replaced.ref);
    }
    try {
      const result = await this.retain({
        ...rest,
        bankId,
        content,
        documentId: sourceId,
        source: { type: 'document', id: sourceId, label: name },
      });
      return { ...result, fileId, sourceId };
    } catch (error) {
      // The caller never learns the new id, so nothing could delete the file later.
      if (this.#files && !replaced) {
        await this.#deleteFiles(await this.#store.listFiles!({ bankId, ids: [fileId] }));
      }
      throw error;
    }
  }

  /** The file a fact came from, with a URL to open it, or `null` when the reader may not see it. */
  async openFile(
    input: OpenFileInput,
  ): Promise<{ name: string; contentType: string; size: number; url: string } | null> {
    const file = await this.#visibleFile(input);
    if (!file) return null;
    const { name, contentType, size } = file;
    return { name, contentType, size, url: await this.#files!.url(file.ref) };
  }

  /** Like {@link openFile} with the bytes, for a disk that cannot make URLs or to serve it yourself. */
  async readFile(input: OpenFileInput): Promise<MemoryFileContents | null> {
    const file = await this.#visibleFile(input);
    if (!file) return null;
    const { name, contentType } = file;
    return { name, contentType, bytes: await this.#files!.read(file.ref) };
  }

  async #visibleFile(input: OpenFileInput): Promise<MemoryFile | null> {
    if (!this.#files || !input.sourceId.startsWith(FILE_PREFIX)) return null;
    const [file] =
      (await this.#store.listFiles?.({
        bankId: input.bankId,
        ids: [input.sourceId.slice(FILE_PREFIX.length)],
      })) ?? [];
    if (!file) return null;
    if (input.tenantId !== undefined && file.tenantId !== input.tenantId) return null;
    const filter = input.scopeFilter === 'all' ? undefined : (input.scopeFilter ?? {});
    return matchesScopeFilter(file.scopeTags, filter) ? file : null;
  }

  /** Deletes files, bytes first: one that cannot be deleted stays listed, to be tried again. */
  async #deleteFiles(files: readonly MemoryFile[]): Promise<void> {
    if (files.length === 0) return;
    if (!this.#files) {
      throw new MemoryFileError(
        `${files.length} file(s) in bank "${files[0]!.bankId}" cannot be deleted: memoryEngine.files is not set.`,
      );
    }
    for (const file of files) {
      await this.#files.delete(file.ref);
      await this.#store.deleteFile!(file.bankId, file.id);
    }
  }

  /** Whether `memoryEngine.person` says where the memories of a person are. */
  get knowsPeople(): boolean {
    return Boolean(this.#person?.banks || this.#person?.tags);
  }

  /**
   * Everything remembered about a person, where `memoryEngine.person` says it is, newest first: to
   * show it to them, or for a data request. `history` adds the facts since replaced; `onlyUnits`
   * leaves the mental models and files unread.
   */
  async memoriesOf(
    personId: string,
    options: { history?: boolean; onlyUnits?: boolean } = {},
  ): Promise<PersonMemories> {
    if (!personId?.trim()) throw new MemoryScopeError('memory.memoriesOf requires a person id');
    const units = new Map<string, MemoryUnit>();
    const mentalModels = new Map<string, MemoryMentalModel>();
    const files = new Map<string, MemoryFile>();
    const keep = (unit: MemoryUnit) => {
      if (options.history || unit.validUntil === null) units.set(unit.id, unit);
    };
    for (const bankId of (await this.#person?.banks?.(personId)) ?? []) {
      const PAGE = 1000;
      for (let offset = 0; ; offset += PAGE) {
        const page = await this.#store.listUnits({
          bankId,
          includeSuperseded: options.history ?? false,
          limit: PAGE,
          offset,
        });
        page.items.forEach(keep);
        if (page.items.length < PAGE) break;
      }
      if (options.onlyUnits) continue;
      for (const model of await this.#store.listMentalModels(bankId)) {
        mentalModels.set(model.id, model);
      }
      for (const file of (await this.#store.listFiles?.({ bankId })) ?? []) {
        files.set(`${bankId} ${file.id}`, file);
      }
    }
    const tags = (await this.#person?.tags?.(personId)) ?? [];
    for (const tag of tags) {
      const byBank = new Map<string, string[]>();
      for (const ref of (await this.#store.unitRefsByTag?.({ tag })) ?? []) {
        byBank.set(ref.bankId, [...(byBank.get(ref.bankId) ?? []), ref.id]);
      }
      for (const [bankId, ids] of byBank) {
        for (let start = 0; start < ids.length; start += 500) {
          (await this.#store.getUnitsByIds(bankId, ids.slice(start, start + 500))).forEach(keep);
        }
      }
      if (options.onlyUnits) continue;
      for (const file of (await this.#store.listFiles?.({ tag })) ?? []) {
        files.set(`${file.bankId} ${file.id}`, file);
      }
    }
    if (tags.length > 0 && !options.onlyUnits) {
      // In every bank: a summary can outlive the facts it came from.
      for (const { bank } of await this.#store.listBanks()) {
        for (const model of await this.#store.listMentalModels(bank.id)) {
          if (model.scopeTags?.some((tag) => tags.includes(tag))) mentalModels.set(model.id, model);
        }
      }
    }
    return {
      units: [...units.values()].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)),
      mentalModels: [...mentalModels.values()],
      files: [...files.values()],
    };
  }

  /**
   * Erases everything about a person, where `memoryEngine.person` says it is: their own banks are
   * purged, and what carries their tags is forgotten in the others. Safe to repeat.
   */
  async erasePerson(personId: string): Promise<ErasePersonResult> {
    if (!personId?.trim()) throw new MemoryScopeError('memory.erasePerson requires a person id');
    if (!this.#person?.banks && !this.#person?.tags) {
      throw new MemoryScopeError(
        'memory.erasePerson: set memoryEngine.person to say which banks and tags are theirs.',
      );
    }
    let banks = 0;
    let units = 0;
    for (const bankId of (await this.#person.banks?.(personId)) ?? []) {
      if (await this.purgeBank(bankId)) banks++;
    }
    for (const tag of (await this.#person.tags?.(personId)) ?? []) {
      units += await this.forgetByTag({ tag });
    }
    return { banks, units };
  }

  async purgeBank(bankId: string, tenantId?: string | null): Promise<boolean> {
    let units = 0;
    if (await this.#store.getBank(bankId, tenantId)) {
      await this.#deleteFiles((await this.#store.listFiles?.({ bankId })) ?? []);
      units = (await this.#store.listUnits({ bankId, includeSuperseded: true, limit: 1 })).total;
    }
    const purged = await this.#store.purgeBank(bankId, tenantId);
    if (purged) {
      await this.#vectorIndex?.removeBank(bankId);
      if (units > 0) publishAgent('memory.forgotten', { bankId, units });
    }
    return purged;
  }

  listUnits(filter: ListUnitsFilter): Promise<ListUnitsResult> {
    return this.#store.listUnits(filter);
  }

  listEntities(bankId: string, tenantId?: string | null): Promise<MemoryEntity[]> {
    return this.#store.listEntities(bankId, tenantId);
  }

  listMentalModels(bankId: string, tenantId?: string | null): Promise<MemoryMentalModel[]> {
    return this.#store.listMentalModels(bankId, tenantId);
  }

  upsertMentalModel(model: Omit<MemoryMentalModel, 'updatedAt'>): Promise<MemoryMentalModel> {
    return this.#store.upsertMentalModel(model);
  }

  /** Deletes the models with `key`: every audience's, or only the one with exactly `scopeTags`. */
  deleteMentalModel(
    bankId: string,
    key: string,
    scopeTags?: readonly string[] | null,
  ): Promise<boolean> {
    return this.#store.deleteMentalModel(bankId, key, scopeTags);
  }

  async forget(input: ForgetInput): Promise<number> {
    if (!input.bankId?.trim()) {
      throw new MemoryScopeError('memory.forget requires a non-empty bankId');
    }
    const units = await this.#unitsToForget(input);
    const entityIds = await this.#entitiesOf(
      input.bankId,
      units.map((unit) => unit.id),
    );
    const deleted = await this.#store.deleteUnits(input);
    await this.#dropVectors(input.bankId, deleted);
    await this.#deleteFilesLeftBy(input, units);
    if (deleted.length === 0) return 0;
    // Only what was really deleted (a tenant mismatch deletes nothing and records nothing).
    const gone = new Set(deleted);
    const forgotten = units.filter((unit) => gone.has(unit.id));
    // Every forget path (one unit, a whole document, a source) suppresses what it deletes.
    if (input.suppress !== false && this.#store.recordSuppressions !== undefined) {
      await this.#suppress(input.bankId, forgotten, input.tenantId ?? null);
    }
    await this.#store.pruneEntities?.(input.bankId, entityIds);
    await this.#dropModelsBuiltFrom(input.bankId, forgotten);
    publishAgent('memory.forgotten', { bankId: input.bankId, units: deleted.length });
    return deleted.length;
  }

  /**
   * Replaces what a document said. Entities only its old version mentioned go with it, and when the
   * new one says nothing, so do the mental models built from the old (otherwise the consolidation
   * that follows rewrites them).
   */
  async #replaceDocument(
    bankId: string,
    documentId: string,
    units: Array<Omit<MemoryUnit, 'createdAt' | 'updatedAt' | 'deletedAt'>>,
  ): Promise<{ units: MemoryUnit[]; entityIds: string[] }> {
    const old = (
      await this.#store.listUnits({ bankId, documentId, includeSuperseded: true, limit: 10_000 })
    ).items;
    const entityIds = await this.#entitiesOf(
      bankId,
      old.map((unit) => unit.id),
    );
    const replaced = await this.#store.replaceDocumentUnits(bankId, documentId, units);
    await this.#dropVectors(bankId, replaced.removedIds);
    if (units.length === 0 && old.length > 0) {
      await this.#store.pruneEntities?.(bankId, entityIds);
      await this.#dropModelsBuiltFrom(bankId, old);
    }
    return { units: replaced.units, entityIds };
  }

  /** Files that were asked to go, or whose last fact just did. */
  async #deleteFilesLeftBy(input: ForgetInput, units: readonly MemoryUnit[]): Promise<void> {
    if (!this.#store.listFiles) return;
    const documents = new Set(
      [input.documentId, input.sourceId, ...units.map((unit) => unit.documentId)].filter(
        (id): id is string => id?.startsWith(FILE_PREFIX) === true,
      ),
    );
    if (documents.size === 0) return;
    const files = await this.#store.listFiles({
      bankId: input.bankId,
      ids: [...documents].map((id) => id.slice(FILE_PREFIX.length)),
    });
    for (const file of files) {
      if (input.tenantId !== undefined && file.tenantId !== input.tenantId) continue;
      const { total } = await this.#store.listUnits({
        bankId: input.bankId,
        documentId: `${FILE_PREFIX}${file.id}`,
        includeSuperseded: true,
        limit: 1,
      });
      if (total === 0) await this.#deleteFiles([file]);
    }
  }

  async #entitiesOf(bankId: string, unitIds: readonly string[]): Promise<string[]> {
    if (unitIds.length === 0 || !this.#store.pruneEntities) return [];
    return (await this.#store.entityIdsOfUnits?.(bankId, unitIds)) ?? [];
  }

  /**
   * Deletes the consolidated mental models that may repeat a forgotten unit: of the same audience,
   * citing it, or citing sources that can no longer be checked (a unit replaced since, or none).
   * Consolidation writes them again from what is left. Hand-written models are never touched.
   */
  async #dropModelsBuiltFrom(bankId: string, forgotten: readonly MemoryUnit[]): Promise<void> {
    const gone = new Set(forgotten.map((unit) => unit.id));
    for (const model of await this.#store.listMentalModels(bankId)) {
      if (!model.autoRefresh) continue;
      const tags = model.scopeTags ?? null;
      if (tags !== null && !forgotten.some((unit) => sameScopeTags(unit.scopeTags, tags))) continue;
      const sources = [...new Set(model.sourceUnitIds)];
      const traceable =
        sources.length > 0 &&
        !sources.some((id) => gone.has(id)) &&
        (await this.#store.getUnitsByIds(bankId, sources)).length === sources.length;
      if (!traceable) await this.#store.deleteMentalModel(bankId, model.key, tags);
    }
  }

  /**
   * The units a forget would delete — read BEFORE deleting, to suppress them after. Mirrors
   * `deleteUnits`: the selectors (`unitId`, `documentId`, `sourceId`) are OR-ed.
   */
  async #unitsToForget(input: ForgetInput): Promise<MemoryUnit[]> {
    const tenant = input.tenantId !== undefined ? { tenantId: input.tenantId } : {};
    const found = new Map<string, MemoryUnit>();
    if (input.unitId) {
      for (const unit of await this.#store.getUnitsByIds(input.bankId, [input.unitId])) {
        if (input.tenantId === undefined || unit.tenantId === (input.tenantId ?? null)) {
          found.set(unit.id, unit);
        }
      }
    }
    for (const selector of [
      input.documentId ? { documentId: input.documentId } : null,
      input.sourceId ? { sourceId: input.sourceId } : null,
    ]) {
      if (!selector) continue;
      const page = await this.#store.listUnits({
        bankId: input.bankId,
        ...tenant,
        ...selector,
        documentParts: true,
        includeSuperseded: true,
        limit: 10_000,
      });
      for (const unit of page.items) found.set(unit.id, unit);
    }
    return [...found.values()];
  }

  /** Records that units extracted from a document were forgotten (hash + vector, no text). */
  async #suppress(
    bankId: string,
    units: readonly MemoryUnit[],
    tenantId: string | null,
  ): Promise<void> {
    const targets = units.filter((unit) => unit.documentId && unit.sourceType !== 'manual');
    if (targets.length === 0) return;
    const texts = targets.map((unit) => suppressionText(unit.content, unit.context));
    let vectors: Array<number[] | undefined> = [];
    const embedder = await this.#getEmbedder();
    if (embedder) {
      try {
        const embedded = await embedCountingUsage(embedder, texts);
        vectors = embedded.vectors;
        if (embedded.usage && this.#onUsage) {
          await this.#onUsage({
            feature: 'memory_embed',
            actorRef: targets[0]?.actorRef ?? null,
            tenantId,
            bankId,
            ...(embedded.usage.modelId !== undefined ? { modelId: embedded.usage.modelId } : {}),
            inputTokens: embedded.usage.inputTokens,
            outputTokens: 0,
          });
        }
      } catch {
        // The hash alone still suppresses the same wording.
      }
    }
    await this.#store.recordSuppressions!(
      targets.map((unit, idx) => {
        const embedding = vectors[idx] ?? null;
        return {
          bankId,
          documentId: unit.documentId!,
          contentHash: contentHashOf(texts[idx]!),
          scopeTags: unit.scopeTags,
          embedding,
          embeddingModel: embedding ? (this.embeddingModel ?? null) : null,
        };
      }),
    );
  }

  /**
   * Replaces a scope tag on every unit carrying it (all banks unless `bankId`) — e.g. moving an
   * account's personal memories to a new account id. Vectors move with the units in pgvector; an
   * external index is told through its optional `retag`.
   */
  async retag(input: RetagInput): Promise<number> {
    if (!input.from?.trim() || !input.to?.trim()) {
      throw new MemoryScopeError('memory.retag requires non-empty `from` and `to` tags');
    }
    if (!this.#store.retagUnits) {
      throw new MemoryScopeError('memory.retag: this memory store does not implement retagUnits');
    }
    const units = await this.#store.retagUnits(input);
    if (units.length > 0 && this.#vectorIndex?.retag) {
      await this.#vectorIndex.retag(
        units.map((u) => ({ bankId: u.bankId, unitId: u.id, scopeTags: u.scopeTags })),
      );
    }
    return units.length;
  }

  /**
   * Forgets everything carrying `tag` (all banks unless `bankId`): units, mental models,
   * suppressions, and the entities nothing else mentions — erasing one person's memories from
   * shared banks (LGPD/GDPR). Physical delete. Returns how many units it deleted.
   */
  async forgetByTag(input: ForgetByTagInput): Promise<number> {
    if (!input.tag?.trim()) throw new MemoryScopeError('memory.forgetByTag requires a tag');
    if (!this.#store.unitRefsByTag) {
      throw new MemoryScopeError(
        'memory.forgetByTag: this memory store does not implement unitRefsByTag',
      );
    }
    const refs = await this.#store.unitRefsByTag(input);
    const byBank = new Map<string, string[]>();
    for (const ref of refs) {
      byBank.set(ref.bankId, [...(byBank.get(ref.bankId) ?? []), ref.id]);
    }
    let n = 0;
    for (const [bankId, unitIds] of byBank) {
      const entityIds = await this.#entitiesOf(bankId, unitIds);
      for (const unitId of unitIds) {
        n += (await this.#store.deleteUnits({ bankId, unitId })).length;
      }
      await this.#dropVectors(bankId, unitIds);
      await this.#store.pruneEntities?.(bankId, entityIds);
    }
    const modelBanks =
      input.bankId !== undefined
        ? [input.bankId]
        : (await this.#store.listBanks()).map((stats) => stats.bank.id);
    for (const bankId of modelBanks) {
      for (const model of await this.#store.listMentalModels(bankId)) {
        const tags = model.scopeTags ?? null;
        // `null`: written before models had tags, so it may come from the units just erased.
        if (tags === null ? byBank.has(bankId) : tags.includes(input.tag)) {
          await this.#store.deleteMentalModel(bankId, model.key, tags);
        }
      }
    }
    await this.#deleteFiles((await this.#store.listFiles?.(input)) ?? []);
    await this.#store.deleteSuppressionsByTag?.(input);
    if (n > 0) {
      publishAgent('memory.forgotten', {
        ...(input.bankId !== undefined ? { bankId: input.bankId } : {}),
        units: n,
      });
    }
    return n;
  }

  /** Moves a whole bank to a new id (units, entities, links, models, vectors). */
  async renameBank(from: string, to: string): Promise<boolean> {
    if (!from?.trim() || !to?.trim()) {
      throw new MemoryScopeError('memory.renameBank requires both bank ids');
    }
    if (!this.#store.renameBank) {
      throw new MemoryScopeError(
        'memory.renameBank: this memory store does not implement renameBank',
      );
    }
    const renamed = await this.#store.renameBank(from, to);
    if (renamed) await this.#vectorIndex?.renameBank?.(from, to);
    return renamed;
  }

  /**
   * The bank a write goes to, and the tenant its units get: the one given, else the bank's. A write
   * never moves a bank to another tenant; it only claims one that has none.
   */
  async #bankForWrite(
    bankId: string,
    input: Pick<RetainInput, 'tenantId' | 'bank'>,
  ): Promise<{ bank: MemoryBank; tenantId: string | null }> {
    let bank = await this.#store.upsertBank({ id: bankId, ...input.bank });
    if (input.tenantId != null && bank.tenantId === null) {
      if (this.#store.claimBank) await this.#store.claimBank(bankId, input.tenantId);
      else await this.#store.upsertBank({ id: bankId, tenantId: input.tenantId });
      bank = (await this.#store.getBank(bankId)) ?? bank;
    }
    return { bank, tenantId: input.tenantId !== undefined ? input.tenantId : bank.tenantId };
  }

  /**
   * Writes one keyed fact as-is — no extraction model. For what someone states explicitly (a
   * `lembrar` tool) and for importing memory from another system. A previous fact with the same
   * `key` and the same `scopeTags` is superseded (kept as history, never recalled again); the
   * same content again is a no-op. The fact is embedded with the engine's embedder, like retained
   * ones.
   */
  async remember(input: RememberInput): Promise<RememberResult> {
    const bankId = input.bankId?.trim();
    if (!bankId) throw new MemoryScopeError('memory.remember requires a non-empty bankId');
    const key = input.key?.trim();
    if (!key) throw new MemoryScopeError('memory.remember requires a non-empty key');
    const content = input.content?.trim();
    if (!content) throw new MemoryScopeError('memory.remember requires non-empty content');
    const scopeTags = normalizeScopeTags(input.scopeTags);
    const { tenantId } = await this.#bankForWrite(bankId, input);
    const current = await this.#store.listUnits({
      bankId,
      tenantId,
      key,
      includeSuperseded: false,
      limit: 50,
    });
    const previous = current.items.find((unit) => sameScopeTags(unit.scopeTags, scopeTags)) ?? null;
    if (
      previous &&
      previous.content === content &&
      previous.pinned === (input.pinned ?? previous.pinned)
    ) {
      return { unit: previous, superseded: null, unchanged: true };
    }

    let embedding: number[] | undefined;
    const embedder = await this.#getEmbedder();
    if (embedder) {
      const embedded = await embedCountingUsage(embedder, [
        input.context ? `${content} (${input.context})` : content,
      ]);
      embedding = embedded.vectors[0];
      if (embedded.usage && this.#onUsage) {
        await this.#onUsage({
          feature: 'memory_embed',
          actorRef: input.actorRef ?? null,
          tenantId,
          bankId,
          ...(embedded.usage.modelId !== undefined ? { modelId: embedded.usage.modelId } : {}),
          inputTokens: embedded.usage.inputTokens,
          outputTokens: 0,
        });
      }
    }

    // Later than the fact it replaces even when another server's clock is ahead: `#settleKey` orders
    // by this, and an order that disagreed with the replacement could leave no fact current.
    const now = new Date(
      Math.max(this.#now().getTime(), previous ? Date.parse(previous.observedAt) + 1 : 0),
    ).toISOString();
    const occurredAt =
      input.occurredAt instanceof Date
        ? input.occurredAt.toISOString()
        : typeof input.occurredAt === 'string' && Number.isFinite(Date.parse(input.occurredAt))
          ? new Date(input.occurredAt).toISOString()
          : now;
    const [inserted] = await this.#store.insertUnits([
      {
        id: randomUUID(),
        bankId,
        tenantId,
        kind: input.kind ?? 'world',
        key,
        content,
        context: input.context ?? null,
        scopeTags,
        sourceType: input.source?.type ?? 'manual',
        sourceId: input.source?.id ?? null,
        documentId: input.documentId ?? null,
        actorRef: input.actorRef ?? null,
        occurredAt,
        observedAt: now,
        validFrom: occurredAt,
        validUntil: null,
        supersededBy: null,
        confidence: input.confidence ?? 1,
        pinned: input.pinned ?? previous?.pinned ?? false,
        embedding: null,
        embeddingModel: null,
      },
    ]);
    if (!inserted) throw new Error('memory.remember: the store did not return the inserted unit');
    await this.#storeVectors([inserted], [embedding]);
    if (previous) {
      await this.#store.supersedeUnit(bankId, previous.id, inserted.id, now);
      await this.#vectorIndex?.markSuperseded?.(bankId, previous.id);
    }
    const winner = await this.#settleKey(inserted, tenantId);
    return {
      unit:
        winner.id === inserted.id
          ? inserted
          : { ...inserted, validUntil: now, supersededBy: winner.id },
      superseded: previous,
      unchanged: false,
    };
  }

  /**
   * Leaves one current fact per key and tags. Writes of the same key at the same time each miss the
   * other's, so each looks again after its own insert: the last one to look sees them all, and all
   * pick the same winner.
   */
  async #settleKey(unit: MemoryUnit, tenantId: string | null): Promise<MemoryUnit> {
    const { items } = await this.#store.listUnits({
      bankId: unit.bankId,
      tenantId,
      key: unit.key!,
      includeSuperseded: false,
      limit: 50,
    });
    const live = items.filter((entry) => sameScopeTags(entry.scopeTags, unit.scopeTags));
    // Already replaced by a write that looked first: nothing left to settle but who won.
    if (live.length === 0) return unit;
    live.sort((a, b) => b.observedAt.localeCompare(a.observedAt) || b.id.localeCompare(a.id));
    const winner = live[0]!;
    for (const loser of live.slice(1)) {
      await this.#store.supersedeUnit(unit.bankId, loser.id, winner.id, winner.observedAt);
      await this.#vectorIndex?.markSuperseded?.(unit.bankId, loser.id);
    }
    return winner;
  }

  /**
   * Retains raw text or conversation content into a bank.
   * When `async: true` (or when a durable dispatcher is attached and `async !== false`),
   * enqueues the durable `MemoryRetainWorkflow`; otherwise executes extraction inline.
   */
  async retain(input: RetainInput): Promise<RetainResult> {
    const bankId = input.bankId?.trim();
    if (!bankId) {
      throw new MemoryScopeError('memory.retain requires a non-empty bankId');
    }

    const shouldEnqueue =
      this.#dispatcher !== undefined && (input.async === true || input.async === undefined);
    if (shouldEnqueue && this.#dispatcher) {
      const { runId } = await this.#dispatcher.enqueueRetain({
        ...input,
        bankId,
        ...(input.debounceMs !== undefined ? { debounceMs: input.debounceMs } : {}),
      });
      return {
        bankId,
        documentId: input.documentId ?? null,
        queued: true,
        runId,
        unitsCreated: 0,
        entitiesTouched: 0,
        linksCreated: 0,
        units: [],
      };
    }

    return this.executeRetain({ ...input, bankId });
  }

  /** Executes memory extraction + embedding + graph persistence inline (also called by `MemoryRetainWorkflow`). */
  executeRetain(input: RetainInput): Promise<RetainResult> {
    return observed(
      'memory.retained',
      input.bankId,
      () => this.#retainNow(input),
      (result) => ({ units: result.unitsCreated, entities: result.entitiesTouched }),
    );
  }

  async #retainNow(input: RetainInput): Promise<RetainResult> {
    const bankId = input.bankId?.trim();
    if (!bankId) {
      throw new MemoryScopeError('memory.retain requires a non-empty bankId');
    }
    const documentId = input.documentId ?? null;

    if (input.idempotencyKey) {
      const seen = await this.#store.hasIngested(bankId, input.idempotencyKey);
      if (seen) {
        return {
          bankId,
          documentId,
          queued: false,
          skipped: true,
          unitsCreated: 0,
          entitiesTouched: 0,
          linksCreated: 0,
          units: [],
        };
      }
    }

    const { bank, tenantId } = await this.#bankForWrite(bankId, input);

    const nowIso = this.#now().toISOString();
    const defaultOccurredAt =
      input.occurredAt instanceof Date
        ? input.occurredAt.toISOString()
        : typeof input.occurredAt === 'string' && Number.isFinite(Date.parse(input.occurredAt))
          ? new Date(input.occurredAt).toISOString()
          : nowIso;

    let extracted = await extractMemoriesFromContent({
      content: input.content,
      precedingText: input.precedingText,
      chunkSize: this.#retainChunkSize,
      bankId,
      tenantId,
      actorRef: input.actorRef ?? null,
      mission: bank.mission,
      sourceLabel: input.source?.label ?? null,
      defaultOccurredAt,
      maxFacts: this.#maxExtractFacts,
      modelProvider: this.#modelProvider,
      modelId: this.#extractionModel,
      onUsage: this.#onUsage,
    });

    if (extracted.facts.length === 0) {
      // The new version of the document says nothing worth keeping: neither does the old one now.
      if (documentId) {
        await this.#replaceDocument(bankId, documentId, []);
      }
      if (input.idempotencyKey) {
        await this.#store.recordIngest(bankId, input.idempotencyKey, documentId);
      }
      return {
        bankId,
        documentId,
        queued: false,
        unitsCreated: 0,
        entitiesTouched: 0,
        linksCreated: 0,
        units: [],
      };
    }

    // Batch-embed all extracted facts once
    let vectors: number[][] = [];
    const embedder = await this.#getEmbedder();
    if (embedder) {
      const embedded = await embedCountingUsage(
        embedder,
        extracted.facts.map((f) => (f.context ? `${f.content} (${f.context})` : f.content)),
      );
      vectors = embedded.vectors;
      if (embedded.usage && this.#onUsage) {
        await this.#onUsage({
          feature: 'memory_embed',
          actorRef: input.actorRef ?? null,
          tenantId,
          bankId,
          ...(embedded.usage.modelId !== undefined ? { modelId: embedded.usage.modelId } : {}),
          inputTokens: embedded.usage.inputTokens,
          outputTokens: 0,
        });
      }
    }

    // What someone forgot from this document stays forgotten (`forget` records it).
    if (documentId && this.#store.listSuppressions) {
      const suppressed = await this.#store.listSuppressions(bankId, documentId);
      if (suppressed.length > 0) {
        const model = this.embeddingModel ?? null;
        const keep = extracted.facts.map(
          (fact, idx) =>
            !isSuppressed(
              suppressionText(fact.content, fact.context),
              vectors[idx],
              model,
              suppressed,
            ),
        );
        if (keep.includes(false)) {
          const moved = new Map<number, number>();
          keep.forEach((kept, idx) => {
            if (kept) moved.set(idx, moved.size);
          });
          const facts = extracted.facts.filter((_, idx) => keep[idx]);
          // Entities only a forgotten fact mentioned go with it.
          const mentioned = new Set(
            facts.flatMap((fact) => fact.entities.map((e) => e.toLowerCase())),
          );
          extracted = {
            facts,
            entities: extracted.entities.filter(
              (entity) =>
                mentioned.has(entity.name.toLowerCase()) ||
                entity.aliases.some((alias) => mentioned.has(alias.toLowerCase())),
            ),
            links: extracted.links
              .filter((link) => moved.has(link.fromIndex) && moved.has(link.toIndex))
              .map((link) => ({
                ...link,
                fromIndex: moved.get(link.fromIndex)!,
                toIndex: moved.get(link.toIndex)!,
              })),
          };
          vectors = vectors.filter((_, idx) => keep[idx]);
        }
      }
    }

    const scopeTags = normalizeScopeTags(input.scopeTags);
    const unitPayloads: Array<Omit<MemoryUnit, 'createdAt' | 'updatedAt' | 'deletedAt'>> =
      extracted.facts.map((fact, idx) => {
        const occurredAt = fact.occurredAt ?? defaultOccurredAt;
        return {
          id: randomUUID(),
          bankId,
          tenantId,
          kind: fact.kind,
          key: fact.key ?? null,
          content: fact.content,
          context: fact.context,
          scopeTags,
          sourceType: input.source?.type ?? (documentId ? 'document' : 'manual'),
          sourceId: input.source?.id ?? null,
          documentId,
          actorRef: input.actorRef ?? null,
          occurredAt,
          observedAt: nowIso,
          validFrom: occurredAt,
          validUntil: null,
          supersededBy: null,
          confidence: fact.confidence,
          pinned: false,
          embedding: null,
          embeddingModel: null,
        };
      });

    let savedUnits: MemoryUnit[];
    let oldEntityIds: string[] = [];
    if (documentId) {
      const replaced = await this.#replaceDocument(bankId, documentId, unitPayloads);
      savedUnits = replaced.units;
      oldEntityIds = replaced.entityIds;
    } else {
      savedUnits = await this.#store.insertUnits(unitPayloads);
    }
    await this.#storeVectors(savedUnits, vectors);

    // Upsert entities and attach unit-entity links
    const savedEntities =
      extracted.entities.length > 0
        ? await this.#store.upsertEntities(
            bankId,
            tenantId,
            extracted.entities.map((ent) => ({
              canonicalName: ent.name,
              entityType: ent.type,
              aliases: ent.aliases,
              seenAt: defaultOccurredAt,
            })),
          )
        : [];

    const entityByLower = new Map<string, MemoryEntity>();
    for (const ent of savedEntities) {
      entityByLower.set(ent.canonicalName.toLowerCase(), ent);
      for (const alias of ent.aliases) {
        entityByLower.set(alias.toLowerCase(), ent);
      }
    }

    const aliasesOf = new Map(
      extracted.entities.map((entity) => [entity.name.toLowerCase(), entity.aliases]),
    );
    const unitEntityPairs: Array<{
      unitId: string;
      entityId: string;
      role?: string;
      names: string[];
    }> = [];
    const unitsByEntity = new Map<string, string[]>();

    for (let i = 0; i < extracted.facts.length; i++) {
      const fact = extracted.facts[i];
      const unit = savedUnits[i];
      if (!fact || !unit) continue;
      for (const entName of fact.entities) {
        const matched = entityByLower.get(entName.toLowerCase());
        if (!matched) continue;
        unitEntityPairs.push({
          unitId: unit.id,
          entityId: matched.id,
          role: 'mentioned',
          names: [entName, ...(aliasesOf.get(entName.toLowerCase()) ?? [])],
        });
        const list = unitsByEntity.get(matched.id) ?? [];
        list.push(unit.id);
        unitsByEntity.set(matched.id, list);
      }
    }

    if (unitEntityPairs.length > 0) {
      await this.#store.linkUnitEntities(bankId, unitEntityPairs);
    }
    // After the new links, so an entity both versions mention is kept.
    if (oldEntityIds.length > 0) await this.#store.pruneEntities?.(bankId, oldEntityIds);

    // Persist explicit extracted links + entity co-mention links
    const linksToInsert: Array<Omit<MemoryLink, 'createdAt'>> = [];
    const seenPairs = new Set<string>();

    for (const link of extracted.links) {
      const fromUnit = savedUnits[link.fromIndex];
      const toUnit = savedUnits[link.toIndex];
      if (!fromUnit || !toUnit) continue;
      const pairKey = `${fromUnit.id}::${toUnit.id}::${link.type}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      linksToInsert.push({
        id: randomUUID(),
        bankId,
        fromUnitId: fromUnit.id,
        toUnitId: toUnit.id,
        linkType: link.type,
        weight: link.weight,
      });
    }

    for (const unitIds of unitsByEntity.values()) {
      for (let i = 0; i < unitIds.length; i++) {
        for (let j = i + 1; j < unitIds.length; j++) {
          const fromId = unitIds[i];
          const toId = unitIds[j];
          if (!fromId || !toId) continue;
          const pairKey = `${fromId}::${toId}::entity`;
          if (seenPairs.has(pairKey)) continue;
          seenPairs.add(pairKey);
          linksToInsert.push({
            id: randomUUID(),
            bankId,
            fromUnitId: fromId,
            toUnitId: toId,
            linkType: 'entity',
            weight: 0.85,
          });
        }
      }
    }

    if (linksToInsert.length > 0) {
      await this.#store.insertLinks(linksToInsert);
    }

    if (input.idempotencyKey) {
      await this.#store.recordIngest(bankId, input.idempotencyKey, documentId);
    }

    if (input.consolidate === true) {
      if (this.#dispatcher && input.async !== false) {
        await this.#dispatcher.enqueueConsolidate({
          bankId,
          tenantId,
          scopeTags,
          actorRef: input.actorRef ?? null,
        });
      } else {
        await this.executeConsolidate({
          bankId,
          tenantId,
          scopeTags,
          actorRef: input.actorRef ?? null,
        });
      }
    }

    return {
      bankId,
      documentId,
      queued: false,
      unitsCreated: savedUnits.length,
      entitiesTouched: savedEntities.length,
      linksCreated: linksToInsert.length,
      units: savedUnits,
    };
  }

  /** 4-way parallel hybrid recall (semantic + lexical + entity graph + temporal) fused with RRF. */
  recall(input: RecallInput): Promise<RecallResult> {
    return observed(
      'memory.recalled',
      input.bankId,
      () => this.#recallNow(input),
      (result) => ({
        hits: result.hits.length,
        candidates: result.totalCandidates,
        budget: result.budget,
        queryLength: input.query.length,
      }),
    );
  }

  async #recallNow(input: RecallInput): Promise<RecallResult> {
    // Resolve a lazy embedder first, so the model id the vectors are filtered by is its real one.
    await this.#getEmbedder();
    return hybridRecall(input, {
      store: this.#store,
      embedder: () => this.#getEmbedder(),
      embeddingModel: this.embeddingModel,
      vectorIndex: this.#vectorIndex,
      ...(this.#reranker !== undefined ? { reranker: this.#reranker } : {}),
      defaultMaxTokens: this.#defaultMaxTokens,
      ...(this.#onUsage !== undefined ? { onUsage: this.#onUsage } : {}),
      now: this.#now,
    });
  }

  /**
   * Disposition-aware synthesis over recalled memories with traceable citations.
   * Falls back to a concise evidence summary when no `ModelProvider` is attached.
   */
  async reflect(input: ReflectInput): Promise<ReflectResult> {
    const recall = await this.recall({
      bankId: input.bankId,
      ...(input.tenantId !== undefined ? { tenantId: input.tenantId } : {}),
      query: input.query,
      budget: input.budget ?? 'mid',
      ...(input.scopeFilter !== undefined ? { scopeFilter: input.scopeFilter } : {}),
      ...(input.timeRange !== undefined ? { timeRange: input.timeRange } : {}),
      maxTokens: input.maxTokens ?? this.#defaultMaxTokens,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.actorRef !== undefined ? { actorRef: input.actorRef } : {}),
    });

    const citations: ReflectCitation[] = recall.hits.map((hit) => ({
      id: hit.id,
      type: hit.type,
      kind: hit.kind,
      content: hit.content,
      occurredAt: hit.occurredAt,
      sourceType: hit.sourceType,
      sourceId: hit.sourceId,
    }));

    if (recall.hits.length === 0) {
      return {
        bankId: recall.bankId,
        answer: 'No relevant memories were found for this query.',
        citations: [],
        recall,
      };
    }

    if (!this.#modelProvider) {
      const summary = recall.hits
        .slice(0, 5)
        .map((hit, idx) => `[${idx + 1}] (${hit.occurredAt.slice(0, 10)}) ${hit.content}`)
        .join('\n');
      return {
        bankId: recall.bankId,
        answer: summary,
        citations,
        recall,
      };
    }

    const bank = await this.#store.getBank(recall.bankId, input.tenantId);
    const evidenceBlock = recall.hits
      .map(
        (hit, idx) =>
          `[${idx + 1}] (${hit.kind}, ${hit.occurredAt.slice(0, 10)}, confidence=${hit.confidence.toFixed(2)}) ${hit.content}`,
      )
      .join('\n');

    const systemPrompt = [
      'You are synthesizing an answer strictly from recalled structured memories (Hindsight-style reflect).',
      bank?.mission ? `Bank mission: ${bank.mission}` : '',
      formatDisposition(bank?.disposition ?? null),
      'Answer in the SAME language as the user query.',
      'Cite supporting memories inline using [1], [2], etc. Do not invent facts outside the provided evidence. If evidence conflicts or is insufficient, state that clearly.',
    ]
      .filter(Boolean)
      .join('\n');

    const reflectModel = this.#reflectionModel ?? this.#extractionModel;
    const turn = await this.#modelProvider.runTurn({
      system: systemPrompt,
      messages: [
        {
          role: 'user',
          content: `Question: ${input.query}\n\nRecalled memories:\n${evidenceBlock}`,
        },
      ],
      tools: [],
      sink: NOOP_SINK,
      ...(reflectModel !== undefined ? { model: reflectModel } : {}),
    });

    if (this.#onUsage) {
      const usedModel = turn.modelId ?? reflectModel;
      await this.#onUsage({
        feature: 'memory_reflect',
        actorRef: input.actorRef ?? null,
        tenantId: bank?.tenantId ?? input.tenantId ?? null,
        bankId: recall.bankId,
        ...(usedModel !== undefined ? { modelId: usedModel } : {}),
        inputTokens: turn.usage.inputTokens,
        outputTokens: turn.usage.outputTokens,
        ...(turn.costUsd !== undefined ? { costUsd: turn.costUsd } : {}),
      });
    }

    return {
      bankId: recall.bankId,
      answer: turn.text.trim(),
      citations,
      recall,
    };
  }

  /** Runs or schedules bank consolidation (contradictions, entity summaries, mental models). */
  async consolidate(input: ConsolidateInput): Promise<ConsolidateResult> {
    const bankId = input.bankId?.trim();
    if (!bankId) {
      throw new MemoryScopeError('memory.consolidate requires a non-empty bankId');
    }
    if (input.async === true && this.#dispatcher) {
      const { runId } = await this.#dispatcher.enqueueConsolidate({ ...input, bankId });
      return {
        bankId,
        queued: true,
        runId,
        entitiesUpdated: 0,
        supersededCount: 0,
        mentalModelsUpdated: 0,
      };
    }
    return this.executeConsolidate({ ...input, bankId });
  }

  /**
   * What is worth doing now and then: embeds what has no vector of the current model, then
   * consolidates the banks that learned something. One that fails does not stop the others.
   */
  async maintain(input: MaintainInput = {}): Promise<MaintainResult> {
    const { reembedded, mentalModels } = await this.reembed(
      input.bankId !== undefined ? { bankId: input.bankId } : {},
    );
    const consolidated: string[] = [];
    const failed: string[] = [];
    for (const bankId of await this.banksToConsolidate(input)) {
      ((await this.consolidateSafely(bankId)) ? consolidated : failed).push(bankId);
    }
    return { reembedded, mentalModels, consolidated, failed };
  }

  /** @internal The banks `maintain` consolidates. */
  async banksToConsolidate(input: MaintainInput): Promise<string[]> {
    const since = this.#now().getTime() - (input.changedWithinHours ?? 24) * 3_600_000;
    return (await this.listBanks())
      .filter(
        ({ bank, lastObservedAt }) =>
          (input.bankId === undefined || bank.id === input.bankId) &&
          lastObservedAt !== null &&
          Date.parse(lastObservedAt) >= since,
      )
      .map(({ bank }) => bank.id);
  }

  /** @internal Whether it worked; the error is logged. */
  async consolidateSafely(bankId: string): Promise<boolean> {
    try {
      await this.executeConsolidate({ bankId, async: false });
      return true;
    } catch (error) {
      console.error(
        `[@adonis-agora/agent] maintenance could not consolidate memory bank "${bankId}":`,
        error,
      );
      return false;
    }
  }

  /** Executes consolidation inline (also invoked by `MemoryConsolidateWorkflow`). */
  executeConsolidate(input: ConsolidateInput): Promise<ConsolidateResult> {
    return observed(
      'memory.consolidated',
      input.bankId,
      () =>
        consolidateBank(input, {
          store: this.#store,
          modelProvider: this.#modelProvider,
          modelId: this.#extractionModel,
          embedder: () => this.#getEmbedder(),
          embeddingModel: () => this.embeddingModel,
          vectorIndex: this.#vectorIndex,
          onUsage: this.#onUsage,
        }),
      (result) => ({
        superseded: result.supersededCount,
        mentalModels: result.mentalModelsUpdated,
      }),
    );
  }

  /**
   * Adapts this `MemoryService` into `@adonis-agora/agent`'s legacy keyed `MemoryProvider` SPI
   * (`MemoryConfig.provider`), preserving scope isolation and `remember` / `GET /memories` support.
   */
  asProvider(options: AsMemoryProviderOptions = {}): MemoryProvider {
    const resolveBank =
      options.resolveBank ??
      ((ctx: ScopeContext) => ({
        bankId: ctx.actor.tenantRef ? `tenant:${ctx.actor.tenantRef}` : `actor:${ctx.actor.id}`,
        tenantId: ctx.actor.tenantRef ?? null,
      }));

    const unitToRecord = (unit: MemoryUnit): MemoryRecord | null => {
      const scopeTag = unit.scopeTags.find((tag) => tag.startsWith('scope:'));
      if (!scopeTag) return null;
      const scope = scopeTag.slice('scope:'.length);
      return {
        id: unit.id,
        key: unit.key ?? unit.id,
        text: unit.content,
        scope,
        origin: {
          author: unit.sourceType === 'manual' ? 'human' : 'agent',
          ...(unit.sourceType === 'thread' && unit.sourceId !== null
            ? { threadId: unit.sourceId }
            : {}),
          ...(unit.actorRef !== null ? { actorRef: unit.actorRef } : {}),
        },
        updatedAt: unit.updatedAt,
        ...(unit.pinned ? { pinned: true } : {}),
      };
    };

    return {
      list: async (input: ListMemoriesInput): Promise<MemoryRecord[]> => {
        const { bankId, tenantId } = resolveBank(input.ctx);
        const allowedTags = input.scopes.map((scope) => `scope:${scope}`);
        const page = await this.#store.listUnits({
          bankId,
          ...(tenantId !== undefined ? { tenantId } : {}),
          includeSuperseded: false,
          scopeFilter: { allowedTags, strictTagsOnly: true },
          limit: 500,
        });
        return page.items.map(unitToRecord).filter((r): r is MemoryRecord => r !== null);
      },

      search: async (input: SearchMemoriesInput): Promise<MemoryRecord[]> => {
        const { bankId, tenantId } = resolveBank(input.ctx);
        const allowedTags = input.scopes.map((scope) => `scope:${scope}`);
        const [recalled, allScoped] = await Promise.all([
          this.recall({
            bankId,
            ...(tenantId !== undefined ? { tenantId } : {}),
            query: input.query,
            budget: 'low',
            kinds: ['world', 'experience', 'observation'],
            scopeFilter: { allowedTags, strictTagsOnly: true },
            limit: Math.max(input.limit * 2, 10),
          }),
          this.#store.listUnits({
            bankId,
            ...(tenantId !== undefined ? { tenantId } : {}),
            includeSuperseded: false,
            scopeFilter: { allowedTags, strictTagsOnly: true },
            limit: 500,
          }),
        ]);

        const byId = new Map(allScoped.items.map((u) => [u.id, u]));
        const winningKeys = new Set<string>();
        for (const hit of recalled.hits) {
          const unit = byId.get(hit.id);
          if (unit) winningKeys.add(unit.key ?? unit.id);
          if (winningKeys.size >= input.limit) break;
        }

        // Return every record sharing a winning key + all pinned records (MemoryProvider clause 3).
        const selected = allScoped.items.filter(
          (unit) => unit.pinned || winningKeys.has(unit.key ?? unit.id),
        );
        return selected.map(unitToRecord).filter((r): r is MemoryRecord => r !== null);
      },

      write: async (input: StoreMemoryInput): Promise<MemoryRecord> => {
        const { bankId, tenantId } = resolveBank(input.ctx);
        const { unit } = await this.remember({
          bankId,
          ...(tenantId !== undefined ? { tenantId } : {}),
          key: input.key,
          content: input.text,
          scopeTags: [`scope:${input.scope}`],
          source:
            input.origin.author === 'human'
              ? { type: 'manual' }
              : { type: 'thread', ...(input.origin.threadId ? { id: input.origin.threadId } : {}) },
          actorRef: input.origin.actorRef ?? input.ctx.actor.id,
        });
        return (
          unitToRecord(unit) ?? {
            id: unit.id,
            key: input.key,
            text: input.text,
            scope: input.scope,
            origin: input.origin,
            updatedAt: unit.updatedAt,
            ...(unit.pinned ? { pinned: true } : {}),
          }
        );
      },

      forget: async (input: ForgetMemoryInput): Promise<boolean> => {
        const { bankId, tenantId } = resolveBank(input.ctx);
        const deleted = await this.forget({
          bankId,
          ...(tenantId !== undefined ? { tenantId } : {}),
          unitId: input.id,
        });
        return deleted > 0;
      },
    };
  }

  /**
   * Builds ready-to-register read tools (`memory__recall` and `memory__reflect`) bound to this
   * `MemoryService` and a caller-supplied bank/scope resolver.
   */
  createTools(options: CreateMemoryToolsOptions): MemoryToolEntry[] {
    const recallTool: MemoryToolEntry = {
      spec: {
        name: 'memory__recall',
        kind: 'read',
        description:
          'Search structured long-term memory (world facts, past experiences, observations, and mental models) using 4-way hybrid semantic, lexical, entity-graph, and temporal recall.',
        inputSchema: buildRecallInputSchema(),
        ...(options.roles !== undefined ? { roles: options.roles } : {}),
        ...(options.ability !== undefined ? { ability: options.ability } : {}),
      },
      handler: {
        execute: async (rawInput: unknown, ctx: AiToolCtx) => {
          const scope = await options.resolveScope(ctx);
          if (!scope?.bankId.trim()) {
            return { error: 'No memory bank is available for this conversation.' };
          }
          const input = rawInput as {
            query: string;
            budget?: MemoryBudget;
            kinds?: RecallableNetwork[];
            limit?: number;
          };
          const result = await this.recall({
            bankId: scope.bankId,
            tenantId: scope.tenantId ?? ctx.actor.tenantRef ?? null,
            query: input.query,
            budget: input.budget ?? 'mid',
            ...(input.kinds !== undefined ? { kinds: input.kinds } : {}),
            ...(scope.scopeFilter !== undefined ? { scopeFilter: scope.scopeFilter } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
            maxTokens: options.maxTokens ?? this.#defaultMaxTokens,
            actorRef: ctx.actor.id,
          });
          return {
            bankId: result.bankId,
            matchedEntities: result.matchedEntities.map((e) => e.canonicalName),
            inferredTimeRange: result.inferredTimeRange,
            hits: result.hits.map((h) => ({
              id: h.id,
              kind: h.kind,
              content: h.content,
              context: h.context,
              occurredAt: h.occurredAt,
              entities: h.entities,
              confidence: h.confidence,
            })),
          };
        },
      },
    };

    const reflectTool: MemoryToolEntry = {
      spec: {
        name: 'memory__reflect',
        kind: 'read',
        description:
          'Synthesize a grounded answer across long-term memories (facts, experiences, and mental models) with citations.',
        inputSchema: buildReflectInputSchema(),
        ...(options.roles !== undefined ? { roles: options.roles } : {}),
        ...(options.ability !== undefined ? { ability: options.ability } : {}),
      },
      handler: {
        execute: async (rawInput: unknown, ctx: AiToolCtx) => {
          const scope = await options.resolveScope(ctx);
          if (!scope?.bankId.trim()) {
            return { error: 'No memory bank is available for this conversation.' };
          }
          const input = rawInput as { query: string; budget?: MemoryBudget };
          const result = await this.reflect({
            bankId: scope.bankId,
            tenantId: scope.tenantId ?? ctx.actor.tenantRef ?? null,
            query: input.query,
            budget: input.budget ?? 'mid',
            ...(scope.scopeFilter !== undefined ? { scopeFilter: scope.scopeFilter } : {}),
            maxTokens: options.maxTokens ?? this.#defaultMaxTokens,
            actorRef: ctx.actor.id,
          });
          return {
            bankId: result.bankId,
            answer: result.answer,
            citations: result.citations,
          };
        },
      },
    };

    return [recallTool, reflectTool];
  }
}

/** Vectors at least this close to a forgotten fact count as the same fact said again. */
const SUPPRESSION_SIMILARITY = 0.9;

function suppressionText(content: string, context: string | null): string {
  return context ? `${content} (${context})` : content;
}

function normalizedForHash(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function contentHashOf(text: string): string {
  return createHash('sha256').update(normalizedForHash(text)).digest('hex');
}

function cosine(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

function isSuppressed(
  text: string,
  vector: number[] | undefined,
  model: string | null,
  suppressed: readonly MemorySuppression[],
): boolean {
  const hash = contentHashOf(text);
  return suppressed.some(
    (row) =>
      row.contentHash === hash ||
      (vector !== undefined &&
        row.embedding !== null &&
        row.embeddingModel === model &&
        cosine(vector, row.embedding) >= SUPPRESSION_SIMILARITY),
  );
}
