import { Emitter } from '@adonisjs/core/events';
import { Logger } from '@adonisjs/core/logger';
import { Database } from '@adonisjs/lucid/database';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { LucidMemoryStore, lexicalGroups } from '../src/memory/lucid-store.js';
import { PgvectorMemoryIndex } from '../src/memory/pgvector-index.js';

describe('lexicalGroups', () => {
  const group = (tsquery: string, filler = false) => ({ tsquery, filler });

  it('each rare word, the common ones together, then each common one', () => {
    const terms = [
      { term: 'paulo', matches: 2001 },
      { term: 'letramento', matches: 300 },
      { term: 'freire', matches: 2001 },
    ];
    expect(lexicalGroups(terms, 2000)).toEqual([
      group("'letramento'"),
      group("'paulo' & 'freire'"),
      group("'paulo'", true),
      group("'freire'", true),
    ]);
  });

  it('keeps every word under the cap, however many they add up to', () => {
    const terms = [
      { term: 'cordel', matches: 1200 },
      { term: 'quilombo', matches: 1200 },
      { term: 'xyz', matches: 0 },
    ];
    expect(lexicalGroups(terms, 2000)).toEqual([group("'cordel'"), group("'quilombo'")]);
  });
});

// A real Lucid Database over pgvector. Skipped without AGENT_PGVECTOR_URL.
const url = process.env.AGENT_PGVECTOR_URL;
const schema = `mem_large_${process.pid}`;
const units = `"${schema}"."agent_memory_unit"`;

