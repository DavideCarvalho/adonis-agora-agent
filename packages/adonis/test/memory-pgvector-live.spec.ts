import { Emitter } from '@adonisjs/core/events';
import { Logger } from '@adonisjs/core/logger';
import { Database } from '@adonisjs/lucid/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveMemoryVectorIndex } from '../src/memory/engine-setup.js';
import { LucidMemoryStore } from '../src/memory/lucid-store.js';
import { MemoryService } from '../src/memory/memory-service.js';
import type { MemoryUnit } from '../src/memory/types.js';
import type { MemoryVectorIndex } from '../src/memory/vector-index.js';

// A real Lucid Database over pgvector. Skipped without AGENT_PGVECTOR_URL.
const url = process.env.AGENT_PGVECTOR_URL;
const schema = `mem_live_${process.pid}`;

/** 3-d "embeddings" by topic, so nearest neighbours are predictable. */
function vectorFor(text: string): number[] {
  if (/tese/i.test(text)) return [1, 0, 0];
  if (/lousa/i.test(text)) return [0, 1, 0];
  return [0, 0, 1];
}
const embedder = { model: 'topics', embed: async (texts: string[]) => texts.map(vectorFor) };

function unit(
  id: string,
  content: string,
  occurredAt: string,
  patch: Partial<Omit<MemoryUnit, 'createdAt' | 'updatedAt' | 'deletedAt'>> = {},
): Omit<MemoryUnit, 'createdAt' | 'updatedAt' | 'deletedAt'> {
  return {
    id,
    bankId: 'grupo',
    tenantId: null,
    kind: 'world',
    key: null,
    content,
    context: null,
    scopeTags: [],
    sourceType: 'manual',
    sourceId: null,
    documentId: null,
    actorRef: null,
    occurredAt,
    observedAt: occurredAt,
    validFrom: occurredAt,
    validUntil: null,
    supersededBy: null,
    confidence: 1,
    pinned: false,
    embedding: null,
    embeddingModel: null,
    ...patch,
  };
}

