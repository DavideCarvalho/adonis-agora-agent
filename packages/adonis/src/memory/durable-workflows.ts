import { randomUUID } from 'node:crypto';
import {
  BaseWorkflow,
  registerWorkflowClass,
  type WorkflowCtx,
  type WorkflowEngine,
} from '@adonis-agora/durable';
import { outsideWorkflowCtx } from '../durable/outside-workflow-ctx.js';
import { PACKAGE_ORIGIN } from '../package-origin.js';
import type { DurableMemoryDispatcher, MemoryService } from './memory-service.js';
import type {
  ConsolidateInput,
  ConsolidateResult,
  MaintainInput,
  MaintainResult,
  RetainInput,
  RetainResult,
} from './types.js';

let activeMemoryService: MemoryService | null = null;

/** Registers the process-wide `MemoryService` instance used by durable memory workflows. */
export function setDurableMemoryService(service: MemoryService | null): void {
  activeMemoryService = service;
}

export function getDurableMemoryService(): MemoryService {
  if (!activeMemoryService) {
    throw new Error(
      '[@adonis-agora/agent] Durable memory workflow ran without an active MemoryService. Configure `memoryEngine` in config/agent.ts.',
    );
  }
  return activeMemoryService;
}

function isControlFlowSignal(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'WorkflowSuspended' || name === 'ContinueAsNew';
}

/**
 * Durable workflow for Hindsight-style memory retention:
 * - Optional zero-compute durable `debounceMs` timer (coalescing growing conversations by `documentId`)
 * - Checkpointed LLM extraction + embeddings + graph persistence
 * - Optional chained consolidation when new memory units were created
 */
export class MemoryRetainWorkflow extends BaseWorkflow {
  static override workflow = {
    name: 'agora.agent.memory.retain',
    version: '1',
    origin: PACKAGE_ORIGIN,
  };

  async run(ctx: WorkflowCtx, input: RetainInput): Promise<RetainResult> {
    const service = getDurableMemoryService();

    if (input.debounceMs !== undefined && input.debounceMs > 0) {
      await ctx.sleep(input.debounceMs);
    }

    const result = await ctx.localStep('memory:retain', () =>
      outsideWorkflowCtx(() =>
        service.executeRetain({
          ...input,
          async: false,
          consolidate: false,
        }),
      ),
    );

    if (input.consolidate !== false && !result.skipped && result.unitsCreated > 0) {
      await ctx.localStep('memory:consolidate', () =>
        outsideWorkflowCtx(() =>
          service.executeConsolidate({
            bankId: input.bankId,
            scopeTags: input.scopeTags ?? [],
            ...(input.tenantId !== undefined ? { tenantId: input.tenantId } : {}),
            ...(input.actorRef !== undefined ? { actorRef: input.actorRef } : {}),
          }),
        ),
      );
    }

    return result;
  }
}

/** Durable workflow for background memory consolidation (entity summaries, supersessions, mental models). */
export class MemoryConsolidateWorkflow extends BaseWorkflow {
  static override workflow = {
    name: 'agora.agent.memory.consolidate',
    version: '1',
    origin: PACKAGE_ORIGIN,
  };

  async run(ctx: WorkflowCtx, input: ConsolidateInput): Promise<ConsolidateResult> {
    const service = getDurableMemoryService();
    return ctx.localStep('memory:consolidate', () =>
      outsideWorkflowCtx(() => service.executeConsolidate({ ...input, async: false })),
    );
  }
}

/** `memory.maintain()`, one step per bank, to be started by a schedule of the app's. */
export class MemoryMaintainWorkflow extends BaseWorkflow {
  static override workflow = {
    name: 'agora.agent.memory.maintain',
    version: '1',
    origin: PACKAGE_ORIGIN,
  };

  async run(ctx: WorkflowCtx, input: MaintainInput = {}): Promise<MaintainResult> {
    const service = getDurableMemoryService();
    const { reembedded, mentalModels } = await ctx.localStep('memory:reembed', () =>
      outsideWorkflowCtx(() =>
        service.reembed(input.bankId !== undefined ? { bankId: input.bankId } : {}),
      ),
    );
    const banks = await ctx.localStep('memory:banks', () =>
      outsideWorkflowCtx(() => service.banksToConsolidate(input)),
    );
    const consolidated: string[] = [];
    const failed: string[] = [];
    for (const bankId of banks) {
      const done = await ctx.localStep(`memory:consolidate:${bankId}`, () =>
        outsideWorkflowCtx(() => service.consolidateSafely(bankId)),
      );
      (done ? consolidated : failed).push(bankId);
    }
    return { reembedded, mentalModels, consolidated, failed };
  }
}

/**
 * Connects {@link MemoryService} to `@adonis-agora/durable`'s {@link WorkflowEngine}.
 * Coalesces repeated debounced retains for the same `(bankId, documentId)` by cancelling
 * the prior still-sleeping run before enqueueing the refreshed snapshot.
 */
export function createDurableMemoryDispatcher(
  engine: WorkflowEngine,
  service: MemoryService,
): DurableMemoryDispatcher {
  setDurableMemoryService(service);
  registerWorkflowClass(engine, MemoryRetainWorkflow);
  registerWorkflowClass(engine, MemoryConsolidateWorkflow);
  registerWorkflowClass(engine, MemoryMaintainWorkflow);

  const pendingByDoc = new Map<string, string>();

  return {
    async enqueueRetain(input: RetainInput): Promise<{ runId: string }> {
      const debounceKey =
        input.documentId && (input.debounceMs ?? 0) > 0
          ? `${input.bankId}::${input.documentId}`
          : null;

      if (debounceKey) {
        const previousRunId = pendingByDoc.get(debounceKey);
        if (previousRunId && 'cancel' in engine && typeof engine.cancel === 'function') {
          try {
            await (engine.cancel as (id: string) => Promise<unknown>)(previousRunId);
          } catch {
            // Prior run already started or finished — safe to ignore.
          }
        }
      }

      const runId = randomUUID();
      if (debounceKey) {
        pendingByDoc.set(debounceKey, runId);
      }

      try {
        await engine.start(MemoryRetainWorkflow, input, runId);
      } catch (error) {
        if (!isControlFlowSignal(error)) {
          throw error;
        }
      }

      return { runId };
    },

    async enqueueConsolidate(input: ConsolidateInput): Promise<{ runId: string }> {
      const runId = randomUUID();
      try {
        await engine.start(MemoryConsolidateWorkflow, input, runId);
      } catch (error) {
        if (!isControlFlowSignal(error)) {
          throw error;
        }
      }
      return { runId };
    },
  };
}
