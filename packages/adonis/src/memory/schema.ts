import {
  ensureDatabaseSchema,
  qualifiedName,
  qualifiedSql,
  validateSchema,
} from '../stores/db-schema.js';
import type { LucidRawRunner } from '../stores/lucid.js';
import { type AgentSchemaOptions, addMissingColumns, forDialect } from '../stores/lucid-schema.js';
import { dialectOf, isMySql, portableSql } from '../stores/sql-dialect.js';

export const MEMORY_TABLES = {
  banks: 'agent_memory_bank',
  units: 'agent_memory_unit',
  entities: 'agent_memory_entity',
  unitEntities: 'agent_memory_unit_entity',
  links: 'agent_memory_link',
  mentalModels: 'agent_memory_mental_model',
  ingests: 'agent_memory_ingest',
  suppressions: 'agent_memory_suppression',
} as const;

export type MemoryTableKey = keyof typeof MEMORY_TABLES;

export function memoryTables(schema?: string): Record<MemoryTableKey, string> {
  if (schema === undefined) return MEMORY_TABLES;
  return Object.fromEntries(
    Object.entries(MEMORY_TABLES).map(([key, table]) => [key, qualifiedName(table, schema)]),
  ) as Record<MemoryTableKey, string>;
}

export function memoryTablesSql(schema?: string): Record<MemoryTableKey, string> {
  return Object.fromEntries(
    Object.entries(MEMORY_TABLES).map(([key, table]) => [key, qualifiedSql(table, schema)]),
  ) as Record<MemoryTableKey, string>;
}