describe.skipIf(url === undefined)('a large bank on PostgreSQL (live)', () => {
  let db: Database;
  let store: LucidMemoryStore;
  const queries: string[] = [];

  /** The connection, writing down what runs on it. */
  const recorded = () => {
    const client = db.connection('pg');
    return new Proxy(client, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        if (key !== 'rawQuery') return value.bind(target);
        return (sql: string, bindings?: unknown[]) => {
          queries.push(sql);
          return value.call(target, sql, bindings);
        };
      },
    }) as never;
  };

  beforeAll(async () => {
    db = new Database(
      { connection: 'pg', connections: { pg: { client: 'pg', connection: url as string } } },
      new Logger({ enabled: false }),
      new Emitter(undefined as never),
    );
    store = new LucidMemoryStore(db.connection('pg') as never, { schema });
    await store.upsertBank({ id: 'acervo', name: 'Acervo' });
    await new PgvectorMemoryIndex(db.connection('pg') as never, { schema }).ensure();
    // Every unit says "ensino"; half say "paulo" and a third "freire", so a sixth say both.
    await db.rawQuery(
      `INSERT INTO ${units} ("id", "bank_id", "kind", "content", "scope_tags", "occurred_at",
         "observed_at", "valid_from", "created_at", "updated_at")
       SELECT 'u' || n, 'acervo', 'world',
              'ensino obra ' || n || CASE WHEN n % 2 = 0 THEN ' paulo' ELSE '' END
                || CASE WHEN n % 3 = 0 THEN ' freire' ELSE '' END
                || CASE WHEN n % 3000 = 1 THEN ' letramento' ELSE '' END
                || CASE WHEN n % 4 = 1 THEN ' leste' WHEN n % 4 = 3 THEN ' oeste' ELSE '' END,
              '["public"]', '2026-01-01', '2026-01-01', '2026-01-01', '2026-01-01', '2026-01-01'
       FROM generate_series(1, 9000) n`,
    );
    await db.rawQuery(`ANALYZE ${units}`);
  }, 120_000);

  afterAll(async () => {
    await db?.rawQuery(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await db?.manager.closeAll();
  });

  const search = (terms: string[], limit = 100) =>
    store.lexicalCandidateIds({
      bankId: 'acervo',
      includeSuperseded: false,
      kinds: ['world'],
      scopeFilter: { allowedTags: ['public'], strictTagsOnly: true },
      terms,
      limit,
    });

  it('finds the units that hold all the common words', async () => {
    const ids = (await search(['ensino', 'paulo', 'freire'])) ?? [];
    expect(ids).toHaveLength(100);
    expect(ids.every((id) => Number(id.slice(1)) % 6 === 0)).toBe(true);
  });

  it('a rare word brings all its units among thousands of matches', async () => {
    const rare = ['u1', 'u3001', 'u6001'];
    expect(await search(['ensino', 'letramento'])).toEqual(expect.arrayContaining(rare));
    // Next to common words that are together in 1,500 units, too.
    const ids = (await search(['paulo', 'freire', 'letramento'], 2000)) ?? [];
    expect(ids).toEqual(expect.arrayContaining(rare));
    expect(ids.filter((id) => Number(id.slice(1)) % 6 === 0)).toHaveLength(997);
  });

  it('common words that no unit holds together still find units of each', async () => {
    const ids = (await search(['leste', 'oeste'], 2000)) ?? [];
    expect(ids).toHaveLength(1000);
    expect(new Set(ids.map((id) => Number(id.slice(1)) % 4))).toEqual(new Set([1, 3]));
  });

  it('a word nobody wrote finds nothing, and a single common word still answers', async () => {
    expect(await search(['inexistente'])).toEqual([]);
    expect(await search(['ensino'])).toHaveLength(100);
  });

  it('a new process neither locks nor reads the unit table once it is provisioned', async () => {
    const vector = `[${Array.from({ length: 8 }, () => 0.1).join(',')}]`;
    const first = new PgvectorMemoryIndex(recorded(), { schema });
    await db.rawQuery(
      `UPDATE ${units} SET "embedding_vec" = '${vector}'::vector WHERE "id" = 'u1'`,
    );
    await first.ensure();
    // Vectors without an index: it looks for their width and creates it.
    expect(queries.some((sql) => sql.includes('USING hnsw'))).toBe(true);

    queries.length = 0;
    await new PgvectorMemoryIndex(recorded(), { schema }).ensure();
    expect(queries.filter((sql) => /ALTER TABLE|vector_dims/.test(sql))).toEqual([]);
  });

  it('Postgres cancels a search that runs out of time, and the connection keeps no limit', async () => {
    const lock = await db.connection('pg').transaction();
    try {
      // Every search of the table waits for this lock.
      await lock.rawQuery(`LOCK TABLE ${units} IN ACCESS EXCLUSIVE MODE`);
      const query = { bankId: 'acervo', kinds: ['world' as const], includeSuperseded: false };
      const canceled = expect.objectContaining({ code: '57014' });
      await Promise.all([
        expect(
          store.lexicalCandidateIds({ ...query, terms: ['freire'], limit: 5, timeoutMs: 100 }),
        ).rejects.toEqual(canceled),
        expect(store.temporalCandidateIds({ ...query, limit: 5, timeoutMs: 100 })).rejects.toEqual(
          canceled,
        ),
      ]);
    } finally {
      await lock.rollback();
    }
    const { rows } = (await db.rawQuery('SHOW statement_timeout')) as {
      rows: Array<{ statement_timeout: string }>;
    };
    expect(rows[0]?.statement_timeout).toBe('0');
    expect(await search(['freire'])).toHaveLength(100);
  });

  it('a search creates the index of a width that has none', async () => {
    const index = new PgvectorMemoryIndex(recorded(), { schema });
    await index.ensure();
    queries.length = 0;
    const search = () =>
      index.search({
        bankId: 'acervo',
        kinds: ['world'],
        includeSuperseded: false,
        model: 'm',
        vector: [0.1, 0.2, 0.3, 0.4],
        topK: 5,
      });
    await search();
    await search();
    expect(queries.filter((sql) => sql.includes('_vec_4_idx'))).toHaveLength(1);
  });

  it("'halfvec' builds its own index, finds the same units and takes wider vectors", async () => {
    const vector = (first: number, width: number) =>
      Array.from({ length: width }, (_, i) => (i === 0 ? first : 0.1));
    const half = new PgvectorMemoryIndex(recorded(), { schema, vectorType: 'halfvec' });
    for (const width of [16, 3072]) {
      const model = `m${width}`;
      queries.length = 0;
      await half.upsert(
        [
          { unitId: 'u2', first: 0.1 },
          { unitId: 'u4', first: -0.1 },
        ].map(({ unitId, first }) => ({
          unitId,
          bankId: 'acervo',
          tenantId: null,
          kind: 'world' as const,
          scopeTags: ['public'],
          model,
          vector: vector(first, width),
        })),
      );
      const hits = await half.search({
        bankId: 'acervo',
        kinds: ['world'],
        includeSuperseded: false,
        model,
        vector: vector(0.1, width),
        topK: 2,
      });
      expect(hits.map((hit) => hit.unitId)).toEqual(['u2', 'u4']);
      expect(hits[0]?.score).toBeCloseTo(1, 3);
      expect(queries.some((sql) => sql.includes(`_halfvec_${width}_idx`))).toBe(true);
    }
    const { rows } = (await db.rawQuery(
      `SELECT indexname FROM pg_indexes WHERE schemaname = ? AND indexname LIKE '%halfvec%' ORDER BY 1`,
      [schema],
    )) as { rows: Array<{ indexname: string }> };
    // 8 is the width of the vector the bank already had.
    expect(rows.map((row) => row.indexname).sort()).toEqual([
      'agent_memory_unit_halfvec_16_idx',
      'agent_memory_unit_halfvec_3072_idx',
      'agent_memory_unit_halfvec_8_idx',
    ]);
  });

  it('warns about an index whose build did not finish', async () => {
    await db.rawQuery(
      `UPDATE pg_index SET indisvalid = false WHERE indexrelid = '"${schema}"."agent_memory_unit_vec_8_idx"'::regclass`,
    );
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    await new PgvectorMemoryIndex(recorded(), { schema }).ensure();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('agent_memory_unit_vec_8_idx'));
    warn.mockRestore();
  });
});
