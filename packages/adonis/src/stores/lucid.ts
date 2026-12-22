import { createHash } from 'node:crypto';
import {
  canonicalActionProposalJson,
  snapshotActionProposal,
} from '../action-proposal-transitions.js';
import type { ToolCallOutcome } from '../dangling-tool-calls.js';
import type { RecordGenuiCallInput } from '../genui-telemetry.js';
import type { ActionProposalOutcome } from '../spi/action-proposal-outcome-store.js';
import type { ActionProposalStoreOptions } from '../spi/action-proposal-store.js';
import {
  type AgentStore,
  type AppendMessageInput,
  type CreateThreadInput,
  type ForkThreadOptions,
  type RecordRunEndInput,
  type RecordRunStartInput,
  type RecordToolCallInput,
  type RecordUsageInput,
  type StoreTenantScope,
  type ThreadTurnPage,
  type ThreadTurnQuery,
  type ThreadTurnReader,
  type UpdateThreadInput,
  type UpdateToolCallInput,
  type UsageTotals,
} from '../spi/agent-store.js';
import {
  type ToolCallApprovalColumns,
  type ToolCallApprovalState,
  toolCallApprovalFromRow,
} from '../spi/approval-policy.js';
import type {
  ChatQueueStore,
  EnqueueMessageInput,
  QueuedMessage,
  QueuedMessagePatch,
  QueuePause,
} from '../spi/chat-queue.js';
import type { AgentUiComponent } from '../stream-events.js';
import type { ToolConfirmation } from '../tool-presentation.js';
import type {
  Actor,
  AgentHostContext,
  MessageAttachment,
  MessageFeedback,
  MessageRole,
  MessageUsage,
  PageContext,
  StoredMessage,
  ThreadDetail,
  ThreadSummary,
  ToolCallApproval,
  ToolCallRequest,
  ToolCallStatus,
  ToolResult,
} from '../types.js';
import type { UiCapabilities } from '../ui-capabilities.js';
import { LucidActionProposalStore } from './lucid-action-proposal-store.js';
import {
  type AgentSchemaOptions,
  ensureAgentTables,
  hasLedgerColumns,
  hasQuotaFlagColumn,
  hasRunTimingColumns,
  hasSentAtColumns,
  hasToolCallIdColumn,
  rowsOf,
} from './lucid-schema.js';
import { dialectOf, portableSql } from './sql-dialect.js';
import { withStoreTransaction } from './sqlite-transactions.js';
import { tenantPredicate } from './tenant-sql.js';

// ── Structural Lucid typing (copied from telescope) ──────────────────────────
// The store touches only this slice of an AdonisJS Lucid `Database`, typed structurally so
// `@adonisjs/lucid` stays an *optional peer*: the store file imports no lucid types. The factory
// passes the real `db` in (cast), and it satisfies these shapes (Knex-backed query builder).

/** The chainable query-builder surface the store leans on (Knex-shaped). */
export interface LucidQueryBuilderLike {
  where(column: string, value: unknown): this;
  where(column: string, operator: string, value: unknown): this;
  whereNull(column: string): this;
  whereIn(column: string, values: readonly unknown[]): this;
  orderBy(column: string, direction: 'asc' | 'desc'): this;
  limit(value: number): this;
  offset(value: number): this;
  first(): Promise<Record<string, unknown> | null>;
  select(...columns: string[]): Promise<Record<string, unknown>[]>;
  update(row: Record<string, unknown>): Promise<unknown>;
  delete(): Promise<unknown>;
}

export interface LucidInsertBuilderLike {
  insert(row: Record<string, unknown>): Promise<unknown>;
  /**
   * Optional multi-row insert (Lucid's `InsertQueryBuilder.multiInsert`). When present, the store
   * writes a batch of rows in one statement; when absent it falls back to one `insert` per row.
   */
  multiInsert?(rows: Record<string, unknown>[]): PromiseLike<unknown>;
}

/** A query client — the base connection or a transaction client (both expose `from`/`table`). */
export interface LucidClientLike {
  from(table: string): LucidQueryBuilderLike;
  table(table: string): LucidInsertBuilderLike;
}

/**
 * Bindings a raw query accepts: positional (an array) or named (an object). Deliberately a SUPERTYPE
 * of Lucid's own `RawQueryBindings` (`StrictValues[] | { [key: string]: StrictValues }`) rather than a
 * narrower guess.
 *
 * It used to be `unknown[]`, and that silently excluded the very client the migration stub passes in.
 * A method parameter is checked bivariantly, so a candidate satisfies this interface if EITHER
 * direction assigns — but `unknown[]` assigned in neither: not to `StrictValues[]` (an `unknown`
 * element is not a `StrictValue`), and `RawQueryBindings` not to `unknown[]` (the named-bindings
 * object is not an array). So `QueryClientContract` — what `db.connection(name)` returns — failed to
 * match, only the `Database` manager did (its `bindings?: any` matches anything), and the published
 * migration did not compile in a consumer app.
 *
 * Widening to `readonly unknown[] | Record<string, unknown>` makes `RawQueryBindings` assignable in
 * the outward direction, so every real Lucid client matches. It stays a structural mirror: nothing
 * here imports `@adonisjs/lucid`, which is what keeps it an optional peer.
 */
export type LucidRawBindings = readonly unknown[] | Record<string, unknown>;

/**
 * A raw SQL runner — the ONLY capability the schema helpers need. Kept separate from
 * {@link LucidDatabaseLike} so `createAgentTables` and friends ask for exactly what they use: both the
 * `Database` manager and a per-connection `QueryClientContract` satisfy it, which is what lets the
 * published migration scope its DDL with `db.connection(this.db.connectionName)` and honour
 * `migration:run --connection=x`.
 */
export interface LucidRawRunner {
  rawQuery(sql: string, bindings?: LucidRawBindings): Promise<unknown>;
}

/** The `Database` facade slice: a client plus raw SQL (DDL) and transactions. */
export interface LucidDatabaseLike extends LucidClientLike, LucidRawRunner {
  transaction<T>(callback: (trx: LucidClientLike) => Promise<T>): Promise<T>;
}

/**
 * `query` in the order its messages were appended: `seq`, which append assigns, then `created_at`
 * and `id` for the rows from before `seq` existed (they all hold 0, and so sort first). `created_at`
 * alone could not order a transcript: two messages of one turn routinely share a millisecond, and
 * the database then returned them in either order.
 */
export function inAppendOrder<Q extends LucidQueryBuilderLike>(
  query: Q,
  direction: 'asc' | 'desc',
): Q {
  return query.orderBy('seq', direction).orderBy('created_at', direction).orderBy('id', direction);
}

export interface LucidAgentStoreOptions extends ActionProposalStoreOptions, AgentSchemaOptions {
  /**
   * Provision the agent tables (via {@link ensureAgentTables}) — as the app starts when the agent
   * provider built the store, else on first use — so the lib manages its own schema, the ecosystem
   * convention (mirrors `@adonis-agora/durable` and `@adonis-agora/authz`).
   * Default `true`. Set `false` to opt out and run the published migration (`createAgentTables` /
   * `node ace configure @adonis-agora/agent`) instead — e.g. when you want the schema versioned.
   * The same flag governs the pricing store and the governance read-model, which share these tables.
   */
  autoCreateTables?: boolean;
}

/**
 * The PK of a tool call's row: the model's id scoped to the assistant message that carries it. A
 * provider only promises a call id is unique within one response — one assistant message, since the
 * loop writes one per step — and some repeat one across runs (the short `call_<digits>` ids of some
 * providers behind OpenRouter), so the bare id as PK let one insert fail on another's row. Scoping
 * by message rather than run also covers a provider that numbers calls per response (`call_0` again
 * on the next step of the same run), and a call recorded without a run. Deterministic, so a durable
 * replay derives the same key. The model's id itself is kept in `call_id`, and is still what every
 * caller addresses the call by. Hashed in the rare case the pair outgrows the column.
 */
export function toolCallRowId(toolCallId: string, messageId: string): string {
  const key = `${messageId}:${toolCallId}`;
  return key.length <= 255 ? key : createHash('sha256').update(key).digest('hex');
}

/** The id the model gave the call on `row`: `call_id`, or the PK on a row from before it existed. */
export function toolCallIdOfRow(row: Record<string, unknown>): string {
  return row.call_id !== null && row.call_id !== undefined ? String(row.call_id) : String(row.id);
}

/** Statement-sized slices of an `IN (…)` list (well under every dialect's bind-parameter cap). */
function inChunks<T>(values: readonly T[], size = 500): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    out.push(values.slice(index, index + size));
  }
  return out;
}

/** Bind parameters per multi-row INSERT: under SQLite's historical 999 cap, far under the rest. */
const MAX_INSERT_PARAMS = 900;

