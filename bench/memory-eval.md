# Memory recall evaluation

`node bench/memory-eval.mjs [--noise 450] [--budget mid] [--rerank]` (build the package first)

31 questions in English and Portuguese over 17 facts, hidden among unrelated ones. Each question has
one right fact. The local embedding model runs for real; the facts are scripted, so this measures
recall, not extraction. `--dist` runs it on another build.

`budget: mid`, 450 unrelated facts, 2026-12-22:

| | hit@1 | hit@3 | hit@8 | MRR | paraphrase MRR | linked hit@8 | median |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1.4.1 | 0.45 | 0.77 | 0.87 | 0.619 | 0.726 | 0.78 | 9 ms |
| now, no reranker | 0.48 | 0.77 | 0.87 | 0.641 | 0.738 | 0.78 | 7 ms |
| now, `reranker: 'local'` | 0.61 | 0.77 | 0.90 | 0.698 | 0.875 | 0.89 | 145 ms |

"Linked" questions are answered by a fact that shares an entity with what the question resembles.

What it was used to decide:

- **Following the graph from the closest facts needs a reranker.** On its own it lowered the MRR
  (0.641 to 0.613): it pushed better answers down.
- **The reranker's order is mixed with the fusion's, not used alone.** Alone, it answered paraphrases
  better but lost linked facts (hit@8 0.78 to 0.56), whose words do not match the question.

The set is small: one question moves an overall figure by about 0.03. Use it to catch large
regressions, not to tune weights. Timings are from a shared machine.
