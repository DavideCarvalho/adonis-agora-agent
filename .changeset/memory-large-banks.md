---
"@adonis-agora/agent": patch
---

Structured memory stays fast on banks with hundreds of thousands of units (PostgreSQL). Recall ranks at most 2,000 units by text: when the words of a query match more than that, the units with the rare words and those with all the common words together come first. Starting the app no longer reads the whole unit table, nor locks it, when the vector column and its index already exist.
