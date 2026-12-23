---
"@adonis-agora/agent": minor
---

`memory.recall({ timeoutMs })` limits how long the searches may take: one still running then is left out and named in the new `timedOut` of the result, and PostgreSQL cancels it. Recall also does less work on large PostgreSQL banks: it ranks at most 1,000 units by text, and finds pinned units with an index, created at the next start.
