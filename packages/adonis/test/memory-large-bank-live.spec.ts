import { Emitter } from '@adonisjs/core/events';
import { Logger } from '@adonisjs/core/logger';
import { Database } from '@adonisjs/lucid/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LucidMemoryStore, selectiveTsquery } from '../src/memory/lucid-store.js';
import { PgvectorMemoryIndex } from '../src/memory/pgvector-index.js';

describe('selectiveTsquery', () => {
  it('takes any rare word, and the common ones only together', () => {
    const terms = [
      { term: 'paulo', matches: 2001 },
      { term: 'letramento', matches: 300 },
      { term: 'freire', matches: 2001 },
    ];
    expect(selectiveTsquery(terms, 2000)).toBe("'letramento' | ('paulo' & 'freire')");
  });

  it('leaves a single common word to the ranking when a rare one brings the units', () => {
    const terms = [
      { term: 'ensino', matches: 2001 },
      { term: 'letramento', matches: 300 },
    ];
    expect(selectiveTsquery(terms, 2000)).toBe("'letramento'");
  });

  it('asks for every common word when none is rare, and skips words nobody wrote', () => {
    const terms = [
      { term: 'ensino', matches: 2001 },
      { term: 'xyz', matches: 0 },
      { term: 'escola', matches: 2001 },
    ];
    expect(selectiveTsquery(terms, 2000)).toBe("('ensino' & 'escola')");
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
                || CASE WHEN n % 3000 = 1 THEN ' letramento' ELSE '' END,
              '["public"]', '2026-01-01', '2026-01-01', '2026-01-01', '2026-01-01', '2026-01-01'
       FROM generate_series(1, 9000) n`,
    );
    await db.rawQuery(`ANALYZE ${units}`);
  }, 120_000);

  afterAll(async () => {
    await db?.rawQuery(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await db?.manager.closeAll();
  });

  const search = (terms: string[]) =>
    store.lexicalCandidateIds({
      bankId: 'acervo',
      includeSuperseded: false,
      kinds: ['world'],
      scopeFilter: { allowedTags: ['public'], strictTagsOnly: true },
      terms,
      limit: 100,
    });

  it('finds the units that hold all the common words', async () => {
    const ids = (await search(['ensino', 'paulo', 'freire'])) ?? [];
    expect(ids).toHaveLength(100);
    expect(ids.every((id) => Number(id.slice(1)) % 6 === 0)).toBe(true);
  });

  it('a rare word brings its units among thousands of matches', async () => {
    const ids = (await search(['ensino', 'letramento'])) ?? [];
    expect([...ids].sort()).toEqual(['u1', 'u3001', 'u6001']);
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
});
