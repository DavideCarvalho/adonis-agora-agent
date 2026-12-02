---
'@adonis-agora/agent': patch
---

Re-mint attachment urls inside `load:thread`, so a short-lived signed link recorded in an old message is still fetchable by the model provider on a later turn. Previously only `GET /agent/threads/:id` re-minted; the run sent the stored url and lost the turn with a download error once it expired. The resolved staging store is now threaded into the loop deps; a store that refuses or throws leaves the recorded attachment untouched.