/** The columns a row actually sets (an `undefined` value is left to the column default either way). */
function insertSignature(row: Record<string, unknown>): string {
  return Object.keys(row)
    .filter((key) => row[key] !== undefined)
    .sort()
    .join(',');
}

/**
 * Inserts `rows` into `table` in order, through `client` (a transaction client keeps them in it).
 * With `multiInsert` available, consecutive rows that set the same columns go out as one statement
 * (sliced under {@link MAX_INSERT_PARAMS}), so every row is written exactly as its own `insert`
 * would write it; without it, one `insert` per row.
 */
async function insertRows(
  client: LucidClientLike,
  table: string,
  rows: readonly Record<string, unknown>[],
): Promise<void> {
  // A builder is inert until awaited, so probing one for the capability sends nothing.
  if (rows.length > 1 && typeof client.table(table).multiInsert === 'function') {
    let run: Record<string, unknown>[] = [];
    let runSignature = '';
    let runCap = 1;
    const flush = async () => {
      const builder = client.table(table);
      if (run.length === 1) await builder.insert(run[0] as Record<string, unknown>);
      else if (run.length > 1) await builder.multiInsert?.(run);
      run = [];
    };
    for (const row of rows) {
      const signature = insertSignature(row);
      if (run.length > 0 && (signature !== runSignature || run.length >= runCap)) await flush();
      if (run.length === 0) {
        runSignature = signature;
        runCap = Math.max(
          1,
          Math.floor(MAX_INSERT_PARAMS / Math.max(1, signature.split(',').length)),
        );
      }
      // Same columns as the run; an `undefined` key is dropped, as the column default it means.
      run.push(Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined)));
    }
    await flush();
    return;
  }
  for (const row of rows) await client.table(table).insert(row);
}

function toInt(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string') return Number.parseInt(value, 10) || 0;
  return 0;
}

function msToIso(value: unknown): string {
  return new Date(toInt(value)).toISOString();
}

