import { describe, expect, it } from 'vitest';
import { InMemoryMemoryStore } from '../src/memory/in-memory-store.js';
import { MemoryService } from '../src/memory/memory-service.js';
import type { MemoryUnit } from '../src/memory/types.js';
import type {
  MemoryVectorIndex,
  MemoryVectorQuery,
  MemoryVectorRecord,
} from '../src/memory/vector-index.js';

function unit(
  id: string,
  patch: Partial<Omit<MemoryUnit, 'createdAt' | 'updatedAt' | 'deletedAt'>> = {},
): Omit<MemoryUnit, 'createdAt' | 'updatedAt' | 'deletedAt'> {
  return {
    id,
    bankId: 'bank-a',
    tenantId: null,
    kind: 'world',
    key: null,
    content: `fato ${id}`,
    context: null,
    scopeTags: [],
    sourceType: 'manual',
    sourceId: null,
    documentId: null,
    actorRef: null,
    occurredAt: '2026-01-01T00:00:00.000Z',
    observedAt: '2026-01-01T00:00:00.000Z',
    validFrom: '2026-01-01T00:00:00.000Z',
    validUntil: null,
    supersededBy: null,
    confidence: 1,
    pinned: false,
    embedding: null,
    embeddingModel: null,
    ...patch,
  };
}

/** A "Pinecone": remembers what it was given and answers with a fixed ranking. */
class FakeIndex implements MemoryVectorIndex {
  readonly name = 'fake';
  upserts: MemoryVectorRecord[] = [];
  removed: string[] = [];
  removedBanks: string[] = [];
  queries: MemoryVectorQuery[] = [];
  constructor(private readonly answer: string[]) {}
  async upsert(records: readonly MemoryVectorRecord[]) {
    this.upserts.push(...records);
  }
  async remove(_bankId: string, ids: readonly string[]) {
    this.removed.push(...ids);
  }
  async removeBank(bankId: string) {
    this.removedBanks.push(bankId);
  }
  async search(query: MemoryVectorQuery) {
    this.queries.push(query);
    return this.answer.map((unitId, idx) => ({ unitId, score: 1 - idx * 0.1 }));
  }
}

const embedder = { model: 'fake-3d', embed: async (texts: string[]) => texts.map(() => [1, 0, 0]) };

describe('custom MemoryVectorIndex', () => {
  it('recall asks the index with the filters and model, and never trusts what comes back', async () => {
    const store = new InMemoryMemoryStore();
    await store.upsertBank({ id: 'bank-a', name: 'A' });
    await store.upsertBank({ id: 'bank-b', name: 'B' });
    await store.insertUnits([
      unit('ok'),
      unit('secret', { scopeTags: ['channel:dm-1'] }),
      unit('old', { validUntil: '2026-02-01T00:00:00.000Z' }),
      unit('other-bank', { bankId: 'bank-b' }),
    ]);
    // A sloppy index returns everything, including what the caller may not see.
    const index = new FakeIndex(['secret', 'other-bank', 'old', 'ok', 'ghost']);
    const service = new MemoryService({
      store,
      embedder,
      embeddingModel: 'custom:fake-3d',
      vectorIndex: index,
    });

    const result = await service.recall({
      bankId: 'bank-a',
      query: 'qualquer coisa',
      scopeFilter: { allowedTags: ['channel:geral'] },
    });

    expect(result.hits.map((hit) => hit.id)).toEqual(['ok']);
    expect(index.queries[0]).toMatchObject({
      bankId: 'bank-a',
      model: 'custom:fake-3d',
      vector: [1, 0, 0],
      includeSuperseded: false,
      scopeFilter: { allowedTags: ['channel:geral'] },
    });
    expect(result.hits[0]?.scores.semantic).toBeCloseTo(0.7);
  });

  it('vectors go to the index (the unit only records the model); forget and purge clean it', async () => {
    const store = new InMemoryMemoryStore();
    await store.upsertBank({ id: 'bank-a', name: 'A' });
    await store.insertUnits([unit('u1'), unit('u2')]);
    const index = new FakeIndex([]);
    const service = new MemoryService({ store, embedder, vectorIndex: index });

    const result = await service.reembed();
    expect(result).toEqual({ reembedded: 2, mentalModels: 0, model: 'custom:fake-3d' });
    expect(index.upserts.map((r) => [r.unitId, r.model])).toEqual([
      ['u1', 'custom:fake-3d'],
      ['u2', 'custom:fake-3d'],
    ]);
    const [stored] = await store.getUnitsByIds('bank-a', ['u1']);
    expect(stored?.embedding).toBeNull();
    expect(stored?.embeddingModel).toBe('custom:fake-3d');
    // Nothing stale left: a second pass embeds nothing.
    expect((await service.reembed()).reembedded).toBe(0);

    expect(await service.forget({ bankId: 'bank-a', unitId: 'u1' })).toBe(1);
    expect(index.removed).toEqual(['u1']);
    expect(await service.purgeBank('bank-a')).toBe(true);
    expect(index.removedBanks).toEqual(['bank-a']);
  });

  it("without an index ('scan') the vector is stored on the unit, and other models are ignored", async () => {
    const store = new InMemoryMemoryStore();
    await store.upsertBank({ id: 'bank-a', name: 'A' });
    await store.insertUnits([
      unit('mine', { content: 'zzz' }),
      unit('foreign', { content: 'yyy', embedding: [1, 0, 0], embeddingModel: 'custom:other' }),
    ]);
    const service = new MemoryService({ store, embedder });
    await service.reembed();
    const [mine] = await store.getUnitsByIds('bank-a', ['mine']);
    expect(mine?.embedding).toEqual([1, 0, 0]);

    // `reembed` already moved `foreign` to the current model; put it back to simulate a stale one.
    await store.setUnitEmbeddings('bank-a', [
      { id: 'foreign', embedding: [1, 0, 0], model: 'custom:other' },
    ]);
    const result = await service.recall({ bankId: 'bank-a', query: 'abc' });
    expect(result.hits.map((hit) => hit.id)).toEqual(['mine']);
  });
});
