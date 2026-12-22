import { expect, it } from 'vitest';
import {
  ensureMemoryTables,
  LucidMemoryStore,
  MEMORY_TABLES,
  type MemorySuppression,
  type MemoryUnit,
  memoryTableStatements,
  memoryTablesSql,
} from '../src/memory/index.js';
import type { LucidRawRunner } from '../src/stores/lucid.js';
import { forDialect } from '../src/stores/lucid-schema.js';
import { portableSql } from '../src/stores/sql-dialect.js';
import { indexNames } from './helpers/index-names.js';
import { describeEachBackend, openBackend } from './helpers/real-db.js';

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

function asRunner(db: unknown): LucidRawRunner {
  return db as LucidRawRunner;
}

function dialectName(db: unknown): string {
  return (db as { connection(): { dialect: { name: string } } }).connection().dialect.name;
}

describeEachBackend('memory schema upgrades and batched writes', (backend) => {
  const mysql = backend === 'mysql';
  const sql = (db: unknown, statement: string) => forDialect(portableSql(db, statement), mysql);

  it('declares the (bank_id, key) index in the portable memory schema', () => {
    const { indexes } = memoryTableStatements();
    const bankKey = indexes.find((index) => index.name === 'agent_memory_unit_bank_key_idx');
    expect(bankKey?.sql).toContain('ON');
    expect(bankKey?.sql).toContain('("bank_id", "key")');
    expect(indexes.some((index) => index.name === 'agent_memory_unit_bank_source_idx')).toBe(true);
  });

  it('adds the index to an existing table through the runtime ensure path, keeping its rows', async () => {
    const handle = await openBackend(backend, { tables: false });
    try {
      const { tables } = memoryTableStatements();
      for (const table of tables) {
        await handle.db.rawQuery(sql(handle.store, table.sql));
      }
      const q = memoryTablesSql();
      const now = new Date().toISOString();
      await handle.db.rawQuery(
        sql(
          handle.store,
          `INSERT INTO ${q.units}
           ("id", "bank_id", "tenant_id", "kind", "key", "content", "occurred_at", "observed_at", "valid_from", "created_at", "updated_at")
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ),
        [
          'legacy-1',
          'bank-a',
          null,
          'world',
          'legacy-key',
          'legacy content',
          now,
          now,
          now,
          now,
          now,
        ],
      );
      expect(await indexNames(handle.store, MEMORY_TABLES.units)).not.toContain(
        'agent_memory_unit_bank_key_idx',
      );

      const store = new LucidMemoryStore(asRunner(handle.store));
      const page = await store.listUnits({ bankId: 'bank-a', key: 'legacy-key' });
      expect(page.items.map((entry) => entry.id)).toEqual(['legacy-1']);
      expect(await indexNames(handle.store, MEMORY_TABLES.units)).toEqual(
        expect.arrayContaining([
          'agent_memory_unit_bank_key_idx',
          'agent_memory_unit_bank_source_idx',
        ]),
      );

      // A fresh runner (another process/pod) re-runs the DDL idempotently.
      const secondRunner = {
        dialect: { name: dialectName(handle.db) },
        rawQuery: (statement: string, bindings?: unknown) =>
          handle.store.rawQuery(statement, bindings as never),
      } as unknown as LucidRawRunner;
      await expect(ensureMemoryTables(secondRunner)).resolves.toBeUndefined();
      expect(await indexNames(handle.store, MEMORY_TABLES.units)).toContain(
        'agent_memory_unit_bank_key_idx',
      );
    } finally {
      await handle.close();
    }
  });

  it('batches units, embeddings, links, unit-entity links, entities, suppressions and ingests', async () => {
    const handle = await openBackend(backend, { tables: false });
    try {
      const store = new LucidMemoryStore(asRunner(handle.store));
      const units = Array.from({ length: 120 }, (_, index) =>
        unit(`u-${String(index).padStart(3, '0')}`, {
          key: index < 2 ? `k-${index}` : null,
          sourceId: index === 0 ? 'source-1' : null,
        }),
      );
      const inserted = await store.insertUnits(units);
      expect(inserted).toHaveLength(120);
      expect(inserted.every((entry) => entry.deletedAt === null)).toBe(true);
      expect((await store.listUnits({ bankId: 'bank-a', limit: 200 })).total).toBe(120);
      const page = await store.listUnits({ bankId: 'bank-a', limit: 7, offset: 3 });
      expect(page.items).toHaveLength(7);
      expect(page.total).toBe(120);
      const beyond = await store.listUnits({ bankId: 'bank-a', limit: 7, offset: 500 });
      expect(beyond.items).toEqual([]);
      expect(beyond.total).toBe(120);
      expect((await store.listUnits({ bankId: 'bank-a', key: 'k-1' })).items[0]?.id).toBe('u-001');
      expect((await store.listUnits({ bankId: 'bank-a', sourceId: 'source-1' })).items[0]?.id).toBe(
        'u-000',
      );

      const embeddingItems = Array.from({ length: 120 }, (_, index) => ({
        id: `u-${String(index).padStart(3, '0')}`,
        embedding: index % 2 === 0 ? [index, 1] : null,
        model: index % 2 === 0 ? 'm-1' : null,
      }));
      embeddingItems.push({ id: 'u-000', embedding: [9, 9], model: 'm-last' });
      await store.setUnitEmbeddings('bank-a', embeddingItems);
      const readBack = await store.getUnitsByIds('bank-a', ['u-000', 'u-001', 'u-002']);
      expect(readBack.find((entry) => entry.id === 'u-000')).toMatchObject({
        embedding: [9, 9],
        embeddingModel: 'm-last',
      });
      expect(readBack.find((entry) => entry.id === 'u-001')).toMatchObject({
        embedding: null,
        embeddingModel: null,
      });
      expect(readBack.find((entry) => entry.id === 'u-002')).toMatchObject({
        embedding: [2, 1],
        embeddingModel: 'm-1',
      });

      const links: Array<{
        id: string;
        bankId: string;
        fromUnitId: string;
        toUnitId: string;
        linkType: 'temporal' | 'supports';
        weight: number;
      }> = Array.from({ length: 110 }, (_, index) => ({
        id: `l-${index}`,
        bankId: 'bank-a',
        fromUnitId: `u-${String(index).padStart(3, '0')}`,
        toUnitId: `u-${String(index + 1).padStart(3, '0')}`,
        linkType: 'temporal',
        weight: 1,
      }));
      links.push({
        id: 'self-link',
        bankId: 'bank-a',
        fromUnitId: 'u-000',
        toUnitId: 'u-000',
        linkType: 'supports',
        weight: 1,
      });
      await store.insertLinks(links);
      const linkCount = Number(
        (
          await handle.db
            .from(MEMORY_TABLES.links)
            .where('bank_id', 'bank-a')
            .count('* as n')
            .first()
        )?.n ?? 0,
      );
      expect(linkCount).toBe(110);
      const reached = await store.getLinkedUnitIds('bank-a', ['u-000'], 2);
      expect(reached.get('u-001')).toBeGreaterThan(0);
      expect(reached.get('u-002')).toBeGreaterThan(0);

      const entities = await store.upsertEntities(
        'bank-a',
        null,
        Array.from({ length: 60 }, (_, index) => ({
          canonicalName: `Entity ${index}`,
          entityType: 'concept' as const,
          aliases: [`Alias ${index}`],
          seenAt: '2026-12-01T10:00:00.000Z',
        })),
      );
      expect(entities).toHaveLength(60);
      expect(new Set(entities.map((entry) => entry.id)).size).toBe(60);
      const entityPairs = Array.from({ length: 120 }, (_, index) => ({
        unitId: `u-${String(index % 100).padStart(3, '0')}`,
        entityId: entities[index % 60]!.id,
      }));
      entityPairs.push({ ...entityPairs[0]! });
      await store.linkUnitEntities('bank-a', entityPairs);
      await store.linkUnitEntities('bank-a', entityPairs.slice(0, 5));
      const entityLinkCount = Number(
        (
          await handle.db
            .from(MEMORY_TABLES.unitEntities)
            .where('bank_id', 'bank-a')
            .count('* as n')
            .first()
        )?.n ?? 0,
      );
      expect(entityLinkCount).toBe(120);
      expect(
        (await store.getUnitIdsByEntityIds('bank-a', [entities[0]!.id])).length,
      ).toBeGreaterThan(0);
      const names = await store.getUnitEntityNames('bank-a', ['u-000']);
      expect(names.get('u-000')?.length).toBeGreaterThan(0);

      const updated = await store.upsertEntities('bank-a', null, [
        ...Array.from({ length: 60 }, (_, index) => ({
          canonicalName: `Entity ${index}`,
          entityType: 'concept' as const,
          aliases: [`Alias ${index}`, `Second ${index}`],
          seenAt: '2026-12-02T10:00:00.000Z',
        })),
        ...Array.from({ length: 10 }, (_, index) => ({
          canonicalName: `New ${index}`,
          entityType: 'other' as const,
          seenAt: '2026-12-02T10:00:00.000Z',
        })),
      ]);
      expect(updated).toHaveLength(70);
      expect(updated[0]).toMatchObject({ mentionCount: 2, lastSeenAt: '2026-12-02T10:00:00.000Z' });
      expect(updated[0]?.aliases).toEqual(expect.arrayContaining(['Alias 0', 'Second 0']));
      const listedEntities = await store.listEntities('bank-a');
      expect(listedEntities).toHaveLength(70);
      expect(listedEntities.find((entry) => entry.canonicalName === 'Entity 0')?.mentionCount).toBe(
        2,
      );
      expect(listedEntities.find((entry) => entry.canonicalName === 'New 0')?.mentionCount).toBe(1);

      const suppressions: Array<Omit<MemorySuppression, 'createdAt'>> = Array.from(
        { length: 120 },
        (_, index) => ({
          bankId: 'bank-a',
          documentId: `doc-${index % 3}`,
          contentHash: `hash-${index}`,
          scopeTags: [`tag-${index}`],
          embedding: index % 2 === 0 ? [index, 1] : null,
          embeddingModel: index % 2 === 0 ? 'm-1' : null,
        }),
      );
      suppressions.push({ ...suppressions[0]!, scopeTags: ['duplicate'] });
      await store.recordSuppressions(suppressions);
      const firstCreated = (await store.listSuppressions('bank-a', 'doc-0')).find(
        (row) => row.contentHash === 'hash-0',
      );
      expect(firstCreated?.scopeTags).toEqual(['tag-0']);
      await store.recordSuppressions([
        {
          bankId: 'bank-a',
          documentId: 'doc-0',
          contentHash: 'hash-0',
          scopeTags: ['changed'],
          embedding: [1, 2, 3],
          embeddingModel: 'changed',
        },
      ]);
      const afterSecond = (await store.listSuppressions('bank-a', 'doc-0')).find(
        (row) => row.contentHash === 'hash-0',
      );
      expect(afterSecond?.scopeTags).toEqual(['tag-0']);
      expect(afterSecond?.createdAt).toBe(firstCreated?.createdAt);
      const suppressionCount = Number(
        (
          await handle.db
            .from(MEMORY_TABLES.suppressions)
            .where('bank_id', 'bank-a')
            .count('* as n')
            .first()
        )?.n ?? 0,
      );
      expect(suppressionCount).toBe(120);

      await store.recordIngest('bank-a', 'ingest-1', 'doc-1');
      await store.recordIngest('bank-a', 'ingest-1', 'doc-2');
      expect(await store.hasIngested('bank-a', 'ingest-1')).toBe(true);
      expect(await store.hasIngested('bank-a', 'ingest-2')).toBe(false);
      const ingestRows = await handle.db
        .from(MEMORY_TABLES.ingests)
        .where('bank_id', 'bank-a')
        .select('idempotency_key', 'document_id');
      expect(ingestRows).toEqual([{ idempotency_key: 'ingest-1', document_id: 'doc-1' }]);

      // Replacing a document removes its old units/relations and batch-inserts the new ones.
      const replaced = await store.replaceDocumentUnits('bank-a', 'doc:replace', [
        unit('r-0', { documentId: 'doc:replace' }),
        unit('r-1', { documentId: 'doc:replace' }),
        unit('r-2', { documentId: 'doc:replace' }),
      ]);
      expect(replaced.units.map((entry) => entry.id)).toEqual(['r-0', 'r-1', 'r-2']);
      const replacedAgain = await store.replaceDocumentUnits('bank-a', 'doc:replace', [
        unit('r-3', { documentId: 'doc:replace' }),
      ]);
      expect(replacedAgain.removedIds.sort()).toEqual(['r-0', 'r-1', 'r-2']);
    } finally {
      await handle.close();
    }
  }, 120_000);

  it('pushes query and scope filters into SQL on every dialect', async () => {
    const handle = await openBackend(backend, { tables: false });
    try {
      const store = new LucidMemoryStore(asRunner(handle.store));
      const rows = [
        unit('q-0', {
          content: 'Alpha apple',
          scopeTags: ['team:a'],
          occurredAt: '2026-12-01T10:00:00.000Z',
        }),
        unit('q-1', {
          content: 'beta',
          context: 'Alpha context',
          scopeTags: ['team:b'],
          occurredAt: '2026-12-01T10:01:00.000Z',
        }),
        unit('q-2', {
          content: 'gamma',
          scopeTags: [],
          occurredAt: '2026-12-01T10:02:00.000Z',
        }),
        unit('q-3', {
          content: 'alpha 100% done',
          scopeTags: ['team:a', 'team:b'],
          occurredAt: '2026-12-01T10:03:00.000Z',
        }),
        unit('q-4', {
          content: 'alpha under_score',
          scopeTags: ['team:c'],
          occurredAt: '2026-12-01T10:04:00.000Z',
        }),
        unit('q-5', {
          content: 'alpha',
          scopeTags: ['team:a'],
          occurredAt: '2026-12-01T10:05:00.000Z',
        }),
      ];
      await store.insertUnits(rows);

      const ids = (items: Array<{ id: string }>) => items.map((item) => item.id);
      expect(ids((await store.listUnits({ bankId: 'bank-a', query: 'alpha' })).items)).toEqual([
        'q-5',
        'q-4',
        'q-3',
        'q-1',
        'q-0',
      ]);
      expect(ids((await store.listUnits({ bankId: 'bank-a', query: '100%' })).items)).toEqual([
        'q-3',
      ]);
      expect(
        ids((await store.listUnits({ bankId: 'bank-a', query: 'under_score' })).items),
      ).toEqual(['q-4']);

      const page = await store.listUnits({
        bankId: 'bank-a',
        query: 'alpha',
        limit: 2,
        offset: 1,
      });
      expect(ids(page.items)).toEqual(['q-4', 'q-3']);
      expect(page.total).toBe(5);
      const beyond = await store.listUnits({
        bankId: 'bank-a',
        query: 'alpha',
        limit: 2,
        offset: 20,
      });
      expect(beyond).toEqual({ items: [], total: 5 });

      expect(
        ids(
          (
            await store.listUnits({
              bankId: 'bank-a',
              scopeFilter: { allowedTags: ['team:a'] },
            })
          ).items,
        ),
      ).toEqual(['q-5', 'q-3', 'q-2', 'q-0']);
      expect(
        ids(
          (
            await store.listUnits({
              bankId: 'bank-a',
              scopeFilter: { allowedTags: ['team:a'], strictTagsOnly: true },
            })
          ).items,
        ),
      ).toEqual(['q-5', 'q-3', 'q-0']);
      expect(
        ids(
          (
            await store.listUnits({
              bankId: 'bank-a',
              scopeFilter: { deniedTags: ['team:b'] },
            })
          ).items,
        ),
      ).toEqual(['q-2']);
      expect(
        ids(
          (
            await store.listUnits({
              bankId: 'bank-a',
              scopeFilter: { allowedTags: ['team:a'], deniedTags: ['team:b'] },
            })
          ).items,
        ),
      ).toEqual(['q-5', 'q-2', 'q-0']);
      expect(
        ids(
          (
            await store.listUnits({
              bankId: 'bank-a',
              scopeFilter: { strictTagsOnly: true },
            })
          ).items,
        ),
      ).toEqual([]);
      const scoped = await store.listUnits({
        bankId: 'bank-a',
        query: 'alpha',
        scopeFilter: { allowedTags: ['team:a'], strictTagsOnly: true },
        limit: 1,
      });
      expect(ids(scoped.items)).toEqual(['q-5']);
      expect(scoped.total).toBe(3);
    } finally {
      await handle.close();
    }
  }, 120_000);
});
