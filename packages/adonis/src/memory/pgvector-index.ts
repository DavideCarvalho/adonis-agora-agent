import { toVectorLiteral } from '../rag/pg-vector-store.js';
import type { LucidRawRunner } from '../stores/lucid.js';
import { rowsOf } from '../stores/lucid-schema.js';
import { isPostgresDb, pgScopeClause, placeholders, unitFilterClause } from './pg-sql.js';
import { ensureMemoryTables, MEMORY_TABLES, memoryTablesSql } from './schema.js';
import type {
  MemoryVectorHit,
  MemoryVectorIndex,
  MemoryVectorQuery,
  MemoryVectorRecord,
} from './vector-index.js';

export interface PgvectorMemoryIndexOptions {
  /** Schema of the `agent_memory_*` tables (the store's). */
  schema?: string | undefined;
  /**
   * `hnsw.iterative_scan` (pgvector ≥ 0.8): keeps scanning the HNSW graph until `LIMIT` rows pass
   * the bank/scope filters, instead of returning fewer. Default `'relaxed_order'`; `false` disables.
   */
  iterativeScan?: 'relaxed_order' | 'strict_order' | false;
  /** `hnsw.ef_search` for searches (pgvector default 40). */
  efSearch?: number;
}

interface TransactionRunner extends LucidRawRunner {
  transaction<T>(callback: (trx: unknown) => Promise<T>): Promise<T>;
}

/**
 * The built-in {@link MemoryVectorIndex}: vectors live in `agent_memory_unit.embedding_vec`
 * (`vector`, any width) with one partial HNSW index per width in use — Hindsight's layout on
 * pgvector. The search filters bank, tenant, kind, validity, model and scope tags in SQL, so the K
 * nearest are K the caller may see.
 */
export class PgvectorMemoryIndex implements MemoryVectorIndex {
  readonly name = 'pgvector';
  readonly #db: LucidRawRunner;
  readonly #schema: string | undefined;
  readonly #units: string;
  readonly #iterativeScan: 'relaxed_order' | 'strict_order' | false;
  readonly #efSearch: number | undefined;
  readonly #indexedWidths = new Set<number>();
  #ready: Promise<void> | undefined;
  #iterativeSupport: Promise<boolean> | undefined;

  constructor(db: LucidRawRunner, options: PgvectorMemoryIndexOptions = {}) {
    if (!isPostgresDb(db)) {
      throw new Error(
        "[@adonis-agora/agent] memoryEngine.vectorIndex 'pgvector' needs a PostgreSQL connection — use 'scan' (or a custom MemoryVectorIndex) on other databases.",
      );
    }
    this.#db = db;
    this.#schema = options.schema;
    this.#units = memoryTablesSql(options.schema).units;
    this.#iterativeScan = options.iterativeScan ?? 'relaxed_order';
    this.#efSearch = options.efSearch;
  }

