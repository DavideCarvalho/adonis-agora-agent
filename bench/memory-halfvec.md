# Half precision in the pgvector index

`node bench/memory-halfvec.mjs <url> 100000 <container>` (see the script for the container)

100,000 synthetic vectors of 512 dimensions, 100 queries for the 10 nearest, PostgreSQL 17, pgvector
0.8.6, `shared_buffers` 256 MB, 2026-12-23:

| `vectorType` | index | built in | recall@10 | in memory, median (p95) | after a cold start, median (p95) |
| --- | ---: | ---: | ---: | ---: | ---: |
| `vector` | 260 MB | 30 s | 97.0% | 0.8 ms (1.2) | 19.0 ms (46.9) |
| `halfvec` | 130 MB | 31 s | 99.0% | 1.0 ms (2.2) | 7.4 ms (35.7) |

Recall@10 is the share of the true 10 nearest (an exact scan) that the index returns. The two points
between them come from how each graph happened to be built, not from the precision: read them as
"no loss". Once everything is in memory there is nothing to gain. The gain is in what has to be read
from disk, so it matters when the index is larger than the memory of the database.

The vectors are synthetic. Check with your own before switching a bank you depend on.
