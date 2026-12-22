import { type AgentDiagnosticPayloads, publishAgent } from '../diagnostics.js';

type MemoryEvent = 'memory.retained' | 'memory.recalled' | 'memory.consolidated';

/**
 * Runs a memory operation and publishes what happened on `agora:agent:memory.*`: numbers and ids,
 * never what a memory or a query says. A failure is published and thrown on.
 */
export async function observed<E extends MemoryEvent, T>(
  event: E,
  bankId: string,
  run: () => Promise<T>,
  describe: (result: T) => Omit<AgentDiagnosticPayloads[E], 'bankId' | 'durationMs'>,
): Promise<T> {
  const started = performance.now();
  const durationMs = () => Math.round(performance.now() - started);
  try {
    const result = await run();
    publishAgent(event, {
      bankId,
      durationMs: durationMs(),
      ...describe(result),
    } as AgentDiagnosticPayloads[E]);
    return result;
  } catch (error) {
    publishAgent('memory.failed', {
      bankId,
      operation:
        event === 'memory.retained'
          ? 'retain'
          : event === 'memory.recalled'
            ? 'recall'
            : 'consolidate',
      durationMs: durationMs(),
      // The class, not the message: a database or provider error can quote the text it choked on.
      error: error instanceof Error ? error.name : 'Error',
    });
    throw error;
  }
}
