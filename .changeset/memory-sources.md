---
"@adonis-agora/agent": minor
---

Structured memory learns from the rest of the app, and looks after itself:

- `memoryEngine.sources` turns events into memories. `memorySources.event()` follows your app's events and `memorySources.channel()` any diagnostics event. Ready-made ones follow published content (`cms`), subscriptions (`payments`), documents written together (`collaboration`) and files deleted from the media library (`media`). A `MemorySource` of your own works too.
- `memory.maintain()` embeds what has no vector and consolidates the banks that changed. Schedule the durable workflow `agora.agent.memory.maintain`, or run `node ace agent:memory:maintain`.
- `autoRecall` can be a function of the turn, to decide with a feature flag. `rerank: true | false` on `recall` and `autoRecall` overrides the budget.
