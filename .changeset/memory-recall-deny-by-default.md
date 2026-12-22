---
"@adonis-agora/agent": minor
---

Structured memory: `recall` and `reflect` hide tagged units when no `scopeFilter` is given, instead of returning the whole bank. This also covers the memory tools and agent turns whose `resolveBank` returns neither `scopeTags` nor `scopeFilter`. To read every unit whatever its tags, pass the new `scopeFilter: 'all'`. `listUnits` is unchanged, and the console still sees the whole bank.