/** Portable DDL for all 8 `agent_memory_*` tables (Postgres, SQLite, and MySQL). */
export function memoryTableStatements(schema?: string): {
  tables: Array<{ key: MemoryTableKey; table: string; sql: string }>;
  indexes: Array<{ name: string; sql: string }>;
} {
  const q = memoryTablesSql(schema);

  const tables: Array<{ key: MemoryTableKey; table: string; sql: string }> = [
    {
      key: 'banks',
      table: MEMORY_TABLES.banks,
      sql: `CREATE TABLE IF NOT EXISTS ${q.banks} (
        "id" VARCHAR(255) NOT NULL PRIMARY KEY,
        "tenant_id" VARCHAR(255) NULL,
        "slug" VARCHAR(255) NOT NULL,
        "name" VARCHAR(255) NOT NULL,
        "kind" VARCHAR(64) NOT NULL DEFAULT 'custom',
        "mission" TEXT NULL,
        "disposition" TEXT NULL,
        "metadata" TEXT NOT NULL DEFAULT ('{}'),
        "created_at" VARCHAR(64) NOT NULL,
        "updated_at" VARCHAR(64) NOT NULL
      )`,
    },
    {
      key: 'units',
      table: MEMORY_TABLES.units,
      sql: `CREATE TABLE IF NOT EXISTS ${q.units} (
        "id" VARCHAR(255) NOT NULL PRIMARY KEY,
        "bank_id" VARCHAR(255) NOT NULL,
        "tenant_id" VARCHAR(255) NULL,
        "kind" VARCHAR(32) NOT NULL,
        "key" VARCHAR(255) NULL,
        "content" TEXT NOT NULL,
        "context" TEXT NULL,
        "scope_tags" TEXT NOT NULL DEFAULT ('[]'),
        "source_type" VARCHAR(32) NOT NULL DEFAULT 'manual',
        "source_id" VARCHAR(255) NULL,
        "document_id" VARCHAR(255) NULL,
        "actor_ref" VARCHAR(255) NULL,
        "occurred_at" VARCHAR(64) NOT NULL,
        "observed_at" VARCHAR(64) NOT NULL,
        "valid_from" VARCHAR(64) NOT NULL,
        "valid_until" VARCHAR(64) NULL,
        "superseded_by" VARCHAR(255) NULL,
        "confidence" DOUBLE PRECISION NOT NULL DEFAULT 1,
        "pinned" INTEGER NOT NULL DEFAULT 0,
        "embedding" TEXT NULL,
        "embedding_model" VARCHAR(255) NULL,
        "created_at" VARCHAR(64) NOT NULL,
        "updated_at" VARCHAR(64) NOT NULL,
        "deleted_at" VARCHAR(64) NULL
      )`,
    },
    {
      key: 'entities',
      table: MEMORY_TABLES.entities,
      sql: `CREATE TABLE IF NOT EXISTS ${q.entities} (
        "id" VARCHAR(255) NOT NULL PRIMARY KEY,
        "bank_id" VARCHAR(255) NOT NULL,
        "tenant_id" VARCHAR(255) NULL,
        "canonical_name" VARCHAR(255) NOT NULL,
        "normalized_name" VARCHAR(255) NOT NULL,
        "entity_type" VARCHAR(64) NOT NULL DEFAULT 'other',
        "aliases" TEXT NOT NULL DEFAULT ('[]'),
        "summary" TEXT NULL,
        "first_seen_at" VARCHAR(64) NOT NULL,
        "last_seen_at" VARCHAR(64) NOT NULL,
        "mention_count" INTEGER NOT NULL DEFAULT 1
      )`,
    },
    {
      key: 'unitEntities',
      table: MEMORY_TABLES.unitEntities,
      sql: `CREATE TABLE IF NOT EXISTS ${q.unitEntities} (
        "bank_id" VARCHAR(255) NOT NULL,
        "unit_id" VARCHAR(255) NOT NULL,
        "entity_id" VARCHAR(255) NOT NULL,
        "role" VARCHAR(64) NOT NULL DEFAULT 'mentioned',
        PRIMARY KEY ("unit_id", "entity_id")
      )`,
    },
    {
      key: 'links',
      table: MEMORY_TABLES.links,
      sql: `CREATE TABLE IF NOT EXISTS ${q.links} (
        "id" VARCHAR(255) NOT NULL PRIMARY KEY,
        "bank_id" VARCHAR(255) NOT NULL,
        "from_unit_id" VARCHAR(255) NOT NULL,
        "to_unit_id" VARCHAR(255) NOT NULL,
        "link_type" VARCHAR(32) NOT NULL,
        "weight" DOUBLE PRECISION NOT NULL DEFAULT 1,
        "created_at" VARCHAR(64) NOT NULL
      )`,
    },
    {
      key: 'mentalModels',
      table: MEMORY_TABLES.mentalModels,
      sql: `CREATE TABLE IF NOT EXISTS ${q.mentalModels} (
        "id" VARCHAR(255) NOT NULL PRIMARY KEY,
        "bank_id" VARCHAR(255) NOT NULL,
        "tenant_id" VARCHAR(255) NULL,
        "key" VARCHAR(255) NOT NULL,
        "title" VARCHAR(255) NOT NULL,
        "content" TEXT NOT NULL,
        "confidence" DOUBLE PRECISION NOT NULL DEFAULT 0.8,
        "source_unit_ids" TEXT NOT NULL DEFAULT ('[]'),
        "embedding" TEXT NULL,
        "embedding_model" VARCHAR(255) NULL,
        "auto_refresh" INTEGER NOT NULL DEFAULT 1,
        "scope_tags" TEXT NULL,
        "last_refreshed_at" VARCHAR(64) NOT NULL,
        "updated_at" VARCHAR(64) NOT NULL
      )`,
    },
    {
      key: 'ingests',
      table: MEMORY_TABLES.ingests,
      sql: `CREATE TABLE IF NOT EXISTS ${q.ingests} (
        "bank_id" VARCHAR(255) NOT NULL,
        "idempotency_key" VARCHAR(255) NOT NULL,
        "document_id" VARCHAR(255) NULL,
        "created_at" VARCHAR(64) NOT NULL,
        PRIMARY KEY ("bank_id", "idempotency_key")
      )`,
    },
    {
      // Facts someone forgot, per document: a re-retain of the document skips them. No text.
      key: 'suppressions',
      table: MEMORY_TABLES.suppressions,
      sql: `CREATE TABLE IF NOT EXISTS ${q.suppressions} (
        "bank_id" VARCHAR(255) NOT NULL,
        "document_id" VARCHAR(255) NOT NULL,
        "content_hash" VARCHAR(64) NOT NULL,
        "scope_tags" TEXT NOT NULL DEFAULT ('[]'),
        "embedding" TEXT NULL,
        "embedding_model" VARCHAR(255) NULL,
        "created_at" VARCHAR(64) NOT NULL,
        PRIMARY KEY ("bank_id", "document_id", "content_hash")
      )`,
    },
  ];

  const indexes: Array<{ name: string; sql: string }> = [
    {
      name: 'agent_memory_bank_tenant_idx',
      sql: `CREATE INDEX IF NOT EXISTS "agent_memory_bank_tenant_idx" ON ${q.banks} ("tenant_id", "updated_at")`,
    },
    {
      name: 'agent_memory_unit_bank_kind_idx',
      sql: `CREATE INDEX IF NOT EXISTS "agent_memory_unit_bank_kind_idx" ON ${q.units} ("bank_id", "kind", "deleted_at")`,
    },
    {
      name: 'agent_memory_unit_bank_key_idx',
      sql: `CREATE INDEX IF NOT EXISTS "agent_memory_unit_bank_key_idx" ON ${q.units} ("bank_id", "key")`,
    },
    {
      name: 'agent_memory_unit_bank_source_idx',
      sql: `CREATE INDEX IF NOT EXISTS "agent_memory_unit_bank_source_idx" ON ${q.units} ("bank_id", "source_id")`,
    },
    {
      name: 'agent_memory_unit_doc_idx',
      sql: `CREATE INDEX IF NOT EXISTS "agent_memory_unit_doc_idx" ON ${q.units} ("bank_id", "document_id")`,
    },
    {
      name: 'agent_memory_unit_occurred_idx',
      sql: `CREATE INDEX IF NOT EXISTS "agent_memory_unit_occurred_idx" ON ${q.units} ("bank_id", "occurred_at")`,
    },
    {
      name: 'agent_memory_unit_model_idx',
      sql: `CREATE INDEX IF NOT EXISTS "agent_memory_unit_model_idx" ON ${q.units} ("bank_id", "embedding_model")`,
    },
    {
      name: 'agent_memory_entity_bank_norm_idx',
      sql: `CREATE INDEX IF NOT EXISTS "agent_memory_entity_bank_norm_idx" ON ${q.entities} ("bank_id", "normalized_name")`,
    },
    {
      name: 'agent_memory_unit_entity_ent_idx',
      sql: `CREATE INDEX IF NOT EXISTS "agent_memory_unit_entity_ent_idx" ON ${q.unitEntities} ("bank_id", "entity_id")`,
    },
    {
      name: 'agent_memory_link_from_idx',
      sql: `CREATE INDEX IF NOT EXISTS "agent_memory_link_from_idx" ON ${q.links} ("bank_id", "from_unit_id")`,
    },
    {
      name: 'agent_memory_link_to_idx',
      sql: `CREATE INDEX IF NOT EXISTS "agent_memory_link_to_idx" ON ${q.links} ("bank_id", "to_unit_id")`,
    },
    {
      name: 'agent_memory_mm_bank_key_idx',
      sql: `CREATE INDEX IF NOT EXISTS "agent_memory_mm_bank_key_idx" ON ${q.mentalModels} ("bank_id", "key")`,
    },
  ];

  return { tables, indexes };
}

