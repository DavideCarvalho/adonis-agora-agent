# adonis-agent 1.x performance sweep — results

Baseline: `origin/master` at `0d8898ba` (detached worktree `perf-baseline`).
Branch: `perf/1x-2026-12` (`perf-1x-2026-12` worktree), zero breaking changes.
Script: [`bench/run.mjs`](./run.mjs) — same script and inputs for both builds, importing each built `dist`.

## Environment & method

- Node `v24.22.2`, pnpm `12.29.0`, ephemeral containers only:
  - Redis (`perf-agent-redis`, redis:7-alpine)
  - Postgres (`perf-agent-pg`, postgres:17-alpine)
  - MySQL (`perf-agent-mysql`, mysql:8.4)
  - pgvector (`perf-agent-pgvector`, pgvector/pgvector:pg17)
- Deterministic primary metrics: statement counts from a counting DB proxy, Redis `INFO commandstats` billable commands (`cmd.split('|')[0]`), and rows returned. Repeated runs produce identical counts.
- Wall-clock: interleaved baseline/branch rounds (5 rounds unless noted), median `[min–max]`, run under `flock /tmp/perfaudit-bench.lock`.
- Reproduce:

```bash
REDIS_URL=... PG_URL=... flock /tmp/perfaudit-bench.lock -c \
  "node bench/run.mjs --baseline ../perf-baseline --branch . --rounds 5 --json"
```

## Redis token stream sink

134 chunk frames + terminal end, 3 concurrent subscribers, 1 sink client.

| Metric | Baseline | Branch | Change |
| --- | ---: | ---: | --- |
| Attach billable Redis commands | 5 | 5 | unchanged |
| Stream billable Redis commands | 810 | 274 | **−66%** |
| Total billable Redis commands | 815 | 279 | **−66%** |
| Billable commands per frame | 6.04 | 2.04 | **−66%** |
| Duplicate deliveries to a subscriber | 3 | 1 | fixed (0 duplicates) |
| `LRANGE` calls (stream) | 135 | 1 | **−99%** |
| `MULTI`/`EXEC` transactions | 134 / 134 | 0 / 0 | replaced by pipelined `RPUSH`+`PUBLISH` |
| `EXPIRE` calls | 136 | 2 | throttled to TTL/2 + end |

Wire protocol stays rolling-upgrade compatible: new frame messages carry `{v,p,i,e}`; old subscribers wake and fall back to `LRANGE`; new subscribers fall back to `LRANGE` on legacy `'chunk'` messages; `'end'` remains plain `'end'`. One subscriber connection is shared across concurrent subscriptions.

## Poppy stream idle polling

3.2 s wall window, working state with no new events.

| Metric | Baseline | Branch | Change |
| --- | ---: | ---: | --- |
| Billable `GET`s | 16 | 9 | **−44%** |
| Billable `GET`s/sec | 5.00 | 2.81 | **−44%** |

Stream open reads `getConversation` only while `working === null`; `redisPoppyStore.listEvents` returns `[]` immediately when `afterSeq >= last`.

## Turn persistence & history loading (Postgres)

| Path | Baseline statements | Branch statements | Change |
| --- | ---: | ---: | --- |
| `appendMessage` | 3 | 2 | **−33%** (`INSERT ... SELECT COALESCE(MAX(seq),0)+1`) |
| `updateToolCall` | 2 | 1 | **−50%** (bounded PK cache from `recordToolCall`) |
| Scripted turn (append + load window + tool call) | 18 | 13 | **−28%** |

Wall-clock, 5 interleaved rounds:

| Operation | Baseline median [min–max] | Branch median [min–max] | Change |
| --- | --- | --- | --- |
| `appendMessage` | 6.229 ms [5.382–8.674] | 5.327 ms [4.733–5.762] | **−14.5%** |
| `updateToolCall` | 3.528 ms [2.858–5.331] | 2.177 ms [1.975–2.417] | **−38.3%** |

## Action proposal worker idle polling

10.5 s idle window.

| Metric | Baseline | Branch | Change |
| --- | ---: | ---: | --- |
| Idle ticks | 11 | 4 | **−64%** |
| Statements | 33 | 12 | **−64%** |
| Statements/sec | 3.14 | 1.14 | **−64%** |

Additive `maxIdlePollIntervalMs` (default `max(pollIntervalMs, min(5000, pollIntervalMs * 5))`); wait doubles on idle ticks up to cap and resets on any work. `runOnce()` semantics unchanged.

## Memory subsystem (Hindsight index + batching + pagination)

150,000 wide rows in `agent_memory_unit` for `bank-main` (3 with key `key-target`), ANALYZE'd. Tables seeded in baseline shape (without the new indexes); each build runs its own runtime `ensureMemoryTables`.

### Index upgrade & `listUnits(key)`

