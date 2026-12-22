#!/usr/bin/env node
/**
 * Performance bench for @adonis-agora/agent (2026-12 sweep).
 *
 * Measures the hot paths named in docs/perf-audit-2026-11-16.md against REAL Redis and Postgres,
 * on two built checkouts (baseline and branch) with the same script:
 *
 *   REDIS_URL=redis://127.0.0.1:PORT PG_URL=postgres://postgres:postgres@127.0.0.1:PORT/postgres \
 *     node bench/run.mjs --baseline ../perf-baseline --branch . --rounds 5
 *
 * Or one build at a time:
 *
 *   BENCH_ROOT=/path/to/root REDIS_URL=... PG_URL=... node bench/run.mjs --only redis-sink
 *
 * Suites:
 *  - redis-sink: RedisTokenStreamSink through the production tokenSinks.redis() adapter (ioredis),
 *    400 tokens in 134 coalesced frames, 1 live SSE subscriber. Counts billable Redis commands from
 *    INFO commandstats (Upstash free commands excluded) and duplicated subscriber connections.
 *  - worker-idle: ActionProposalWorker over LucidAgentStore on Postgres, 10.5 s idle at the default
 *    1 s poll. Counts SQL statements sent.
 *  - pg-turn: LucidAgentStore on Postgres — appendMessage, updateToolCall and a scripted turn.
 *    Counts statements per operation, and interleaves wall-clock append/update rounds.
 *  - poppy-stream: PoppyConversations.stream() over redisPoppyStore, 3.2 s idle. Counts billable
 *    Redis commands per open stream.
 *  - memory: LucidMemoryStore/MemoryService on Postgres with a 150k-row agent_memory_unit table.
 *    Checks the runtime ensure path adds the (bank_id, key) index, runs EXPLAIN (ANALYZE, BUFFERS)
 *    on the listUnits key lookup, counts statements/rows for listUnits (key, page, query, scope),
 *    upsertBank, remember and batched writes, and interleaves wall-clock rounds for listUnits
 *    (key, page, query, scope) and remember.
 */
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    baseline: { type: 'string' },
    branch: { type: 'string' },
    root: { type: 'string' },
    only: { type: 'string' },
    rounds: { type: 'string' },
    json: { type: 'boolean' },
  },
});

const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
const PG_URL = process.env.PG_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const ROUNDS = Number.parseInt(args.rounds ?? '5', 10);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const FREE_COMMANDS = new Set([
  'ping',
  'info',
  'config',
  'quit',
  'auth',
  'hello',
  'select',
  'command',
]);

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function stats(values) {
  return {
    median: median(values),
    min: Math.min(...values),
    max: Math.max(...values),
  };
}

function fmt(value, digits = 2) {
  return typeof value === 'number' ? value.toFixed(digits) : String(value);
}

async function loadBuild(root) {
  const abs = resolve(root);
  const req = createRequire(join(abs, 'packages/adonis/package.json'));
  const mod = (specifier) => import(pathToFileURL(req.resolve(specifier)).href);
  const [agent, memory, poppy, worker, lucid, events, logger, ioredis, pg] = await Promise.all([
    import(pathToFileURL(join(abs, 'packages/adonis/dist/src/index.js')).href),
    import(pathToFileURL(join(abs, 'packages/adonis/dist/src/memory/index.js')).href),
    import(pathToFileURL(join(abs, 'packages/adonis/dist/src/poppy/index.js')).href),
    import(pathToFileURL(join(abs, 'packages/adonis/dist/src/action-proposal-worker.js')).href),
    mod('@adonisjs/lucid/database'),
    mod('@adonisjs/core/events'),
    mod('@adonisjs/core/logger'),
    mod('ioredis'),
    mod('pg'),
  ]);
  return {
    root: abs,
    agent,
    memory,
    poppy,
    worker,
    Database: lucid.Database,
    Emitter: events.Emitter,
    Logger: logger.Logger,
    Redis: ioredis.default ?? ioredis,
    pg: pg.default ?? pg,
  };
}

// ── Redis helpers ────────────────────────────────────────────────────────────

function parseCommandStats(info) {
  const out = {};
  for (const line of String(info).split('\n')) {
    const match = /^cmdstat_([^:]+):calls=(\d+)/.exec(line.trim());
    if (match) out[match[1]] = Number.parseInt(match[2], 10);
  }
  return out;
}

function statsDelta(before, after) {
  const delta = {};
  for (const [cmd, calls] of Object.entries(after)) {
    const diff = calls - (before[cmd] ?? 0);
    if (diff > 0) delta[cmd] = diff;
  }
  return delta;
}

function summarizeCommands(delta) {
  let total = 0;
  let billable = 0;
  for (const [cmd, calls] of Object.entries(delta)) {
    total += calls;
    if (!FREE_COMMANDS.has(cmd.split('|')[0].toLowerCase())) billable += calls;
  }
  return { total, billable, byCommand: delta };
}

// ── Postgres helpers ─────────────────────────────────────────────────────────

function quoteIdent(name) {
  return `"${name.replaceAll('"', '""')}"`;
}

function urlWithDatabase(url, name) {
  const target = new URL(url);
  target.pathname = `/${name}`;
  return target.toString();
}

async function adminPg(pg, url, statements) {
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  try {
    for (const statement of statements) await admin.query(statement);
  } finally {
    await admin.end();
  }
}

function lucidDb(build, url) {
  const target = new URL(url);
  return new build.Database(
    {
      connection: 'pg',
      connections: {
        pg: {
          client: 'pg',
          connection: {
            host: target.hostname,
            port: Number(target.port || 5432),
            user: decodeURIComponent(target.username),
            password: decodeURIComponent(target.password),
            database: target.pathname.slice(1),
          },
          pool: { min: 0, max: 5 },
        },
      },
    },
    new build.Logger({ enabled: false }),
    new build.Emitter(undefined),
  );
}

