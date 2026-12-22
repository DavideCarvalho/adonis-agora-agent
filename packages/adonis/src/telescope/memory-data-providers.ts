import { bucketIndexFor, ENTRY_LIMIT, fetchEntries, timeBuckets } from './data-providers.js';
import type { DataProvider, ExtensionContext, TelescopeEntryLike } from './telescope-sdk.js';

/**
 * Structured memory on the "Agent" tab, from the `agora:agent:memory.*` events. They share the
 * window every other entry-backed provider reads (see `rag-data-providers.ts`).
 */
interface MemoryContent {
  event?: string;
  payload?: {
    hits?: number;
    units?: number;
    durationMs?: number;
    operation?: string;
    error?: string;
  };
}
const contentOf = (entry: TelescopeEntryLike) => (entry.content ?? {}) as MemoryContent;

async function memoryEntries(ctx: ExtensionContext, event?: string): Promise<TelescopeEntryLike[]> {
  return (await fetchEntries(ctx, ENTRY_LIMIT)).filter((entry) => {
    const name = contentOf(entry).event;
    return event ? name === event : name?.startsWith('memory.') === true;
  });
}

function stat(
  name: string,
  event: string,
  value: (entries: TelescopeEntryLike[]) => number,
): DataProvider {
  return {
    name,
    resolve: async (_query, ctx) => ({ value: value(await memoryEntries(ctx, event)) }),
  };
}

/** Facts written by extraction in the window. */
export const memoryFactsProvider = () =>
  stat('agent.memory.facts', 'memory.retained', (entries) =>
    entries.reduce((sum, entry) => sum + (contentOf(entry).payload?.units ?? 0), 0),
  );

/** Share of recalls that found nothing (0–1). */
export const memoryEmptyRecallRateProvider = () =>
  stat('agent.memory.emptyRecallRate', 'memory.recalled', (entries) => {
    if (entries.length === 0) return 0;
    const empty = entries.filter((entry) => contentOf(entry).payload?.hits === 0).length;
    return Math.round((empty / entries.length) * 10_000) / 10_000;
  });

/** Memory operations that failed. */
export const memoryFailuresProvider = () =>
  stat('agent.memory.failures', 'memory.failed', (entries) => entries.length);

/** Recalls, retains and failures per bucket. */
export function memoryTrendProvider(): DataProvider {
  return {
    name: 'agent.memory.trend',
    async resolve(query, ctx) {
      const entries = await memoryEntries(ctx);
      const buckets = Math.max(1, Number(query?.buckets ?? 24));
      const { rows, minTime, bucketSize } = timeBuckets(entries, buckets, () => ({
        recalls: 0,
        retains: 0,
        failures: 0,
      }));
      for (const entry of entries) {
        const row = rows[bucketIndexFor(entry, minTime, bucketSize, buckets)];
        const event = contentOf(entry).event;
        if (!row) continue;
        if (event === 'memory.recalled') row.recalls += 1;
        else if (event === 'memory.retained') row.retains += 1;
        else if (event === 'memory.failed') row.failures += 1;
      }
      return { rows };
    },
  };
}