function safeJson(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

/**
 * How many rows an `update`/`delete` touched. Knex answers a bare count on SQLite/MySQL and Postgres,
 * Lucid may wrap it in an array, and a raw driver result carries it as `rowCount`/`changes`/
 * `affectedRows` — read whichever is there. Unknown → `0` (a compare-and-set that cannot prove it
 * won must say it lost).
 */
export function affectedRows(result: unknown): number {
  if (typeof result === 'number') return result;
  if (typeof result === 'bigint') return Number(result);
  if (Array.isArray(result)) return result.length === 0 ? 0 : affectedRows(result[0]);
  if (typeof result === 'object' && result !== null) {
    const record = result as Record<string, unknown>;
    for (const key of ['rowCount', 'changes', 'affectedRows'] as const) {
      if (typeof record[key] === 'number') return record[key];
    }
  }
  return 0;
}

function queuedMessageFromRow(row: Record<string, unknown>): QueuedMessage {
  const attachments = parseJson<MessageAttachment[]>(row.attachments);
  const pageContext = parseJson<PageContext>(row.page_context);
  const uiCapabilities = parseJson<UiCapabilities>(row.ui_capabilities);
  const hostContext = parseJson<AgentHostContext>(row.host_context);
  return {
    id: String(row.id),
    threadId: String(row.thread_id),
    actor: parseJson<Actor>(row.actor) ?? { id: '' },
    content: String(row.content ?? ''),
    ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
    ...(typeof row.agent_name === 'string' ? { agentName: row.agent_name } : {}),
    ...(typeof row.persona === 'string' && row.persona.length > 0 ? { persona: row.persona } : {}),
    ...(typeof row.model === 'string' ? { model: row.model } : {}),
    ...(pageContext !== undefined ? { pageContext } : {}),
    ...(uiCapabilities !== undefined ? { uiCapabilities } : {}),
    ...(hostContext !== undefined ? { hostContext } : {}),
    ...(toInt(row.interrupt) === 1 ? { interrupt: true } : {}),
    ...(row.sent_at !== null && row.sent_at !== undefined ? { sentAt: msToIso(row.sent_at) } : {}),
    createdAt: msToIso(row.created_at),
    updatedAt: msToIso(row.updated_at),
  };
}

function parseJson<T>(text: unknown): T | undefined {
  if (typeof text !== 'string' || text.length === 0) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

/**
 * The message columns a model turn reads. `usage`, `follow_ups` and `run_id` stay in the table: they
 * are the thread reader's bookkeeping, not part of the prompt.
 */
const TURN_MESSAGE_COLUMNS = [
  'id',
  'role',
  'content',
  'persona',
  'tool_calls',
  'tool_results',
  'attachments',
  'action_proposal_outcome',
  'created_at',
] as const;

function isPostgresStore(db: unknown): boolean {
  return /postgres|pg|redshift/i.test(dialectOf(db));
}

/**
 * A production-grade, persistent {@link AgentStore} backed by AdonisJS **Lucid** (Knex) over the five
 * agent tables (threads, messages, tool calls, token usage, model pricing). JSON payloads are stored
 * as TEXT and timestamps as epoch-ms integers, so it is portable across SQLite / Postgres / MySQL and
 * is the behavioral twin of the in-memory store.
 *
 * `forkThread` / `truncateFrom` run in a transaction (cheap safety); `truncateFrom` deletes the
 * doomed messages' tool calls explicitly (not only via FK cascade) so it works on SQLite even without
 * `PRAGMA foreign_keys=ON`. The tool-call PK is always the model-supplied `toolCallId`.
 *
 * Usually you don't construct this directly: `config/agent.ts` selects it via `stores.lucid({ ... })`
 * and the provider builds it, lazily importing `@adonisjs/lucid` only when the `lucid` store is chosen.
 */
export class LucidAgentStore
  extends LucidActionProposalStore
  implements AgentStore, ThreadTurnReader, ChatQueueStore
{
  private readonly autoCreateTables: boolean;
  private ready: Promise<void> | null = null;
  /**
   * Whether `agent_tool_call` has `call_id`, i.e. rows are keyed per message (#183). Always so when
   * the store provisions the schema itself; see {@link checkToolCallSchema} for when it is not.
   */
  private toolCallsScoped = true;
  /**
   * Whether `agent_message` / `agent_queued_message` have `sent_at`. Always so when the store
   * provisions the schema; see {@link checkToolCallSchema} for when it is not.
   */
  private sentAtColumns = true;
  /**
   * Whether `agent_token_usage` has the columns usage beyond agent turns writes (`feature`,
   * `provider`, the units, `metadata`). Always so when the store provisions the schema.
   */
  private ledgerColumns = true;
  /** Whether `agent_token_usage` has `counts_towards_quota`. As {@link ledgerColumns}. */
  private quotaFlagColumn = true;
  /** Whether `agent_run` has the timing columns (`queue_ms`, `model_ms`…). As {@link ledgerColumns}. */
  private runTimingColumns = true;
  /**
   * Row id of the newest tool call this process recorded, by `runId\0toolCallId`: lets the common
   * `updateToolCall` right after `recordToolCall` update the row by its primary key in one statement
   * instead of looking it up first. Bounded; a miss falls back to the lookup.
   */
  private readonly recordedToolCallRows = new Map<string, string>();

  constructor(
    private readonly db: LucidDatabaseLike,
    options: LucidAgentStoreOptions = {},
  ) {
    super(db, options, () => this.init());
    this.autoCreateTables = options.autoCreateTables ?? true;
  }

  /** The database this store writes to — what other Lucid-backed state (a channel store) shares. */
  get database(): LucidDatabaseLike {
    return this.db;
  }

  /** The database schema this store's tables live in, or `undefined` (the connection's current one). */
  get databaseSchema(): string | undefined {
    return this.schema;
  }

  private init(): Promise<void> {
    if (this.ready === null) {
      const ready = this.autoCreateTables
        ? ensureAgentTables(this.db, { schema: this.schema })
        : this.checkToolCallSchema();
      // A failed provisioning is not remembered: the next call tries again.
      ready.catch(() => {
        if (this.ready === ready) this.ready = null;
      });
      this.ready = ready;
    }
    return this.ready;
  }

  /**
   * Under `autoCreateTables: false` the app owns the schema, so it can boot this version before its
   * migration has added `agent_tool_call.call_id`. Rather than fail every tool call insert until then,
   * the store keeps the old layout — PK = the model's id, so the #183 collision is still possible —
   * and says so once, at startup.
   */
  private async checkToolCallSchema(): Promise<void> {
    this.sentAtColumns = await hasSentAtColumns(this.db, this.schema);
    if (!this.sentAtColumns) {
      console.warn(
        '[@adonis-agora/agent] agent_message has no sent_at column. With autoCreateTables off the ' +
          'schema is yours: add a migration that calls createAgentTables(). Until it runs, send times ' +
          '(sentAt) are not stored, and messageTimestamps labels messages with their created_at.',
      );
    }
    this.ledgerColumns = await hasLedgerColumns(this.db, this.schema);
    this.quotaFlagColumn = await hasQuotaFlagColumn(this.db, this.schema);
    if (!this.quotaFlagColumn) {
      console.warn(
        '[@adonis-agora/agent] agent_token_usage has no counts_towards_quota column. With autoCreateTables ' +
          'off the schema is yours: add a migration that calls createAgentTables(). Until it runs, every ' +
          'usage row counts towards the quota, countsTowardsQuota: false included.',
      );
    }
    this.runTimingColumns = await hasRunTimingColumns(this.db, this.schema);
    if (!this.ledgerColumns || !this.runTimingColumns) {
      console.warn(
        '[@adonis-agora/agent] agent_token_usage / agent_run lack the usage-ledger and run-timing ' +
          'columns. With autoCreateTables off the schema is yours: add a migration that calls ' +
          'createAgentTables(). Until it runs, usage rows are written without feature/units/metadata, ' +
          'usage without a thread is refused, and run timings are not stored.',
      );
    }
    this.toolCallsScoped = await hasToolCallIdColumn(this.db, this.schema);
    if (!this.toolCallsScoped) {
      console.warn(
        '[@adonis-agora/agent] agent_tool_call has no call_id column. With autoCreateTables off the ' +
          'schema is yours: add a migration that calls createAgentTables(). Until it runs, tool calls ' +
          'are stored as before, and a tool call id a provider repeats across runs can still collide.',
      );
    }
  }

  /**
   * Provision (or repair) the agent tables now. The agent provider calls this once as the app starts,
   * so no request — and no transaction a caller happens to have open — ever pays for DDL. Idempotent;
   * a no-op under `autoCreateTables: false`. Every other method still awaits it, which is what keeps
   * a store built by hand (no provider) working.
   */
  ensureSchema(): Promise<void> {
    return this.init();
  }

  async createThread(input: CreateThreadInput): Promise<ThreadSummary> {
    await this.init();
    const id = input.id ?? crypto.randomUUID();
    const now = Date.now();
    await this.db.table(this.tables.threads).insert({
      id,
      actor_ref: input.actor.id,
      tenant_ref: input.actor.tenantRef ?? null,
      title: input.title ?? 'New chat',
      // NOT NULL since the first schema: an empty string is "none pinned" (see `pinnedPersona`).
      persona: input.persona ?? '',
      transient: input.transient ? 1 : 0,
      pinned_at: null,
      summary: null,
      summary_message_count: 0,
      active_stream_id: null,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    });
    return {
      id,
      title: input.title ?? 'New chat',
      persona: pinnedPersona(input.persona),
      transient: input.transient ?? false,
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
    };
  }

  async getThread(threadId: string): Promise<ThreadDetail | null> {
    await this.init();
    const row = await this.db
      .from(this.tables.threads)
      .where('id', threadId)
      .whereNull('deleted_at')
      .first();
    if (row === null || row === undefined) return null;
    const messageRows = await inAppendOrder(
      this.db.from(this.tables.messages).where('thread_id', threadId),
      'asc',
    ).select('*');
    const messages = await this.withApprovals(messageRows.map(rowToMessage));
    const last = messages[messages.length - 1];
    return {
      ...threadRowToSummary(row, last?.content),
      messages,
    };
  }

  async loadThreadForTurn(query: ThreadTurnQuery): Promise<ThreadTurnPage | null> {
    await this.init();
    if (isPostgresStore(this.db)) {
      const columns = [...TURN_MESSAGE_COLUMNS, ...(this.sentAtColumns ? ['sent_at'] : [])];
      const windowColumns = ['seq', ...columns];
      const limit = query.messageLimit;
      const limitSql = limit !== undefined ? ` LIMIT ${Math.max(0, Math.trunc(limit))}` : '';
      const sql =
        `WITH t AS (SELECT "title", ` +
        `EXISTS (SELECT 1 FROM ${this.tablesSql.messages} m ` +
        `WHERE m."thread_id" = t."id" AND m."role" = 'assistant') AS "has_assistant" ` +
        `FROM ${this.tablesSql.threads} t WHERE t."id" = ? AND t."deleted_at" IS NULL LIMIT 1), ` +
        `w AS (SELECT ${windowColumns.map((column) => `w0."${column}"`).join(', ')} ` +
        `FROM ${this.tablesSql.messages} w0 WHERE w0."thread_id" = ? ` +
        `ORDER BY w0."seq" DESC, w0."created_at" DESC, w0."id" DESC${limitSql}), ` +
        `agg AS (SELECT COALESCE(json_agg(row_to_json(w) ORDER BY w."seq" ASC, w."created_at" ASC, w."id" ASC), '[]'::json) AS "messages" FROM w) ` +
        `SELECT t."title" AS "title", t."has_assistant" AS "has_assistant", agg."messages" AS "messages" ` +
        `FROM t CROSS JOIN agg`;
      const rows = rowsOf(
        await this.db.rawQuery(portableSql(this.db, sql), [query.threadId, query.threadId]),
      );
      const row = rows[0];
      if (row === undefined) return null;
      const rawMessages =
        typeof row.messages === 'string' ? JSON.parse(row.messages) : row.messages;
      return {
        title: String(row.title),
        hasAssistantMessage: row.has_assistant === true || Number(row.has_assistant) > 0,
        messages: Array.isArray(rawMessages)
          ? rawMessages.map((message) => rowToMessage(message as Record<string, unknown>))
          : [],
      };
    }
    // The thread row and whether it has an assistant message in one statement: one read instead
    // of a SELECT for the thread, another for the assistant check, then the window below.
    const rows = rowsOf(
      await this.db.rawQuery(
        portableSql(
          this.db,
          `SELECT t."title" AS "title", ` +
            `EXISTS (SELECT 1 FROM ${this.tablesSql.messages} m ` +
            `WHERE m."thread_id" = t."id" AND m."role" = 'assistant') AS "has_assistant" ` +
            `FROM ${this.tablesSql.threads} t ` +
            `WHERE t."id" = ? AND t."deleted_at" IS NULL LIMIT 1`,
        ),
        [query.threadId],
      ),
    );
    const row = rows[0];
    if (row === undefined) return null;
    return {
      title: String(row.title),
      hasAssistantMessage: row.has_assistant === true || Number(row.has_assistant) > 0,
      messages: await this.loadTurnWindow(query.threadId, query.messageLimit),
    };
  }

  /**
   * The newest `limit` messages, oldest-first, projected to the columns a model turn reads. The
   * bound is the database's: a `limit` on rows ordered newest-first, so a long thread's older rows
   * are never materialized at all.
   */
  private async loadTurnWindow(
    threadId: string,
    limit: number | undefined,
  ): Promise<StoredMessage[]> {
    if (limit !== undefined && limit <= 0) return [];
    const query = inAppendOrder(
      this.db.from(this.tables.messages).where('thread_id', threadId),
      'desc',
    );
    if (limit !== undefined) query.limit(limit);
    const rows = await query.select(
      ...TURN_MESSAGE_COLUMNS,
      ...(this.sentAtColumns ? ['sent_at'] : []),
    );
    return rows.reverse().map(rowToMessage);
  }

  async getThreadActorRef(threadId: string): Promise<string | null> {
    await this.init();
    const row = await this.db
      .from(this.tables.threads)
      .where('id', threadId)
      .whereNull('deleted_at')
      .first();
    if (row === null || row === undefined) return null;
    return String(row.actor_ref);
  }

  async listThreadsInScope(
    actorRef: string,
    scope: StoreTenantScope,
    limit = 50,
  ): Promise<ThreadSummary[]> {
    await this.init();
    const tenant = tenantPredicate(scope);
    const rows = rowsOf(
      await this.db.rawQuery(
        portableSql(
          this.db,
          `SELECT * FROM ${this.tablesSql.threads} WHERE "actor_ref" = ? AND "transient" = 0 ` +
            `AND "deleted_at" IS NULL AND ${tenant.sql} ORDER BY "updated_at" DESC LIMIT ${Math.max(1, Math.trunc(limit))}`,
        ),
        [actorRef, ...tenant.bindings],
      ),
    );
    return rows.map((row) => threadRowToSummary(row));
  }

  async getThreadTenantRef(threadId: string): Promise<{ tenantRef: string | null } | null> {
    await this.init();
    const row = await this.db
      .from(this.tables.threads)
      .where('id', threadId)
      .whereNull('deleted_at')
      .first();
    if (row === null || row === undefined) return null;
    return {
      tenantRef:
        row.tenant_ref === null || row.tenant_ref === undefined ? null : String(row.tenant_ref),
    };
  }

  async getRunTenantRef(runId: string): Promise<{ tenantRef: string | null } | null> {
    await this.init();
    const row = await this.db.from(this.tables.runs).where('id', runId).first();
    if (row === null || row === undefined) return null;
    return {
      tenantRef:
        row.tenant_ref === null || row.tenant_ref === undefined ? null : String(row.tenant_ref),
    };
  }

  async listThreads(actorRef: string, limit = 50): Promise<ThreadSummary[]> {
    await this.init();
    const rows = await this.db
      .from(this.tables.threads)
      .where('actor_ref', actorRef)
      .where('transient', 0)
      .whereNull('deleted_at')
      .orderBy('updated_at', 'desc')
      .limit(limit)
      .select('*');
    return rows.map((row) => threadRowToSummary(row));
  }

  async promoteThread(threadId: string): Promise<void> {
    await this.init();
    await this.db
      .from(this.tables.threads)
      .where('id', threadId)
      .where('transient', 1)
      .update({ transient: 0, updated_at: Date.now() });
  }

  async softDeleteThread(threadId: string): Promise<void> {
    await this.init();
    await this.db
      .from(this.tables.threads)
      .where('id', threadId)
      .update({ deleted_at: Date.now() });
  }

  async forkThread(
    threadId: string,
    fromMessageId: string,
    options: ForkThreadOptions = {},
  ): Promise<ThreadSummary> {
    await this.init();
    return withStoreTransaction(this.db, async (trx) => {
      const source = await trx.from(this.tables.threads).where('id', threadId).first();
      if (source === null || source === undefined) {
        throw new Error(`thread ${threadId} not found`);
      }
      const messageRows = await inAppendOrder(
        trx.from(this.tables.messages).where('thread_id', threadId),
        'asc',
      ).select('*');
      const cutoff = messageRows.findIndex((m) => String(m.id) === fromMessageId);
      const kept = cutoff >= 0 ? messageRows.slice(0, cutoff + 1) : messageRows;

      const id = crypto.randomUUID();
      const now = Date.now();
      const title = String(source.title);
      const persona = pinnedPersona(source.persona);
      await trx.table(this.tables.threads).insert({
        id,
        actor_ref: options.actorRef ?? source.actor_ref,
        tenant_ref:
          options.tenantRef !== undefined ? options.tenantRef : (source.tenant_ref ?? null),
        title,
        persona: persona ?? '',
        transient: 0,
        pinned_at: null,
        summary: null,
        summary_message_count: 0,
        active_stream_id: null,
        model: source.model ?? null,
        default_agent: source.default_agent ?? null,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      });
      // New message ids: the message PK is unique, so a fork copies content under fresh ids.
      // Written in batches (one statement per run of same-shaped rows) inside the same transaction.
      await insertRows(
        trx,
        this.tables.messages,
        kept.map((m, index) => ({
          id: crypto.randomUUID(),
          // Numbered afresh in the order just read, so the copy reads back in the original's order.
          seq: index + 1,
          thread_id: id,
          role: m.role,
          content: m.content,
          tool_calls: m.tool_calls ?? null,
          tool_results: m.tool_results ?? null,
          attachments: m.attachments ?? null,
          follow_ups: m.follow_ups ?? null,
          usage: m.usage ?? null,
          persona: m.persona ?? null,
          reasoning: m.reasoning ?? null,
          reasoning_ms: m.reasoning_ms ?? null,
          ui: m.ui ?? null,
          action_proposal_outcome: m.action_proposal_outcome ?? null,
          ...(typeof m.agent_name === 'string' ? { agent_name: m.agent_name } : {}),
          ...(m.sent_at !== null && m.sent_at !== undefined ? { sent_at: toInt(m.sent_at) } : {}),
          created_at: toInt(m.created_at),
        })),
      );
      return {
        id,
        title,
        persona,
        transient: false,
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
      };
    });
  }

  async setTitle(threadId: string, title: string): Promise<void> {
    await this.init();
    await this.db
      .from(this.tables.threads)
      .where('id', threadId)
      .update({ title, updated_at: Date.now() });
  }

  async updateThread(threadId: string, patch: UpdateThreadInput): Promise<void> {
    await this.init();
    const update: Record<string, unknown> = { updated_at: Date.now() };
    if (patch.title !== undefined) update.title = patch.title;
    if (patch.model !== undefined) update.model = patch.model;
    if (patch.defaultAgent !== undefined) update.default_agent = patch.defaultAgent;
    if (patch.persona !== undefined) update.persona = patch.persona ?? '';
    await this.db.from(this.tables.threads).where('id', threadId).update(update);
  }

  async defaultAgentForThread(threadId: string): Promise<string | null> {
    await this.init();
    const row = await this.db.from(this.tables.threads).where('id', threadId).first();
    return typeof row?.default_agent === 'string' ? row.default_agent : null;
  }

  async modelForThread(threadId: string): Promise<string | null> {
    await this.init();
    const row = await this.db.from(this.tables.threads).where('id', threadId).first();
    return typeof row?.model === 'string' ? row.model : null;
  }

  async personaForThread(threadId: string): Promise<string | null> {
    await this.init();
    const row = await this.db.from(this.tables.threads).where('id', threadId).first();
    return pinnedPersona(row?.persona);
  }

  async clearActiveStream(threadId: string, runId: string): Promise<void> {
    await this.init();
    await this.db
      .from(this.tables.threads)
      .where('id', threadId)
      .where('active_stream_id', runId)
      .update({ active_stream_id: null });
  }

  async setActiveStream(threadId: string, runId: string | null): Promise<void> {
    await this.init();
    await this.db
      .from(this.tables.threads)
      .where('id', threadId)
      .update({ active_stream_id: runId });
  }

  // ── Chat queue (ChatQueueStore) ────────────────────────────────────────────

  async activeRunForThread(threadId: string): Promise<string | null> {
    await this.init();
    const row = await this.db.from(this.tables.threads).where('id', threadId).first();
    return typeof row?.active_stream_id === 'string' ? row.active_stream_id : null;
  }

  async threadHeldByRun(runId: string): Promise<string | null> {
    await this.init();
    const row = await this.db
      .from(this.tables.threads)
      .where('active_stream_id', runId)
      .whereNull('deleted_at')
      .first();
    return row === null || row === undefined ? null : String(row.id);
  }

  /**
   * Compare-and-set, as two conditional updates rather than one `OR` (the structural query builder
   * has no `orWhere`): free → `runId`; else held by `runId` or `replacing` → `runId`. Each statement
   * is atomic and re-checks its own predicate under the row lock, so of two racing claims exactly
   * one matches.
   */
  async claimActiveStream(
    threadId: string,
    runId: string,
    options: { replacing?: string } = {},
  ): Promise<boolean> {
    await this.init();
    const free = await this.db
      .from(this.tables.threads)
      .where('id', threadId)
      .whereNull('active_stream_id')
      .update({ active_stream_id: runId });
    if (affectedRows(free) > 0) {
      return true;
    }
    const holders = options.replacing !== undefined ? [runId, options.replacing] : [runId];
    const handed = await this.db
      .from(this.tables.threads)
      .where('id', threadId)
      .whereIn('active_stream_id', holders)
      .update({ active_stream_id: runId });
    if (affectedRows(handed) > 0) {
      return true;
    }
    // Zero can still be a win: a MySQL connection without FOUND_ROWS reports CHANGED rows, and
    // re-claiming a thread this run already holds changes nothing. The row says who holds it now.
    const held = await this.db.from(this.tables.threads).where('id', threadId).first();
    return held !== null && held !== undefined && held.active_stream_id === runId;
  }

  async releaseActiveStream(threadId: string, runId: string): Promise<boolean> {
    await this.init();
    const released = await this.db
      .from(this.tables.threads)
      .where('id', threadId)
      .where('active_stream_id', runId)
      .update({ active_stream_id: null });
    return affectedRows(released) > 0;
  }

  async enqueueMessage(input: EnqueueMessageInput): Promise<QueuedMessage> {
    await this.init();
    const id = crypto.randomUUID();
    const now = Date.now();
    await withStoreTransaction(this.db, async (trx) => {
      const rows = await trx
        .from(this.tables.queuedMessages)
        .where('thread_id', input.threadId)
        .select('position');
      const positions = rows.map((row) => toInt(row.position));
      // The head takes `min - 1` and the tail `max + 1`, so nothing already waiting is rewritten.
      const position =
        positions.length === 0
          ? 0
          : input.at === 'head'
            ? Math.min(...positions) - 1
            : Math.max(...positions) + 1;
      await trx.table(this.tables.queuedMessages).insert({
        id,
        thread_id: input.threadId,
        actor: safeJson(input.actor) ?? '{}',
        content: input.content,
        attachments:
          input.attachments !== undefined && input.attachments.length > 0
            ? safeJson(input.attachments)
            : null,
        agent_name: input.agentName ?? null,
        persona: input.persona ?? null,
        model: input.model ?? null,
        page_context: input.pageContext !== undefined ? safeJson(input.pageContext) : null,
        ui_capabilities: input.uiCapabilities !== undefined ? safeJson(input.uiCapabilities) : null,
        host_context: input.hostContext !== undefined ? safeJson(input.hostContext) : null,
        ...this.sentAtColumn(input.sentAt),
        interrupt: input.interrupt === true ? 1 : 0,
        position,
        created_at: now,
        updated_at: now,
      });
    });
    const stored = await this.getQueuedMessage(id);
    if (stored === null) {
      throw new Error(`queued message ${id} vanished after insert`);
    }
    return stored;
  }

  async listQueue(threadId: string): Promise<QueuedMessage[]> {
    await this.init();
    const rows = await this.db
      .from(this.tables.queuedMessages)
      .where('thread_id', threadId)
      .orderBy('position', 'asc')
      .select('*');
    return rows.map(queuedMessageFromRow);
  }

  async getQueuedMessage(id: string): Promise<QueuedMessage | null> {
    await this.init();
    const row = await this.db.from(this.tables.queuedMessages).where('id', id).first();
    return row === null || row === undefined ? null : queuedMessageFromRow(row);
  }

  async updateQueuedMessage(id: string, patch: QueuedMessagePatch): Promise<QueuedMessage | null> {
    await this.init();
    const update: Record<string, unknown> = { updated_at: Date.now() };
    if (patch.content !== undefined) update.content = patch.content;
    if (patch.attachments !== undefined) {
      update.attachments =
        patch.attachments === null || patch.attachments.length === 0
          ? null
          : safeJson(patch.attachments);
    }
    if (patch.interrupt !== undefined) update.interrupt = patch.interrupt ? 1 : 0;
    const updated = await this.db.from(this.tables.queuedMessages).where('id', id).update(update);
    return affectedRows(updated) > 0 ? this.getQueuedMessage(id) : null;
  }

  async moveQueuedMessage(id: string, index: number): Promise<boolean> {
    await this.init();
    return withStoreTransaction(this.db, async (trx) => {
      const target = await trx.from(this.tables.queuedMessages).where('id', id).first();
      if (target === null || target === undefined) {
        return false;
      }
      const rows = await trx
        .from(this.tables.queuedMessages)
        .where('thread_id', String(target.thread_id))
        .orderBy('position', 'asc')
        .select('id');
      const order = rows.map((row) => String(row.id)).filter((rowId) => rowId !== id);
      order.splice(Math.max(0, Math.min(order.length, Math.trunc(index))), 0, id);
      // A move rewrites the whole run order as `0..n-1`.
      for (const [position, rowId] of order.entries()) {
        await trx.from(this.tables.queuedMessages).where('id', rowId).update({ position });
      }
      return true;
    });
  }

  /** A conditional delete: `false` when the row was already gone (a drain lost its head). */
  async removeQueuedMessage(id: string): Promise<boolean> {
    await this.init();
    const removed = await this.db.from(this.tables.queuedMessages).where('id', id).delete();
    return affectedRows(removed) > 0;
  }

  async clearQueue(threadId: string): Promise<number> {
    await this.init();
    const removed = await this.db
      .from(this.tables.queuedMessages)
      .where('thread_id', threadId)
      .delete();
    return affectedRows(removed);
  }

  async queuePause(threadId: string): Promise<QueuePause | null> {
    await this.init();
    const row = await this.db.from(this.tables.threads).where('id', threadId).first();
    return parseJson<QueuePause>(row?.queue_pause) ?? null;
  }

  async setQueuePause(threadId: string, pause: QueuePause | null): Promise<void> {
    await this.init();
    await this.db
      .from(this.tables.threads)
      .where('id', threadId)
      .update({ queue_pause: pause === null ? null : safeJson(pause) });
  }

  async appendMessage(input: AppendMessageInput): Promise<StoredMessage> {
    await this.init();
    const id = crypto.randomUUID();
    const now = Date.now();
    const sentAt = this.sentAtColumn(input.sentAt).sent_at;
    // The next `seq` and the row in one `INSERT … SELECT MAX(seq) + 1`, like the token-frame sink:
    // one statement instead of a SELECT then an INSERT. `MAX` over no rows is NULL → seq 1. Two
    // appends racing on ONE thread can still draw the same number (as they could before): the turn
    // loop never does that, and the tie then falls back to `created_at`, `id`.
    const columns = [
      'id',
      'seq',
      'thread_id',
      'role',
      'content',
      'tool_calls',
      'tool_results',
      'attachments',
      'follow_ups',
      'usage',
      'persona',
      'run_id',
      // Only when set: a detached sub-agent's answer is the one message that carries it, so a
      // database whose `agent_name` column has not been added yet keeps every other write working.
      ...(input.agentName !== undefined ? ['agent_name'] : []),
      'reasoning',
      'reasoning_ms',
      'ui',
      'action_proposal_outcome',
      ...(sentAt !== undefined ? ['sent_at'] : []),
      'created_at',
    ];
    const values: unknown[] = [
      id,
      input.threadId,
      input.role,
      input.content,
      safeJson(input.toolCalls),
      safeJson(input.toolResults),
      safeJson(input.attachments),
      safeJson(input.followUps),
      safeJson(input.usage),
      input.persona ?? null,
      input.runId ?? null,
      ...(input.agentName !== undefined ? [input.agentName] : []),
      input.reasoning ?? null,
      input.reasoningMs ?? null,
      safeJson(input.ui),
      input.actionProposalOutcome !== undefined
        ? canonicalActionProposalJson(input.actionProposalOutcome)
        : null,
      ...(sentAt !== undefined ? [sentAt] : []),
      now,
    ];
    const quoted = columns.map((column) => `"${column}"`).join(', ');
    const selectList: string[] = [];
    const bindings: unknown[] = [];
    let next = 0;
    for (const column of columns) {
      if (column === 'seq') {
        selectList.push('__SEQ__');
      } else {
        selectList.push('?');
        bindings.push(values[next]);
        next += 1;
      }
    }
    if (isPostgresStore(this.db)) {
      // One statement writes the message and advances the thread's `updated_at`.
      const cteSelect = selectList.map((value) => (value === '__SEQ__' ? 'n."seq"' : value));
      await this.db.rawQuery(
        portableSql(
          this.db,
          `WITH n AS (SELECT COALESCE(MAX("seq"), 0) + 1 AS "seq" ` +
            `FROM ${this.tablesSql.messages} WHERE "thread_id" = ?), ` +
            `ins AS (INSERT INTO ${this.tablesSql.messages} (${quoted}) ` +
            `SELECT ${cteSelect.join(', ')} FROM n RETURNING 1) ` +
            `UPDATE ${this.tablesSql.threads} SET "updated_at" = ? WHERE "id" = ?`,
        ),
        [input.threadId, ...bindings, now, input.threadId],
      );
    } else {
      const normalSelect = selectList.map((value) =>
        value === '__SEQ__' ? 'COALESCE(MAX("seq"), 0) + 1' : value,
      );
      await this.db.rawQuery(
        portableSql(
          this.db,
          `INSERT INTO ${this.tablesSql.messages} (${quoted}) ` +
            `SELECT ${normalSelect.join(', ')} FROM ${this.tablesSql.messages} WHERE "thread_id" = ?`,
        ),
        [...bindings, input.threadId],
      );
      // Keep the thread's `updated_at` in step so list ordering reflects the latest activity.
      await this.db
        .from(this.tables.threads)
        .where('id', input.threadId)
        .update({ updated_at: now });
    }
    return {
      id,
      role: input.role,
      content: input.content,
      createdAt: new Date(now).toISOString(),
      ...(input.toolCalls !== undefined ? { toolCalls: input.toolCalls } : {}),
      ...(input.toolResults !== undefined ? { toolResults: input.toolResults } : {}),
      ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
      ...(input.followUps !== undefined ? { followUps: input.followUps } : {}),
      ...(input.usage !== undefined ? { usage: input.usage } : {}),
      ...(input.persona !== undefined ? { persona: input.persona } : {}),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.agentName !== undefined ? { agentName: input.agentName } : {}),
      ...(input.reasoning !== undefined ? { reasoning: input.reasoning } : {}),
      ...(input.reasoningMs !== undefined ? { reasoningMs: input.reasoningMs } : {}),
      ...(input.ui !== undefined ? { ui: input.ui } : {}),
      ...(input.actionProposalOutcome !== undefined
        ? { actionProposalOutcome: snapshotActionProposal(input.actionProposalOutcome) }
        : {}),
      ...(input.sentAt !== undefined && this.sentAtColumns ? { sentAt: input.sentAt } : {}),
    };
  }

  /**
   * `{ sent_at }` for an insert, only when there is one to write and the column exists — a database
   * whose `sent_at` has not been added yet (`autoCreateTables: false`) keeps every write working.
   */
  private sentAtColumn(sentAt: string | undefined): { sent_at?: number } {
    if (sentAt === undefined || !this.sentAtColumns) return {};
    const at = Date.parse(sentAt);
    return Number.isFinite(at) ? { sent_at: at } : {};
  }

  async setMessageUi(messageId: string, ui: AgentUiComponent[]): Promise<void> {
    await this.init();
    await this.db
      .from(this.tables.messages)
      .where('id', messageId)
      .update({ ui: safeJson(ui) });
  }

  async setMessageToolResults(messageId: string, results: ToolResult[]): Promise<void> {
    await this.init();
    await this.db
      .from(this.tables.messages)
      .where('id', messageId)
      .update({ tool_results: safeJson(results) });
  }

  async truncateFrom(threadId: string, messageId: string): Promise<void> {
    await this.init();
    await withStoreTransaction(this.db, async (trx) => {
      const rows = await inAppendOrder(
        trx.from(this.tables.messages).where('thread_id', threadId),
        'asc',
      ).select('id');
      const cutoff = rows.findIndex((m) => String(m.id) === messageId);
      if (cutoff < 0) return;
      const doomed = rows.slice(cutoff).map((m) => String(m.id));
      // Delete tool calls explicitly (works on SQLite without FK cascade), then the messages. A slice
      // of ids per statement rather than two statements per message: same rows gone, same
      // transaction, a bounded number of round trips however long the dropped tail is.
      for (const ids of inChunks(doomed)) {
        await trx.from(this.tables.toolCalls).whereIn('message_id', ids).delete();
      }
      for (const ids of inChunks(doomed)) {
        await trx.from(this.tables.messages).whereIn('id', ids).delete();
      }
    });
  }

  /**
   * Of `mediaIds`, the ones a surviving message — or one waiting in a thread's queue — in one of this
   * actor's threads still carries.
   *
   * The match on the attachment's `mediaId` runs here rather than in SQL: the column is JSON text,
   * and every dialect this store targets spells "an array element with this field" differently
   * while none of them could use an index for it. The scan is bounded by ONE actor's
   * attachment-bearing messages.
   * Soft-deleted threads are included: their messages survive, so what they point at is still
   * reachable from stored state.
   */
  async referencedMediaIds(actorRef: string, mediaIds: readonly string[]): Promise<string[]> {
    if (mediaIds.length === 0) {
      return [];
    }
    await this.init();
    const threads = await this.db
      .from(this.tables.threads)
      .where('actor_ref', actorRef)
      .select('id');
    if (threads.length === 0) {
      return [];
    }
    const rows = await this.db
      .from(this.tables.messages)
      .whereIn(
        'thread_id',
        threads.map((thread) => String(thread.id)),
      )
      .where('attachments', 'is not', null)
      .select('attachments');
    // A message waiting in a thread's queue has been sent and not yet run: what it carries is in use.
    const queued = await this.db
      .from(this.tables.queuedMessages)
      .whereIn(
        'thread_id',
        threads.map((thread) => String(thread.id)),
      )
      .where('attachments', 'is not', null)
      .select('attachments');
    const wanted = new Set(mediaIds);
    const found = new Set<string>();
    for (const row of [...rows, ...queued]) {
      for (const attachment of parseJson<MessageAttachment[]>(row.attachments) ?? []) {
        if (wanted.has(attachment.mediaId)) {
          found.add(attachment.mediaId);
        }
      }
    }
    return [...wanted].filter((mediaId) => found.has(mediaId));
  }

  async recordToolCall(input: RecordToolCallInput): Promise<void> {
    await this.init();
    const rowId = this.toolCallsScoped
      ? toolCallRowId(input.toolCallId, input.messageId)
      : input.toolCallId;
    await this.db.table(this.tables.toolCalls).insert({
      ...(this.toolCallsScoped ? { id: rowId, call_id: input.toolCallId } : { id: rowId }),
      message_id: input.messageId,
      proposal_id: input.proposalId ?? null,
      tool_name: input.toolName,
      tool_type: input.toolType,
      input: safeJson(input.input),
      output: null,
      status: input.status,
      executed_by_ref: null,
      execution_ms: null,
      error: null,
      run_id: input.runId ?? null,
      created_at: Date.now(),
      executed_at: null,
      approver: input.approver ?? null,
      confirmation: input.confirmation !== undefined ? JSON.stringify(input.confirmation) : null,
      expires_at: input.expiresAt !== undefined ? Date.parse(input.expiresAt) : null,
      remember: null,
      decided_via: null,
    });
    if (input.runId !== undefined) {
      if (this.recordedToolCallRows.size >= 1024) {
        const oldest = this.recordedToolCallRows.keys().next().value;
        if (oldest !== undefined) this.recordedToolCallRows.delete(oldest);
      }
      this.recordedToolCallRows.set(`${input.runId}\u0000${input.toolCallId}`, rowId);
    }
  }

  async updateToolCall(input: UpdateToolCallInput): Promise<void> {
    await this.init();
    const patch: Record<string, unknown> = { status: input.status };
    if (input.output !== undefined) patch.output = safeJson(input.output);
    if (input.error !== undefined) patch.error = input.error;
    if (input.executionMs !== undefined) patch.execution_ms = input.executionMs;
    if (input.executedByRef !== undefined) patch.executed_by_ref = input.executedByRef;
    if (input.remember !== undefined) patch.remember = input.remember ? 1 : 0;
    if (input.decidedVia !== undefined) patch.decided_via = input.decidedVia;
    if (input.status === 'executed' || input.status === 'failed') patch.executed_at = Date.now();
    const cached =
      input.runId !== undefined
        ? this.recordedToolCallRows.get(`${input.runId}\u0000${input.toolCallId}`)
        : undefined;
    if (cached !== undefined) {
      // Recorded by this store in this run: that row is the newest for the call, so update it
      // directly. A row deleted since (a truncated tail) affects nothing, as the lookup did.
      await this.db.from(this.tables.toolCalls).where('id', cached).update(patch);
      return;
    }
    // Only the row's key is read: the update never needs the call's input/output payloads.
    const row = await this.findToolCall(input.toolCallId, input.runId, ['id']);
    if (row === null) return;
    await this.db.from(this.tables.toolCalls).where('id', String(row.id)).update(patch);
  }

  /**
   * The row of the call the model named `toolCallId`: the newest one `runId` recorded, or without a
   * run the newest one overall. Newest is the live one: a run's steps are sequential, so when a step
   * settles its call, a repeat of the id in an earlier step has already settled. Falls back to a row
   * from before `call_id` existed, whose PK is the bare model id, unless it belongs to another run.
   */
  private async findToolCall(
    toolCallId: string,
    runId?: string,
    columns: readonly string[] = ['*'],
  ): Promise<Record<string, unknown> | null> {
    const table = this.tables.toolCalls;
    if (this.toolCallsScoped) {
      const query = this.db.from(table).where('call_id', toolCallId);
      if (runId !== undefined) query.where('run_id', runId);
      const [newest] = await query
        .orderBy('created_at', 'desc')
        .limit(1)
        .select(...columns);
      if (newest !== undefined) return newest;
    }
    const bare = this.db.from(table).where('id', toolCallId);
    if (this.toolCallsScoped) bare.whereNull('call_id');
    const row = await bare.first();
    if (row === null || row === undefined) return null;
    return runId === undefined || row.run_id == null || String(row.run_id) === runId ? row : null;
  }

  /** Attach, per message, the approval record of every call on it a policy put to a person. */
  private async withApprovals(messages: StoredMessage[]): Promise<StoredMessage[]> {
    if (messages.length === 0) return messages;
    // Only calls a policy put to a person carry an `approver` (every other one maps to no approval
    // record, see `toolCallApprovalFromRow`), so the rest are left in the database rather than read
    // — input and output payloads included — on every thread open.
    const rows = await this.db
      .from(this.tables.toolCalls)
      .whereIn(
        'message_id',
        messages.map((message) => message.id),
      )
      .where('approver', 'is not', null)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .select('*');
    const byMessage = new Map<string, ToolCallApproval[]>();
    for (const call of rows) {
      const approval = toolCallApprovalFromRow(approvalColumns(call));
      if (approval === null) continue;
      const list = byMessage.get(String(call.message_id)) ?? [];
      list.push(approval);
      byMessage.set(String(call.message_id), list);
    }
    return messages.map((message) => {
      const approvals = byMessage.get(message.id);
      return approvals === undefined ? message : { ...message, approvals };
    });
  }

  async rememberedApprovals(threadId: string): Promise<string[]> {
    await this.init();
    const scope = await this.getThreadActionProposalScope(threadId);
    if (!scope) return [];
    const names = new Set(await this.rememberedActionProposalTools(scope));
    // Joined through the thread's messages in one statement, rather than reading every message id of
    // the thread and sending them all back as an `IN (…)` list — a long thread made that list (and
    // its bind parameters) grow with every turn.
    const rows = rowsOf(
      await this.db.rawQuery(
        portableSql(
          this.db,
          `SELECT c."tool_name" AS tool_name FROM ${this.tablesSql.toolCalls} c ` +
            `INNER JOIN ${this.tablesSql.messages} m ON m."id" = c."message_id" ` +
            `WHERE m."thread_id" = ? AND c."remember" = 1`,
        ),
        [threadId],
      ),
    );
    for (const row of rows) names.add(String(row.tool_name));
    return [...names];
  }

  async toolCallApproval(
    toolCallId: string,
    runId?: string,
  ): Promise<ToolCallApprovalState | null> {
    await this.init();
    const row = await this.findToolCall(toolCallId, runId);
    if (row === null) return null;
    return {
      status: String(row.status) as ToolCallStatus,
      approver: typeof row.approver === 'string' ? row.approver : null,
      expiresAt:
        row.expires_at !== null && row.expires_at !== undefined
          ? new Date(toInt(row.expires_at)).toISOString()
          : null,
    };
  }

  async threadOfMessage(messageId: string): Promise<string | null> {
    await this.init();
    const row = await this.db.from(this.tables.messages).where('id', messageId).first();
    return row === null || row === undefined ? null : String(row.thread_id);
  }

  async setMessageFeedback(messageId: string, feedback: MessageFeedback | null): Promise<void> {
    await this.init();
    await this.db
      .from(this.tables.messages)
      .where('id', messageId)
      .update({ feedback: safeJson(feedback) });
  }

  async toolCallInput(toolCallId: string, runId?: string): Promise<unknown> {
    await this.init();
    const row = await this.findToolCall(toolCallId, runId);
    if (row === null) return null;
    return parseJson<unknown>(row.input) ?? null;
  }

  async getToolCallRunId(toolCallId: string): Promise<string | null> {
    await this.init();
    const row = await this.findToolCall(toolCallId);
    if (row === null || row.run_id == null) return null;
    return String(row.run_id);
  }

  async toolCallOutcomes(toolCallIds: string[]): Promise<ToolCallOutcome[]> {
    if (toolCallIds.length === 0) return [];
    await this.init();
    const table = this.tables.toolCalls;
    const columns = ['id', 'status', 'output', 'error', 'created_at'];
    const rows = this.toolCallsScoped
      ? [
          // A row from before `call_id` existed, whose PK is the model's id — older than any other.
          ...(await this.db
            .from(table)
            .whereIn('id', toolCallIds)
            .whereNull('call_id')
            .select(...columns, 'call_id')),
          ...(await this.db
            .from(table)
            .whereIn('call_id', toolCallIds)
            .orderBy('created_at', 'asc')
            .select(...columns, 'call_id')),
        ]
      : // The old layout (see `checkToolCallSchema`): the PK is the model's id.
        await this.db
          .from(table)
          .whereIn('id', toolCallIds)
          .select(...columns);
    // One outcome per id: when two responses were handed the same id, the newest call's.
    const newest = new Map<string, Record<string, unknown>>();
    for (const row of rows) newest.set(toolCallIdOfRow(row), row);
    return [...newest.entries()].map(([id, row]) => {
      const output = parseJson<unknown>(row.output);
      return {
        id,
        status: String(row.status) as ToolCallStatus,
        ...(output !== undefined && output !== null ? { output } : {}),
        ...(typeof row.error === 'string' ? { error: row.error } : {}),
      };
    });
  }

  async failUnsettledToolCalls(runId: string, error: string): Promise<number> {
    await this.init();
    const updated = await this.db
      .from(this.tables.toolCalls)
      .where('run_id', runId)
      .where('status', 'pending_approval')
      .update({ status: 'failed', error });
    const count = Array.isArray(updated) ? updated[0] : updated;
    return typeof count === 'number' ? count : Number(count ?? 0);
  }

  async recordUsage(input: RecordUsageInput): Promise<void> {
    await this.init();
    await this.db.table(this.tables.tokenUsage).insert({
      id: crypto.randomUUID(),
      thread_id: input.threadId ?? null,
      actor_ref: input.actorRef,
      message_id: input.messageId ?? null,
      model_id: input.modelId,
      purpose: input.purpose,
      input_tokens: input.usage.inputTokens,
      output_tokens: input.usage.outputTokens,
      cache_write_tokens: input.usage.cacheWriteTokens ?? null,
      cache_read_tokens: input.usage.cacheReadTokens ?? null,
      cost_usd: input.costUsd ?? null,
      cost_source: input.costUsd !== undefined ? (input.costSource ?? 'provider') : null,
      run_id: input.runId ?? null,
      created_at: Date.now(),
      ...(this.ledgerColumns
        ? {
            feature: input.feature ?? null,
            provider: input.provider ?? null,
            tenant_ref: input.tenantRef ?? null,
            audio_seconds: input.audioSeconds ?? null,
            characters: input.characters ?? null,
            requests: input.requests ?? null,
            metadata: input.metadata !== undefined ? JSON.stringify(input.metadata) : null,
          }
        : {}),
      ...(this.quotaFlagColumn
        ? { counts_towards_quota: input.countsTowardsQuota === false ? 0 : 1 }
        : {}),
    });
  }

  async recordGenuiCalls(rows: readonly RecordGenuiCallInput[]): Promise<void> {
    if (rows.length === 0) return;
    await this.init();
    await withStoreTransaction(this.db, async (trx) => {
      const ids = rows.map((row) => row.toolCallId);
      // A call recorded again (a replayed step) replaces its row.
      await trx.from(this.tables.genuiCalls).whereIn('id', ids).delete();
      await insertRows(
        trx,
        this.tables.genuiCalls,
        rows.map((row) => ({
          id: row.toolCallId,
          run_id: row.runId,
          thread_id: row.threadId,
          actor_ref: row.actorRef,
          agent_name: row.agentName ?? null,
          step: row.step,
          tool_name: row.toolName,
          channel: row.channel,
          mode: row.mode,
          model_id: row.modelId,
          attempt: row.attempt,
          outcome: row.outcome,
          validity: row.validity,
          error_category: row.errorCategory ?? null,
          error_message: row.errorMessage ?? null,
          input_tokens: row.inputTokens,
          output_tokens: row.outputTokens,
          cost_usd: row.costUsd ?? null,
          cost_source: row.costUsd !== undefined ? (row.costSource ?? null) : null,
          first_frame_ms: row.firstFrameMs ?? null,
          complete_frame_ms: row.completeFrameMs ?? null,
          payload_bytes: row.payloadBytes,
          payload: row.payload ?? null,
          created_at: Date.now(),
        })),
      );
    });
  }

  async recordRunStart(input: RecordRunStartInput): Promise<void> {
    await this.init();
    await this.db.table(this.tables.runs).insert({
      id: input.runId,
      thread_id: input.threadId,
      agent_name: input.agentName ?? null,
      parent_run_id: input.parentRunId ?? null,
      actor_ref: input.actor.id,
      tenant_ref: input.actor.tenantRef ?? null,
      status: 'running',
      started_at: Date.now(),
      finished_at: null,
      step_count: 0,
      input_tokens: 0,
      output_tokens: 0,
      cost_usd: null,
      error: null,
      durable: input.durable ? 1 : 0,
      ...(this.runTimingColumns && input.queueMs !== undefined
        ? { queue_ms: Math.max(0, Math.round(input.queueMs)) }
        : {}),
    });
  }

  async getRunActorRef(runId: string): Promise<string | null> {
    await this.init();
    const row = await this.db.from(this.tables.runs).where('id', runId).first();
    if (row === null || row === undefined) return null;
    return String(row.actor_ref);
  }

  async recordRunEnd(input: RecordRunEndInput): Promise<void> {
    await this.init();
    const patch: Record<string, unknown> = {
      status: input.status,
      finished_at: input.finishedAt ?? Date.now(),
    };
    if (input.stepCount !== undefined) patch.step_count = input.stepCount;
    if (input.inputTokens !== undefined) patch.input_tokens = input.inputTokens;
    if (input.outputTokens !== undefined) patch.output_tokens = input.outputTokens;
    if (input.costUsd !== undefined) patch.cost_usd = input.costUsd;
    if (input.error !== undefined) patch.error = input.error;
    if (input.ttftMs !== undefined) patch.ttft_ms = input.ttftMs;
    if (input.errorCode !== undefined) patch.error_code = input.errorCode;
    if (input.modelId !== undefined) patch.model_id = input.modelId;
    if (input.timings !== undefined && this.runTimingColumns) {
      patch.model_ms = Math.round(input.timings.modelMs);
      patch.tools_ms = Math.round(input.timings.toolsMs);
      patch.model_calls = input.timings.modelCalls;
      patch.tool_calls = input.timings.toolCalls;
      patch.timings = JSON.stringify(input.timings.steps);
    }
    // First terminal wins: only settle a run still `running`, so a late `completed` from the loop can
    // never overwrite a `failed`/`cancelled` the runner already recorded (idempotent under replay too).
    await this.db
      .from(this.tables.runs)
      .where('id', input.runId)
      .where('status', 'running')
      .update(patch);
  }

  /**
   * The rows a quota window counts. A filter on the rows the `(actor_ref, created_at)` index already
   * narrows to one actor's window, so it adds no scan of its own.
   */
  private quotaPredicate(): string {
    return this.quotaFlagColumn ? ` AND "counts_towards_quota" = 1` : '';
  }

  async usageBetween(actorRef: string, fromDay: string, toDay: string): Promise<UsageTotals> {
    await this.init();
    // Summed by the database: a month of an active actor's ledger is thousands of rows, read on
    // every send that checks the quota. Same arithmetic as `sumUsage` — an unpriced row adds 0.
    const [row] = rowsOf(
      await this.db.rawQuery(
        portableSql(
          this.db,
          `SELECT COALESCE(SUM("input_tokens" + "output_tokens"), 0) AS used_tokens, ` +
            `COALESCE(SUM("cost_usd"), 0) AS cost_usd, ` +
            `COALESCE(SUM(CASE WHEN "cost_source" = 'estimate' THEN "cost_usd" ELSE 0 END), 0) AS estimated_cost_usd ` +
            `FROM ${this.tablesSql.tokenUsage} WHERE "actor_ref" = ? AND "created_at" >= ? AND "created_at" <= ?${this.quotaPredicate()}`,
        ),
        [actorRef, Date.parse(`${fromDay}T00:00:00.000Z`), Date.parse(`${toDay}T23:59:59.999Z`)],
      ),
    );
    return {
      usedTokens: toInt(row?.used_tokens),
      costUsd: Number(row?.cost_usd ?? 0),
      estimatedCostUsd: Number(row?.estimated_cost_usd ?? 0),
    };
  }

  async usageBetweenForTenant(
    tenantRef: string,
    fromDay: string,
    toDay: string,
    actorRef?: string,
  ): Promise<UsageTotals> {
    await this.init();
    const bindings: unknown[] = [tenantRef];
    if (actorRef !== undefined) bindings.push(actorRef);
    bindings.push(Date.parse(`${fromDay}T00:00:00.000Z`), Date.parse(`${toDay}T23:59:59.999Z`));
    const [row] = rowsOf(
      await this.db.rawQuery(
        portableSql(
          this.db,
          `SELECT COALESCE(SUM("input_tokens" + "output_tokens"), 0) AS used_tokens, ` +
            `COALESCE(SUM("cost_usd"), 0) AS cost_usd, ` +
            `COALESCE(SUM(CASE WHEN "cost_source" = 'estimate' THEN "cost_usd" ELSE 0 END), 0) AS estimated_cost_usd ` +
            `FROM ${this.tablesSql.tokenUsage} WHERE "tenant_ref" = ?` +
            (actorRef !== undefined ? ` AND "actor_ref" = ?` : '') +
            ` AND "created_at" >= ? AND "created_at" <= ?${this.quotaPredicate()}`,
        ),
        bindings,
      ),
    );
    return {
      usedTokens: toInt(row?.used_tokens),
      costUsd: Number(row?.cost_usd ?? 0),
      estimatedCostUsd: Number(row?.estimated_cost_usd ?? 0),
    };
  }

  async quotaToday(actorRef: string, day: string): Promise<{ usedTokens: number }> {
    await this.init();
    // Inclusive UTC day window over epoch-ms `created_at`. Cache tokens are subsets of input/output
    // and are NEVER re-added, so summing input+output is the whole-day token spend.
    const [row] = rowsOf(
      await this.db.rawQuery(
        portableSql(
          this.db,
          `SELECT COALESCE(SUM("input_tokens" + "output_tokens"), 0) AS used_tokens ` +
            `FROM ${this.tablesSql.tokenUsage} WHERE "actor_ref" = ? AND "created_at" >= ? AND "created_at" <= ?${this.quotaPredicate()}`,
        ),
        [actorRef, Date.parse(`${day}T00:00:00.000Z`), Date.parse(`${day}T23:59:59.999Z`)],
      ),
    );
    return { usedTokens: toInt(row?.used_tokens) };
  }
}

/**
 * A thread's `persona` column as the pin it stands for. The column is `NOT NULL` (an empty string is
 * "none pinned"), so `null` is never stored; a store written before pins existed holds whatever its
 * thread was created with, which the service reads as a pin only where the agent declares it.
 */
function pinnedPersona(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function threadRowToSummary(row: Record<string, unknown>, lastPreview?: string): ThreadSummary {
  const pinnedAt = row.pinned_at;
  return {
    id: String(row.id),
    title: String(row.title),
    persona: pinnedPersona(row.persona),
    transient: toInt(row.transient) !== 0,
    createdAt: msToIso(row.created_at),
    updatedAt: msToIso(row.updated_at),
    ...(pinnedAt !== null && pinnedAt !== undefined ? { pinnedAt: msToIso(pinnedAt) } : {}),
    ...(lastPreview !== undefined ? { lastMessagePreview: lastPreview.slice(0, 120) } : {}),
    model: typeof row.model === 'string' ? row.model : null,
    defaultAgent: typeof row.default_agent === 'string' ? row.default_agent : null,
    activeRunId: typeof row.active_stream_id === 'string' ? row.active_stream_id : null,
  };
}

/** A tool-call row's approval columns, in the shape the shared mapping reads. */
function approvalColumns(row: Record<string, unknown>): ToolCallApprovalColumns {
  return {
    ...(typeof row.proposal_id === 'string' ? { proposalId: row.proposal_id } : {}),
    toolCallId: toolCallIdOfRow(row),
    ...(row.confirmation != null
      ? { confirmation: parseJson<ToolConfirmation>(row.confirmation) }
      : {}),
    status: String(row.status) as ToolCallStatus,
    approver: typeof row.approver === 'string' ? row.approver : null,
    expiresAt:
      row.expires_at !== null && row.expires_at !== undefined
        ? new Date(toInt(row.expires_at)).toISOString()
        : null,
    remember:
      row.remember === null || row.remember === undefined ? null : toInt(row.remember) === 1,
    executedByRef: typeof row.executed_by_ref === 'string' ? row.executed_by_ref : null,
    decidedVia: typeof row.decided_via === 'string' ? row.decided_via : null,
    error: typeof row.error === 'string' ? row.error : null,
  };
}

function rowToMessage(row: Record<string, unknown>): StoredMessage {
  const toolCalls = parseJson<ToolCallRequest[]>(row.tool_calls);
  const toolResults = parseJson<ToolResult[]>(row.tool_results);
  const attachments = parseJson<MessageAttachment[]>(row.attachments);
  const followUps = parseJson<string[]>(row.follow_ups);
  const usage = parseJson<MessageUsage>(row.usage);
  const outcome = parseJson<ActionProposalOutcome>(row.action_proposal_outcome);
  const ui = outcome?.ui ?? parseJson<AgentUiComponent[]>(row.ui);
  const feedback = parseJson<MessageFeedback>(row.feedback);
  return {
    id: String(row.id),
    role: String(row.role) as MessageRole,
    content: String(row.content),
    createdAt: msToIso(row.created_at),
    ...(toolCalls !== undefined ? { toolCalls } : {}),
    ...(toolResults !== undefined ? { toolResults } : {}),
    ...(attachments !== undefined ? { attachments } : {}),
    ...(followUps !== undefined ? { followUps } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(typeof row.persona === 'string' ? { persona: row.persona } : {}),
    ...(typeof row.run_id === 'string' ? { runId: row.run_id } : {}),
    ...(typeof row.agent_name === 'string' ? { agentName: row.agent_name } : {}),
    ...(typeof row.reasoning === 'string' ? { reasoning: row.reasoning } : {}),
    ...(row.reasoning_ms !== null && row.reasoning_ms !== undefined
      ? { reasoningMs: toInt(row.reasoning_ms) }
      : {}),
    ...(ui !== undefined ? { ui } : {}),
    ...(outcome !== undefined ? { actionProposalOutcome: outcome } : {}),
    ...(feedback !== undefined && feedback !== null ? { feedback } : {}),
    ...(row.sent_at !== null && row.sent_at !== undefined ? { sentAt: msToIso(row.sent_at) } : {}),
  };
}
