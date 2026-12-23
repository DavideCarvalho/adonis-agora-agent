---
name: agent-memory
description: >-
  Long-term structured memory for @adonis-agora/agent (@adonis-agora/agent/memory):
  memoryEngine: structuredMemory({ ... }) in config/agent.ts, structuredMemory.resolveBank per
  agent, MemoryService remember / retain / recall / reflect / consolidate / reembed / forget /
  forgetByTag, banks, tenantId, scopeTags and scopeFilter, pgvector and embeddings setup,
  dispatchers. Use for "agent remembers across conversations", "recall returns nothing",
  "memory leaks between users", "erase a user's memories", "change the embedding model".
metadata:
  type: core
  library: "@adonis-agora/agent"
  library_version: "1.4.1"
  framework: adonisjs
sources:
  - "DavideCarvalho/adonis-agent:packages/adonis/docs/memory/structured-memory.mdx"
  - "DavideCarvalho/adonis-agent:packages/adonis/docs/memory/isolation.mdx"
  - "DavideCarvalho/adonis-agent:packages/adonis/docs/memory/integrations.mdx"
  - "DavideCarvalho/adonis-agent:packages/adonis/docs/memory/production.mdx"
  - "DavideCarvalho/adonis-agent:packages/adonis/docs/memory/forgetting.mdx"
  - "DavideCarvalho/adonis-agent:packages/adonis/src/memory/memory-service.ts"
  - "DavideCarvalho/adonis-agent:packages/adonis/src/memory/types.ts"
---

# Structured memory

Facts the agent keeps across conversations, in isolated banks. Not RAG (documents), and not the
keyed `memory: { provider }` config (one line per fact, stored by the host).

## Setup

`memoryEngine` turns the engine on; `structuredMemory` on an agent picks the bank for a turn.
Prefer one bank per person or audience.

```ts no-check
// config/agent.ts
import { AuthActorResolver, defineConfig, stores } from '@adonis-agora/agent'
import { aiSdkModel } from '@adonis-agora/agent/ai-sdk'
import { structuredMemory } from '@adonis-agora/agent/memory'
import { openai } from '@ai-sdk/openai'

export default defineConfig({
  model: () => aiSdkModel(openai('gpt-4o-mini')),
  store: 'lucid',
  stores: { lucid: stores.lucid() },
  actorResolver: new AuthActorResolver(),
  memoryEngine: structuredMemory({ embeddings: 'openai' }),
  defaultAgent: {
    structuredMemory: {
      resolveBank: ({ actor }) => ({
        bankId: `user:${actor.id}`,
        tenantId: actor.tenantRef ?? null,
      }),
    },
  },
})
```

Tables are created at boot. On PostgreSQL the default index needs the pgvector extension, or boot
fails; `vectorIndex: 'scan'` runs without it, but meaning and text only rank the 500 most recent
units (the graph can still reach older ones). Keep vectors at 2000 dimensions or fewer, or searches
run without an index (4000 with `memoryEngine.vectorType: 'halfvec'`, which halves the index size
and needs pgvector 0.7 or newer).

## Core patterns

### Pattern 1 — store and search from app code

`remember` stores a fact as written; the same `key` and `scopeTags` supersede the old value.
`retain` extracts facts from text with a model, usually in the background; the same `documentId`
replaces what that document produced before.

```ts no-check
import type { MemoryService } from '@adonis-agora/agent/memory' // @inject() it

export async function example(memory: MemoryService, userId: string, tenantId: string | null) {
  const bankId = `user:${userId}`
  await memory.remember({ bankId, tenantId, key: 'diet', content: 'Ada is vegetarian' })
  await memory.retain({
    bankId,
    tenantId,
    documentId: 'meeting:1',
    source: { type: 'meeting', id: '1' },
    content: 'Ada: I will present on Friday.',
  })
  return memory.recall({ bankId, tenantId, query: 'what does Ada eat?' })
}
```

An unusable reply from the extraction model throws `MemoryExtractionError` and stores nothing. For better
ordering set `reranker: 'local'` (needs `@huggingface/transformers`); `mid`/`high` budgets use it by
default, and `rerank: true | false` on `recall` or `autoRecall` overrides the budget.

Source: `packages/adonis/docs/memory/structured-memory.mdx`.

