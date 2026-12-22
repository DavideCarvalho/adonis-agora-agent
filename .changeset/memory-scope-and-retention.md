---
"@adonis-agora/agent": minor
---

Structured memory: tags now cover everything derived from tagged facts, and facts are no longer lost by accident.

**Privacy**

- Consolidation works on one group of `scopeTags` at a time. Mental models carry the tags of their units and follow the reader's `scopeFilter`, and a fact no longer supersedes one with the same `key` and other tags. In banks that have tagged units, mental models consolidated by an earlier version are hidden, except from `scopeFilter: 'all'`, until consolidation writes them again. Adds the `agent_memory_mental_model.scope_tags` column (created at boot).
- Each unit records the names it uses for an entity (new table `agent_memory_entity_name`, created and filled at boot). A reader only sees, and matches, names and aliases used by units they can see; tagged facts no longer write entity summaries; and forgetting a fact erases the names only it used. Names match whole words, so "Ana" is no longer found in "semana". `hit.entities` has the names as each fact wrote them.
- `forgetByTag` also deletes mental models with the tag. `forget` deletes the consolidated mental models built from the unit. Both delete the entities nothing else mentions.
- A document retained without a `source` has the source type `document`, so facts forgotten from it stay forgotten.

**Retention**

- Automatic retain keeps a conversation in parts of 20 messages, so facts from its beginning are no longer deleted as it grows. `forget({ documentId })` covers every part.
- A new version of a document with no facts deletes the previous ones.
- Pending `in-process` jobs run at shutdown, for up to 10 seconds.
- A write no longer changes the tenant of an existing bank.
- Parallel first writes to a bank no longer fail, and parallel writes of one `key` leave a single current fact.

**Setup**

- `memoryEngine` uses the agent's Lucid store and connection, whatever its name. **If your agent's store is on a non-default connection and you never set `memoryEngine.connection`, your memories are on the default one: set `connection` to keep reading them there.**
- `autoCreateTables: false` also applies to pgvector.
- Vectors wider than 2000 dimensions are stored and searched without an index, with a warning, instead of failing.
- `reembed` also covers mental models (`mentalModels` in its result), and recall no longer compares their vectors across embedding models. Adds the `embedding_model` column to `agent_memory_mental_model`.
- External indexes receive `markSuperseded`.
