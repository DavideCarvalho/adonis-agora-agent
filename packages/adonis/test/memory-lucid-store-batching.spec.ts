import type { Database } from '@adonisjs/lucid/database';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ensureMemoryTables,
  LucidMemoryStore,
  MemoryService,
  type MemorySuppression,
  type MemoryUnit,
} from '../src/memory/index.js';
import type { LucidRawRunner } from '../src/stores/lucid.js';
import { countingDb } from './helpers/counting-db.js';
import { asStoreDb, makeMemoryDb } from './helpers/make-db.js';

let db: Database;
let store: LucidMemoryStore;
let traffic: { statements: number; rows: number };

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
    content: `content ${id}`,
    context: null,
    scopeTags: [],
    sourceType: 'manual',
    sourceId: null,
    documentId: null,
    actorRef: null,
    occurredAt: '2026-12-01T10:00:00.000Z',
    observedAt: '2026-12-01T10:00:00.000Z',
    validFrom: '2026-12-01T10:00:00.000Z',
    validUntil: null,
    supersededBy: null,
    confidence: 1,
    pinned: false,
    embedding: null,
    embeddingModel: null,
    ...patch,
  };
}

beforeEach(async () => {
  db = makeMemoryDb();
  const view = countingDb(asStoreDb(db));
  traffic = view.traffic;
  const runner = view.db as unknown as LucidRawRunner;
  await ensureMemoryTables(runner);
  store = new LucidMemoryStore(runner);
  traffic.statements = 0;
  traffic.rows = 0;
});

afterEach(async () => {
  await db?.manager.closeAll();
});