/**
 * The text the lexical leg of recall searches, as a `tsvector`. It MUST be character-for-character
 * the GIN index expression below, or Postgres cannot use the index and scans the table.
 */
export const MEMORY_UNIT_TSVECTOR = `to_tsvector('simple'::regconfig, "content" || ' ' || coalesce("context", ''))`;

/** Postgres-only statements: the full-text GIN index of the units' text. */
export function memoryPostgresStatements(schema?: string): Array<{ name: string; sql: string }> {
  const q = memoryTablesSql(schema);
  return [
    {
      name: 'agent_memory_unit_tsv_idx',
      sql: `CREATE INDEX IF NOT EXISTS "agent_memory_unit_tsv_idx" ON ${q.units} USING gin (${MEMORY_UNIT_TSVECTOR})`,
    },
  ];
}

/**
 * Once, when `scope_tags` is added to an existing table. Mental models and entity summaries written
 * before it may hold what tagged units said. In a bank without tagged units there is nothing to hide,
 * and a hand-written model (`auto_refresh` off) is what someone chose to share: both become bank-wide.
 * The other models keep `NULL` (hidden until consolidation rewrites them), and the summaries go.
 */
async function scopeExistingSummaries(
  db: LucidRawRunner,
  schema: string | undefined,
): Promise<void> {
  const q = memoryTablesSql(schema);
  const taggedBanks = `SELECT "bank_id" FROM ${q.units} WHERE "scope_tags" <> '[]'`;
  await db.rawQuery(
    portableSql(
      db,
      `UPDATE ${q.mentalModels} SET "scope_tags" = '[]'
       WHERE "auto_refresh" = 0 OR "bank_id" NOT IN (${taggedBanks})`,
    ),
  );
  await db.rawQuery(
    portableSql(
      db,
      `UPDATE ${q.entities} SET "summary" = NULL
       WHERE "summary" IS NOT NULL AND "bank_id" IN (${taggedBanks})`,
    ),
  );
}

