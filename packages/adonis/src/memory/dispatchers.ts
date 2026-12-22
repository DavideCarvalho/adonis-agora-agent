import { randomUUID } from 'node:crypto';
import type { MemoryService } from './memory-service.js';
import { QueueMemoryDispatcher, type QueueMemoryDispatcherOptions } from './queue-dispatcher.js';
import type { ConsolidateInput, RetainInput, RetainResult } from './types.js';

/** Runtime context passed to a custom or built-in dispatcher factory inside `AgentProvider`. */
export interface MemoryDispatcherContext {
  app?: {
    container: {
      hasBinding(binding: never): boolean;
      make(binding: never): Promise<unknown>;
    };
  };
}

/**
 * Pluggable background job dispatcher for `retain` and `consolidate`.
 *
 * Mirrors how other Agora libraries (`@adonis-agora/payments`, `@adonis-agora/flags`) pick a
 * background execution backend:
 * - `'auto'` (default) — uses `@adonis-agora/durable` when its provider is registered in the app,
 *   falling back to the in-process debounced dispatcher otherwise.
 * - `'durable'` — requires `@adonis-agora/durable` (throws at boot if missing).
 * - `'in-process'` — in-process debounced timers (zero external dependencies).
 * - `'sync'` — executes synchronously inline without queueing.
 * - custom {@link MemoryJobDispatcher} (or factory) — plug BullMQ, `@adonisjs/queue`, pg-boss, SQS, etc.
 */
export interface MemoryJobDispatcher {
  enqueueRetain(input: RetainInput): Promise<{ runId: string }>;
  enqueueConsolidate(input: ConsolidateInput): Promise<{ runId: string }>;
  /** Optional graceful flush of pending in-process timers (used in tests and shutdown). */
  flush?(): Promise<void>;
  /** Optional cleanup hook cancelling pending in-process timers without running them. */
  dispose?(): void;
}

export interface InProcessMemoryDispatcherOptions {
  /** Called when a background in-process retain/consolidate job throws. Defaults to `console.error`. */
  onError?: (error: unknown, context: { op: 'retain' | 'consolidate'; bankId: string }) => void;
  /** Waits before each new attempt of a failed retain. Default `[1000, 5000]`; `[]` never retries. */
  retryDelaysMs?: readonly number[];
}

interface PendingRetainEntry {
  runId: string;
  input: RetainInput;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Zero-dependency in-process dispatcher with real per-`(bankId, documentId)` debounce coalescing.
 * When a growing conversation calls `retain` repeatedly within `debounceMs`, only the latest
 * snapshot runs once the window settles.
 */
export class InProcessMemoryDispatcher implements MemoryJobDispatcher {
  readonly #service: MemoryService;
  readonly #retryDelaysMs: readonly number[];
  readonly #onError: (
    error: unknown,
    context: { op: 'retain' | 'consolidate'; bankId: string },
  ) => void;
  readonly #pending = new Map<string, PendingRetainEntry>();
  readonly #inflight = new Set<Promise<void>>();

  constructor(service: MemoryService, options: InProcessMemoryDispatcherOptions = {}) {
    this.#service = service;
    this.#retryDelaysMs = options.retryDelaysMs ?? [1000, 5000];
    this.#onError =
      options.onError ??
      ((error, ctx) => {
        console.error(
          `[@adonis-agora/agent] in-process memory ${ctx.op} failed for bank "${ctx.bankId}":`,
          error,
        );
      });
  }

  get pendingCount(): number {
    return this.#pending.size;
  }

  async enqueueRetain(input: RetainInput): Promise<{ runId: string }> {
    const runId = randomUUID();
    const delayMs = Math.max(0, input.debounceMs ?? 0);
    const key =
      input.documentId && delayMs > 0 ? `${input.bankId}::${input.documentId}` : `single::${runId}`;

    const prev = this.#pending.get(key);
    if (prev) {
      clearTimeout(prev.timer);
      this.#pending.delete(key);
    }

    const execute = () => {
      this.#pending.delete(key);
      const task = (async () => {
        try {
          const result = await this.#retain(input);
          if (input.consolidate !== false && !result.skipped && result.unitsCreated > 0) {
            await this.#service.executeConsolidate({
              bankId: input.bankId,
              scopeTags: input.scopeTags ?? [],
              ...(input.tenantId !== undefined ? { tenantId: input.tenantId } : {}),
              ...(input.actorRef !== undefined ? { actorRef: input.actorRef } : {}),
            });
          }
        } catch (error) {
          this.#onError(error, { op: 'retain', bankId: input.bankId });
        }
      })();
      this.#inflight.add(task);
      void task.finally(() => this.#inflight.delete(task));
    };

