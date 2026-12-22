---
"@adonis-agora/agent": minor
---

Structured memory connects to the rest of the app, with Agora's libraries or your own:

- `memoryScope({ bank, write, read, can })` builds `resolveBank` from permissions. `can` is any function, or `authzMemoryPermissions()` (`@adonis-agora/agent/authz`).
- `memoryEngine.person` and `memory.erasePerson(id)` erase everything about a person. `eraseOn` runs it when an account is deleted: `'authkit'`, or an event your app emits.
- `memory.retainFile()` remembers a file, and `memoryEngine.files` keeps it: `memoryFiles.drive()`, `memoryFiles.media()` or a `MemoryFileStore`. `memory.openFile()` links a recalled fact to its file, checking tags, and `memory.readFile()` answers its bytes. Files are deleted with their facts. Adds the `agent_memory_file` table (created at boot).