const provisionedMemory = new WeakMap<object, Map<string, Promise<void>>>();

async function createMemoryTables(
  db: LucidRawRunner,
  options: AgentSchemaOptions = {},
): Promise<void> {
  const schema = validateSchema(db, options.schema, 'memoryEngine');
  const mysql = isMySql(db);
  if (schema !== undefined) await ensureDatabaseSchema(db, schema);
  const { tables, indexes } = memoryTableStatements(schema);

  for (const t of tables) {
    try {
      await db.rawQuery(forDialect(portableSql(db, t.sql), mysql));
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      // Tolerate concurrent boot races (`42P07` Postgres duplicate_table, `ER_TABLE_EXISTS_ERROR`)
      if (code !== '42P07' && code !== 'ER_TABLE_EXISTS_ERROR') throw error;
    }
  }

  const repaired = await addMissingColumns(
    db,
    [
      { table: MEMORY_TABLES.mentalModels, column: 'scope_tags', type: 'TEXT NULL' },
      { table: MEMORY_TABLES.mentalModels, column: 'embedding_model', type: 'VARCHAR(255) NULL' },
    ],
    schema,
  );
  if (repaired.includes(`${MEMORY_TABLES.mentalModels}.scope_tags`))
    await scopeExistingSummaries(db, schema);

  const dialect = dialectOf(db);
  const allIndexes = /postgres|pg/i.test(dialect)
    ? [...indexes, ...memoryPostgresStatements(schema)]
    : indexes;
  for (const idx of allIndexes) {
    try {
      await db.rawQuery(forDialect(portableSql(db, idx.sql), mysql));
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      // Ignore already-exists on MySQL (`ER_DUP_KEYNAME` / 1061) or concurrent Postgres (`42P07`)
      if (dialect === 'mysql' && code === 'ER_DUP_KEYNAME') continue;
      if (code === '42P07') continue;
      throw error;
    }
  }
}

/** Idempotently ensures all `agent_memory_*` tables exist once per `(db, schema)` pair. */
export function ensureMemoryTables(
  db: LucidRawRunner,
  options: AgentSchemaOptions = {},
): Promise<void> {
  let bySchema = provisionedMemory.get(db as unknown as object);
  if (bySchema === undefined) {
    bySchema = new Map();
    provisionedMemory.set(db as unknown as object, bySchema);
  }
  const key = options.schema ?? '';
  let ready = bySchema.get(key);
  if (ready === undefined) {
    ready = createMemoryTables(db, options).catch((error) => {
      bySchema?.delete(key);
      throw error;
    });
    bySchema.set(key, ready);
  }
  return ready;
}
