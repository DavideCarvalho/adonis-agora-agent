import { describe, expect, it } from 'vitest';
import { InMemoryMemoryStore } from '../src/memory/in-memory-store.js';
import { MemoryService } from '../src/memory/memory-service.js';
import type { MemoryVectorIndex, MemoryVectorQuery } from '../src/memory/vector-index.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A bank with one fact, whose legs answer after these delays (or fail). */
async function bank(delays: { semantic?: number; lexical?: number | Error; embed?: number }) {
  const store = new InMemoryMemoryStore();
  let id = '';
  const seen: Array<number | undefined> = [];
  const index: MemoryVectorIndex = {
    name: 'slow',
    upsert: async () => {},
    remove: async () => {},
    removeBank: async () => {},
    search: async (query: MemoryVectorQuery) => {
      seen.push(query.timeoutMs);
      await sleep(delays.semantic ?? 0);
      return [{ unitId: id, score: 0.9 }];
    },
  };
  Object.assign(store, {
    lexicalCandidateIds: async () => {
      if (delays.lexical instanceof Error) throw delays.lexical;
      await sleep(delays.lexical ?? 0);
      return [id];
    },
    temporalCandidateIds: async () => [],
  });
  let embedDelay = 0;
  const memory = new MemoryService({
    store,
    vectorIndex: index,
    embeddingModel: 'm',
    embedder: {
      embed: async (texts: string[]) => {
        await sleep(embedDelay);
        return texts.map(() => [1, 0]);
      },
    },
  });
  await memory.remember({ bankId: 'b', key: 'open', content: 'The office opens at nine' });
  id = (await memory.listUnits({ bankId: 'b' })).items[0]?.id ?? '';
  embedDelay = delays.embed ?? 0;
  const ask = (timeoutMs?: number) =>
    memory.recall({
      bankId: 'b',
      query: 'office',
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  return { ask, seen, memory };
}

describe('recall timeoutMs', () => {
  it('answers with the searches that made it, and names the one left out', async () => {
    const { ask, seen } = await bank({ semantic: 5_000 });
    const started = performance.now();
    const result = await ask(80);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(result.timedOut).toEqual(['semantic']);
    expect(result.hits.map((hit) => hit.content)).toEqual(['The office opens at nine']);
    expect(seen[0]).toBeGreaterThan(0);
    expect(seen[0]).toBeLessThanOrEqual(80);
  });

  it('a slow embedder leaves out the search by meaning', async () => {
    const { ask, seen } = await bank({ embed: 5_000 });
    const result = await ask(80);
    expect(result.timedOut).toContain('semantic');
    expect(seen).toEqual([]);
  });

  it('takes a statement Postgres cancelled as out of time, and throws any other failure', async () => {
    const canceled = Object.assign(new Error('canceling statement'), { code: '57014' });
    expect((await (await bank({ lexical: canceled })).ask(500)).timedOut).toEqual(['lexical']);
    await expect((await bank({ lexical: new Error('broken') })).ask(500)).rejects.toThrow('broken');
  });

  it('a store that throws right away fails like any other', async () => {
    const { ask, memory } = await bank({});
    Object.assign(memory.store, {
      lexicalCandidateIds: () => {
        throw new Error('broken');
      },
    });
    await expect(ask(500)).rejects.toThrow('broken');
  });

  it('reflect takes the limit too', async () => {
    const { memory } = await bank({ semantic: 5_000 });
    const started = performance.now();
    const { answer } = await memory.reflect({ bankId: 'b', query: 'office', timeoutMs: 80 });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(answer).toContain('opens at nine');
  });

  it('without a limit it waits for all of them', async () => {
    const { ask, seen } = await bank({ semantic: 120 });
    expect((await ask()).timedOut).toEqual([]);
    expect(seen).toEqual([undefined]);
  });

  it('refuses a limit that is not a positive number', async () => {
    const { ask } = await bank({});
    await expect(ask(0)).rejects.toThrow(RangeError);
  });
});