describe.skipIf(url === undefined)('memory on pgvector (live)', () => {
  let db: Database;
  let store: LucidMemoryStore;
  let index: MemoryVectorIndex | undefined;
  let service: MemoryService;

  beforeAll(async () => {
    db = new Database(
      { connection: 'pg', connections: { pg: { client: 'pg', connection: url as string } } },
      new Logger({ enabled: false }),
      new Emitter(undefined as never),
    );
    const runner = db.connection('pg') as never;
    store = new LucidMemoryStore(runner, { schema });
    index = await resolveMemoryVectorIndex('auto', store);
    service = new MemoryService({
      store,
      embedder,
      embeddingModel: 'custom:topics',
      vectorIndex: index,
    });
    await store.upsertBank({ id: 'grupo', name: 'Grupo' });

    // One old fact about the thesis, then 600 newer facts about other things: far past the 500
    // units a scan would rank.
    const old = unit(
      'tese-antiga',
      'Decidimos que a tese terá quatro capítulos',
      '2024-01-01T00:00:00.000Z',
    );
    const secret = unit('tese-dm', 'Na DM: a tese atrasou', '2026-06-01T00:00:00.000Z', {
      scopeTags: ['channel:dm-1'],
    });
    const recent = Array.from({ length: 600 }, (_, n) =>
      unit(
        `outro-${n}`,
        `Assunto corriqueiro número ${n}`,
        new Date(Date.UTC(2026, 0, 1) + n * 3_600_000).toISOString(),
      ),
    );
    await store.insertUnits([old, secret, ...recent]);
    await service.reembed();
  }, 120_000);

  afterAll(async () => {
    await db?.rawQuery(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await db?.manager.closeAll();
  });

  it("'auto' picks pgvector on PostgreSQL and keeps vectors in the units table", async () => {
    expect(index?.name).toBe('pgvector');
    const { rows } = (await db.rawQuery(
      `SELECT count(*)::int AS n FROM "${schema}"."agent_memory_unit" WHERE "embedding_vec" IS NOT NULL AND "embedding" IS NULL`,
    )) as { rows: Array<{ n: number }> };
    expect(rows[0]?.n).toBe(602);
  });

  it('finds a fact older than the 500 most recent (no scan window)', async () => {
    const result = await service.recall({ bankId: 'grupo', query: 'o que decidimos da tese?' });
    expect(result.hits.map((hit) => hit.id)).toContain('tese-antiga');
    // Only the matches were loaded, not the bank.
    expect(result.totalCandidates).toBeLessThan(300);
  });

  it('filters scope tags in SQL: a DM fact never reaches a #geral recall', async () => {
    const geral = await service.recall({
      bankId: 'grupo',
      query: 'tese',
      scopeFilter: { allowedTags: ['channel:geral'] },
    });
    expect(geral.hits.map((hit) => hit.id)).not.toContain('tese-dm');
    const dm = await service.recall({
      bankId: 'grupo',
      query: 'tese',
      scopeFilter: { allowedTags: ['channel:dm-1'] },
    });
    expect(dm.hits.map((hit) => hit.id)).toContain('tese-dm');
  });

  it('full-text finds a keyword match without embeddings', async () => {
    const lexicalOnly = new MemoryService({ store, vectorIndex: index });
    const result = await lexicalOnly.recall({ bankId: 'grupo', query: 'corriqueiro 599' });
    expect(result.hits.map((hit) => hit.id)).toContain('outro-599');
  });

  it('switching models: old vectors are ignored until reembed, then found again', async () => {
    const switched = new MemoryService({
      store,
      embedder,
      embeddingModel: 'custom:topics-v2',
      vectorIndex: index,
    });
    const before = await switched.recall({ bankId: 'grupo', query: 'tese', kinds: ['world'] });
    expect(before.hits.every((hit) => hit.scores.semantic === 0)).toBe(true);

    expect((await switched.reembed({ bankId: 'grupo' })).reembedded).toBe(602);
    const after = await switched.recall({ bankId: 'grupo', query: 'o que decidimos da tese?' });
    expect(after.hits.map((hit) => hit.id)).toContain('tese-antiga');
  }, 60_000);

  it('forget drops the unit and its vector', async () => {
    expect(await service.forget({ bankId: 'grupo', unitId: 'outro-0' })).toBe(1);
    const { rows } = (await db.rawQuery(
      `SELECT count(*)::int AS n FROM "${schema}"."agent_memory_unit" WHERE "id" = 'outro-0'`,
    )) as { rows: Array<{ n: number }> };
    expect(rows[0]?.n).toBe(0);
  });

  it('forgotten conversation facts stay forgotten; retag and forgetByTag work on Postgres', async () => {
    const retain = (content: string) =>
      service.retain({
        bankId: 'conversas',
        content,
        documentId: 'thread:t1',
        source: { type: 'thread', id: 't1' },
        scopeTags: ['pessoa:old'],
        actorRef: 'old',
        async: false,
      });
    await retain('A tese terá quatro capítulos.\nO resto vai na lousa.');
    const page = await service.listUnits({ bankId: 'conversas', limit: 10 });
    const tese = page.items.find((u) => u.content.includes('tese'))!;
    await service.forget({ bankId: 'conversas', unitId: tese.id });
    await retain('A TESE vai ter 4 capítulos!\nO resto vai na lousa.');
    const after = await service.listUnits({ bankId: 'conversas', limit: 10 });
    expect(after.items.map((u) => u.content)).toEqual(['O resto vai na lousa.']);

    expect(
      await service.retag({
        from: 'pessoa:old',
        to: 'pessoa:new',
        actorRef: { from: 'old', to: 'new' },
      }),
    ).toBe(1);
    const hits = await service.recall({
      bankId: 'conversas',
      query: 'lousa',
      scopeFilter: { allowedTags: ['pessoa:new'], strictTagsOnly: true },
    });
    expect(hits.hits.map((h) => h.content)).toEqual(['O resto vai na lousa.']);
    expect(await service.forgetByTag({ tag: 'pessoa:new' })).toBe(1);
    expect((await service.listUnits({ bankId: 'conversas' })).total).toBe(0);
  });

  it('stores and searches vectors wider than HNSW accepts', async () => {
    const wide = new MemoryService({
      store,
      vectorIndex: index,
      embeddingModel: 'custom:wide',
      embedder: {
        embed: async (texts: string[]) =>
          texts.map((text) =>
            Array.from({ length: 3072 }, (_, i) => (i === text.length ? 1 : 0.01)),
          ),
      },
    });
    await wide.remember({ bankId: 'wide', key: 'k', content: 'wide' });
    const result = await wide.recall({ bankId: 'wide', query: 'zzzz' });
    expect(result.hits.map((hit) => hit.content)).toEqual(['wide']);
  });

  it('autoCreateTables: false runs no DDL and says what is missing', async () => {
    const bare = `${schema}_bare`;
    const own = new LucidMemoryStore(db.connection('pg') as never, {
      schema: bare,
      autoCreateTables: false,
    });
    await expect(resolveMemoryVectorIndex('auto', own)).rejects.toThrow(
      /autoCreateTables is false/,
    );
    const { rows } = (await db.rawQuery(
      `SELECT count(*)::int AS n FROM information_schema.schemata WHERE schema_name = '${bare}'`,
    )) as { rows: Array<{ n: number }> };
    expect(rows[0]?.n).toBe(0);
    // Tables made by a migration are used as they are.
    const migrated = new LucidMemoryStore(db.connection('pg') as never, {
      schema,
      autoCreateTables: false,
    });
    expect((await resolveMemoryVectorIndex('auto', migrated))?.name).toBe('pgvector');
  });

  it('parallel writes of one key from a pool of connections leave one current fact', async () => {
    for (let round = 0; round < 5; round++) {
      const key = `race-${round}`;
      await Promise.all(
        Array.from({ length: 8 }, (_, n) =>
          service.remember({ bankId: 'race', key, content: `value ${n}` }),
        ),
      );
      expect((await service.listUnits({ bankId: 'race', key })).total).toBe(1);
    }
  });
});