const TERMINAL = new Set(['first', 'select', 'update', 'delete', 'insert', 'multiInsert']);

/** Statement-counting view of a Lucid database (mirrors test/helpers/counting-db.ts, plus transactions). */
function countingDb(db) {
  const traffic = { statements: 0, rows: 0, lastSql: null, lastBindings: null };

  const wrapBuilder = (builder) =>
    new Proxy(builder, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== 'function') return value;
        return (...args) => {
          const result = value.apply(target, args);
          if (TERMINAL.has(String(prop))) {
            traffic.statements += 1;
            return Promise.resolve(result).then((rows) => {
              if (Array.isArray(rows)) traffic.rows += rows.length;
              else if (prop === 'first' && rows !== null && rows !== undefined) traffic.rows += 1;
              return rows;
            });
          }
          return result === target ? wrapBuilder(target) : result;
        };
      },
    });

  const wrapDb = (target) =>
    new Proxy(target, {
      get(object, prop, receiver) {
        const value = Reflect.get(object, prop, receiver);
        if (prop === 'from' || prop === 'table') {
          return (table) => wrapBuilder(value.call(object, table));
        }
        if (prop === 'rawQuery') {
          return async (sql, bindings) => {
            traffic.statements += 1;
            traffic.lastSql = sql;
            traffic.lastBindings = bindings;
            const result = await value.call(object, sql, bindings);
            if (Array.isArray(result)) traffic.rows += result.length;
            else if (Array.isArray(result?.rows)) traffic.rows += result.rows.length;
            return result;
          };
        }
        if (prop === 'transaction') {
          return (callback) => value.call(object, (trx) => callback(wrapDb(trx)));
        }
        return typeof value === 'function' ? value.bind(object) : value;
      },
    });

  return { db: wrapDb(db), traffic };
}

function resetTraffic(traffic) {
  traffic.statements = 0;
  traffic.rows = 0;
  traffic.lastSql = null;
  traffic.lastBindings = null;
}

// ── Suite: RedisTokenStreamSink ──────────────────────────────────────────────

async function redisSinkRound(build) {
  const observer = new build.Redis(REDIS_URL);
  const io = new build.Redis(REDIS_URL);
  await observer.flushdb();
  await observer.config('RESETSTAT');

  let duplicateCalls = 0;
  const originalDuplicate = io.duplicate.bind(io);
  io.duplicate = (...dupArgs) => {
    duplicateCalls += 1;
    return originalDuplicate(...dupArgs);
  };

  const app = {
    container: { make: async () => ({ connection: () => ({ ioConnection: io }) }) },
    config: { get: () => undefined },
  };
  const sink = await build.agent.tokenSinks.redis()({ app });
  const runId = 'bench-run';
  const frames = [];
  const subscriber = (async () => {
    for await (const frame of sink.subscribe(runId)) frames.push(frame);
  })();
  // Let SUBSCRIBE + the initial GET/LRANGE settle before counting the stream itself.
  await sleep(200);
  const attach = summarizeCommands(
    statsDelta({}, parseCommandStats(await observer.info('commandstats'))),
  );

  const before = parseCommandStats(await observer.info('commandstats'));
  const writer = sink.open(runId);
  const tokens = 400;
  for (let index = 0; index < tokens; index += 3) {
    for (let offset = 0; offset < 3 && index + offset < tokens; offset += 1) {
      await writer.write({ t: 'text', v: `t${index + offset} ` });
    }
    // Longer than the 50 ms coalescing window, so each batch is exactly one frame (134 total).
    if (index + 3 < tokens) await sleep(60);
  }
  await writer.end();
  await subscriber;
  const after = parseCommandStats(await observer.info('commandstats'));
  const stream = summarizeCommands(statsDelta(before, after));

  const text = frames.map((frame) => (frame.t === 'text' ? frame.v : '')).join('');
  const expected = Array.from({ length: tokens }, (_, index) => `t${index} `).join('');
  if (text !== expected) throw new Error('redis-sink: subscriber did not receive every token');

  // Three concurrent SSE subscribers on one sink: how many duplicated connections are opened?
  await observer.flushdb();
  duplicateCalls = 0;
  const attached = [];
  for (let index = 0; index < 3; index += 1) {
    const one = [];
    const done = (async () => {
      for await (const frame of sink.subscribe('bench-multi')) one.push(frame);
    })();
    attached.push({ one, done });
  }
  await sleep(200);
  const multiDuplicates = duplicateCalls;
  const multiWriter = sink.open('bench-multi');
  await multiWriter.write({ t: 'text', v: 'ok' });
  await multiWriter.end();
  await Promise.all(attached.map((entry) => entry.done));
  for (const entry of attached) {
    if (entry.one.length !== 1)
      throw new Error('redis-sink: a concurrent subscriber missed a frame');
  }

  await io.quit();
  await observer.quit();
  return {
    frames: frames.length,
    chunkFrames: frames.length,
    attachBillable: attach.billable,
    streamBillable: stream.billable,
    totalBillable: attach.billable + stream.billable,
    perFrame: stream.billable / frames.length,
    streamCommands: stream.byCommand,
    attachCommands: attach.byCommand,
    multiSubscriberDuplicates: multiDuplicates,
  };
}

// ── Suite: ActionProposalWorker idle ─────────────────────────────────────────

