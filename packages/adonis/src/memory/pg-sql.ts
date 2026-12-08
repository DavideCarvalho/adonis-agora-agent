import { dialectOf } from '../stores/sql-dialect.js';
import type { MemoryNetwork, RecallScopeFilter } from './types.js';

/** Lucid on PostgreSQL? (Decides pgvector and full-text search.) */
export function isPostgresDb(db: unknown): boolean {
  return /postgres|pg|redshift/i.test(dialectOf(db));
}

/** `?, ?, ?` for an `IN (…)` list — Lucid/knex raw bindings do not expand arrays safely. */
export function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

/** A JSON array of strings bound as one value and read back as `text[]`. */
const TAGS_ARRAY = 'ARRAY(SELECT jsonb_array_elements_text(?::jsonb))';

/**
 * The SQL twin of `matchesScopeFilter`, for Postgres: denied tags hide a unit; an untagged unit is
 * visible unless `strictTagsOnly`; a tagged unit needs at least one tag in `allowedTags` (no
 * `allowedTags` → tagged units are hidden, fail-closed). `jsonb_exists_any` is the function behind
 * `?|`, spelled out so knex does not read the `?` as a binding.
 */
export function pgScopeClause(
  filter: RecallScopeFilter | undefined,
  bindings: unknown[],
  column = '"scope_tags"',
): string {
  if (!filter) return '';
  const tags = `${column}::jsonb`;
  const clauses: string[] = [];
  if (filter.deniedTags && filter.deniedTags.length > 0) {
    clauses.push(`NOT jsonb_exists_any(${tags}, ${TAGS_ARRAY})`);
    bindings.push(JSON.stringify(filter.deniedTags));
  }
  const visible: string[] = [];
  if (filter.strictTagsOnly !== true) visible.push(`${tags} = '[]'::jsonb`);
  if (filter.allowedTags && filter.allowedTags.length > 0) {
    visible.push(`jsonb_exists_any(${tags}, ${TAGS_ARRAY})`);
    bindings.push(JSON.stringify(filter.allowedTags));
  }
  clauses.push(visible.length > 0 ? `(${visible.join(' OR ')})` : 'FALSE');
  return ` AND ${clauses.join(' AND ')}`;
}

/** The common unit filters of every recall leg: bank, live rows, tenant, kinds, validity. */
export function unitFilterClause(
  input: {
    bankId: string;
    tenantId?: string | null | undefined;
    kinds?: readonly MemoryNetwork[] | undefined;
    includeSuperseded?: boolean | undefined;
  },
  bindings: unknown[],
): string {
  let where = `"bank_id" = ? AND "deleted_at" IS NULL`;
  bindings.push(input.bankId);
  if (input.tenantId === null) {
    where += ` AND "tenant_id" IS NULL`;
  } else if (input.tenantId !== undefined) {
    where += ` AND "tenant_id" = ?`;
    bindings.push(input.tenantId);
  }
  if (input.kinds && input.kinds.length > 0) {
    where += ` AND "kind" IN (${placeholders(input.kinds.length)})`;
    bindings.push(...input.kinds);
  }
  if (input.includeSuperseded !== true) where += ` AND "valid_until" IS NULL`;
  return where;
}
