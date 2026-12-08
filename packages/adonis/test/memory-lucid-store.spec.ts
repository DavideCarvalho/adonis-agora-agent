import { afterEach, describe, expect, it } from 'vitest';
import { ensureMemoryTables, LucidMemoryStore } from '../src/memory/index.js';
import type { LucidRawRunner } from '../src/stores/lucid.js';
import { asStoreDb, makeMemoryDb } from './helpers/make-db.js';

describe('LucidMemoryStore (real SQLite)', () => {
  const openDbs: Array<ReturnType<typeof makeMemoryDb>> = [];

  afterEach(async () => {
    while (openDbs.length > 0) {
      const db = openDbs.pop();
      await db?.manager.closeAll();
    }
  });

  function setupStore() {
    const db = makeMemoryDb();
    openDbs.push(db);
    const runner = asStoreDb(db) as unknown as LucidRawRunner;
    return { runner, store: new LucidMemoryStore(runner) };
  }

  it('auto-creates tables idempotently and supports full bank, unit, entity, graph, mental model, and purge lifecycle', async () => {
    const { runner, store } = setupStore();
    await ensureMemoryTables(runner);
    await ensureMemoryTables(runner); // idempotent second call

    const bank = await store.upsertBank({
      id: 'group:pesquisa',
      tenantId: 'tenant-1',
      name: 'Grupo de Pesquisa',
      kind: 'group',
      mission: 'Guardar decisoes metodologicas',
    });
    expect(bank.slug).toBe('grupo-de-pesquisa');

    const inserted = await store.insertUnits([
      {
        id: 'u-1',
        bankId: 'group:pesquisa',
        tenantId: 'tenant-1',
        kind: 'world',
        key: 'norma',
        content: 'Usar norma ABNT para referencias.',
        context: 'Ata #1',
        scopeTags: ['channel:geral'],
        sourceType: 'meeting',
        sourceId: 'm-1',
        documentId: 'meeting:m-1',
        actorRef: 'user-1',
        occurredAt: '2026-12-01T10:00:00.000Z',
        observedAt: '2026-12-01T10:00:00.000Z',
        validFrom: '2026-12-01T10:00:00.000Z',
        validUntil: null,
        supersededBy: null,
        confidence: 0.95,
        pinned: true,
        embedding: [0.2, 0.8],
        embeddingModel: null,
      },
      {
        id: 'u-2',
        bankId: 'group:pesquisa',
        tenantId: 'tenant-1',
        kind: 'experience',
        key: null,
        content: 'Maria enviou revisao da bibliografia.',
        context: null,
        scopeTags: [],
        sourceType: 'thread',
        sourceId: 't-1',
        documentId: 'thread:t-1',
        actorRef: 'user-2',
        occurredAt: '2026-12-02T10:00:00.000Z',
        observedAt: '2026-12-02T10:00:00.000Z',
        validFrom: '2026-12-02T10:00:00.000Z',
        validUntil: null,
        supersededBy: null,
        confidence: 0.9,
        pinned: false,
        embedding: [0.5, 0.5],
        embeddingModel: null,
      },
      {
        id: 'u-3',
        bankId: 'group:pesquisa',
        tenantId: 'tenant-1',
        kind: 'observation',
        key: null,
        content: 'Revisoes acontecem sempre na sexta.',
        context: null,
        scopeTags: [],
        sourceType: 'system',
        sourceId: null,
        documentId: null,
        actorRef: null,
        occurredAt: '2026-12-03T10:00:00.000Z',
        observedAt: '2026-12-03T10:00:00.000Z',
        validFrom: '2026-12-03T10:00:00.000Z',
        validUntil: null,
        supersededBy: null,
        confidence: 0.8,
        pinned: false,
        embedding: null,
        embeddingModel: null,
      },
    ]);
    expect(inserted).toHaveLength(3);

    // Entities + alias deduplication
    const [maria] = await store.upsertEntities('group:pesquisa', 'tenant-1', [
      {
        canonicalName: 'Maria Souza',
        entityType: 'person',
        aliases: ['Maria'],
        seenAt: '2026-12-02T10:00:00.000Z',
      },
    ]);
    const [mariaAgain] = await store.upsertEntities('group:pesquisa', 'tenant-1', [
      {
        canonicalName: 'Maria',
        entityType: 'person',
        seenAt: '2026-12-03T10:00:00.000Z',
      },
    ]);
    expect(mariaAgain?.id).toBe(maria?.id);
    expect(mariaAgain?.mentionCount).toBe(2);

    await store.linkUnitEntities('group:pesquisa', [{ unitId: 'u-2', entityId: maria!.id }]);
    const byEnt = await store.getUnitIdsByEntityIds('group:pesquisa', [maria!.id]);
    expect(byEnt).toEqual(['u-2']);

    // 2-hop graph traversal: u-2 -> u-1 -> u-3
    await store.insertLinks([
      {
        id: 'l-1',
        bankId: 'group:pesquisa',
        fromUnitId: 'u-2',
        toUnitId: 'u-1',
        linkType: 'supports',
        weight: 0.9,
      },
      {
        id: 'l-2',
        bankId: 'group:pesquisa',
        fromUnitId: 'u-1',
        toUnitId: 'u-3',
        linkType: 'temporal',
        weight: 0.8,
      },
    ]);
    const reached = await store.getLinkedUnitIds('group:pesquisa', ['u-2'], 2);
    expect(reached.get('u-1')).toBeGreaterThan(0);
    expect(reached.get('u-3')).toBeGreaterThan(0);
    expect(reached.get('u-1')!).toBeGreaterThan(reached.get('u-3')!);

    // Mental models + stats rollup
    await store.upsertMentalModel({
      id: 'mm-1',
      bankId: 'group:pesquisa',
      tenantId: 'tenant-1',
      key: 'ritual-revisao',
      title: 'Ritual de revisao',
      content: 'As revisoes bibliograficas ocorrem toda sexta-feira.',
      confidence: 0.88,
      sourceUnitIds: ['u-2', 'u-3'],
      embedding: [0.3, 0.7],
      autoRefresh: true,
      lastRefreshedAt: '2026-12-03T12:00:00.000Z',
    });

    await store.supersedeUnit('group:pesquisa', 'u-1', 'u-2', '2026-12-02T10:00:00.000Z');

    const banks = await store.listBanks({ tenantId: 'tenant-1' });
    expect(banks).toHaveLength(1);
    expect(banks[0]?.unitCounts.total).toBe(3);
    expect(banks[0]?.unitCounts.superseded).toBe(1);
    expect(banks[0]?.entityCount).toBe(1);
    expect(banks[0]?.mentalModelCount).toBe(1);

    // Tenant isolation: another tenant sees nothing
    expect(await store.listBanks({ tenantId: 'tenant-other' })).toEqual([]);
    expect(await store.getBank('group:pesquisa', 'tenant-other')).toBeNull();

    // replaceDocumentUnits replaces meeting:m-1 cleanly
    const replaced = await store.replaceDocumentUnits('group:pesquisa', 'meeting:m-1', [
      {
        id: 'u-1-v2',
        bankId: 'group:pesquisa',
        tenantId: 'tenant-1',
        kind: 'world',
        key: 'norma',
        content: 'Usar APA 7a edicao.',
        context: 'Ata #1 revisada',
        scopeTags: [],
        sourceType: 'meeting',
        sourceId: 'm-1',
        documentId: 'meeting:m-1',
        actorRef: 'user-1',
        occurredAt: '2026-12-04T10:00:00.000Z',
        observedAt: '2026-12-04T10:00:00.000Z',
        validFrom: '2026-12-04T10:00:00.000Z',
        validUntil: null,
        supersededBy: null,
        confidence: 1,
        pinned: false,
        embedding: null,
        embeddingModel: null,
      },
    ]);
    expect(replaced.units).toHaveLength(1);
    expect(replaced.removedIds).toContain('u-1');
    const activeUnits = await store.listUnits({
      bankId: 'group:pesquisa',
      tenantId: 'tenant-1',
      includeSuperseded: true,
    });
    expect(activeUnits.items.map((u) => u.id)).not.toContain('u-1');
    expect(activeUnits.items.map((u) => u.id)).toContain('u-1-v2');

    // Purge cleans everything
    expect(await store.purgeBank('group:pesquisa', 'tenant-1')).toBe(true);
    expect(await store.listBanks({ tenantId: 'tenant-1' })).toEqual([]);
  });
});
