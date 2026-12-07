import { randomUUID } from 'node:crypto';
import type { MemoryService } from './memory-service.js';
import type { ConsolidateInput, RetainInput } from './types.js';

/**
 * Pluggable background job dispatcher for `retain` and `consolidate`.
 *
 * Implement this interface to run memory extraction and consolidation on ANY queue/scheduler
 * your app already uses (BullMQ, `@adonisjs/queue`, pg-boss, SQS, Trigger.dev, etc.), or pick
 * one of the built-in modes:
 * - `'inline'` (default when `@adonis-agora/durable` is not enabled): in-process debounced timers
 * - `'durable'` (auto when `durable: true`): `@adonis-agora/durable` workflows
 * - `'sync'`: run inline synchronously without queueing
 */
export interface MemoryJobDispatcher {
  enqueueRetain(input: RetainInput): Promise<{ runId: string }>;
  enqueueConsolidate(input: ConsolidateInput): Promise<{ runId: string }>;
  /** Optional graceful flush of pending in-process timers (used in tests and shutdown). */
  flush?(): Promise<void>;
  /** Optional cleanup hook cancelling pending in-process timers without running them. */
  dispose?(): void;
}

export interface InlineMemoryDispatcherOptions {
  /** Called when a background inline retain/consolidate job throws. Defaults to `console.error`. */
  onError?: (error: unknown, context: { op: 'retain' | 'consolidate'; bankId: string }) => void;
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
export class InlineMemoryDispatcher implements MemoryJobDispatcher {
  readonly #service: MemoryService;
  readonly #onError: (
    error: unknown,
    context: { op: 'retain' | 'consolidate'; bankId: string },
  ) => void;
  readonly #pending = new Map<string, PendingRetainEntry>();
  readonly #inflight = new Set<Promise<void>>();

  constructor(service: MemoryService, options: InlineMemoryDispatcherOptions = {}) {
    this.#service = service;
    this.#onError =
      options.onError ??
      ((error, ctx) => {
        console.error(
          `[@adonis-agora/agent] inline memory ${ctx.op} failed for bank "${ctx.bankId}":`,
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
          const result = await this.#service.executeRetain({
            ...input,
            async: false,
            consolidate: false,
          });
          if (input.consolidate !== false && !result.skipped && result.unitsCreated > 0) {
            await this.#service.executeConsolidate({
              bankId: input.bankId,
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
          const result = await this.#service.executeRetain({
            ...entry.input,
            async: false,
            consolidate: false,
          });
          if (entry.input.consolidate !== false && !result.skipped && result.unitsCreated > 0) {
            await this.#service.executeConsolidate({
              bankId: entry.input.bankId,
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
  | 'inline'
  | 'durable'
  | 'sync'
  | MemoryJobDispatcher
  | ((service: MemoryService) => MemoryJobDispatcher | Promise<MemoryJobDispatcher>);

/**
 * Idiomatic factories matching `stores.*` / `retrievers.*` for configuring how background
 * `retain` and `consolidate` jobs run in `config/agent.ts`.
 */
export const memoryDispatchers = {
  /** In-process debounced timers (zero external dependencies; works with any setup). */
  inline(options?: InlineMemoryDispatcherOptions): MemoryDispatcherSetting {
    return (service) => new InlineMemoryDispatcher(service, options);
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

  /** Plug any external queue/scheduler (BullMQ, `@adonisjs/queue`, pg-boss, SQS, Trigger.dev). */
  custom(dispatcher: MemoryJobDispatcher): MemoryJobDispatcher {
    return dispatcher;
  },
} as const;
