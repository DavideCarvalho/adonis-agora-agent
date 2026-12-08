---
'@adonis-agora/agent': minor
'@adonis-agora/agent-dashboard': minor
---

Structured agent memory (`@adonis-agora/agent/memory`), modeled on Hindsight: `retain` / `recall` / `reflect` / `consolidate` over memory banks of facts, experiences, entities and mental models, with 4-way hybrid recall (semantic, full-text, entity graph, temporal) fused by RRF and fail-closed bank, tenant and scope-tag isolation.

- The engine owns embeddings (`embeddings: 'auto'` → local ONNX model via the optional `@huggingface/transformers` peer, else `OPENAI_API_KEY`; or `'openai'` / `'openrouter'` / TEI / your provider / `false`). The local model can be kept on an AdonisJS Drive disk (`cache: { disk: 's3' }`).
- Vectors are stamped with their model; `reembed()` migrates them after a model switch.
- Pluggable vector storage (`vectorIndex`): pgvector built in (HNSW per width, filters in SQL), `'scan'` for SQLite/tests, `MemoryVectorIndex` for anything else.
- Background jobs follow the Agora dispatcher convention: `'auto'` | `'durable'` | `'queue'` (`@adonisjs/queue`) | `'in-process'` | `'sync'` | custom.
- Console: a Memory tab (banks, units, entities, mental models, recall sandbox, consolidate, re-embed) and `/agent/governance/memory/*` routes.