| Metric | Baseline | Branch | Change |
| --- | --- | --- | --- |
| `agent_memory_unit_bank_key_idx` present after ensure | false | true | added `(bank_id, key)` |
| `agent_memory_unit_bank_source_idx` present after ensure | false | true | added `(bank_id, source_id)` |
| `ensureMemoryTables` on 150k existing rows | 6138.6 ms | 5970.1 ms | index built in place |
| `listUnits(key)` statements / rows / total | 1 / 3 / 3 | 1 / 3 / 3 | unchanged result |
| `EXPLAIN ANALYZE` plan | `Sort -> Gather -> Seq Scan` | `Limit -> Aggregate -> Index Scan using agent_memory_unit_bank_key_idx` | index scan |
| `EXPLAIN` execution time | 41.686 ms | 0.176 ms | **−99.6%** |
| Shared blocks hit + read | 14,345 + 2,325 | 13 + 0 | **−99.9%** |

### `listUnits` pagination pushdown (150k rows)

| Metric | Baseline | Branch | Change |
| --- | ---: | ---: | --- |
| `listUnits(page limit=50)` statements | 1 | 1 | unchanged |
| Rows transferred from DB | 150,000 | 50 | **−99.97%** |
| Returned items / total | 50 / 150,000 | 50 / 150,000 | identical |

### Memory wall-clock (5 interleaved rounds)

| Operation | Baseline median [min–max] | Branch median [min–max] | Change |
| --- | --- | --- | --- |
| `listUnits(key)` | 47.132 ms [35.610–64.011] | 1.743 ms [0.942–3.738] | **−96.3%** (~27×) |
| `listUnits(page)` | 884.372 ms [779.611–1207.765] | 35.623 ms [30.505–47.187] | **−96.0%** (~25×) |
| `remember` (update/supersede path) | 61.570 ms [52.484–93.999] | 16.305 ms [8.498–18.166] | **−73.5%** (~3.8×) |

### Statement counts: batched memory writes (Postgres, 150k table)

| Method (batch size) | Baseline | Branch | Change |
| --- | ---: | ---: | ---: |
| `insertUnits` (120) | 120 | 3 | **−97.5%** |
| `insertLinks` (120) | 120 | 2 | **−98.3%** |
| `linkUnitEntities` (100) | 200 | 2 | **−99.0%** |
| `setUnitEmbeddings` (120) | 120 | 2 | **−98.3%** |
| `upsertEntities` new (40) | 41 | 2 | **−95.1%** |
| `upsertEntities` update (40) | 41 | 2 | **−95.1%** |
| `recordSuppressions` (100) | 200 | 1 | **−99.5%** |
| `recordIngest` (1) | 2 | 1 | **−50%** |
| `reembed` (64) | 66 | 3 | **−95.5%** |
| `remember` first insert / supersede | 5 / 6 | 5 / 6 | unchanged semantics (calls batched store) |

`consolidateBank` now inserts supersede links once per pass instead of per older unit. `PgvectorMemoryIndex.upsert` batches per bank in chunks of 50 and combines the two `set_config` search settings into one statement.

Also fixed MySQL schema portability: `TEXT` defaults use `DEFAULT ('{}')` / `DEFAULT ('[]')` expression syntax accepted by MySQL 8.4 `LONGTEXT`; fresh memory tables now create on SQLite, Postgres and MySQL.

## RAG / pgvector

`PgVectorStore` and `PgvectorMemoryIndex` combine `hnsw.iterative_scan` + `hnsw.ef_search` `set_config` calls into one `SELECT set_config(...), set_config(...)` per search: **2 → 1 statement per search** (verified by `test/rag-pgvector-upgrades.spec.ts`; live SQL verified against pgvector).

## Coverage matrix

| Subsystem | Examined | Benchmarked | 1.x action |
| --- | --- | --- | --- |
| Redis token stream sink / client | yes | yes | coalesced pub/sub + pipeline, shared subscriber, TTL throttle |
| Poppy stream / Redis Poppy store | yes | yes | skip idle reads, early empty `listEvents` |
| Turn loop / `appendMessage` / `max(seq)` / `updateToolCall` / history window | yes | yes | single-statement insert, PK cache, joined thread+window load |
| Action proposal worker idle loop | yes | yes | capped exponential idle backoff |
| Memory schema / runtime ensure / Hindsight index | yes | yes | additive `(bank_id,key)` + `(bank_id,source_id)` indexes, MySQL DDL fix |
| Memory Lucid store writes & reads | yes | yes | chunked multi-row writes, CASE updates, dedup, conflict-ignore, listUnits SQL pushdown |
| Memory pgvector index / consolidation / reembed | yes | yes | batched upsert, combined `set_config`, batched supersede links |
| RAG `PgVectorStore` search settings | yes | test-verified | combined `set_config` (2→1) |
| Streaming/SSE parser & chat client | yes | no (pure parsing) | none needed |
| Thread subscription/replay & token sink (Lucid) | yes | no | already coalesced/idle-polls/purges chunked |
| Governance/quota & list endpoints | yes | no | already batched labels + keyset pages + indexes |
| MCP client/server session pool & lazy deps | yes | no | `jose` already lazy; sweeper unref'd ≤60s |
| Channels executor / dashboard SPA | yes | no | lazy registration poll only when handler missing; SPA static |
| In-memory store | yes | no | dev/test/prototype only; unchanged |
| Qdrant RAG live | yes | skipped | no Qdrant service available |
| MySQL memory tables | yes | real DB tests | portability fix verified on MySQL 8.4 |
