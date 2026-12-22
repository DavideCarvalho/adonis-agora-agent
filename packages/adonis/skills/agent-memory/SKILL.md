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
  memoryEngine: structuredMemory({ store: 'lucid', embeddings: 'openai' }),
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
fails; `vectorIndex: 'scan'` runs without it but only ranks the 500 most recent units. A vector has
at most 2000 dimensions.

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

Source: `packages/adonis/docs/memory/structured-memory.mdx`.

### Pattern 2 — erase a person

One bank per person: `purgeBank(bankId)` erases everything. In shared banks, `forgetByTag({ tag })`
deletes the tagged units only: mental models and entities built from them stay, so delete the
mental models that cite those units first.

Source: `packages/adonis/docs/memory/forgetting.mdx`.

### Pattern 3 — change the embedding model

Deploy the new `embeddings`, then run `memory.reembed()` once. Until then old units are found by
text, graph and time, not by meaning.

Source: `packages/adonis/docs/memory/production.mdx`.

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

### CRITICAL — trusting tags to protect mental models and entities

Both are bank-wide. Consolidation summarizes tagged units into mental models that every reader of
the bank can recall, unless the filter has `strictTagsOnly: true`. Use separate banks for private
content.

Source: `packages/adonis/docs/memory/isolation.mdx`.

### HIGH — writing without the tenant the agent reads with

Turns recall with `resolveBank`'s `tenantId`, else `actor.tenantRef`, else `null`. A write without
`tenantId` stores the unit under no tenant, so an agent with a tenant does not find it, and clears the bank's
tenant until the next write that passes one.

Source: `packages/adonis/src/memory/memory-service.ts`.

### HIGH — leaving out `store` when the agent's store is not named `'lucid'`

Memory then falls back to process memory without a warning. Set `store: 'lucid'`, and `connection`
when the agent does not use the app's default Lucid connection.

Source: `packages/adonis/providers/agent_provider.ts`.