### Pattern 2 — erase a person

One bank per person: `purgeBank(bankId)` erases everything. In shared banks, `forgetByTag({ tag })`
deletes the units, mental models, suppressions and kept files with the tag, and the entities nothing
else mentions. Delete or stop retaining the source first, or its facts come back.

Source: `packages/adonis/docs/memory/forgetting.mdx`.

With `memoryEngine.person: { banks, tags }` (functions of the person id returning bank ids and tags),
`memory.erasePerson(id)` purges those banks and forgets those tags, and `memoryEngine.eraseOn` runs it
when an account is deleted: `'authkit'`, or `{ event, personId: (payload) => id }` for an event the
app emits.

### Pattern 3 — change the embedding model

Deploy the new `embeddings`, then run `memory.reembed()` once; it re-embeds units and mental models
and returns `{ reembedded, mentalModels, model }`. Until then old units are found by text, graph and
time and old mental models by text and time, not by meaning.

Source: `packages/adonis/docs/memory/production.mdx`.

### Pattern 4 — connect permissions and files

Build `resolveBank` with `memoryScope({ bank, write, read: { 'channel:managers': 'managers.read' }, can })`:
`read` maps each tag to the permission that reveals it. `can` is any
`(actor, permission, context) => boolean | Promise<boolean>`, or `authzMemoryPermissions({ authz })` from
`@adonis-agora/agent/authz`. Remember files with `memory.retainFile({ bankId, name, contentType,
bytes })`; `memoryEngine.files: memoryFiles.drive({ disk })`, `memoryFiles.media()` or a
`MemoryFileStore` keeps them. `memory.openFile({ bankId, sourceId: hit.sourceId, scopeFilter })`
answers `{ name, contentType, size, url }` or `null` for a file the reader may not see, and
`memory.readFile(...)` with the same input answers `{ name, contentType, bytes }` or `null`. Files
are deleted with their last fact. PDFs need a reader in `fileText`.

Source: `packages/adonis/docs/memory/integrations.mdx`.

### Pattern 5 — learn from the app, and maintain

`memoryEngine.sources: [...]` turns events into memory: `memorySources.event(name, map)` for the app's
own, `.channel('agora:<lib>:<event>', map)` for a diagnostics one, `.cms({ bank, collections })`,
`.payments({ bank })`, `.collaboration({ bank })`, and `.media()` (forgets facts of files deleted from
the library). `map` answers `{ remember }`, `{ retain }`, `{ forget }`, a list, or `null`. Give a
`retain` a `documentId`, so the next version replaces it and a deletion can `forget` it.

Run `memory.maintain()` daily: schedule the durable workflow `agora.agent.memory.maintain`, or run
`node ace agent:memory:maintain`.

Source: `packages/adonis/docs/memory/sources.mdx`.

## Common mistakes

### HIGH — recalling tagged units without allowing their tags

```ts no-check
import type { MemoryService } from '@adonis-agora/agent/memory'

export async function readTeam(memory: MemoryService, userId: string) {
  // Wrong: without a scopeFilter, tagged units are hidden.
  await memory.recall({ bankId: 'team', query: 'salary' })
  // Correct: the reader's tags, plus untagged units.
  return memory.recall({
    bankId: 'team',
    query: 'salary',
    scopeFilter: { allowedTags: [`user:${userId}`] },
  })
}
```

Do not "fix" an empty recall with `scopeFilter: 'all'`: it shows every unit in the bank whatever its
tags. Keep it for admin screens and jobs. `listUnits` has no tag filter unless you pass one.

Source: `packages/adonis/src/memory/retrieval.ts` (`matchesScopeFilter`).

### HIGH — writing without the tenant the agent reads with

Turns recall with `resolveBank`'s `tenantId`, else `actor.tenantRef`, else `null`. A write without
`tenantId` gets the bank's, which is none on a new bank, so an agent with a tenant does not find it.

Source: `packages/adonis/src/memory/memory-service.ts`.

### MEDIUM — running production on process memory

Memory follows the agent's Lucid store and connection, whatever the agent store is called; set
`memoryEngine.connection` to override it. Without a Lucid store, and without
`memoryEngine.store: 'lucid'`, memories are lost on restart (the app warns at boot).

Source: `packages/adonis/providers/agent_provider.ts`.