    const timer = setTimeout(execute, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
    this.#pending.set(key, { runId, input, timer });
    return { runId };
  }

  /** Nothing retries an in-process job later, so a failure is tried again here. */
  async #retain(input: RetainInput): Promise<RetainResult> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#service.executeRetain({ ...input, async: false, consolidate: false });
      } catch (error) {
        const delay = this.#retryDelaysMs[attempt];
        if (delay === undefined) throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  async enqueueConsolidate(input: ConsolidateInput): Promise<{ runId: string }> {
    const runId = randomUUID();
    const task = (async () => {
      try {
        await this.#service.executeConsolidate({ ...input, async: false });
      } catch (error) {
        this.#onError(error, { op: 'consolidate', bankId: input.bankId });
      }
    })();
    this.#inflight.add(task);
    void task.finally(() => this.#inflight.delete(task));
    return { runId };
  }

  /** Immediately triggers all debounced jobs and awaits every in-flight task. */
  async flush(): Promise<void> {
    const entries = [...this.#pending.entries()];
    this.#pending.clear();
    for (const [, entry] of entries) {
      clearTimeout(entry.timer);
      const task = (async () => {
        try {
          const result = await this.#retain(entry.input);
          if (entry.input.consolidate !== false && !result.skipped && result.unitsCreated > 0) {
            await this.#service.executeConsolidate({
              bankId: entry.input.bankId,
              scopeTags: entry.input.scopeTags ?? [],
              ...(entry.input.tenantId !== undefined ? { tenantId: entry.input.tenantId } : {}),
              ...(entry.input.actorRef !== undefined ? { actorRef: entry.input.actorRef } : {}),
            });
          }
        } catch (error) {
          this.#onError(error, { op: 'retain', bankId: entry.input.bankId });
        }
      })();
      this.#inflight.add(task);
      void task.finally(() => this.#inflight.delete(task));
    }
    while (this.#inflight.size > 0) {
      await Promise.all([...this.#inflight]);
    }
  }

  dispose(): void {
    for (const entry of this.#pending.values()) {
      clearTimeout(entry.timer);
    }
    this.#pending.clear();
  }
}

export type MemoryDispatcherSetting =
  | 'auto'
  | 'durable'
  | 'queue'
  | 'in-process'
  | 'sync'
  | MemoryJobDispatcher
  | ((
      service: MemoryService,
      context?: MemoryDispatcherContext,
    ) => MemoryJobDispatcher | Promise<MemoryJobDispatcher>);

/**
 * Idiomatic factories matching `stores.*` / `retrievers.*` for configuring how background
 * `retain` and `consolidate` jobs run in `config/agent.ts`.
 */
export const memoryDispatchers = {
  /** Auto-detect `@adonis-agora/durable` → `@adonisjs/queue` → `'in-process'`. */
  auto(): 'auto' {
    return 'auto';
  },

  /** In-process debounced timers (zero external dependencies; works with any setup). */
  inProcess(options?: InProcessMemoryDispatcherOptions): MemoryDispatcherSetting {
    return (service) => new InProcessMemoryDispatcher(service, options);
  },

  /**
   * Run memory extraction & consolidation as `@adonisjs/queue` jobs (`node ace queue:work`),
   * with native delay + debounce deduplication and per-job retries/backoff.
   */
  queue(options?: QueueMemoryDispatcherOptions): MemoryDispatcherSetting {
    return async (service, context) => {
      if (context?.app && !context.app.container.hasBinding('queue.manager' as never)) {
        throw new Error(
          '[@adonis-agora/agent] memoryEngine dispatcher "queue" needs @adonisjs/queue configured (node ace add @adonisjs/queue).',
        );
      }
      const dispatcher = new QueueMemoryDispatcher(service, options);
      await dispatcher.setup();
      return dispatcher;
    };
  },

  /** Run extraction and consolidation synchronously inline (no background queue). */
  sync(): 'sync' {
    return 'sync';
  },

  /**
   * Run as `@adonis-agora/durable` workflows (`MemoryRetainWorkflow` + `MemoryConsolidateWorkflow`).
   * Loads `@adonis-agora/durable` lazily so apps without it never pull the optional peer.
   */
  durable(engine: unknown): MemoryDispatcherSetting {
    return async (service) => {
      const mod = await import('./durable-workflows.js');
      return mod.createDurableMemoryDispatcher(
        engine as import('@adonis-agora/durable').WorkflowEngine,
        service,
      );
    };
  },

  /** Plug any external queue/scheduler (BullMQ, pg-boss, SQS, Trigger.dev, etc.). */
  custom(dispatcher: MemoryJobDispatcher): MemoryJobDispatcher {
    return dispatcher;
  },
} as const;
