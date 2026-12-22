import { randomUUID } from 'node:crypto';
import type { MemoryJobDispatcher } from './dispatchers.js';
import type { MemoryService } from './memory-service.js';
import type { ConsolidateInput, RetainInput } from './types.js';

export interface QueueMemoryDispatcherOptions {
  /** Queue the memory jobs go to. Default: the queue adapter's default (`default`). */
  queue?: string | undefined;
  /** Adapter from `config/queue.ts` (`adapters`). Default: the queue's default adapter. */
  adapter?: string | undefined;
  /** Attempts after the first failure before a memory job is given up. Default `5`. */
  maxRetries?: number | undefined;
  /**
   * Delay between retry attempts: a backoff from `@adonisjs/queue` (`exponentialBackoff()`, …).
   * Default: exponential from 1s, capped at 5 minutes.
   */
  backoff?: (() => unknown) | undefined;
  /**
   * Keep jobs that ran out of attempts in the queue's storage so they can be inspected and retried.
   * Default `true`.
   */
  keepFailed?: boolean | undefined;
  /** Registered `@adonisjs/queue` job name for `retain`. Default `agora_agent_memory_retain`. */
  retainJobName?: string | undefined;
  /** Registered `@adonisjs/queue` job name for `consolidate`. Default `agora_agent_memory_consolidate`. */
  consolidateJobName?: string | undefined;
  /** Called when a job exhausts all retries in `failed()`. Defaults to `console.error`. */
  onError?:
    | ((
        error: Error,
        context: { op: 'retain' | 'consolidate'; bankId: string; jobId: string },
      ) => void)
    | undefined;
}

/** Structural slice of `@adonisjs/queue` (re-exporting `@boringnode/queue`) used by this dispatcher. */
export interface AdonisQueueModuleLike {
  Job: abstract new () => {
    readonly payload: unknown;
    readonly context: { jobId: string; attempt: number };
  };
  Locator: { register(name: string, JobClass: unknown): void };
  exponentialBackoff(config?: {
    baseDelay?: string | number;
    maxDelay?: string | number;
    multiplier?: number;
    jitter?: boolean;
  }): () => unknown;
}

interface QueueDispatchBuilderLike {
  in?(delay: number | string): this;
  dedup?(options: { id: string; ttl?: number | string; extend?: boolean; replace?: boolean }): this;
  run(): Promise<{ jobId?: string } | string | undefined>;
}

interface QueueJobClassLike<TPayload> {
  dispatch(payload: TPayload): QueueDispatchBuilderLike;
}

/**
 * Runs structured memory `retain` and `consolidate` jobs on `@adonisjs/queue` (`node ace queue:work`).
 *
 * Uses `@adonisjs/queue`'s native delay (`.in(debounceMs)`) and debounce deduplication
 * (`.dedup({ id, ttl, replace: true, extend: true })`) when `documentId` + `debounceMs` are set,
 * so growing conversations coalesce cleanly into a single extraction job on Redis/DB queues.
 *
 * `@adonisjs/queue` is an optional peer loaded lazily only when this dispatcher is selected.
 */
