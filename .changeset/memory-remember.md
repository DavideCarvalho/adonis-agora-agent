---
"@adonis-agora/agent": minor
---

Structured memory: `MemoryService.remember()` writes a keyed fact as-is (no extraction model) and supersedes the previous fact with the same key and scope tags — for explicit "remember this" tools and for importing memory from another system. `listUnits` filters by `key`. `structuredMemory.resolveBank` may return `bank` metadata (its `mission` steers extraction when auto-retain creates the bank), and the new `beforeRetain` hook redacts or skips what auto-retain sends.