  ensure(): Promise<void> {
    if (this.#ready === undefined) {
      const ready = this.#provision();
      ready.catch(() => {
        if (this.#ready === ready) this.#ready = undefined;
      });
      this.#ready = ready;
    }
    return this.#ready;
  }

  async #provision(): Promise<void> {
    try {
      await this.#db.rawQuery('CREATE EXTENSION IF NOT EXISTS vector');
    } catch (error) {
      throw new Error(
        `[@adonis-agora/agent] memoryEngine needs the pgvector extension ("CREATE EXTENSION vector" failed: ${
          error instanceof Error ? error.message : String(error)
        }). Install pgvector / ask the DBA to create it, or set memoryEngine.vectorIndex: 'scan'.`,
      );
    }
    await ensureMemoryTables(this.#db, this.#schema !== undefined ? { schema: this.#schema } : {});
    await this.#db.rawQuery(
      `ALTER TABLE ${this.#units} ADD COLUMN IF NOT EXISTS "embedding_vec" vector`,
    );
    const widths = rowsOf(
      await this.#db.rawQuery(
        `SELECT DISTINCT vector_dims("embedding_vec") AS width FROM ${this.#units} WHERE "embedding_vec" IS NOT NULL`,
      ),
    );
    for (const row of widths) await this.#ensureWidth(Number(row.width));
  }

  async #ensureWidth(width: number): Promise<void> {
    if (!Number.isInteger(width) || width <= 0 || this.#indexedWidths.has(width)) return;
    try {
      await this.#db.rawQuery(
        `CREATE INDEX IF NOT EXISTS "${MEMORY_TABLES.units}_vec_${width}_idx" ON ${this.#units}
         USING hnsw (("embedding_vec"::vector(${width})) vector_cosine_ops)
         WHERE vector_dims("embedding_vec") = ${width}`,
      );
    } catch (error) {
      // Two pods booting at once race on the same name; the index exists either way.
      if ((error as { code?: string } | null)?.code !== '42P07') throw error;
    }
    this.#indexedWidths.add(width);
  }

  async upsert(records: readonly MemoryVectorRecord[]): Promise<void> {
    await this.ensure();
    for (const record of records) {
      if (record.vector.length === 0) continue;
      await this.#ensureWidth(record.vector.length);
      await this.#db.rawQuery(
        `UPDATE ${this.#units} SET "embedding_vec" = ?::vector, "embedding_model" = ?
         WHERE "id" = ? AND "bank_id" = ?`,
        [toVectorLiteral(record.vector), record.model, record.unitId, record.bankId],
      );
    }
  }

  async remove(bankId: string, unitIds: readonly string[]): Promise<void> {
    if (unitIds.length === 0) return;
    await this.ensure();
    await this.#db.rawQuery(
      `UPDATE ${this.#units} SET "embedding_vec" = NULL
       WHERE "bank_id" = ? AND "id" IN (${placeholders(unitIds.length)})`,
      [bankId, ...unitIds],
    );
  }

  async removeBank(): Promise<void> {
    // The vectors are columns of the bank's unit rows, which the purge deletes.
  }

  async search(query: MemoryVectorQuery): Promise<MemoryVectorHit[]> {
    const width = query.vector.length;
    if (width === 0 || query.topK <= 0) return [];
    await this.ensure();
    const literal = toVectorLiteral(query.vector);
    const column = `("embedding_vec"::vector(${width}))`;
    const where: unknown[] = [];
    let sql = unitFilterClause(query, where);
    sql += ` AND "embedding_vec" IS NOT NULL AND vector_dims("embedding_vec") = ${width} AND "embedding_model" = ?`;
    where.push(query.model);
    sql += pgScopeClause(query.scopeFilter, where);

    const statement = `SELECT "id", 1 - (${column} <=> ?::vector(${width})) AS score
      FROM ${this.#units}
      WHERE ${sql}
      ORDER BY ${column} <=> ?::vector(${width})
      LIMIT ?`;
    const bindings = [literal, ...where, literal, query.topK];
    const raw = await this.#withSearchSettings((runner) => runner.rawQuery(statement, bindings));
    return rowsOf(raw).map((row) => ({ unitId: String(row.id), score: Number(row.score) }));
  }

  async #withSearchSettings(read: (runner: LucidRawRunner) => Promise<unknown>): Promise<unknown> {
    const transaction = (this.#db as Partial<TransactionRunner>).transaction;
    const iterative = this.#iterativeScan !== false && (await this.#supportsIterativeScan());
    if (typeof transaction !== 'function' || (!iterative && this.#efSearch === undefined)) {
      return read(this.#db);
    }
    return transaction.call(this.#db, async (trx) => {
      const tx = trx as Partial<LucidRawRunner>;
      if (typeof tx.rawQuery !== 'function') return read(this.#db);
      const runner = tx as LucidRawRunner;
      if (iterative) {
        await runner.rawQuery(`SELECT set_config('hnsw.iterative_scan', ?, true)`, [
          this.#iterativeScan as string,
        ]);
      }
      if (this.#efSearch !== undefined) {
        await runner.rawQuery(`SELECT set_config('hnsw.ef_search', ?, true)`, [
          String(this.#efSearch),
        ]);
      }
      return read(runner);
    });
  }

  #supportsIterativeScan(): Promise<boolean> {
    this.#iterativeSupport ??= this.#db
      .rawQuery(`SELECT extversion FROM pg_extension WHERE extname = 'vector'`)
      .then((raw) => {
        const [major = 0, minor = 0] = String(rowsOf(raw)[0]?.extversion ?? '0.0')
          .split('.')
          .map(Number);
        return major > 0 || minor >= 8;
      })
      .catch(() => false);
    return this.#iterativeSupport;
  }
}