describe('LucidMemoryStore batched writes (statement counts)', () => {
  it('inserts units and links in chunks instead of one statement per row', async () => {
    await store.insertUnits(Array.from({ length: 75 }, (_, index) => unit(`u-${index}`)));
    expect(traffic.statements).toBe(2);

    traffic.statements = 0;
    await store.insertLinks(
      Array.from({ length: 120 }, (_, index) => ({
        id: `l-${index}`,
        bankId: 'bank-a',
        fromUnitId: `u-${index}`,
        toUnitId: `u-${index + 1}`,
        linkType: 'temporal' as const,
        weight: 1,
      })),
    );
    expect(traffic.statements).toBe(2);
  });

  it('checks unit-entity links once per batch and inserts the missing ones in one statement', async () => {
    await store.insertUnits(Array.from({ length: 100 }, (_, index) => unit(`u-${index}`)));
    const entities = await store.upsertEntities(
      'bank-a',
      null,
      Array.from({ length: 100 }, (_, index) => ({
        canonicalName: `Entity ${index}`,
        entityType: 'concept' as const,
        seenAt: '2026-12-01T10:00:00.000Z',
      })),
    );
    traffic.statements = 0;
    await store.linkUnitEntities(
      'bank-a',
      entities.map((entity, index) => ({
        unitId: `u-${index}`,
        entityId: entity.id,
        names: [entity.canonicalName],
      })),
    );
    expect(traffic.statements).toBe(3);

    traffic.statements = 0;
    await store.linkUnitEntities(
      'bank-a',
      entities.map((entity, index) => ({
        unitId: `u-${index}`,
        entityId: entity.id,
        names: [entity.canonicalName],
      })),
    );
    expect(traffic.statements).toBe(2);
  });

  it('stamps embeddings with one CASE update per chunk', async () => {
    await store.insertUnits(Array.from({ length: 120 }, (_, index) => unit(`u-${index}`)));
    traffic.statements = 0;
    await store.setUnitEmbeddings(
      'bank-a',
      Array.from({ length: 120 }, (_, index) => ({
        id: `u-${index}`,
        embedding: [index, 1],
        model: 'm-1',
      })),
    );
    expect(traffic.statements).toBe(2);
    const [first] = await store.getUnitsByIds('bank-a', ['u-0']);
    expect(first?.embedding).toEqual([0, 1]);
    expect(first?.embeddingModel).toBe('m-1');
  });

  it('upserts entities in two statements for inserts and two for updates', async () => {
    traffic.statements = 0;
    await store.upsertEntities(
      'bank-a',
      null,
      Array.from({ length: 40 }, (_, index) => ({
        canonicalName: `Entity ${index}`,
        entityType: 'concept' as const,
        seenAt: '2026-12-01T10:00:00.000Z',
      })),
    );
    expect(traffic.statements).toBe(2);

    traffic.statements = 0;
    // Also reads the names units use for the entities found.
    const updated = await store.upsertEntities(
      'bank-a',
      null,
      Array.from({ length: 40 }, (_, index) => ({
        canonicalName: `Entity ${index}`,
        entityType: 'concept' as const,
        aliases: [`Alias ${index}`],
        seenAt: '2026-12-02T10:00:00.000Z',
      })),
    );
    expect(traffic.statements).toBe(3);
    expect(updated[0]?.mentionCount).toBe(2);
  });

  it('records suppressions and ingests with conflict-ignoring inserts', async () => {
    const rows: Array<Omit<MemorySuppression, 'createdAt'>> = Array.from(
      { length: 100 },
      (_, index) => ({
        bankId: 'bank-a',
        documentId: 'doc-1',
        contentHash: `hash-${index}`,
        scopeTags: [],
        embedding: null,
        embeddingModel: null,
      }),
    );
    traffic.statements = 0;
    await store.recordSuppressions(rows);
    expect(traffic.statements).toBe(1);
    traffic.statements = 0;
    await store.recordSuppressions(rows.slice(0, 5));
    expect(traffic.statements).toBe(1);
    expect((await store.listSuppressions('bank-a', 'doc-1')).length).toBe(100);

    traffic.statements = 0;
    await store.recordIngest('bank-a', 'ingest-1', 'doc-1');
    expect(traffic.statements).toBe(1);
    traffic.statements = 0;
    await store.recordIngest('bank-a', 'ingest-1', 'doc-2');
    expect(traffic.statements).toBe(1);
    expect(await store.hasIngested('bank-a', 'ingest-1')).toBe(true);
  });

  it('pushes listUnits paging into SQL and reports the full total', async () => {
    await store.insertUnits(
      Array.from({ length: 60 }, (_, index) =>
        unit(`p-${String(index).padStart(2, '0')}`, {
          occurredAt: `2026-12-01T10:00:${String(index).padStart(2, '0')}.000Z`,
        }),
      ),
    );
    traffic.statements = 0;
    const first = await store.listUnits({ bankId: 'bank-a', limit: 10, offset: 0 });
    expect(traffic.statements).toBe(1);
    expect(first.items).toHaveLength(10);
    expect(first.total).toBe(60);
    expect(first.items[0]?.id).toBe('p-59');

    traffic.statements = 0;
    const middle = await store.listUnits({ bankId: 'bank-a', limit: 10, offset: 25 });
    expect(traffic.statements).toBe(1);
    expect(middle.items).toHaveLength(10);
    expect(middle.total).toBe(60);
    expect(middle.items[0]?.id).toBe('p-34');

    // An offset past the end still knows the total (a count query only in that edge case).
    traffic.statements = 0;
    const beyond = await store.listUnits({ bankId: 'bank-a', limit: 10, offset: 100 });
    expect(beyond.items).toEqual([]);
    expect(beyond.total).toBe(60);
    expect(traffic.statements).toBe(2);
  });

  it('keeps remember and reembed statement counts flat as batches grow', async () => {
    const embedder = {
      model: 'bench',
      embed: async (texts: string[]) => texts.map(() => [0.1, 0.2]),
    };
    const memory = new MemoryService({ store, embedder, embeddingModel: 'custom:bench' });

    traffic.statements = 0;
    await memory.remember({ bankId: 'bank-a', key: 'k-1', content: 'first' });
    // The bank is read back after its insert, which a concurrent first write may have won.
    // Then one read to settle a concurrent write of the same key.
    expect(traffic.statements).toBe(7);

    traffic.statements = 0;
    await memory.remember({ bankId: 'bank-a', key: 'k-1', content: 'second' });
    expect(traffic.statements).toBe(7);

    await store.insertUnits(
      Array.from({ length: 64 }, (_, index) => unit(`r-${index}`, { embeddingModel: null })),
    );
    traffic.statements = 0;
    const result = await memory.reembed({ bankId: 'bank-a', batchSize: 64 });
    expect(result.reembedded).toBe(64);
    // One SELECT for the batch, one batched UPDATE, one final SELECT that finds nothing stale,
    // and one SELECT of the bank's mental models.
    expect(traffic.statements).toBe(4);
  });
});
