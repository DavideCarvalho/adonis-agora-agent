# Performance sweep 2026-12 — 2.x (`perf/next-major`)

This branch contains the non-breaking 1.x sweep (see `bench/results-1x.md`) plus aggressive 2.x
changes that change internal/public contracts where it measurably pays. Baseline is `origin/master`
at `0d8898ba`; the incremental comparison is against 1.x `baddb0b9` (`perf/1x-2026-12`).

## Setup and reproduction

- Node 24.22.2, pnpm 12.29.0; real Redis 7 (`perf-agent-redis`) and Postgres 17 (`perf-agent-pg`).
- Build both checkouts (`pnpm --filter @adonis-agora/agent-dashboard build` then
  `pnpm --filter @adonis-agora/agent build`) before running the same script against both dists.
- Deterministic counts (Redis commands from `INFO commandstats`, SQL statements/rows from a
  counting Lucid proxy) are primary evidence. Wall clock is the median [min–max] of 5 interleaved
  rounds on the same seeded Postgres databases, wrapped in `flock /tmp/perfaudit-bench.lock`.
- Memory suites seed 150,000 `agent_memory_unit` rows; the `scope` filter uses
  `{ allowedTags: ['team:a'], strictTagsOnly: true }` (18,000 matching rows).

```sh
REDIS_URL=redis://127.0.0.1:32945 PG_URL=postgres://postgres:postgres@127.0.0.1:32946/postgres \
  node bench/run.mjs --baseline ../perf-baseline --branch . --rounds 5 --json
REDIS_URL=redis://127.0.0.1:32945 PG_URL=postgres://postgres:postgres@127.0.0.1:32946/postgres \
  node bench/run.mjs --baseline ../perf-1x-2026-12 --branch . --rounds 5 --json
```

## Baseline (`0d8898ba`) → 2.x (`perf/next-major`)

| Area / metric | Baseline | 2.x | Delta |
|---|---:|---:|---:|
| Redis token sink: billable commands, 400 tokens / 134 frames | 815 | 279 | -65.8% |
| Redis token sink: billable commands per frame | 6.04 | 2.04 | -66.2% |
| Redis token sink: duplicated subscribers for 3 SSE streams | 3 | 1 | -66.7% |
| Poppy stream, 3.2 s idle: billable Redis commands | 16 | 5 | -68.8% |
| Poppy stream: idle GETs per second | 5.0 | 0 (1 initial MGET) | ~-100% |
| Postgres store: `appendMessage` statements | 3 | 1 | -66.7% |
| Postgres store: `updateToolCall` statements | 2 | 1 | -50.0% |
| Postgres store: scripted turn statements | 18 | 9 | -50.0% |
| Postgres store: `appendMessage` wall | 7.352 [5.996–8.942] ms | 3.542 [3.179–4.239] ms | -51.8% |
| Postgres store: `updateToolCall` wall | 4.015 [3.529–4.541] ms | 3.894 [2.767–4.420] ms | -3.0% (noisy) |
| `ActionProposalWorker` idle, 10.5 s: statements / ticks | 33 / 11 | 12 / 4 | -63.6% / -63.6% |
| Memory: runtime `(bank_id,key)` index present | no | yes | — |
| Memory: `EXPLAIN` key lookup execution / blocks | 31.143 ms / 14443+2298 | 0.166 ms / 13+0 | -99.5% |
| Memory: `listUnits(key)` wall | 31.631 [24.794–33.999] ms | 1.169 [0.862–2.728] ms | -96.3% |
| Memory: `listUnits(page)` rows returned / wall | 150000 / 497.100 [414.267–731.365] ms | 50 / 23.350 [20.483–26.113] ms | -99.97% / -95.3% |
| Memory: `listUnits(query)` rows returned / wall | 150000 / 559.927 [518.494–738.450] ms | 50 / 406.941 [364.785–450.759] ms | -99.97% / -27.3% |
| Memory: `listUnits(scope)` rows returned / wall | 150000 / 439.941 [395.694–487.846] ms | 50 / 29.197 [26.727–36.442] ms | -99.97% / -93.4% |
| Memory: `remember` statements, first / supersede | 5 / 6 | 3 / 4 | -40.0% / -33.3% |
| Memory: `upsertBank` update statements | 2 | 1 | -50.0% |
| Memory batches: insertUnits120 / insertLinks120 | 120 / 120 | 3 / 2 | -97.5% / -98.3% |
| Memory batches: linkUnitEntities100 / setUnitEmbeddings120 | 200 / 120 | 2 / 2 | -99.0% / -98.3% |
| Memory batches: upsertEntities new40 / update40 | 41 / 41 | 2 / 2 | -95.1% / -95.1% |
| Memory batches: recordSuppressions100 / recordIngest | 200 / 2 | 1 / 1 | -99.5% / -50.0% |
| Memory batches: reembed64 | 66 | 3 | -95.5% |

## Incremental 1.x (`baddb0b9`) → 2.x (2.x-only wins)