export class QueueMemoryDispatcher implements MemoryJobDispatcher {
  readonly retainJobName: string;
  readonly consolidateJobName: string;
  readonly #service: MemoryService;
  readonly #options: QueueMemoryDispatcherOptions;
  readonly #load: () => Promise<AdonisQueueModuleLike>;
  readonly #onError: (
    error: Error,
    context: { op: 'retain' | 'consolidate'; bankId: string; jobId: string },
  ) => void;
  #jobs:
    | {
        RetainJob: QueueJobClassLike<RetainInput>;
        ConsolidateJob: QueueJobClassLike<ConsolidateInput>;
      }
    | undefined;

  constructor(
    service: MemoryService,
    options: QueueMemoryDispatcherOptions = {},
    load: () => Promise<AdonisQueueModuleLike> = loadAdonisQueue,
  ) {
    this.#service = service;
    this.#options = options;
    this.#load = load;
    this.retainJobName = options.retainJobName ?? 'agora_agent_memory_retain';
    this.consolidateJobName = options.consolidateJobName ?? 'agora_agent_memory_consolidate';
    this.#onError =
      options.onError ??
      ((error, ctx) => {
        console.error(
          `[@adonis-agora/agent] @adonisjs/queue memory ${ctx.op} failed for bank "${ctx.bankId}" (job ${ctx.jobId}): ${error.message}`,
        );
      });
  }

  /** Registers both memory job classes with `@adonisjs/queue` `Locator` so workers can run them. */
  async setup(): Promise<void> {
    await this.#jobClasses();
  }

  async enqueueRetain(input: RetainInput): Promise<{ runId: string }> {
    const { RetainJob } = await this.#jobClasses();
    const builder = RetainJob.dispatch(input);
    const delayMs = Math.max(0, input.debounceMs ?? 0);

    if (delayMs > 0 && typeof builder.in === 'function') {
      builder.in(delayMs);
    }
    if (delayMs > 0 && input.documentId && typeof builder.dedup === 'function') {
      builder.dedup({
        id: `${input.bankId}:${input.documentId}`,
        ttl: delayMs,
        replace: true,
        extend: true,
      });
    }

    const res = await builder.run();
    const runId =
      typeof res === 'string'
        ? res
        : typeof res?.jobId === 'string' && res.jobId.length > 0
          ? res.jobId
          : randomUUID();
    return { runId };
  }

  async enqueueConsolidate(input: ConsolidateInput): Promise<{ runId: string }> {
    const { ConsolidateJob } = await this.#jobClasses();
    const res = await ConsolidateJob.dispatch(input).run();
    const runId =
      typeof res === 'string'
        ? res
        : typeof res?.jobId === 'string' && res.jobId.length > 0
          ? res.jobId
          : randomUUID();
    return { runId };
  }

  async #jobClasses(): Promise<{
    RetainJob: QueueJobClassLike<RetainInput>;
    ConsolidateJob: QueueJobClassLike<ConsolidateInput>;
  }> {
    if (this.#jobs) return this.#jobs;

    const queue = await this.#load();
    if (this.#jobs) return this.#jobs;

    const dispatcher = this;
    const service = this.#service;
    const opts = this.#options;
    const sharedOptions = {
      ...(opts.queue !== undefined ? { queue: opts.queue } : {}),
      ...(opts.adapter !== undefined ? { adapter: opts.adapter } : {}),
      maxRetries: opts.maxRetries ?? 5,
      retry: {
        backoff: opts.backoff ?? queue.exponentialBackoff({ baseDelay: '1s', maxDelay: '5m' }),
      },
      removeOnFail: opts.keepFailed === false,
    };

    class AgentMemoryRetainJob extends queue.Job {
      static options = {
        name: dispatcher.retainJobName,
        ...sharedOptions,
      };

      async execute(): Promise<void> {
        const payload = this.payload as RetainInput;
        const result = await service.executeRetain({
          ...payload,
          async: false,
          consolidate: false,
        });
        if (payload.consolidate !== false && !result.skipped && result.unitsCreated > 0) {
          await dispatcher.enqueueConsolidate({
            bankId: payload.bankId,
            scopeTags: payload.scopeTags ?? [],
            ...(payload.tenantId !== undefined ? { tenantId: payload.tenantId } : {}),
            ...(payload.actorRef !== undefined ? { actorRef: payload.actorRef } : {}),
          });
        }
      }

      async failed(error: Error): Promise<void> {
        const payload = this.payload as RetainInput;
        dispatcher.#onError(error, {
          op: 'retain',
          bankId: payload.bankId,
          jobId: this.context.jobId,
        });
      }
    }

    class AgentMemoryConsolidateJob extends queue.Job {
      static options = {
        name: dispatcher.consolidateJobName,
        ...sharedOptions,
      };

      async execute(): Promise<void> {
        const payload = this.payload as ConsolidateInput;
        await service.executeConsolidate({ ...payload, async: false });
      }

      async failed(error: Error): Promise<void> {
        const payload = this.payload as ConsolidateInput;
        dispatcher.#onError(error, {
          op: 'consolidate',
          bankId: payload.bankId,
          jobId: this.context.jobId,
        });
      }
    }

    queue.Locator.register(this.retainJobName, AgentMemoryRetainJob);
    queue.Locator.register(this.consolidateJobName, AgentMemoryConsolidateJob);

    this.#jobs = {
      RetainJob: AgentMemoryRetainJob as unknown as QueueJobClassLike<RetainInput>,
      ConsolidateJob: AgentMemoryConsolidateJob as unknown as QueueJobClassLike<ConsolidateInput>,
    };
    return this.#jobs;
  }
}

async function loadAdonisQueue(): Promise<AdonisQueueModuleLike> {
  try {
    // Dynamic string keeps TypeScript from requiring the optional `@adonisjs/queue` peer at build time.
    const specifier = '@adonisjs/queue';
    return (await import(specifier)) as unknown as AdonisQueueModuleLike;
  } catch (error) {
    throw new Error(
      `memoryEngine dispatcher "queue" needs @adonisjs/queue (npm install @adonisjs/queue): ${(error as Error).message}`,
    );
  }
}