async function workerIdleRound(build, store, traffic) {
  resetTraffic(traffic);
  const calls = { expire: 0, claimProposal: 0, claimOutcome: 0 };
  const countedStore = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'expireActionProposals') {
        return (...methodArgs) => {
          calls.expire += 1;
          return target.expireActionProposals(...methodArgs);
        };
      }
      if (prop === 'claimNextActionProposal') {
        return (...methodArgs) => {
          calls.claimProposal += 1;
          return target.claimNextActionProposal(...methodArgs);
        };
      }
      if (prop === 'claimNextActionProposalOutcome') {
        return (...methodArgs) => {
          calls.claimOutcome += 1;
          return target.claimNextActionProposalOutcome(...methodArgs);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const worker = new build.worker.ActionProposalWorker({
    store: countedStore,
    executor: { execute: async () => ({}) },
    workerId: 'bench-worker',
    pollIntervalMs: 1000,
    leaseMs: 30000,
    maxConcurrency: 1,
  });
  const startedAt = Date.now();
  worker.start();
  await sleep(10_500);
  await worker.stop();
  const elapsedMs = Date.now() - startedAt;
  return {
    elapsedMs,
    ticks: calls.expire,
    statements: traffic.statements,
    statementsPerSecond: traffic.statements / (elapsedMs / 1000),
    calls,
  };
}

// ── Suite: Postgres store turn ───────────────────────────────────────────────

async function pgCountsRound(build, db) {
  const counted = countingDb(db);
  const store = new build.agent.LucidAgentStore(counted.db);
  await store.ensureSchema();
  const actor = { id: 'bench-actor', roles: ['ADMIN'] };

  const thread = await store.createThread({ actor, title: 'append' });
  resetTraffic(counted.traffic);
  const appends = 20;
  for (let index = 0; index < appends; index += 1) {
    await store.appendMessage({ threadId: thread.id, role: 'user', content: `message ${index}` });
  }
  const appendStatements = counted.traffic.statements / appends;

  // updateToolCall: record N calls on one message, then settle each.
  const callCount = 20;
  const callThread = await store.createThread({ actor, title: 'tool-calls' });
  const message = await store.appendMessage({
    threadId: callThread.id,
    role: 'assistant',
    content: 'calling',
    toolCalls: Array.from({ length: callCount }, (_, index) => ({
      id: `call-${index}`,
      name: 'lookup',
      input: { index },
    })),
  });
  for (let index = 0; index < callCount; index += 1) {
    await store.recordToolCall({
      toolCallId: `call-${index}`,
      messageId: message.id,
      toolName: 'lookup',
      toolType: 'read',
      input: { index },
      status: 'pending',
      runId: 'run-bench',
    });
  }
  resetTraffic(counted.traffic);
  for (let index = 0; index < callCount; index += 1) {
    await store.updateToolCall({
      toolCallId: `call-${index}`,
      runId: 'run-bench',
      status: 'executed',
      output: { rows: 'ok' },
    });
  }
  const updateToolCallStatements = counted.traffic.statements / callCount;

  // A scripted turn: what one model step with one tool call costs the store.
  const turnThread = await store.createThread({ actor, title: 'turn' });
  await store.appendMessage({ threadId: turnThread.id, role: 'user', content: 'question' });
  const runId = `run-turn-${randomUUID()}`;
  resetTraffic(counted.traffic);
  await store.loadThreadForTurn({ threadId: turnThread.id, messageLimit: 50 });
  const userMessage = await store.appendMessage({
    threadId: turnThread.id,
    role: 'user',
    content: 'follow up',
  });
  await store.recordRunStart({
    runId,
    threadId: turnThread.id,
    actor,
    inputTokens: 0,
    outputTokens: 0,
    durable: false,
  });
  const assistant = await store.appendMessage({
    threadId: turnThread.id,
    role: 'assistant',
    content: 'let me look',
    runId,
    toolCalls: [{ id: 'turn-call', name: 'lookup', input: {} }],
  });
  await store.recordToolCall({
    toolCallId: 'turn-call',
    messageId: assistant.id,
    toolName: 'lookup',
    toolType: 'read',
    input: {},
    status: 'pending',
    runId,
  });
  await store.updateToolCall({
    toolCallId: 'turn-call',
    runId,
    status: 'executed',
    output: { rows: 'ok' },
  });
  await store.setMessageToolResults(assistant.id, [
    { id: 'turn-call', name: 'lookup', output: {} },
  ]);
  await store.appendMessage({
    threadId: turnThread.id,
    role: 'assistant',
    content: 'done',
    runId,
  });
  await store.recordRunEnd({
    runId,
    status: 'completed',
    stepCount: 1,
    inputTokens: 10,
    outputTokens: 5,
  });
  const turnStatements = counted.traffic.statements;

  // Keep the user message referenced so the workload shape is obvious.
  void userMessage;
  return {
    appendStatements,
    updateToolCallStatements,
    turnStatements,
  };
}

async function pgWallRound(build, db) {
  const store = new build.agent.LucidAgentStore(db);
  const actor = { id: 'bench-actor', roles: ['ADMIN'] };
  const appends = 60;
  const updates = 60;

  const appendThread = await store.createThread({ actor, title: 'append-wall' });
  const appendStart = process.hrtime.bigint();
  for (let index = 0; index < appends; index += 1) {
    await store.appendMessage({ threadId: appendThread.id, role: 'user', content: `m${index}` });
  }
  const appendMs = Number(process.hrtime.bigint() - appendStart) / 1e6 / appends;

  const callThread = await store.createThread({ actor, title: 'update-wall' });
  const message = await store.appendMessage({
    threadId: callThread.id,
    role: 'assistant',
    content: 'calling',
  });
  for (let index = 0; index < updates; index += 1) {
    await store.recordToolCall({
      toolCallId: `wcall-${index}`,
      messageId: message.id,
      toolName: 'lookup',
      toolType: 'read',
      input: { index },
      status: 'pending',
      runId: 'run-wall',
    });
  }
  const updateStart = process.hrtime.bigint();
  for (let index = 0; index < updates; index += 1) {
    await store.updateToolCall({
      toolCallId: `wcall-${index}`,
      runId: 'run-wall',
      status: 'executed',
      output: { rows: 'ok' },
    });
  }
  const updateMs = Number(process.hrtime.bigint() - updateStart) / 1e6 / updates;
  return { appendMs, updateMs };
}

// ── Suite: Poppy stream over the Redis store ─────────────────────────────────

async function poppyStreamRound(build) {
  const observer = new build.Redis(REDIS_URL);
  const io = new build.Redis(REDIS_URL);
  await observer.flushdb();
  const store = build.poppy.redisPoppyStore(io, { prefix: 'bench:poppy:' });
  const record = {
    id: 'conv-bench',
    clientId: 'client',
    userId: 'user',
    accountRef: null,
    agentName: 'default',
    threadId: null,
    parentId: null,
    openDirectId: null,
    working: false,
    handoff: 'none',
    responder: 'agent',
    closed: false,
    context: {},
    protocolVersion: null,
    extensions: {},
    prompt: null,
    activeRunId: null,
    asOfRequest: null,
    operations: {},
    turnSeq: 0,
    grant: null,
    prunedSeq: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  await store.createConversation(record);
  const conversations = new build.poppy.PoppyConversations({
    store,
    service: {},
    toolRoles: () => undefined,
    pollMs: 1000,
  });
  const controller = new AbortController();
  await observer.config('RESETSTAT');
  const started = Date.now();
  const iterator = conversations
    .stream(record, undefined, controller.signal)
    [Symbol.asyncIterator]();
  const consumed = (async () => {
    try {
      for (;;) {
        const next = await iterator.next();
        if (next.done) break;
      }
    } catch {
      // aborted
    }
  })();
  await sleep(3200);
  controller.abort();
  await consumed;
  const elapsedMs = Date.now() - started;
  const delta = summarizeCommands(
    statsDelta({}, parseCommandStats(await observer.info('commandstats'))),
  );
  conversations.shutdown();
  await io.quit();
  await observer.quit();
  return {
    elapsedMs,
    billable: delta.billable,
    perSecond: delta.billable / (elapsedMs / 1000),
    commands: delta.byCommand,
  };
}

// ── Suite: structured memory (Postgres, large agent_memory_unit) ─────────────

const MEMORY_SEED_ROWS = 150_000;
const MEMORY_BANK = 'bank-main';
const MEMORY_KEY = 'key-target';
const MEMORY_WALL_ROUNDS = Number.parseInt(args.rounds ?? '5', 10);

function memoryUnit(id, patch = {}) {
  return {
    id,
    bankId: 'bank-bench',
    tenantId: null,
    kind: 'world',
    key: null,
    content: `content ${id}`,
    context: null,
    scopeTags: [],
    sourceType: 'manual',
    sourceId: null,
    documentId: null,
    actorRef: null,
    occurredAt: '2026-12-01T10:00:00.000Z',
    observedAt: '2026-12-01T10:00:00.000Z',
    validFrom: '2026-12-01T10:00:00.000Z',
    validUntil: null,
    supersededBy: null,
    confidence: 1,
    pinned: false,
    embedding: null,
    embeddingModel: null,
    ...patch,
  };
}

async function withPgClient(pg, url, fn) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function seedMemoryDatabase(pg, dbUrl, ddl) {
  await withPgClient(pg, dbUrl, async (client) => {
    for (const table of ddl.tables) await client.query(table.sql);
    for (const index of ddl.indexes) await client.query(index.sql);
    const iso =
      `to_char(timestamp '2026-01-01 00:00:00' + (g || ' seconds')::interval, ` +
      `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
    await client.query(
      `INSERT INTO "agent_memory_unit"
        ("id", "bank_id", "tenant_id", "kind", "key", "content", "context", "scope_tags",
         "source_type", "source_id", "document_id", "actor_ref", "occurred_at", "observed_at",
         "valid_from", "valid_until", "superseded_by", "confidence", "pinned", "embedding",
         "embedding_model", "created_at", "updated_at", "deleted_at")
       SELECT
         'seed-' || g,
         '${MEMORY_BANK}',
         NULL,
         CASE WHEN g % 4 = 0 THEN 'experience' ELSE 'world' END,
         CASE WHEN g IN (1000, 50000, 100000) THEN '${MEMORY_KEY}' ELSE NULL END,
         repeat('seed memory content ', 30) || g::text,
         'context ' || g::text,
         CASE
           WHEN g % 10 = 0 THEN '["team:a"]'
           WHEN g % 20 = 1 THEN '["team:b"]'
           WHEN g % 50 = 2 THEN '["team:a","team:b"]'
           ELSE '[]'
         END,
         'manual',
         NULL,
         NULL,
         'actor-' || (g % 20)::text,
         ${iso},
         ${iso},
         ${iso},
         NULL,
         NULL,
         1,
         0,
         NULL,
         NULL,
         ${iso},
         ${iso},
         NULL
       FROM generate_series(1, ${MEMORY_SEED_ROWS}) g`,
    );
    await client.query('ANALYZE "agent_memory_unit"');
  });
}

async function memoryIndexes(pg, dbUrl) {
  return withPgClient(pg, dbUrl, async (client) => {
    const result = await client.query(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = current_schema() AND tablename = 'agent_memory_unit'
       ORDER BY indexname`,
    );
    return result.rows.map((row) => row.indexname);
  });
}

function pgPlaceholders(sql) {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

function planChain(plan) {
  const parts = [];
  let node = plan;
  for (let depth = 0; node !== undefined && depth < 8; depth += 1) {
    let label = String(node['Node Type'] ?? 'Unknown');
    if (node['Index Name'] !== undefined) label += ` using ${node['Index Name']}`;
    parts.push(label);
    node = node.Plans?.[0];
  }
  return parts.join(' -> ');
}

async function explainMemoryKeyQuery(pg, dbUrl, sql, bindings) {
  return withPgClient(pg, dbUrl, async (client) => {
    const result = await client.query({
      text: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${pgPlaceholders(sql)}`,
      values: bindings,
    });
    const raw = result.rows[0]?.['QUERY PLAN'];
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const root = Array.isArray(parsed) ? parsed[0] : parsed;
    const plan = root?.Plan ?? {};
    return {
      plan: planChain(plan),
      executionMs: Number(root?.['Execution Time'] ?? 0),
      planningMs: Number(root?.['Planning Time'] ?? 0),
      sharedHitBlocks: Number(plan['Shared Hit Blocks'] ?? 0),
      sharedReadBlocks: Number(plan['Shared Read Blocks'] ?? 0),
      rows: Number(plan['Actual Rows'] ?? 0),
    };
  });
}

async function memoryBatchCounts(build, countedDb, traffic) {
  const store = new build.memory.LucidMemoryStore(countedDb, { autoCreateTables: false });
  const out = {};
  const measure = async (name, fn) => {
    resetTraffic(traffic);
    const result = await fn();
    out[name] = { statements: traffic.statements, rows: traffic.rows };
    return result;
  };

  const units = Array.from({ length: 120 }, (_, index) =>
    memoryUnit(`b-${String(index).padStart(3, '0')}`, {
      key: index < 2 ? `bk-${index}` : null,
      sourceId: index === 0 ? 'bsource-1' : null,
    }),
  );
  await measure('insertUnits120', () => store.insertUnits(units));
  await measure('insertLinks120', () =>
    store.insertLinks(
      Array.from({ length: 120 }, (_, index) => ({
        id: `bl-${index}`,
        bankId: 'bank-bench',
        fromUnitId: `b-${String(index).padStart(3, '0')}`,
        toUnitId: `b-${String(index + 1).padStart(3, '0')}`,
        linkType: 'temporal',
        weight: 1,
      })),
    ),
  );
  const entities = await store.upsertEntities(
    'bank-bench',
    null,
    Array.from({ length: 100 }, (_, index) => ({
      canonicalName: `Bench Entity ${index}`,
      entityType: 'concept',
      aliases: [`Bench Alias ${index}`],
      seenAt: '2026-12-01T10:00:00.000Z',
    })),
  );
  await measure('linkUnitEntities100', () =>
    store.linkUnitEntities(
      'bank-bench',
      entities.map((entity, index) => ({
        unitId: `b-${String(index).padStart(3, '0')}`,
        entityId: entity.id,
      })),
    ),
  );
  await measure('setUnitEmbeddings120', () =>
    store.setUnitEmbeddings(
      'bank-bench',
      Array.from({ length: 120 }, (_, index) => ({
        id: `b-${String(index).padStart(3, '0')}`,
        embedding: [index, 1],
        model: 'bench',
      })),
    ),
  );
  await measure('upsertEntitiesNew40', () =>
    store.upsertEntities(
      'bank-bench',
      null,
      Array.from({ length: 40 }, (_, index) => ({
        canonicalName: `New Bench Entity ${index}`,
        entityType: 'other',
        seenAt: '2026-12-01T10:00:00.000Z',
      })),
    ),
  );
  await measure('upsertEntitiesUpdate40', () =>
    store.upsertEntities(
      'bank-bench',
      null,
      Array.from({ length: 40 }, (_, index) => ({
        canonicalName: `Bench Entity ${index}`,
        entityType: 'concept',
        aliases: [`Bench Alias ${index}`, `Second ${index}`],
        seenAt: '2026-12-02T10:00:00.000Z',
      })),
    ),
  );
  await measure('recordSuppressions100', () =>
    store.recordSuppressions(
      Array.from({ length: 100 }, (_, index) => ({
        bankId: 'bank-bench',
        documentId: 'doc-bench',
        contentHash: `hash-${index}`,
        scopeTags: [`tag-${index}`],
        embedding: null,
        embeddingModel: null,
      })),
    ),
  );
  await measure('recordIngest', () =>
    store.recordIngest('bank-bench', 'ingest-bench', 'doc-bench'),
  );
  await measure('upsertBankUpdate', () =>
    store.upsertBank({ id: 'bank-bench', name: 'Bench', mission: 'updated' }),
  );

  const reembedUnits = Array.from({ length: 64 }, (_, index) =>
    memoryUnit(`re-${String(index).padStart(2, '0')}`, { bankId: 'bank-reembed' }),
  );
  await store.insertUnits(reembedUnits);
  const embedder = {
    model: 'bench',
    embed: async (texts) => texts.map(() => [0.1, 0.2]),
  };
  const memory = new build.memory.MemoryService({
    store,
    embedder,
    embeddingModel: 'custom:bench',
  });
  await measure('reembed64', () => memory.reembed({ bankId: 'bank-reembed', batchSize: 64 }));
  return out;
}

async function memorySuite(builds, adminBuild) {
  const dbNames = builds.map((entry) => `perf_agent_mem_${entry.label}_${suffix}`);
  const dbUrls = {};
  const opened = {};
  const firstDdl = builds[0].build.memory.memoryTableStatements();
  const preExistingDdl = {
    tables: firstDdl.tables,
    indexes: firstDdl.indexes.filter(
      (index) =>
        index.name !== 'agent_memory_unit_bank_key_idx' &&
        index.name !== 'agent_memory_unit_bank_source_idx',
    ),
  };
  try {
    for (const name of dbNames) {
      await adminPg(adminBuild.pg, PG_URL, [
        `DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`,
        `CREATE DATABASE ${quoteIdent(name)}`,
      ]);
    }
    for (const entry of builds) {
      const dbUrl = urlWithDatabase(PG_URL, `perf_agent_mem_${entry.label}_${suffix}`);
      dbUrls[entry.label] = dbUrl;
      await seedMemoryDatabase(entry.build.pg, dbUrl, preExistingDdl);

      const db = lucidDb(entry.build, dbUrl);
      opened[entry.label] = db;
      const runner = db;
      const ensureStart = process.hrtime.bigint();
      await entry.build.memory.ensureMemoryTables(runner);
      const ensureMs = Number(process.hrtime.bigint() - ensureStart) / 1e6;
      await withPgClient(entry.build.pg, dbUrl, (client) =>
        client.query('ANALYZE "agent_memory_unit"'),
      );
      const indexes = await memoryIndexes(entry.build.pg, dbUrl);

      // Instrumented store for deterministic statement/row counts and SQL capture.
      const counted = countingDb(db);
      const countedStore = new entry.build.memory.LucidMemoryStore(counted.db, {
        autoCreateTables: false,
      });
      await countedStore.upsertBank({ id: MEMORY_BANK, name: 'Main' });
      await countedStore.upsertBank({ id: 'bank-bench', name: 'Bench' });

      resetTraffic(counted.traffic);
      const keyPage = await countedStore.listUnits({
        bankId: MEMORY_BANK,
        key: MEMORY_KEY,
        limit: 50,
      });
      const keyCounts = {
        statements: counted.traffic.statements,
        rows: counted.traffic.rows,
        total: keyPage.total,
        sql: counted.traffic.lastSql,
        bindings: counted.traffic.lastBindings,
      };
      const plan = await explainMemoryKeyQuery(
        entry.build.pg,
        dbUrl,
        keyCounts.sql,
        keyCounts.bindings,
      );

      resetTraffic(counted.traffic);
      const page = await countedStore.listUnits({ bankId: MEMORY_BANK, limit: 50 });
      const pageCounts = {
        statements: counted.traffic.statements,
        rows: counted.traffic.rows,
        items: page.items.length,
        total: page.total,
      };

      resetTraffic(counted.traffic);
      const queryPage = await countedStore.listUnits({
        bankId: MEMORY_BANK,
        query: 'seed memory content',
        limit: 50,
      });
      const queryCounts = {
        statements: counted.traffic.statements,
        rows: counted.traffic.rows,
        items: queryPage.items.length,
        total: queryPage.total,
      };

      resetTraffic(counted.traffic);
      const scopePage = await countedStore.listUnits({
        bankId: MEMORY_BANK,
        scopeFilter: { allowedTags: ['team:a'], strictTagsOnly: true },
        limit: 50,
      });
      const scopeCounts = {
        statements: counted.traffic.statements,
        rows: counted.traffic.rows,
        items: scopePage.items.length,
        total: scopePage.total,
      };

      resetTraffic(counted.traffic);
      const firstRemember = await countedStore.insertUnits([
        memoryUnit('remember-count-1', { bankId: MEMORY_BANK, key: 'count-key' }),
      ]);
      void firstRemember;
      const rememberInsert = { statements: counted.traffic.statements, rows: counted.traffic.rows };

      const countedEmbedder = {
        model: 'bench',
        embed: async (texts) => texts.map(() => [0.1, 0.2]),
      };
      const countedMemory = new entry.build.memory.MemoryService({
        store: countedStore,
        embedder: countedEmbedder,
        embeddingModel: 'custom:bench',
      });
      resetTraffic(counted.traffic);
      await countedMemory.remember({
        bankId: MEMORY_BANK,
        key: 'remember-count-key',
        content: 'first content',
      });
      const rememberFirst = counted.traffic.statements;
      resetTraffic(counted.traffic);
      await countedMemory.remember({
        bankId: MEMORY_BANK,
        key: 'remember-count-key',
        content: 'updated content',
      });
      const rememberSupersede = counted.traffic.statements;

      const batches = await memoryBatchCounts(entry.build, counted.db, counted.traffic);

      results.builds[entry.label].memory = {
        seedRows: MEMORY_SEED_ROWS,
        ensureMs,
        indexPresent: indexes.includes('agent_memory_unit_bank_key_idx'),
        indexes,
        keyQuery: {
          statements: keyCounts.statements,
          rows: keyCounts.rows,
          total: keyCounts.total,
        },
        explain: plan,
        pageQuery: pageCounts,
        queryPage: queryCounts,
        scopePage: scopeCounts,
        rememberInsert,
        remember: { first: rememberFirst, supersede: rememberSupersede },
        batches,
      };
    }

    // Interleaved wall-clock rounds on the same large tables (plain store, no counting proxy).
    const wall = Object.fromEntries(builds.map((entry) => [entry.label, []]));
    for (const entry of builds) {
      const store = new entry.build.memory.LucidMemoryStore(opened[entry.label], {
        autoCreateTables: false,
      });
      const embedder = { model: 'bench', embed: async (texts) => texts.map(() => [0.1, 0.2]) };
      const service = new entry.build.memory.MemoryService({
        store,
        embedder,
        embeddingModel: 'custom:bench',
      });
      entry.rawStore = store;
      entry.rawService = service;
      // Warm any lazy connection / statement cache without touching the measured keys.
      await store.listUnits({ bankId: MEMORY_BANK, limit: 1 });
    }
    for (let round = 0; round < MEMORY_WALL_ROUNDS; round += 1) {
      const order = round % 2 === 0 ? builds : [...builds].reverse();
      for (const entry of order) {
        const store = entry.rawStore;
        const service = entry.rawService;
        const keyCalls = 3;
        const keyStart = process.hrtime.bigint();
        for (let i = 0; i < keyCalls; i += 1) {
          await store.listUnits({ bankId: MEMORY_BANK, key: MEMORY_KEY, limit: 50 });
        }
        const keyMs = Number(process.hrtime.bigint() - keyStart) / 1e6 / keyCalls;

        const pageStart = process.hrtime.bigint();
        await store.listUnits({ bankId: MEMORY_BANK, limit: 50 });
        const pageMs = Number(process.hrtime.bigint() - pageStart) / 1e6;

        const queryStart = process.hrtime.bigint();
        await store.listUnits({
          bankId: MEMORY_BANK,
          query: 'seed memory content',
          limit: 50,
        });
        const queryMs = Number(process.hrtime.bigint() - queryStart) / 1e6;

        const scopeStart = process.hrtime.bigint();
        await store.listUnits({
          bankId: MEMORY_BANK,
          scopeFilter: { allowedTags: ['team:a'], strictTagsOnly: true },
          limit: 50,
        });
        const scopeMs = Number(process.hrtime.bigint() - scopeStart) / 1e6;

        const rememberCalls = 2;
        const rememberStart = process.hrtime.bigint();
        for (let i = 0; i < rememberCalls; i += 1) {
          await service.remember({
            bankId: MEMORY_BANK,
            key: `bench-remember-${entry.label}-${round}-${i}`,
            content: `remembered content ${round}-${i}`,
          });
        }
        const rememberMs = Number(process.hrtime.bigint() - rememberStart) / 1e6 / rememberCalls;
        wall[entry.label].push({ keyMs, pageMs, queryMs, scopeMs, rememberMs });
      }
    }
    for (const entry of builds) {
      const samples = wall[entry.label];
      const pick = (field) => stats(samples.map((sample) => sample[field]));
      results.builds[entry.label].memoryWall = {
        rounds: samples.length,
        keyMs: pick('keyMs'),
        pageMs: pick('pageMs'),
        queryMs: pick('queryMs'),
        scopeMs: pick('scopeMs'),
        rememberMs: pick('rememberMs'),
      };
    }
  } finally {
    for (const entry of builds) {
      if (opened[entry.label] !== undefined) await opened[entry.label].manager.closeAll();
    }
    for (const name of dbNames) {
      await adminPg(adminBuild.pg, PG_URL, [
        `DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`,
      ]);
    }
  }
}

// ── Runner ───────────────────────────────────────────────────────────────────

const builds = [];
if (args.root !== undefined) {
  builds.push({ label: 'build', build: await loadBuild(args.root) });
} else {
  if (args.baseline === undefined || args.branch === undefined) {
    console.error('usage: node bench/run.mjs --baseline <root> --branch <root> [--rounds N]');
    process.exit(1);
  }
  builds.push({ label: 'baseline', build: await loadBuild(args.baseline) });
  builds.push({ label: 'branch', build: await loadBuild(args.branch) });
}

const results = { config: { redis: REDIS_URL, rounds: ROUNDS }, builds: {} };
for (const entry of builds) results.builds[entry.label] = {};
const only = args.only;
const want = (name) => only === undefined || only === name;

const suffix = `${process.pid}`;

// 1. Redis sink (deterministic counts; 2 rounds to confirm stability).
if (want('redis-sink')) {
  for (const entry of builds) {
    const rounds = [];
    for (let round = 0; round < 2; round += 1) rounds.push(await redisSinkRound(entry.build));
    results.builds[entry.label].redisSink = rounds[rounds.length - 1];
    results.builds[entry.label].redisSinkRounds = rounds;
  }
}

// 2. Poppy stream (deterministic counts; 2 rounds).
if (want('poppy-stream')) {
  for (const entry of builds) {
    const rounds = [];
    for (let round = 0; round < 2; round += 1) rounds.push(await poppyStreamRound(entry.build));
    results.builds[entry.label].poppyStream = rounds[rounds.length - 1];
    results.builds[entry.label].poppyStreamRounds = rounds;
  }
}

// 3. Postgres store counts + worker idle + interleaved wall clock.
if (want('pg-turn') || want('worker-idle')) {
  const storeDbs = {};
  const dbNames = builds.map((entry) => `perf_agent_${entry.label}_${suffix}`);
  const adminBuild = builds[0].build;
  try {
    for (const name of dbNames) {
      await adminPg(adminBuild.pg, PG_URL, [
        `DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`,
        `CREATE DATABASE ${quoteIdent(name)}`,
      ]);
    }
    for (const entry of builds) {
      const dbUrl = urlWithDatabase(PG_URL, `perf_agent_${entry.label}_${suffix}`);
      const db = lucidDb(entry.build, dbUrl);
      const counted = countingDb(db);
      const store = new entry.build.agent.LucidAgentStore(counted.db);
      await store.ensureSchema();
      storeDbs[entry.label] = { dbUrl };
      if (want('pg-turn')) {
        const counts = [];
        for (let round = 0; round < 2; round += 1) {
          counts.push(await pgCountsRound(entry.build, db));
        }
        results.builds[entry.label].pgCounts = counts[counts.length - 1];
        results.builds[entry.label].pgCountsRounds = counts;
      }
      if (want('worker-idle')) {
        const rounds = [];
        for (let round = 0; round < 2; round += 1) {
          rounds.push(await workerIdleRound(entry.build, store, counted.traffic));
        }
        results.builds[entry.label].workerIdle = rounds[rounds.length - 1];
        results.builds[entry.label].workerIdleRounds = rounds;
      }
      await db.manager.closeAll();
    }
    if (want('pg-turn') && builds.length === 2) {
      // Interleaved wall-clock rounds: baseline/branch alternate order each round.
      const wall = { baseline: [], branch: [] };
      for (let round = 0; round < ROUNDS; round += 1) {
        const order = round % 2 === 0 ? builds : [...builds].reverse();
        for (const entry of order) {
          const db = lucidDb(entry.build, storeDbs[entry.label].dbUrl);
          try {
            const sample = await pgWallRound(entry.build, db);
            wall[entry.label].push(sample);
          } finally {
            await db.manager.closeAll();
          }
        }
      }
      for (const entry of builds) {
        const samples = wall[entry.label];
        results.builds[entry.label].pgWall = {
          rounds: samples.length,
          appendMs: stats(samples.map((sample) => sample.appendMs)),
          updateMs: stats(samples.map((sample) => sample.updateMs)),
        };
      }
    }
  } finally {
    for (const name of dbNames) {
      await adminPg(adminBuild.pg, PG_URL, [
        `DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`,
      ]);
    }
  }
}

if (want('memory')) {
  await memorySuite(builds, builds[0].build);
}

if (args.json) {
  console.log(JSON.stringify(results, null, 2));
  process.exit(0);
}

console.log('== adonis-agent perf bench ==');
for (const entry of builds) {
  const data = results.builds[entry.label];
  console.log(`\n[${entry.label}] ${entry.build.root}`);
  if (data.redisSink !== undefined) {
    const r = data.redisSink;
    console.log(
      `  redis-sink: frames=${r.frames} attach=${r.attachBillable} stream=${r.streamBillable} total=${r.totalBillable} billable/frame=${fmt(r.perFrame)} multiSubscriberDuplicates=${r.multiSubscriberDuplicates}`,
    );
    console.log(`    stream commands: ${JSON.stringify(r.streamCommands)}`);
  }
  if (data.poppyStream !== undefined) {
    const p = data.poppyStream;
    console.log(
      `  poppy-stream: ${p.billable} billable in ${p.elapsedMs} ms = ${fmt(p.perSecond)}/s commands=${JSON.stringify(p.commands)}`,
    );
  }
  if (data.pgCounts !== undefined) {
    const p = data.pgCounts;
    console.log(
      `  pg-turn counts: appendMessage=${fmt(p.appendStatements)} updateToolCall=${fmt(p.updateToolCallStatements)} scriptedTurn=${p.turnStatements} statements`,
    );
  }
  if (data.workerIdle !== undefined) {
    const w = data.workerIdle;
    console.log(
      `  worker-idle: ${w.statements} statements in ${w.elapsedMs} ms (${w.ticks} ticks, ${fmt(w.statementsPerSecond)} stmt/s)`,
    );
  }
  if (data.pgWall !== undefined) {
    const w = data.pgWall;
    console.log(
      `  pg-turn wall (${w.rounds} interleaved rounds): appendMessage median=${fmt(w.appendMs.median, 3)} ms [${fmt(w.appendMs.min, 3)}–${fmt(w.appendMs.max, 3)}]; updateToolCall median=${fmt(w.updateMs.median, 3)} ms [${fmt(w.updateMs.min, 3)}–${fmt(w.updateMs.max, 3)}]`,
    );
  }
  if (data.memory !== undefined) {
    const m = data.memory;
    console.log(
      `  memory (${m.seedRows} rows): ensureMs=${fmt(m.ensureMs, 1)} bankKeyIndex=${m.indexPresent}`,
    );
    console.log(
      `    listUnits(key) statements=${m.keyQuery.statements} rows=${m.keyQuery.rows} total=${m.keyQuery.total} plan=${m.explain.plan} exec=${fmt(m.explain.executionMs, 3)} ms blocks=${m.explain.sharedHitBlocks}+${m.explain.sharedReadBlocks}`,
    );
    console.log(
      `    listUnits(page) statements=${m.pageQuery.statements} rows=${m.pageQuery.rows} items=${m.pageQuery.items} total=${m.pageQuery.total}`,
    );
    console.log(
      `    listUnits(query) statements=${m.queryPage.statements} rows=${m.queryPage.rows} items=${m.queryPage.items} total=${m.queryPage.total}`,
    );
    console.log(
      `    listUnits(scope) statements=${m.scopePage.statements} rows=${m.scopePage.rows} items=${m.scopePage.items} total=${m.scopePage.total}`,
    );
    console.log(
      `    remember statements: first=${m.remember.first} supersede=${m.remember.supersede} (insertUnits1=${m.rememberInsert.statements})`,
    );
    console.log(`    batches: ${JSON.stringify(m.batches)}`);
  }
  if (data.memoryWall !== undefined) {
    const w = data.memoryWall;
    console.log(
      `  memory wall (${w.rounds} interleaved rounds): listUnits(key) median=${fmt(w.keyMs.median, 3)} ms [${fmt(w.keyMs.min, 3)}–${fmt(w.keyMs.max, 3)}]; listUnits(page) median=${fmt(w.pageMs.median, 3)} ms [${fmt(w.pageMs.min, 3)}–${fmt(w.pageMs.max, 3)}]; listUnits(query) median=${fmt(w.queryMs.median, 3)} ms [${fmt(w.queryMs.min, 3)}–${fmt(w.queryMs.max, 3)}]; listUnits(scope) median=${fmt(w.scopeMs.median, 3)} ms [${fmt(w.scopeMs.min, 3)}–${fmt(w.scopeMs.max, 3)}]; remember median=${fmt(w.rememberMs.median, 3)} ms [${fmt(w.rememberMs.min, 3)}–${fmt(w.rememberMs.max, 3)}]`,
    );
  }
}
