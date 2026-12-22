---
"@adonis-agora/agent": minor
---

Structured memory: better extraction and recall, closer to how Hindsight does them.

- Long texts are extracted in parts (`retainChunkSize`, 8000 characters), each with the end of the one before as context, instead of one call limited to 25 facts. `retain({ precedingText })` gives the first part context, and automatic retain passes the messages before the part.
- **An unreadable reply from the extraction model is no longer stored as facts.** The model is asked again, a long part is cut in two, and then `retain` throws `MemoryExtractionError`, which a queue or durable run retries.
- `reranker: 'local'` runs a multilingual cross-encoder in the process. With any reranker, recall follows the entities and links of the closest facts, and mixes the reranker's order with the fusion's instead of replacing it.
- Recall no longer loads every entity and mental model of the bank: names are looked up by index, a named entity brings its 200 newest units, and the 200 most recent mental models the reader can see are ranked.
- The `in-process` dispatcher tries a failed retain twice more.
- `beforeRetain` also runs for the context messages, so it is called once more per part after the first.
