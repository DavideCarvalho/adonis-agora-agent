import { randomUUID } from 'node:crypto';
import { anyTermTsquery } from '../rag/lexical-query.js';
import type { LucidRawRunner } from '../stores/lucid.js';
import { rowsOf } from '../stores/lucid-schema.js';
import { dialectOf, isMySql, portableSql } from '../stores/sql-dialect.js';
import { isPostgresDb, pgScopeClause, unitFilterClause } from './pg-sql.js';
import { matchesScopeFilter } from './retrieval.js';
import { ensureMemoryTables, MEMORY_UNIT_TSVECTOR, memoryTablesSql } from './schema.js';
import type {
  ForgetByTagInput,
  ForgetInput,
  ListUnitsFilter,
  ListUnitsResult,
  MemoryBank,
  MemoryBankKind,
  MemoryBankStats,
  MemoryCandidateQuery,
  MemoryDisposition,
  MemoryEntity,
  MemoryEntityType,
  MemoryLink,
  MemoryMentalModel,
  MemoryNetwork,
  MemorySourceType,
  MemoryStore,
  MemorySuppression,
  MemoryUnit,
  MemoryUnitRef,
  RecallScopeFilter,
  RetagInput,
  UpsertMemoryBankInput,
} from './types.js';

function normalizeEntityName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function slugify(value: string): string {
  const slug = value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'bank';
}

function chunked<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    out.push(items.slice(index, index + size));
  }
  return out;
}

type ListSqlDialect = 'postgres' | 'sqlite' | 'mysql' | 'unknown';

function listSqlDialect(db: unknown): ListSqlDialect {
  const name = dialectOf(db).toLowerCase();
  if (/mysql|maria/.test(name)) return 'mysql';
  if (/postgres|pg|redshift/.test(name)) return 'postgres';
  if (/sqlite|libsql/.test(name)) return 'sqlite';
  return 'unknown';
}

/** A LIKE pattern matching `needle` literally (substring), escaped with `!`. */
function containsPattern(needle: string): string {
  return `%${needle.replace(/[!%_]/g, '!$&')}%`;
}

