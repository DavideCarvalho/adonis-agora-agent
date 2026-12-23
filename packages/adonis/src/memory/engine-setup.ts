import { LucidMemoryStore } from './lucid-store.js';
import { isPostgresDb } from './pg-sql.js';
import { PgvectorMemoryIndex, type PgvectorMemoryType } from './pgvector-index.js';
import type { MemoryStore } from './types.js';
import type { MemoryVectorIndex, MemoryVectorIndexSetting } from './vector-index.js';

/**
 * Turns the `vectorIndex` setting into the index the engine writes to and searches (`undefined` =
 * `'scan'`, vectors on the unit). Provisions it (`ensure`) before returning, so a missing pgvector
 * fails the boot, not the first recall.
 */
export async function resolveMemoryVectorIndex(
  setting: MemoryVectorIndexSetting = 'auto',
  store: MemoryStore,
  options: { vectorType?: PgvectorMemoryType | undefined } = {},
): Promise<MemoryVectorIndex | undefined> {
  let index: MemoryVectorIndex | undefined;
  if (typeof setting === 'object') {
    index = setting;
  } else if (setting === 'scan') {
    index = undefined;
  } else {
    const lucid = store instanceof LucidMemoryStore ? store : undefined;
    const postgres = lucid !== undefined && isPostgresDb(lucid.db);
    if (setting === 'pgvector' && !postgres) {
      throw new Error(
        "[@adonis-agora/agent] memoryEngine.vectorIndex 'pgvector' needs the Lucid store on PostgreSQL. Use 'scan' (or a custom MemoryVectorIndex) on other stores.",
      );
    }
    index =
      postgres && lucid
        ? new PgvectorMemoryIndex(lucid.db, {
            schema: lucid.schema,
            autoCreate: lucid.autoCreateTables,
            vectorType: options.vectorType,
          })
        : undefined;
  }
  await index?.ensure?.();
  return index;
}