| Area / metric | 1.x | 2.x | Delta |
|---|---:|---:|---:|
| Poppy stream, 3.2 s idle: billable Redis commands | 9 (GETs) | 5 (1 MGET + subscribe/unsubscribe) | -44.4% |
| Postgres store: `appendMessage` statements | 2 | 1 | -50.0% |
| Postgres store: scripted turn statements | 13 | 9 | -30.8% |
| Postgres store: `appendMessage` wall | 3.192 [2.888–3.257] ms | 1.724 [1.442–2.303] ms | -46.0% |
| Memory: `listUnits(query)` rows / wall | 150000 / 560.536 [525.675–749.638] ms | 50 / 414.548 [392.973–443.875] ms | -99.97% / -26.0% |
| Memory: `listUnits(scope)` rows / wall | 150000 / 530.150 [430.690–705.491] ms | 50 / 29.376 [26.948–33.651] ms | -99.97% / -94.5% |
| Memory: `remember` statements, first / supersede | 5 / 6 | 3 / 4 | -40.0% / -33.3% |
| Memory: `upsertBank` update statements | 2 | 1 | -50.0% |

`remember` wall-clock is noisy on this shared host (2.x `rememberMs` ranged 5–23 ms across the two
runs); the deterministic statement counts above are the evidence. The memory query filter still
scans the table (no trigram/full-text index); the win is the rows crossing the wire and JS filtering.

## Breaking changes and migration notes

1. **`PoppyStore.pollEvents` is now required.** Custom stores must implement
   `pollEvents(conversationId, afterSeq, limit): Promise<{ conversation, events }>`; `InMemoryPoppyStore`,
   `LucidPoppyStore` and `redisPoppyStore` do. `watchConversation?` is an optional push hook.
2. **Poppy stream prefers push over polling.** With a store that implements `watchConversation`
   (`redisPoppyStore` over ioredis), the stream subscribes on a duplicated connection to
   `${prefix}events`; `appendEvent`, `updateConversation` and `pruneEvents` publish the conversation id.
   The fallback poll interval becomes `max(pollMs, 30_000)` instead of `pollMs`. Migrate by
   implementing `pollEvents` (and `watchConversation` for push) or accept the 30 s safety poll.
   Mutations made directly in Redis outside `redisPoppyStore` can take up to 30 s to wake a stream.
   Redis clients without `duplicate`/`on`/`subscribe` get no watcher and keep polling at `pollMs`.
3. **Memory `listUnits` pushes `query` and `scopeFilter` into SQL** on Postgres, SQLite and MySQL
   (unknown/fake clients keep the JS path). The query is `LOWER(content || ' ' || COALESCE(context,''))
   LIKE ? ESCAPE '!'` (MySQL uses `CONCAT`); SQLite's `LOWER` only folds ASCII, so non-ASCII
   case-insensitive matches can differ from JS `toLowerCase()`. Scope uses Postgres
   `jsonb_exists_any`, SQLite `json_each` and MySQL `JSON_OVERLAPS`, preserving `matchesScopeFilter`
   fail-closed tag semantics. Ensure `scope_tags` holds valid JSON arrays (the schema already does).
4. **Postgres-only single-statement store paths.** `LucidAgentStore.appendMessage` uses a
   data-modifying CTE (insert + thread `updated_at` in one statement, now atomic) and
   `loadThreadForTurn` reads the thread + window with `json_agg` in one statement. SQLite/MySQL keep
   the previous multi-statement paths. `LucidMemoryStore.upsertBank` uses one
   `INSERT ... ON CONFLICT DO UPDATE ... RETURNING *` on Postgres. No public signatures changed;
   Postgres 9.5+ is already required.
5. **`MemoryService.remember` writes the vector/model on insert** and upserts the vector index
   directly instead of calling `setUnitEmbeddings`; stored state is unchanged, statements drop.
6. No schema migration is required beyond the additive indexes from 1.x; 2.x has no changeset.

## Coverage matrix

| Hot path | 1.x (`perf/1x-2026-12`) | 2.x (`perf/next-major`) |
|---|---|---|
| Redis token sink / SSE | compact frames, pipeline, shared subscriber, TTL throttle | inherited (no further 2.x change) |
| Poppy store / stream | early empty listEvents, skip idle conversation read | single-MGET poll + pub/sub watcher, 30 s fallback |
| Lucid agent store (Postgres) | batched message/tool-call writes, worker backoff | single-statement CTE append/turn load |
| `ActionProposalWorker` idle | capped exponential backoff | inherited |
| Structured memory | `(bank_id,key)` + `(bank_id,source_id)` indexes, batched writes, page pushdown, pgvector batching | query/scope SQL pushdown, single-statement `upsertBank`, inline `remember` vector/model |
| RAG pgvector | combined `set_config` per search | inherited (no further 2.x change) |
| Tools / guardrails / SSE / middleware | scanned; no measurable hot-path win worth the risk | no further 2.x breaking win found |
