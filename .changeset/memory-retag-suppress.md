---
"@adonis-agora/agent": minor
---

Structured memory:
- **Forgotten facts stay forgotten.** `forget({ unitId })` on a fact extracted from a document records a suppression (a hash and the vector, never the text), and later retains of that document skip it, worded the same or close enough. Pass `suppress: false` to opt out. Adds the `agent_memory_suppression` table, created at boot like the other memory tables.
- **Tag-wide operations:**
  - `retag({ from, to, actorRef? })` moves a scope tag across banks (account split);
  - `forgetByTag({ tag })` erases one person's units and suppressions everywhere (LGPD/GDPR);
  - `renameBank(from, to)` moves a whole bank.
- Optional `retag` and `renameBank` hooks on `MemoryVectorIndex` for external indexes.
