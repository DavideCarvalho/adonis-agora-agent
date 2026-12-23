import { toVectorLiteral } from '../rag/pg-vector-store.js';
import type { LucidRawRunner } from '../stores/lucid.js';
import { hasColumn, rowsOf } from '../stores/lucid-schema.js';
import { withLocalSettings } from './deadline.js';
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
  /**
   * What the HNSW index holds: `'vector'` (default, 4 bytes a dimension) or `'halfvec'` (2 bytes,
   * pgvector ≥ 0.7), about half the size and up to 4000 dimensions. The column keeps full vectors.
   */
  vectorType?: PgvectorMemoryType | undefined;
  /**
   * Create the extension, the column and the indexes (default `true`). `false` runs no DDL and fails
   * at boot when the vector column is missing: run `new PgvectorMemoryIndex(db).ensure()` in a
   * migration instead.
   */
  autoCreate?: boolean;
}

export type PgvectorMemoryType = 'vector' | 'halfvec';

/** The widest vector an HNSW index accepts, and how its indexes are named, by type. */
const INDEX_TYPES = {
  vector: { maxDimensions: 2000, prefix: `${MEMORY_TABLES.units}_vec_` },
  halfvec: { maxDimensions: 4000, prefix: `${MEMORY_TABLES.units}_halfvec_` },
} as const;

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
  readonly #autoCreate: boolean;
  readonly #type: PgvectorMemoryType;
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
    this.#autoCreate = options.autoCreate ?? true;
    this.#type = options.vectorType ?? 'vector';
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
    if (!this.#autoCreate) {
      try {
        await this.#db.rawQuery(`SELECT "embedding_vec" FROM ${this.#units} WHERE 1 = 0`);
      } catch (error) {
        throw new Error(
          `[@adonis-agora/agent] memoryEngine.autoCreateTables is false and ${this.#units}."embedding_vec" cannot be read (${
            error instanceof Error ? error.message : String(error)
          }). Create it in a migration with \`new PgvectorMemoryIndex(db, { schema }).ensure()\`, or set vectorIndex: 'scan'.`,
        );
      }
      return;
    }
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
    // Every process that starts comes through here, so on a provisioned database this must neither lock
    // the table (even `ADD COLUMN IF NOT EXISTS` waits for every running search, and holds up the
    // next ones) nor read it.
    if (!(await hasColumn(this.#db, MEMORY_TABLES.units, 'embedding_vec', this.#schema))) {
      await this.#db.rawQuery(
        `ALTER TABLE ${this.#units} ADD COLUMN IF NOT EXISTS "embedding_vec" vector`,
      );
    }
    await this.#readIndexedWidths();
    // `upsert` and `search` create the index of any other width before using it.
    if (this.#indexedWidths.size > 0) return;
    const widths = rowsOf(
      await this.#db.rawQuery(
        `SELECT DISTINCT vector_dims("embedding_vec") AS width FROM ${this.#units} WHERE "embedding_vec" IS NOT NULL`,
      ),
    );
    for (const row of widths) await this.#ensureWidth(Number(row.width));
  }

  /** The widths that already have their index, from the catalog. */
  async #readIndexedWidths(): Promise<void> {
    const { prefix } = INDEX_TYPES[this.#type];
    const rows = rowsOf(
      await this.#db.rawQuery(
        `SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i INNER JOIN pg_class c ON c.oid = i.indexrelid
         WHERE i.indrelid = to_regclass(?)`,
        [this.#units],
      ),
    );
    for (const row of rows) {
      const name = String(row.name);
      if (!name.startsWith(prefix)) continue;
      const width = /^(\d+)_idx$/.exec(name.slice(prefix.length))?.[1];
      if (width === undefined) continue;
      this.#indexedWidths.add(Number(width));
      if (row.valid === false) {
        // Not dropped here: another session may still be building it with CONCURRENTLY.
        process.emitWarning(
          `[@adonis-agora/agent] memoryEngine: the index "${name}" is invalid (its build did not finish), so searches read the whole table. If no build is running, run REINDEX INDEX CONCURRENTLY on it.`,
        );
      }
    }
  }

  async #ensureWidth(width: number): Promise<void> {
    if (!Number.isInteger(width) || width <= 0 || this.#indexedWidths.has(width)) return;
    if (!this.#autoCreate) return;
    const { maxDimensions, prefix } = INDEX_TYPES[this.#type];
    if (width > maxDimensions) {
      this.#indexedWidths.add(width);
      process.emitWarning(
        `[@adonis-agora/agent] memoryEngine: ${width}-dimension vectors are searched without an index (pgvector's HNSW takes at most ${maxDimensions} as ${this.#type}), which is slow on a large bank. Ask the embedder for fewer with \`dimensions\`${this.#type === 'vector' ? ", or set vectorType: 'halfvec' (up to 4000)" : ''}.`,
      );
      return;
    }
    try {
      await this.#db.rawQuery(
        `CREATE INDEX IF NOT EXISTS "${prefix}${width}_idx" ON ${this.#units}
         USING hnsw (("embedding_vec"::${this.#type}(${width})) ${this.#type}_cosine_ops)
         WHERE vector_dims("embedding_vec") = ${width}`,
      );
    } catch (error) {
      // Two pods booting at once race on the same name; the index exists either way.
      if ((error as { code?: string } | null)?.code !== '42P07') throw error;
    }
    this.#indexedWidths.add(width);
  }

  async upsert(records: readonly MemoryVectorRecord[]): Promise<void> {
    const valid = records.filter((record) => record.vector.length > 0);
    if (valid.length === 0) return;
    await this.ensure();
    for (const record of valid) await this.#ensureWidth(record.vector.length);
    const byBank = new Map<string, MemoryVectorRecord[]>();
    for (const record of valid) {
      const list = byBank.get(record.bankId) ?? [];
      list.push(record);
      byBank.set(record.bankId, list);
    }
    for (const [bankId, list] of byBank) {
      for (let start = 0; start < list.length; start += 50) {
        const batch = list.slice(start, start + 50);
        const vectorCases = batch.map(() => 'WHEN ? THEN ?::vector').join(' ');
        const modelCases = batch.map(() => 'WHEN ? THEN ?').join(' ');
        const bindings: unknown[] = [];
        for (const record of batch) {
          bindings.push(record.unitId, toVectorLiteral(record.vector));
        }
        for (const record of batch) bindings.push(record.unitId, record.model);
        bindings.push(bankId, ...batch.map((record) => record.unitId));
        await this.#db.rawQuery(
          `UPDATE ${this.#units}
           SET "embedding_vec" = CASE "id" ${vectorCases} ELSE "embedding_vec" END,
               "embedding_model" = CASE "id" ${modelCases} ELSE "embedding_model" END
           WHERE "bank_id" = ? AND "id" IN (${placeholders(batch.length)})`,
          bindings,
        );
      }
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
    await this.#ensureWidth(width);
    const literal = toVectorLiteral(query.vector);
    const type = `${this.#type}(${width})`;
    const column = `("embedding_vec"::${type})`;
    const where: unknown[] = [];
    let sql = unitFilterClause(query, where);
    sql += ` AND "embedding_vec" IS NOT NULL AND vector_dims("embedding_vec") = ${width} AND "embedding_model" = ?`;
    where.push(query.model);
    sql += pgScopeClause(query.scopeFilter, where);

    const statement = `SELECT "id", 1 - (${column} <=> ?::${type}) AS score
      FROM ${this.#units}
      WHERE ${sql}
      ORDER BY ${column} <=> ?::${type}
      LIMIT ?`;
    const bindings = [literal, ...where, literal, query.topK];
    const raw = await withLocalSettings(
      this.#db,
      await this.#searchSettings(query.timeoutMs),
      (runner) => runner.rawQuery(statement, bindings),
    );
    return rowsOf(raw).map((row) => ({ unitId: String(row.id), score: Number(row.score) }));
  }

  async #searchSettings(timeoutMs: number | undefined): Promise<Array<[string, string]>> {
    const settings: Array<[string, string]> = [];
    if (this.#iterativeScan !== false && (await this.#supportsIterativeScan())) {
      settings.push(['hnsw.iterative_scan', this.#iterativeScan]);
    }
    if (this.#efSearch !== undefined) settings.push(['hnsw.ef_search', String(this.#efSearch)]);
    if (timeoutMs !== undefined) settings.push(['statement_timeout', String(timeoutMs)]);
    return settings;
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
