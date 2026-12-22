---
"@adonis-agora/agent": minor
---

Structured memory can be seen, by people and by operators:

- With `memoryEngine.person`, authkit's account console gets a **Memory** page where a person reads what is remembered about them and forgets one fact or everything. `memory.memoriesOf(id)` answers the same for a page of your own.
- The agent fills in authkit's data export (`exportData`) with the person's conversations, memories and file names.
- Diagnostics events `memory.retained`, `memory.recalled`, `memory.consolidated`, `memory.forgotten` and `memory.failed`, without any content, and a Memory section on Telescope's Agent tab.
- `agora:doctor --deep` checks memory (`agent.memory`).
- Commands `agent:memory:banks`, `agent:memory:reembed`, `agent:memory:consolidate` and `agent:memory:erase-person`.
- `createMemoryService` refuses `eraseOn`, which it used to ignore.