function scopeSql(
  filter: RecallScopeFilter | undefined,
  alias: string,
  dialect: Exclude<ListSqlDialect, 'unknown'>,
  bindings: unknown[],
): string {
  if (filter === undefined) return '';
  const column = `${alias}"scope_tags"`;
  const clauses: string[] = [];
  if (filter.deniedTags && filter.deniedTags.length > 0) {
    if (dialect === 'postgres') {
      clauses.push(
        `NOT jsonb_exists_any(${column}::jsonb, ARRAY(SELECT jsonb_array_elements_text(?::jsonb)))`,
      );
      bindings.push(JSON.stringify(filter.deniedTags));
    } else if (dialect === 'sqlite') {
      const marks = filter.deniedTags.map(() => '?').join(', ');
      clauses.push(`NOT EXISTS (SELECT 1 FROM json_each(${column}) WHERE value IN (${marks}))`);
      bindings.push(...filter.deniedTags);
    } else {
      clauses.push(`NOT JSON_OVERLAPS(CAST(${column} AS JSON), CAST(? AS JSON))`);
      bindings.push(JSON.stringify(filter.deniedTags));
    }
  }
  const visible: string[] = [];
  if (filter.strictTagsOnly !== true) {
    if (dialect === 'postgres') visible.push(`${column}::jsonb = '[]'::jsonb`);
    else if (dialect === 'sqlite') visible.push(`json_array_length(${column}) = 0`);
    else visible.push(`JSON_LENGTH(CAST(${column} AS JSON)) = 0`);
  }
  if (filter.allowedTags && filter.allowedTags.length > 0) {
    if (dialect === 'postgres') {
      visible.push(
        `jsonb_exists_any(${column}::jsonb, ARRAY(SELECT jsonb_array_elements_text(?::jsonb)))`,
      );
      bindings.push(JSON.stringify(filter.allowedTags));
    } else if (dialect === 'sqlite') {
      const marks = filter.allowedTags.map(() => '?').join(', ');
      visible.push(`EXISTS (SELECT 1 FROM json_each(${column}) WHERE value IN (${marks}))`);
      bindings.push(...filter.allowedTags);
    } else {
      visible.push(`JSON_OVERLAPS(CAST(${column} AS JSON), CAST(? AS JSON))`);
      bindings.push(JSON.stringify(filter.allowedTags));
    }
  }
  clauses.push(visible.length > 0 ? `(${visible.join(' OR ')})` : 'FALSE');
  return clauses.join(' AND ');
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== 'string') return value as T;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asNumber(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function rowToBank(row: Record<string, unknown>): MemoryBank {
  return {
    id: asString(row.id),
    tenantId: asNullableString(row.tenant_id),
    slug: asString(row.slug),
    name: asString(row.name),
    kind: asString(row.kind, 'custom') as MemoryBankKind,
    mission: asNullableString(row.mission),
    disposition: parseJson<MemoryDisposition | null>(row.disposition, null),
    metadata: parseJson<Record<string, unknown>>(row.metadata, {}),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function rowToUnit(row: Record<string, unknown>): MemoryUnit {
  return {
    id: asString(row.id),
    bankId: asString(row.bank_id),
    tenantId: asNullableString(row.tenant_id),
    kind: asString(row.kind, 'world') as MemoryNetwork,
    key: asNullableString(row.key),
    content: asString(row.content),
    context: asNullableString(row.context),
    scopeTags: parseJson<string[]>(row.scope_tags, []),
    sourceType: asString(row.source_type, 'manual') as MemorySourceType,
    sourceId: asNullableString(row.source_id),
    documentId: asNullableString(row.document_id),
    actorRef: asNullableString(row.actor_ref),
    occurredAt: asString(row.occurred_at),
    observedAt: asString(row.observed_at),
    validFrom: asString(row.valid_from),
    validUntil: asNullableString(row.valid_until),
    supersededBy: asNullableString(row.superseded_by),
    confidence: asNumber(row.confidence, 1),
    pinned: Number(row.pinned) === 1 || row.pinned === true,
    embedding: parseJson<number[] | null>(row.embedding, null),
    embeddingModel: asNullableString(row.embedding_model),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
    deletedAt: asNullableString(row.deleted_at),
  };
}

function rowToEntity(row: Record<string, unknown>): MemoryEntity {
  return {
    id: asString(row.id),
    bankId: asString(row.bank_id),
    tenantId: asNullableString(row.tenant_id),
    canonicalName: asString(row.canonical_name),
    entityType: asString(row.entity_type, 'other') as MemoryEntityType,
    aliases: parseJson<string[]>(row.aliases, []),
    summary: asNullableString(row.summary),
    firstSeenAt: asString(row.first_seen_at),
    lastSeenAt: asString(row.last_seen_at),
    mentionCount: asNumber(row.mention_count, 1),
  };
}

function rowToMentalModel(row: Record<string, unknown>): MemoryMentalModel {
  return {
    id: asString(row.id),
    bankId: asString(row.bank_id),
    tenantId: asNullableString(row.tenant_id),
    key: asString(row.key),
    title: asString(row.title),
    content: asString(row.content),
    confidence: asNumber(row.confidence, 0.8),
    sourceUnitIds: parseJson<string[]>(row.source_unit_ids, []),
    embedding: parseJson<number[] | null>(row.embedding, null),
    autoRefresh: Number(row.auto_refresh) !== 0 && row.auto_refresh !== false,
    lastRefreshedAt: asString(row.last_refreshed_at),
    updatedAt: asString(row.updated_at),
  };
}

export interface LucidMemoryStoreOptions {
  schema?: string | undefined;
  autoCreateTables?: boolean | undefined;
}

/**
 * SQL-backed {@link MemoryStore} built on top of Lucid's raw query runner.
 * Runs identically across PostgreSQL, SQLite, and MySQL using portable SQL + auto-created tables.
 */
export class LucidMemoryStore implements MemoryStore {
  readonly #db: LucidRawRunner;
  readonly #schema: string | undefined;
  readonly #autoCreate: boolean;
  readonly #t: ReturnType<typeof memoryTablesSql>;

  /** The raw runner (the built-in pgvector index shares it). */
  get db(): LucidRawRunner {
    return this.#db;
  }

  /** The schema of the `agent_memory_*` tables, when one is set. */
  get schema(): string | undefined {
    return this.#schema;
  }

  constructor(db: LucidRawRunner, options: LucidMemoryStoreOptions = {}) {
    this.#db = db;
    this.#schema = options.schema;
    this.#autoCreate = options.autoCreateTables ?? true;
    this.#t = memoryTablesSql(options.schema);
  }

  async #ready(): Promise<void> {
    if (this.#autoCreate) {
      await ensureMemoryTables(
        this.#db,
        this.#schema !== undefined ? { schema: this.#schema } : {},
      );
    }
  }

  async #query(sql: string, bindings: unknown[] = []): Promise<Record<string, unknown>[]> {
    await this.#ready();
    const res = await this.#db.rawQuery(portableSql(this.#db, sql), bindings);
    return rowsOf(res);
  }

  #tenantClause(
    tenantId: string | null | undefined,
    bindings: unknown[],
    column = '"tenant_id"',
  ): string {
    if (tenantId === undefined) return '';
    if (tenantId === null) return ` AND ${column} IS NULL`;
    bindings.push(tenantId);
    return ` AND ${column} = ?`;
  }

  async upsertBank(input: UpsertMemoryBankInput): Promise<MemoryBank> {
    const now = new Date().toISOString();
    if (isPostgresDb(this.#db)) {
      const created: MemoryBank = {
        id: input.id,
        tenantId: input.tenantId ?? null,
        slug: input.slug ?? slugify(input.name ?? input.id),
        name: input.name ?? input.id,
        kind: input.kind ?? 'custom',
        mission: input.mission ?? null,
        disposition: input.disposition ?? null,
        metadata: input.metadata ? { ...input.metadata } : {},
        createdAt: now,
        updatedAt: now,
      };
      const insertBindings: unknown[] = [
        created.id,
        created.tenantId,
        created.slug,
        created.name,
        created.kind,
        created.mission,
        created.disposition ? JSON.stringify(created.disposition) : null,
        JSON.stringify(created.metadata),
        created.createdAt,
        created.updatedAt,
      ];
      const updateBindings: unknown[] = [];
      const assignment = (column: string, provided: boolean, value: unknown): string => {
        if (!provided) return `"${column}" = t."${column}"`;
        updateBindings.push(value);
        return `"${column}" = ?`;
      };
      const assignments = [
        assignment('tenant_id', input.tenantId !== undefined, input.tenantId),
        assignment('slug', input.slug != null, input.slug),
        assignment('name', input.name != null, input.name),
        assignment('kind', input.kind != null, input.kind),
        assignment('mission', input.mission !== undefined, input.mission),
        assignment(
          'disposition',
          input.disposition !== undefined,
          input.disposition !== undefined
            ? input.disposition
              ? JSON.stringify(input.disposition)
              : null
            : null,
        ),
        assignment(
          'metadata',
          input.metadata !== undefined,
          input.metadata !== undefined ? JSON.stringify(input.metadata) : null,
        ),
        assignment('updated_at', true, now),
      ];
      const rows = await this.#query(
        `INSERT INTO ${this.#t.banks} AS t
         ("id", "tenant_id", "slug", "name", "kind", "mission", "disposition", "metadata", "created_at", "updated_at")
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT ("id") DO UPDATE SET ${assignments.join(', ')}
         RETURNING *`,
        [...insertBindings, ...updateBindings],
      );
      if (rows[0]) return rowToBank(rows[0]);
    }
    const existingRows = await this.#query(
      `SELECT * FROM ${this.#t.banks} WHERE "id" = ? LIMIT 1`,
      [input.id],
    );
    const existing = existingRows[0] ? rowToBank(existingRows[0]) : null;

    if (existing) {
      const updated: MemoryBank = {
        ...existing,
        tenantId: input.tenantId !== undefined ? input.tenantId : existing.tenantId,
        slug: input.slug ?? existing.slug,
        name: input.name ?? existing.name,
        kind: input.kind ?? existing.kind,
        mission: input.mission !== undefined ? input.mission : existing.mission,
        disposition: input.disposition !== undefined ? input.disposition : existing.disposition,
        metadata: input.metadata !== undefined ? { ...input.metadata } : existing.metadata,
        updatedAt: now,
      };
      await this.#query(
        `UPDATE ${this.#t.banks}
         SET "tenant_id" = ?, "slug" = ?, "name" = ?, "kind" = ?, "mission" = ?, "disposition" = ?, "metadata" = ?, "updated_at" = ?
         WHERE "id" = ?`,
        [
          updated.tenantId,
          updated.slug,
          updated.name,
          updated.kind,
          updated.mission,
          updated.disposition ? JSON.stringify(updated.disposition) : null,
          JSON.stringify(updated.metadata),
          updated.updatedAt,
          updated.id,
        ],
      );
      return updated;
    }

    const created: MemoryBank = {
      id: input.id,
      tenantId: input.tenantId ?? null,
      slug: input.slug ?? slugify(input.name ?? input.id),
      name: input.name ?? input.id,
      kind: input.kind ?? 'custom',
      mission: input.mission ?? null,
      disposition: input.disposition ?? null,
      metadata: input.metadata ? { ...input.metadata } : {},
      createdAt: now,
      updatedAt: now,
    };

    await this.#query(
      `INSERT INTO ${this.#t.banks}
       ("id", "tenant_id", "slug", "name", "kind", "mission", "disposition", "metadata", "created_at", "updated_at")
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        created.id,
        created.tenantId,
        created.slug,
        created.name,
        created.kind,
        created.mission,
        created.disposition ? JSON.stringify(created.disposition) : null,
        JSON.stringify(created.metadata),
        created.createdAt,
        created.updatedAt,
      ],
    );
    return created;
  }

  async getBank(bankId: string, tenantId?: string | null): Promise<MemoryBank | null> {
    const bindings: unknown[] = [bankId];
    const tenantSql = this.#tenantClause(tenantId, bindings);
    const rows = await this.#query(
      `SELECT * FROM ${this.#t.banks} WHERE "id" = ?${tenantSql} LIMIT 1`,
      bindings,
    );
    return rows[0] ? rowToBank(rows[0]) : null;
  }

  async listBanks(filter?: { tenantId?: string | null }): Promise<MemoryBankStats[]> {
    const bindings: unknown[] = [];
    const tenantSql = this.#tenantClause(filter?.tenantId, bindings);
    const bankRows = await this.#query(
      `SELECT * FROM ${this.#t.banks} WHERE 1=1${tenantSql} ORDER BY "updated_at" DESC`,
      bindings,
    );
    if (bankRows.length === 0) return [];

    const unitAgg = await this.#query(
      `SELECT "bank_id", "kind",
              COUNT(*) AS "cnt",
              SUM(CASE WHEN "valid_until" IS NOT NULL THEN 1 ELSE 0 END) AS "superseded_cnt",
              MAX("observed_at") AS "last_observed_at"
       FROM ${this.#t.units}
       WHERE "deleted_at" IS NULL
       GROUP BY "bank_id", "kind"`,
    );
    const entityAgg = await this.#query(
      `SELECT "bank_id", COUNT(*) AS "cnt" FROM ${this.#t.entities} GROUP BY "bank_id"`,
    );
    const mmAgg = await this.#query(
      `SELECT "bank_id", COUNT(*) AS "cnt" FROM ${this.#t.mentalModels} GROUP BY "bank_id"`,
    );

    const entityMap = new Map<string, number>();
    for (const row of entityAgg) {
      entityMap.set(asString(row.bank_id), asNumber(row.cnt));
    }
    const mmMap = new Map<string, number>();
    for (const row of mmAgg) {
      mmMap.set(asString(row.bank_id), asNumber(row.cnt));
    }

    const unitMap = new Map<
      string,
      {
        total: number;
        world: number;
        experience: number;
        observation: number;
        superseded: number;
        lastObservedAt: string | null;
      }
    >();
    for (const row of unitAgg) {
      const bid = asString(row.bank_id);
      const cur = unitMap.get(bid) ?? {
        total: 0,
        world: 0,
        experience: 0,
        observation: 0,
        superseded: 0,
        lastObservedAt: null,
      };
      const cnt = asNumber(row.cnt);
      const kind = asString(row.kind);
      cur.total += cnt;
      if (kind === 'world') cur.world += cnt;
      else if (kind === 'experience') cur.experience += cnt;
      else if (kind === 'observation') cur.observation += cnt;
      cur.superseded += asNumber(row.superseded_cnt);
      const obs = asNullableString(row.last_observed_at);
      if (obs && (!cur.lastObservedAt || obs > cur.lastObservedAt)) {
        cur.lastObservedAt = obs;
      }
      unitMap.set(bid, cur);
    }

    return bankRows.map((row) => {
      const bank = rowToBank(row);
      const counts = unitMap.get(bank.id) ?? {
        total: 0,
        world: 0,
        experience: 0,
        observation: 0,
        superseded: 0,
        lastObservedAt: null,
      };
      return {
        bank,
        unitCounts: {
          total: counts.total,
          world: counts.world,
          experience: counts.experience,
          observation: counts.observation,
          superseded: counts.superseded,
        },
        entityCount: entityMap.get(bank.id) ?? 0,
        mentalModelCount: mmMap.get(bank.id) ?? 0,
        lastObservedAt: counts.lastObservedAt,
      };
    });
  }

  async purgeBank(bankId: string, tenantId?: string | null): Promise<boolean> {
    const bank = await this.getBank(bankId, tenantId);
    if (!bank) return false;
    await this.#query(`DELETE FROM ${this.#t.unitEntities} WHERE "bank_id" = ?`, [bankId]);
    await this.#query(`DELETE FROM ${this.#t.links} WHERE "bank_id" = ?`, [bankId]);
    await this.#query(`DELETE FROM ${this.#t.units} WHERE "bank_id" = ?`, [bankId]);
    await this.#query(`DELETE FROM ${this.#t.entities} WHERE "bank_id" = ?`, [bankId]);
    await this.#query(`DELETE FROM ${this.#t.mentalModels} WHERE "bank_id" = ?`, [bankId]);
    await this.#query(`DELETE FROM ${this.#t.ingests} WHERE "bank_id" = ?`, [bankId]);
    await this.#query(`DELETE FROM ${this.#t.suppressions} WHERE "bank_id" = ?`, [bankId]);
    await this.#query(`DELETE FROM ${this.#t.banks} WHERE "id" = ?`, [bankId]);
    return true;
  }

  /**
   * Rows whose JSON `scope_tags` contains `tag`. The `LIKE` on the JSON-encoded tag narrows it in
   * SQL on every dialect; the exact check runs on the parsed array.
   */
  async #rowsWithTag(
    table: string,
    input: ForgetByTagInput,
    columns: string,
  ): Promise<Record<string, unknown>[]> {
    // `!` as the LIKE escape: a backslash means different things in MySQL and Postgres literals.
    const needle = JSON.stringify(input.tag).replace(/[%_!]/g, (c) => `!${c}`);
    const bindings: unknown[] = [`%${needle}%`];
    let where = `"scope_tags" LIKE ? ESCAPE '!'`;
    if (input.bankId !== undefined) {
      where += ` AND "bank_id" = ?`;
      bindings.push(input.bankId);
    }
    const rows = await this.#query(`SELECT ${columns} FROM ${table} WHERE ${where}`, bindings);
    return rows.filter((row) => parseJson<string[]>(row.scope_tags, []).includes(input.tag));
  }

  async unitRefsByTag(input: ForgetByTagInput): Promise<MemoryUnitRef[]> {
    const rows = await this.#rowsWithTag(this.#t.units, input, `"bank_id", "id", "scope_tags"`);
    return rows.map((row) => ({ bankId: asString(row.bank_id), id: asString(row.id) }));
  }

  async retagUnits(input: RetagInput): Promise<MemoryUnit[]> {
    const rows = await this.#rowsWithTag(
      this.#t.units,
      { tag: input.from, ...(input.bankId !== undefined ? { bankId: input.bankId } : {}) },
      '*',
    );
    const now = new Date().toISOString();
    const out: MemoryUnit[] = [];
    for (const row of rows) {
      const unit = rowToUnit(row);
      const tags = [...new Set(unit.scopeTags.map((tag) => (tag === input.from ? input.to : tag)))];
      const actorRef =
        input.actorRef && unit.actorRef === input.actorRef.from ? input.actorRef.to : unit.actorRef;
      await this.#query(
        `UPDATE ${this.#t.units} SET "scope_tags" = ?, "actor_ref" = ?, "updated_at" = ? WHERE "bank_id" = ? AND "id" = ?`,
        [JSON.stringify(tags), actorRef, now, unit.bankId, unit.id],
      );
      out.push({ ...unit, scopeTags: tags, actorRef, updatedAt: now });
    }
    const supp = await this.#rowsWithTag(
      this.#t.suppressions,
      { tag: input.from, ...(input.bankId !== undefined ? { bankId: input.bankId } : {}) },
      '*',
    );
    for (const row of supp) {
      const tags = [
        ...new Set(
          parseJson<string[]>(row.scope_tags, []).map((tag) =>
            tag === input.from ? input.to : tag,
          ),
        ),
      ];
      await this.#query(
        `UPDATE ${this.#t.suppressions} SET "scope_tags" = ? WHERE "bank_id" = ? AND "document_id" = ? AND "content_hash" = ?`,
        [JSON.stringify(tags), row.bank_id, row.document_id, row.content_hash],
      );
    }
    return out;
  }

  async renameBank(from: string, to: string): Promise<boolean> {
    const bank = await this.getBank(from);
    if (!bank || from === to) return false;
    if (await this.getBank(to)) {
      throw new Error(`memory.renameBank: bank ${to} already exists`);
    }
    for (const table of [
      this.#t.units,
      this.#t.entities,
      this.#t.unitEntities,
      this.#t.links,
      this.#t.mentalModels,
      this.#t.ingests,
      this.#t.suppressions,
    ]) {
      await this.#query(`UPDATE ${table} SET "bank_id" = ? WHERE "bank_id" = ?`, [to, from]);
    }
    await this.#query(`UPDATE ${this.#t.banks} SET "id" = ?, "updated_at" = ? WHERE "id" = ?`, [
      to,
      new Date().toISOString(),
      from,
    ]);
    return true;
  }

  async recordSuppressions(rows: readonly Omit<MemorySuppression, 'createdAt'>[]): Promise<void> {
    if (rows.length === 0) return;
    const now = new Date().toISOString();
    // The primary key makes the insert idempotent: a concurrent forget of the same fact (or a
    // duplicate in this batch) is ignored instead of requiring a SELECT per row.
    const unique = new Map<string, Omit<MemorySuppression, 'createdAt'>>();
    for (const row of rows) {
      const key = `${row.bankId}\u0000${row.documentId}\u0000${row.contentHash}`;
      if (!unique.has(key)) unique.set(key, row);
    }
    for (const batch of chunked([...unique.values()], 100)) {
      const values = batch.flatMap((row) => [
        row.bankId,
        row.documentId,
        row.contentHash,
        JSON.stringify(row.scopeTags),
        row.embedding ? JSON.stringify(row.embedding) : null,
        row.embeddingModel,
        now,
      ]);
      await this.#query(
        this.#insertIgnoreSql(
          this.#t.suppressions,
          [
            'bank_id',
            'document_id',
            'content_hash',
            'scope_tags',
            'embedding',
            'embedding_model',
            'created_at',
          ],
          batch.length,
          ['bank_id', 'document_id', 'content_hash'],
        ),
        values,
      );
    }
  }

  /** `INSERT` that skips rows whose conflict key already exists, in this dialect's spelling. */
  #insertIgnoreSql(
    table: string,
    columns: readonly string[],
    rowCount: number,
    conflictColumns: readonly string[],
  ): string {
    const columnSql = columns.map((column) => `"${column}"`).join(', ');
    const rowSql = `(${columns.map(() => '?').join(', ')})`;
    const valuesSql = Array.from({ length: rowCount }, () => rowSql).join(', ');
    if (isMySql(this.#db)) {
      return `INSERT IGNORE INTO ${table} (${columnSql}) VALUES ${valuesSql}`;
    }
    if (isPostgresDb(this.#db)) {
      const conflict = conflictColumns.map((column) => `"${column}"`).join(', ');
      return `INSERT INTO ${table} (${columnSql}) VALUES ${valuesSql} ON CONFLICT (${conflict}) DO NOTHING`;
    }
    return `INSERT OR IGNORE INTO ${table} (${columnSql}) VALUES ${valuesSql}`;
  }

  async listSuppressions(bankId: string, documentId: string): Promise<MemorySuppression[]> {
    const rows = await this.#query(
      `SELECT * FROM ${this.#t.suppressions} WHERE "bank_id" = ? AND "document_id" = ?`,
      [bankId, documentId],
    );
    return rows.map((row) => ({
      bankId: asString(row.bank_id),
      documentId: asString(row.document_id),
      contentHash: asString(row.content_hash),
      scopeTags: parseJson<string[]>(row.scope_tags, []),
      embedding: parseJson<number[] | null>(row.embedding, null),
      embeddingModel: row.embedding_model === null ? null : asString(row.embedding_model),
      createdAt: asString(row.created_at),
    }));
  }

  async deleteSuppressionsByTag(input: ForgetByTagInput): Promise<number> {
    const rows = await this.#rowsWithTag(this.#t.suppressions, input, '*');
    for (const row of rows) {
      await this.#query(
        `DELETE FROM ${this.#t.suppressions} WHERE "bank_id" = ? AND "document_id" = ? AND "content_hash" = ?`,
        [row.bank_id, row.document_id, row.content_hash],
      );
    }
    return rows.length;
  }

  async hasIngested(bankId: string, idempotencyKey: string): Promise<boolean> {
    const rows = await this.#query(
      `SELECT "idempotency_key" FROM ${this.#t.ingests} WHERE "bank_id" = ? AND "idempotency_key" = ? LIMIT 1`,
      [bankId, idempotencyKey],
    );
    return rows.length > 0;
  }

  async recordIngest(
    bankId: string,
    idempotencyKey: string,
    documentId: string | null,
  ): Promise<void> {
    await this.#query(
      this.#insertIgnoreSql(
        this.#t.ingests,
        ['bank_id', 'idempotency_key', 'document_id', 'created_at'],
        1,
        ['bank_id', 'idempotency_key'],
      ),
      [bankId, idempotencyKey, documentId, new Date().toISOString()],
    );
  }

  async insertUnits(
    units: Array<Omit<MemoryUnit, 'createdAt' | 'updatedAt' | 'deletedAt'>>,
  ): Promise<MemoryUnit[]> {
    if (units.length === 0) return [];
    const now = new Date().toISOString();
    const out: MemoryUnit[] = units.map((unit) => ({
      ...unit,
      scopeTags: [...unit.scopeTags],
      embedding: unit.embedding ? [...unit.embedding] : null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    }));
    const columns = [
      'id',
      'bank_id',
      'tenant_id',
      'kind',
      'key',
      'content',
      'context',
      'scope_tags',
      'source_type',
      'source_id',
      'document_id',
      'actor_ref',
      'occurred_at',
      'observed_at',
      'valid_from',
      'valid_until',
      'superseded_by',
      'confidence',
      'pinned',
      'embedding',
      'embedding_model',
      'created_at',
      'updated_at',
      'deleted_at',
    ];
    const columnSql = columns.map((column) => `"${column}"`).join(', ');
    const rowSql = `(${columns.map(() => '?').join(', ')})`;
    // 40 rows × 24 bindings stays under SQLite's 999-variable limit; one statement per chunk.
    for (const batch of chunked(units, 40)) {
      const values = batch.flatMap((unit) => [
        unit.id,
        unit.bankId,
        unit.tenantId,
        unit.kind,
        unit.key,
        unit.content,
        unit.context,
        JSON.stringify(unit.scopeTags),
        unit.sourceType,
        unit.sourceId,
        unit.documentId,
        unit.actorRef,
        unit.occurredAt,
        unit.observedAt,
        unit.validFrom,
        unit.validUntil,
        unit.supersededBy,
        unit.confidence,
        unit.pinned ? 1 : 0,
        unit.embedding ? JSON.stringify(unit.embedding) : null,
        unit.embeddingModel,
        now,
        now,
        null,
      ]);
      await this.#query(
        `INSERT INTO ${this.#t.units} (${columnSql}) VALUES ${batch.map(() => rowSql).join(', ')}`,
        values,
      );
    }
    return out;
  }

  async replaceDocumentUnits(
    bankId: string,
    documentId: string,
    units: Array<Omit<MemoryUnit, 'createdAt' | 'updatedAt' | 'deletedAt'>>,
  ): Promise<{ units: MemoryUnit[]; removedIds: string[] }> {
    const existing = await this.#query(
      `SELECT "id" FROM ${this.#t.units} WHERE "bank_id" = ? AND "document_id" = ?`,
      [bankId, documentId],
    );
    const ids = existing.map((row) => asString(row.id)).filter(Boolean);
    if (ids.length > 0) {
      await this.#deleteUnitRelations(bankId, ids);
      await this.#query(`DELETE FROM ${this.#t.units} WHERE "bank_id" = ? AND "document_id" = ?`, [
        bankId,
        documentId,
      ]);
    }
    return { units: await this.insertUnits(units), removedIds: ids };
  }

  async listUnits(filter: ListUnitsFilter): Promise<ListUnitsResult> {
    const dialect = listSqlDialect(this.#db);
    const normalizedQuery = filter.query?.trim().toLowerCase() ?? '';
    const predicate = (
      alias: string,
      withFilters: boolean,
    ): { sql: string; bindings: unknown[] } => {
      const bindings: unknown[] = [filter.bankId];
      const parts = [`${alias}"bank_id" = ?`, `${alias}"deleted_at" IS NULL`];
      if (filter.tenantId !== undefined) {
        if (filter.tenantId === null) parts.push(`${alias}"tenant_id" IS NULL`);
        else {
          parts.push(`${alias}"tenant_id" = ?`);
          bindings.push(filter.tenantId);
        }
      }
      if (filter.kind) {
        parts.push(`${alias}"kind" = ?`);
        bindings.push(filter.kind);
      }
      if (filter.documentId) {
        parts.push(`${alias}"document_id" = ?`);
        bindings.push(filter.documentId);
      }
      if (filter.key !== undefined) {
        parts.push(`${alias}"key" = ?`);
        bindings.push(filter.key);
      }
      if (filter.sourceId !== undefined) {
        parts.push(`${alias}"source_id" = ?`);
        bindings.push(filter.sourceId);
      }
      if (!filter.includeSuperseded) parts.push(`${alias}"valid_until" IS NULL`);
      if (withFilters && dialect !== 'unknown') {
        if (normalizedQuery) {
          const hay =
            dialect === 'mysql'
              ? `LOWER(CONCAT(${alias}"content", ' ', COALESCE(${alias}"context", '')))`
              : `LOWER(${alias}"content" || ' ' || COALESCE(${alias}"context", ''))`;
          parts.push(`${hay} LIKE ? ESCAPE '!'`);
          bindings.push(containsPattern(normalizedQuery));
        }
        if (filter.scopeFilter !== undefined) {
          const scope = scopeSql(filter.scopeFilter, alias, dialect, bindings);
          if (scope) parts.push(scope);
        }
      }
      return { sql: parts.join(' AND '), bindings };
    };
    const own = predicate('', false);

    const offset = Math.max(0, filter.offset ?? 0);
    const limit = Math.max(1, filter.limit ?? 50);
    // Scope tags and the free-text query are pushed into SQL on the known dialects so only the
    // requested page crosses the wire. Unknown/fake clients keep the portable JS filter path.
    if (dialect !== 'unknown') {
      const counted = predicate('c.', true);
      const paged = predicate('u.', true);
      const rows = await this.#query(
        `SELECT u.*, (SELECT COUNT(*) FROM ${this.#t.units} AS c WHERE ${counted.sql}) AS "__total" ` +
          `FROM ${this.#t.units} AS u WHERE ${paged.sql} ` +
          `ORDER BY u."occurred_at" DESC LIMIT ? OFFSET ?`,
        [...counted.bindings, ...paged.bindings, limit, offset],
      );
      let total = rows.length > 0 ? Number(rows[0]?.__total ?? 0) : 0;
      if (rows.length === 0 && offset > 0) {
        const [countRow] = await this.#query(
          `SELECT COUNT(*) AS n FROM ${this.#t.units} AS c WHERE ${counted.sql}`,
          counted.bindings,
        );
        total = Number(countRow?.n ?? 0);
      }
      return { items: rows.map(rowToUnit), total };
    }

    const rows = await this.#query(
      `SELECT * FROM ${this.#t.units} WHERE ${own.sql} ORDER BY "occurred_at" DESC`,
      own.bindings,
    );
    const filtered = rows.map(rowToUnit).filter((unit) => {
      if (!matchesScopeFilter(unit.scopeTags, filter.scopeFilter)) return false;
      if (normalizedQuery) {
        const hay = `${unit.content} ${unit.context ?? ''}`.toLowerCase();
        if (!hay.includes(normalizedQuery)) return false;
      }
      return true;
    });

    return {
      items: filtered.slice(offset, offset + limit),
      total: filtered.length,
    };
  }

  async getUnitsByIds(bankId: string, ids: readonly string[]): Promise<MemoryUnit[]> {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(', ');
    const rows = await this.#query(
      `SELECT * FROM ${this.#t.units} WHERE "bank_id" = ? AND "deleted_at" IS NULL AND "id" IN (${placeholders})`,
      [bankId, ...ids],
    );
    return rows.map(rowToUnit);
  }

  async supersedeUnit(
    bankId: string,
    unitId: string,
    supersededByUnitId: string,
    validUntil: string,
  ): Promise<void> {
    await this.#query(
      `UPDATE ${this.#t.units}
       SET "valid_until" = ?, "superseded_by" = ?, "updated_at" = ?
       WHERE "bank_id" = ? AND "id" = ?`,
      [validUntil, supersededByUnitId, new Date().toISOString(), bankId, unitId],
    );
  }

  async deleteUnits(input: ForgetInput): Promise<string[]> {
    if (!input.unitId && !input.sourceId && !input.documentId) return [];
    const bindings: unknown[] = [input.bankId];
    let where = `"bank_id" = ?`;
    where += this.#tenantClause(input.tenantId, bindings);

    const predicates: string[] = [];
    if (input.unitId) {
      predicates.push(`"id" = ?`);
      bindings.push(input.unitId);
    }
    if (input.sourceId) {
      predicates.push(`"source_id" = ?`);
      bindings.push(input.sourceId);
    }
    if (input.documentId) {
      predicates.push(`"document_id" = ?`);
      bindings.push(input.documentId);
    }
    where += ` AND (${predicates.join(' OR ')})`;

    const rows = await this.#query(`SELECT "id" FROM ${this.#t.units} WHERE ${where}`, bindings);
    const ids = rows.map((row) => asString(row.id)).filter(Boolean);
    if (ids.length === 0) return [];

    await this.#deleteUnitRelations(input.bankId, ids);
    const placeholders = ids.map(() => '?').join(', ');
    await this.#query(
      `DELETE FROM ${this.#t.units} WHERE "bank_id" = ? AND "id" IN (${placeholders})`,
      [input.bankId, ...ids],
    );
    return ids;
  }

  async setUnitEmbeddings(
    bankId: string,
    items: ReadonlyArray<{ id: string; embedding: number[] | null; model: string | null }>,
  ): Promise<void> {
    if (items.length === 0) return;
    const now = new Date().toISOString();
    // Last write wins for a repeated id, like the per-row loop did.
    const byId = new Map<
      string,
      { id: string; embedding: number[] | null; model: string | null }
    >();
    for (const item of items) {
      byId.delete(item.id);
      byId.set(item.id, item);
    }
    for (const batch of chunked([...byId.values()], 100)) {
      const embeddingCases = batch.map(() => 'WHEN ? THEN ?').join(' ');
      const modelCases = batch.map(() => 'WHEN ? THEN ?').join(' ');
      const bindings: unknown[] = [];
      for (const item of batch) {
        bindings.push(item.id, item.embedding ? JSON.stringify(item.embedding) : null);
      }
      for (const item of batch) bindings.push(item.id, item.model);
      bindings.push(now, bankId, ...batch.map((item) => item.id));
      const placeholders = batch.map(() => '?').join(', ');
      await this.#query(
        `UPDATE ${this.#t.units}
         SET "embedding" = CASE "id" ${embeddingCases} ELSE "embedding" END,
             "embedding_model" = CASE "id" ${modelCases} ELSE "embedding_model" END,
             "updated_at" = ?
         WHERE "bank_id" = ? AND "id" IN (${placeholders})`,
        bindings,
      );
    }
  }

  async listUnitsForReembed(input: {
    model: string;
    bankId?: string | undefined;
    limit: number;
  }): Promise<MemoryUnit[]> {
    const bindings: unknown[] = [input.model];
    let where = `"deleted_at" IS NULL AND ("embedding_model" IS NULL OR "embedding_model" <> ?)`;
    if (input.bankId !== undefined) {
      where += ` AND "bank_id" = ?`;
      bindings.push(input.bankId);
    }
    bindings.push(Math.max(1, input.limit));
    const rows = await this.#query(
      `SELECT * FROM ${this.#t.units} WHERE ${where} ORDER BY "created_at", "id" LIMIT ?`,
      bindings,
    );
    return rows.map(rowToUnit);
  }

  /** Full-text candidates (PostgreSQL only — the GIN index on {@link MEMORY_UNIT_TSVECTOR}). */
  async lexicalCandidateIds(
    input: MemoryCandidateQuery & { terms: readonly string[] },
  ): Promise<string[] | null> {
    if (!isPostgresDb(this.#db)) return null;
    if (input.terms.length === 0) return [];
    const bindings: unknown[] = [anyTermTsquery([...input.terms])];
    let where = unitFilterClause(input, bindings);
    where += pgScopeClause(input.scopeFilter, bindings);
    bindings.push(Math.max(1, input.limit));
    const rows = await this.#query(
      `SELECT "id" FROM ${this.#t.units}, to_tsquery('simple', ?) AS __q(q)
       WHERE ${MEMORY_UNIT_TSVECTOR} @@ __q.q AND ${where}
       ORDER BY ts_rank_cd(${MEMORY_UNIT_TSVECTOR}, __q.q) DESC, "id"
       LIMIT ?`,
      bindings,
    );
    return rows.map((row) => asString(row.id)).filter(Boolean);
  }

  /** Units in the time range (ISO strings compare in order) plus pinned units, newest first. */
  async temporalCandidateIds(
    input: MemoryCandidateQuery & { from?: string | undefined; to?: string | undefined },
  ): Promise<string[]> {
    const bindings: unknown[] = [];
    let where = unitFilterClause(input, bindings);
    if (isPostgresDb(this.#db)) where += pgScopeClause(input.scopeFilter, bindings);
    const range: string[] = [];
    if (input.from !== undefined) {
      range.push(`"occurred_at" >= ?`);
      bindings.push(input.from);
    }
    if (input.to !== undefined) {
      range.push(`"occurred_at" <= ?`);
      bindings.push(input.to);
    }
    where +=
      range.length > 0 ? ` AND ((${range.join(' AND ')}) OR "pinned" = 1)` : ` AND "pinned" = 1`;
    bindings.push(Math.max(1, input.limit));
    const rows = await this.#query(
      `SELECT "id" FROM ${this.#t.units} WHERE ${where} ORDER BY "occurred_at" DESC, "id" LIMIT ?`,
      bindings,
    );
    return rows.map((row) => asString(row.id)).filter(Boolean);
  }

  async upsertEntities(
    bankId: string,
    tenantId: string | null,
    entities: Array<{
      canonicalName: string;
      entityType: MemoryEntityType;
      aliases?: string[];
      summary?: string | null;
      seenAt: string;
    }>,
  ): Promise<MemoryEntity[]> {
    const existingList = await this.listEntities(bankId);
    const byNorm = new Map<string, MemoryEntity>();
    const persisted = new Set<MemoryEntity>();
    for (const existing of existingList) {
      persisted.add(existing);
      byNorm.set(normalizeEntityName(existing.canonicalName), existing);
      for (const alias of existing.aliases) {
        const normAlias = normalizeEntityName(alias);
        if (normAlias) byNorm.set(normAlias, existing);
      }
    }

    const out: MemoryEntity[] = [];
    const created: MemoryEntity[] = [];
    const touched = new Set<MemoryEntity>();
    for (const entry of entities) {
      const canonical = entry.canonicalName.trim();
      const norm = normalizeEntityName(canonical);
      if (!norm) continue;

      let existing = byNorm.get(norm);
      if (!existing && entry.aliases) {
        for (const alias of entry.aliases) {
          const found = byNorm.get(normalizeEntityName(alias));
          if (found) {
            existing = found;
            break;
          }
        }
      }

      if (existing) {
        const aliasSet = new Set(existing.aliases);
        if (normalizeEntityName(existing.canonicalName) !== norm) {
          aliasSet.add(canonical);
        }
        for (const alias of entry.aliases ?? []) {
          const trimmed = alias.trim();
          if (
            trimmed &&
            normalizeEntityName(trimmed) !== normalizeEntityName(existing.canonicalName)
          ) {
            aliasSet.add(trimmed);
          }
        }
        existing.aliases = [...aliasSet];
        existing.mentionCount += 1;
        if (entry.seenAt > existing.lastSeenAt) existing.lastSeenAt = entry.seenAt;
        if (entry.seenAt < existing.firstSeenAt) existing.firstSeenAt = entry.seenAt;
        if (entry.summary && !existing.summary) existing.summary = entry.summary;
        if (persisted.has(existing)) touched.add(existing);
        byNorm.set(norm, existing);
        out.push({ ...existing, aliases: [...existing.aliases] });
      } else {
        const aliases = [
          ...new Set(
            (entry.aliases ?? [])
              .map((a) => a.trim())
              .filter((a) => a && normalizeEntityName(a) !== norm),
          ),
        ];
        const newEntity: MemoryEntity = {
          id: randomUUID(),
          bankId,
          tenantId,
          canonicalName: canonical,
          entityType: entry.entityType,
          aliases,
          summary: entry.summary ?? null,
          firstSeenAt: entry.seenAt,
          lastSeenAt: entry.seenAt,
          mentionCount: 1,
        };
        created.push(newEntity);
        byNorm.set(norm, newEntity);
        for (const alias of newEntity.aliases) {
          const normAlias = normalizeEntityName(alias);
          if (normAlias) byNorm.set(normAlias, newEntity);
        }
        out.push({ ...newEntity, aliases: [...newEntity.aliases] });
      }
    }

    const entityColumns = [
      'id',
      'bank_id',
      'tenant_id',
      'canonical_name',
      'normalized_name',
      'entity_type',
      'aliases',
      'summary',
      'first_seen_at',
      'last_seen_at',
      'mention_count',
    ];
    const entityColumnSql = entityColumns.map((column) => `"${column}"`).join(', ');
    const entityRowSql = `(${entityColumns.map(() => '?').join(', ')})`;
    for (const batch of chunked(created, 50)) {
      const values = batch.flatMap((entity) => [
        entity.id,
        entity.bankId,
        entity.tenantId,
        entity.canonicalName,
        normalizeEntityName(entity.canonicalName),
        entity.entityType,
        JSON.stringify(entity.aliases),
        entity.summary,
        entity.firstSeenAt,
        entity.lastSeenAt,
        entity.mentionCount,
      ]);
      await this.#query(
        `INSERT INTO ${this.#t.entities} (${entityColumnSql}) VALUES ${batch.map(() => entityRowSql).join(', ')}`,
        values,
      );
    }
    for (const batch of chunked([...touched], 50)) {
      const bindings: unknown[] = [];
      const cases = (field: (entity: MemoryEntity) => unknown) => {
        const when = batch.map(() => 'WHEN ? THEN ?').join(' ');
        for (const entity of batch) bindings.push(entity.id, field(entity));
        return when;
      };
      const aliasesCase = cases((entity) => JSON.stringify(entity.aliases));
      const summaryCase = cases((entity) => entity.summary);
      const firstCase = cases((entity) => entity.firstSeenAt);
      const lastCase = cases((entity) => entity.lastSeenAt);
      const mentionCase = cases((entity) => entity.mentionCount);
      const placeholders = batch.map(() => '?').join(', ');
      bindings.push(bankId, ...batch.map((entity) => entity.id));
      await this.#query(
        `UPDATE ${this.#t.entities}
         SET "aliases" = CASE "id" ${aliasesCase} ELSE "aliases" END,
             "summary" = CASE "id" ${summaryCase} ELSE "summary" END,
             "first_seen_at" = CASE "id" ${firstCase} ELSE "first_seen_at" END,
             "last_seen_at" = CASE "id" ${lastCase} ELSE "last_seen_at" END,
             "mention_count" = CASE "id" ${mentionCase} ELSE "mention_count" END
         WHERE "bank_id" = ? AND "id" IN (${placeholders})`,
        bindings,
      );
    }
    return out;
  }

  async listEntities(bankId: string, tenantId?: string | null): Promise<MemoryEntity[]> {
    const bindings: unknown[] = [bankId];
    const tenantSql = this.#tenantClause(tenantId, bindings);
    const rows = await this.#query(
      `SELECT * FROM ${this.#t.entities} WHERE "bank_id" = ?${tenantSql} ORDER BY "mention_count" DESC`,
      bindings,
    );
    return rows.map(rowToEntity);
  }

  async updateEntitySummary(bankId: string, entityId: string, summary: string): Promise<void> {
    await this.#query(
      `UPDATE ${this.#t.entities} SET "summary" = ? WHERE "bank_id" = ? AND "id" = ?`,
      [summary, bankId, entityId],
    );
  }

  async linkUnitEntities(
    bankId: string,
    entries: Array<{ unitId: string; entityId: string; role?: string }>,
  ): Promise<void> {
    if (entries.length === 0) return;
    const unique: Array<{ unitId: string; entityId: string; role: string }> = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      const key = `${entry.unitId}\u0000${entry.entityId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push({
        unitId: entry.unitId,
        entityId: entry.entityId,
        role: entry.role ?? 'mentioned',
      });
    }
    for (const batch of chunked(unique, 100)) {
      const unitIds = [...new Set(batch.map((entry) => entry.unitId))];
      const entityIds = [...new Set(batch.map((entry) => entry.entityId))];
      const existingRows = await this.#query(
        `SELECT "unit_id", "entity_id" FROM ${this.#t.unitEntities}
         WHERE "bank_id" = ? AND "unit_id" IN (${unitIds.map(() => '?').join(', ')})
           AND "entity_id" IN (${entityIds.map(() => '?').join(', ')})`,
        [bankId, ...unitIds, ...entityIds],
      );
      const existing = new Set(
        existingRows.map((row) => `${asString(row.unit_id)}\u0000${asString(row.entity_id)}`),
      );
      const toInsert = batch.filter(
        (entry) => !existing.has(`${entry.unitId}\u0000${entry.entityId}`),
      );
      if (toInsert.length === 0) continue;
      const values = toInsert.flatMap((entry) => [
        bankId,
        entry.unitId,
        entry.entityId,
        entry.role,
      ]);
      await this.#query(
        `INSERT INTO ${this.#t.unitEntities} ("bank_id", "unit_id", "entity_id", "role")
         VALUES ${toInsert.map(() => '(?, ?, ?, ?)').join(', ')}`,
        values,
      );
    }
  }

  async getUnitEntityNames(
    bankId: string,
    unitIds: readonly string[],
  ): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    if (unitIds.length === 0) return map;
    const placeholders = unitIds.map(() => '?').join(', ');
    const rows = await this.#query(
      `SELECT ue."unit_id", e."canonical_name"
       FROM ${this.#t.unitEntities} ue
       INNER JOIN ${this.#t.entities} e ON e."id" = ue."entity_id"
       WHERE ue."bank_id" = ? AND ue."unit_id" IN (${placeholders})`,
      [bankId, ...unitIds],
    );
    for (const row of rows) {
      const unitId = asString(row.unit_id);
      const name = asString(row.canonical_name);
      if (!unitId || !name) continue;
      const list = map.get(unitId) ?? [];
      list.push(name);
      map.set(unitId, list);
    }
    return map;
  }

  async getUnitIdsByEntityIds(bankId: string, entityIds: readonly string[]): Promise<string[]> {
    if (entityIds.length === 0) return [];
    const placeholders = entityIds.map(() => '?').join(', ');
    const rows = await this.#query(
      `SELECT DISTINCT ue."unit_id"
       FROM ${this.#t.unitEntities} ue
       INNER JOIN ${this.#t.units} u ON u."id" = ue."unit_id"
       WHERE ue."bank_id" = ? AND u."deleted_at" IS NULL AND ue."entity_id" IN (${placeholders})`,
      [bankId, ...entityIds],
    );
    return rows.map((row) => asString(row.unit_id)).filter(Boolean);
  }

  async insertLinks(links: Array<Omit<MemoryLink, 'createdAt'>>): Promise<void> {
    const now = new Date().toISOString();
    const valid = links.filter((link) => link.fromUnitId !== link.toUnitId);
    for (const batch of chunked(valid, 100)) {
      const values = batch.flatMap((link) => [
        link.id,
        link.bankId,
        link.fromUnitId,
        link.toUnitId,
        link.linkType,
        link.weight,
        now,
      ]);
      await this.#query(
        `INSERT INTO ${this.#t.links}
         ("id", "bank_id", "from_unit_id", "to_unit_id", "link_type", "weight", "created_at")
         VALUES ${batch.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
        values,
      );
    }
  }

  async getLinkedUnitIds(
    bankId: string,
    seedUnitIds: readonly string[],
    maxHops = 2,
  ): Promise<Map<string, number>> {
    const scores = new Map<string, number>();
    if (seedUnitIds.length === 0 || maxHops <= 0) return scores;

    const seedSet = new Set(seedUnitIds);
    let frontier = new Map<string, number>(seedUnitIds.map((id) => [id, 1.0]));

    for (let hop = 1; hop <= maxHops; hop++) {
      const frontierIds = [...frontier.keys()];
      if (frontierIds.length === 0) break;
      const placeholders = frontierIds.map(() => '?').join(', ');
      const rows = await this.#query(
        `SELECT "from_unit_id", "to_unit_id", "weight"
         FROM ${this.#t.links}
         WHERE "bank_id" = ? AND ("from_unit_id" IN (${placeholders}) OR "to_unit_id" IN (${placeholders}))`,
        [bankId, ...frontierIds, ...frontierIds],
      );

      const next = new Map<string, number>();
      const decay = 0.65 ** hop;
      for (const row of rows) {
        const fromId = asString(row.from_unit_id);
        const toId = asString(row.to_unit_id);
        const weight = asNumber(row.weight, 1);

        const fromScore = frontier.get(fromId);
        if (fromScore !== undefined && !seedSet.has(toId)) {
          const w = Math.min(1, fromScore * weight * decay);
          if (w > (scores.get(toId) ?? 0)) {
            scores.set(toId, w);
            next.set(toId, Math.max(next.get(toId) ?? 0, w));
          }
        }
        const toScore = frontier.get(toId);
        if (toScore !== undefined && !seedSet.has(fromId)) {
          const w = Math.min(1, toScore * weight * decay);
          if (w > (scores.get(fromId) ?? 0)) {
            scores.set(fromId, w);
            next.set(fromId, Math.max(next.get(fromId) ?? 0, w));
          }
        }
      }
      if (next.size === 0) break;
      frontier = next;
    }

    return scores;
  }

  async upsertMentalModel(model: Omit<MemoryMentalModel, 'updatedAt'>): Promise<MemoryMentalModel> {
    const now = new Date().toISOString();
    const existing = await this.#query(
      `SELECT "id" FROM ${this.#t.mentalModels} WHERE "bank_id" = ? AND "key" = ? LIMIT 1`,
      [model.bankId, model.key],
    );
    const id = existing[0] ? asString(existing[0].id) : model.id;

    if (existing.length > 0) {
      await this.#query(
        `UPDATE ${this.#t.mentalModels}
         SET "tenant_id" = ?, "title" = ?, "content" = ?, "confidence" = ?, "source_unit_ids" = ?,
             "embedding" = ?, "auto_refresh" = ?, "last_refreshed_at" = ?, "updated_at" = ?
         WHERE "id" = ?`,
        [
          model.tenantId,
          model.title,
          model.content,
          model.confidence,
          JSON.stringify(model.sourceUnitIds),
          model.embedding ? JSON.stringify(model.embedding) : null,
          model.autoRefresh ? 1 : 0,
          model.lastRefreshedAt,
          now,
          id,
        ],
      );
    } else {
      await this.#query(
        `INSERT INTO ${this.#t.mentalModels}
         ("id", "bank_id", "tenant_id", "key", "title", "content", "confidence", "source_unit_ids",
          "embedding", "auto_refresh", "last_refreshed_at", "updated_at")
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          model.bankId,
          model.tenantId,
          model.key,
          model.title,
          model.content,
          model.confidence,
          JSON.stringify(model.sourceUnitIds),
          model.embedding ? JSON.stringify(model.embedding) : null,
          model.autoRefresh ? 1 : 0,
          model.lastRefreshedAt,
          now,
        ],
      );
    }
    return {
      ...model,
      id,
      sourceUnitIds: [...model.sourceUnitIds],
      embedding: model.embedding ? [...model.embedding] : null,
      updatedAt: now,
    };
  }

  async listMentalModels(bankId: string, tenantId?: string | null): Promise<MemoryMentalModel[]> {
    const bindings: unknown[] = [bankId];
    const tenantSql = this.#tenantClause(tenantId, bindings);
    const rows = await this.#query(
      `SELECT * FROM ${this.#t.mentalModels} WHERE "bank_id" = ?${tenantSql} ORDER BY "updated_at" DESC`,
      bindings,
    );
    return rows.map(rowToMentalModel);
  }

  async deleteMentalModel(bankId: string, key: string): Promise<boolean> {
    const existing = await this.#query(
      `SELECT "id" FROM ${this.#t.mentalModels} WHERE "bank_id" = ? AND "key" = ? LIMIT 1`,
      [bankId, key],
    );
    if (existing.length === 0) return false;
    await this.#query(`DELETE FROM ${this.#t.mentalModels} WHERE "bank_id" = ? AND "key" = ?`, [
      bankId,
      key,
    ]);
    return true;
  }

  async #deleteUnitRelations(bankId: string, unitIds: readonly string[]): Promise<void> {
    const placeholders = unitIds.map(() => '?').join(', ');
    await this.#query(
      `DELETE FROM ${this.#t.unitEntities} WHERE "bank_id" = ? AND "unit_id" IN (${placeholders})`,
      [bankId, ...unitIds],
    );
    await this.#query(
      `DELETE FROM ${this.#t.links} WHERE "bank_id" = ? AND ("from_unit_id" IN (${placeholders}) OR "to_unit_id" IN (${placeholders}))`,
      [bankId, ...unitIds, ...unitIds],
    );
  }
}
