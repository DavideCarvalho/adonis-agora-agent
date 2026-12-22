---
"@adonis-agora/agent": patch
---

Performance improvements across streaming, turn persistence, workers, memory and RAG, with no API changes:

- Redis token stream sink publishes compact frames and pipelines writes, cutting billable Redis commands ~66%, and shares one subscriber connection across concurrent subscriptions.
- Poppy stream skips idle conversation reads (~44% fewer Redis GETs).
- `appendMessage` inserts with a single statement, `updateToolCall` uses a bounded PK cache, and turn loading joins thread + window queries.
- `ActionProposalWorker` backs off exponentially while idle up to a configurable `maxIdlePollIntervalMs`.
- Memory schema adds `agent_memory_unit_bank_key_idx` `(bank_id, key)` and `agent_memory_unit_bank_source_idx` `(bank_id, source_id)` indexes (also applied to existing tables by runtime ensure), and fixes MySQL `TEXT` default syntax.
- Memory writes (`insertUnits`, `insertLinks`, `linkUnitEntities`, `setUnitEmbeddings`, `upsertEntities`, `recordSuppressions`, `recordIngest`, `reembed`) are batched; `listUnits` pushes pagination into SQL when no scope/query filter is present; consolidation batches supersede links.
- `PgVectorStore` and pgvector memory index combine search `set_config` statements.
