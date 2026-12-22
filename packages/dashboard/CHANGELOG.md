# @adonis-agora/agent-dashboard

## 1.1.2

### Patch Changes

- [#790](https://github.com/DavideCarvalho/adonis-agora-agent/pull/790) [`ac29f08`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/ac29f08e500bfa1ac233883194bb4c8e6d903685) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - The Memory page also reports how many mental models a re-embed updated.

## 1.1.1

### Patch Changes

- [#765](https://github.com/DavideCarvalho/adonis-agora-agent/pull/765) [`4c6d6c6`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/4c6d6c6b8c5c13b097577c8cb0ff7580b03174e3) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - chore(deps): refresh dependency versions within patch/minor ranges.

## 1.1.0

### Minor Changes

- [#737](https://github.com/DavideCarvalho/adonis-agora-agent/pull/737) [`cf2e2f3`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/cf2e2f3c684995220eb1616f4a87058b8443f671) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Structured agent memory (`@adonis-agora/agent/memory`), modeled on Hindsight: `retain` / `recall` / `reflect` / `consolidate` over memory banks of facts, experiences, entities and mental models, with 4-way hybrid recall (semantic, full-text, entity graph, temporal) fused by RRF and fail-closed bank, tenant and scope-tag isolation.
  
  - The engine owns embeddings (`embeddings: 'auto'` → local ONNX model via the optional `@huggingface/transformers` peer, else `OPENAI_API_KEY`; or `'openai'` / `'openrouter'` / TEI / your provider / `false`). The local model can be kept on an AdonisJS Drive disk (`cache: { disk: 's3' }`).
  - Vectors are stamped with their model; `reembed()` migrates them after a model switch.
  - Pluggable vector storage (`vectorIndex`): pgvector built in (HNSW per width, filters in SQL), `'scan'` for SQLite/tests, `MemoryVectorIndex` for anything else.
  - Background jobs follow the Agora dispatcher convention: `'auto'` | `'durable'` | `'queue'` (`@adonisjs/queue`) | `'in-process'` | `'sync'` | custom.
  - Console: a Memory tab (banks, units, entities, mental models, recall sandbox, consolidate, re-embed) and `/agent/governance/memory/*` routes.

## 1.0.0

### Major Changes

- [#572](https://github.com/DavideCarvalho/adonis-agora-agent/pull/572) [`f480f1e`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/f480f1ed7e15fc8295d930898025504abcb8245b) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - One access option for the agent console: `dashboard.authorize` now gates both the console page and the `/agent/governance/*` routes it reads. `governanceAuthorize` is removed, with no alias, and the console always mounts unless `dashboard: { enabled: false }` (or `governanceQueries: false`).
  
  `authorize` takes what every `@adonis-agora` console takes: an inline function `(ctx) => ...` (the resolved actor comes as an optional second argument, `(ctx, actor) => ...`), an authorizer class (built by the container per request, so `@inject()` works), or a lazy import `() => import('#policies/console_access')` (imported once).
  
  **Breaking:**
  
  - Without `authorize`, the console and `/agent/governance/*` are open outside production and answer `403` to every request in production, with one boot warning. Before, they were not mounted at all without `governanceAuthorize`.
  - Move `governanceAuthorize` to `dashboard.authorize`, take `ctx` first, and read the actor as optional (`actor?.roles`).
  - `dashboard.onUnauthenticated` is removed: return `{ redirectTo: '/login' }` from `authorize` instead. A page navigation is redirected; an API call gets `401 { "error": "unauthenticated", "redirectTo" }`.
  - Denials answer `403 { "error": "forbidden" }` or `401 { "error": "unauthenticated" }`; a page navigation to the console gets the access-denied page.
  - `AgentGovernanceAuthorize` is removed; use `AgentDashboardAuthorize`.
  
  New: `authorizeByToken({ token })`, exported from `@adonis-agora/agent` and `@adonis-agora/agent/dashboard`, allows a request carrying `Authorization: Bearer <token>` (timing-safe) and answers `401` otherwise; it throws at boot when the token is empty. `GET /agent/approvals/mine` stays per-actor and is not gated by `authorize`.

- [#593](https://github.com/DavideCarvalho/adonis-agora-agent/pull/593) [`b57f796`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/b57f796bd3b8ae868cbaf1045e55c43f401caf30) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Every HTTP list route speaks `@adonis-agora/filter`'s wire format: `filter[field]`, a fixed `sort`, cursor paging with `first`/`after` (and `last`/`before` where a list pages backward), and a `{ data, meta: { nextCursor, prevCursor, hasNext, hasPrev } }` body. Unknown filter fields, other sorts and forged cursors answer `400`.
  
  - `GET /agent/threads`, `/agent/attachments`, `/agent/approvals/mine`, `/agent/governance/tool-calls/recent`, `/agent/governance/threads/recent`: `{ data, meta }`, `first` + `after`/`before`. `?limit=` is gone.
  - `GET /agent/governance/approvals/pending`: `filter[actor]` instead of `?actor=`.
  - `GET /agent/governance/runs`: `filter[actor]`, `filter[agent]`, `filter[status]`, `filter[startedAt][gte|lte|between]` instead of `?actor=&agent=&status=&from=&to=`; the body is `{ data, meta }` instead of `{ items, nextCursor, … }`.
  - `GET /agent/threads/:id/action-proposals`: `{ data, meta }` with an opaque `after` cursor; the `X-Action-Proposals-Next` header is gone.
  - React: `AgentClient.listThreads(page?)` and `AgentBackend.listThreads` return `{ data, meta }`; `useThreads()` adds `hasMore` and `loadMore()`.
  - Dashboard client: `listRuns`, `recentThreads`, `recentToolCalls` and `pendingApprovals` return `{ data, meta }`; the feeds take `{ after?, first? }`; `PendingApprovalsFilter.limit` → `first`; the `limit` option → `pageSize`.

- [#561](https://github.com/DavideCarvalho/adonis-agora-agent/pull/561) [`193e580`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/193e580c5bd8c6f0029d90054cc3ec0eeada48e4) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - 1.0. Breaking changes (see "Migrating to 1.0" in the docs):
  
  - `ChatQueueService`: the deprecated `personaFor` option is removed. Use `resolveTarget`.
  - Sandbox kit: `genuiSandboxKit()`, `genuiKitHook()`, `writeSandboxKitDocs()` and `defineSandbox()` no longer check for the options replaced in 0.75 (`entry`, `include`, `css`, `tailwind`, `tailwindCss`), and `assertNoLegacyKitOptions` is no longer exported from `@adonis-agora/agent/genui/kit`. Use `components` and `styles`.
  - `streamTransports` (an alias of `tokenSinks`) is removed. Use `tokenSinks`.
  - agent-dashboard: the console and `resolveApiBase()` no longer read `window.__AGENT_DASHBOARD_BASE__`. Use the injected `agent-dashboard-config` JSON data block, or pass `baseUrl` to `AgentClient`.
  - React: `ApprovalTarget` drops the unused `{ kind: 'legacy' }` member; only `{ kind: 'proposal' }` remains.
  - Requires Node 24 or later.
  
  Also:
  
  - The governance pricing routes are always mounted: with no pricing store bound they answer `501` instead of `404`. The console treats `404` from an older server the same way, and hides the spend-by-feature panel on servers without that route. `isUnavailable` is exported from `@adonis-agora/agent-dashboard/client`.
  - The `react-dom` peer is `^18.0.0 || ^19.0.0`, matching `react`.
  - The optional `@adonis-agora/*` peers (authz, diagnostics, durable, media, telescope) accept `<2.0.0`, release candidates included (`|| >=1.0.0-rc.0 <2.0.0`); `@adonis-agora/agent-dashboard` accepts `@adonis-agora/agent` the same way.
  - `@streamdown/code` 2 is accepted as a peer alongside 1.

### Minor Changes

- [#599](https://github.com/DavideCarvalho/adonis-agora-agent/pull/599) [`77558f4`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/77558f4547709ce3a881e6976991bb53a145896f) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - The agent console now runs on the shared Agora console kit, like durable's.
  
  - Layout: a sidebar grouped as MONITOR (Overview, Reliability), ACTIVITY (Runs, Threads, Tool calls, Generative UI), GOVERNANCE (Approvals, Quota) and CONFIG (Tools, Pricing). The organization picker and the day range moved to the top bar. Below 768px the sidebar becomes a drawer and the pickers move to the top of the page. The console switcher and ⌘K search are the kit's.
  - Look: authkit's palette with the agent's rose accent (`#fb7185`), Sora and JetBrains Mono bundled (no Google Fonts request), light mode on every page. Tailwind 4 and vendored shadcn/ui components (Base UI) replace the hand-written stylesheet.
  - Every page and data region has its own error boundary with a retry, a skeleton shaped like its content, and an empty state. Run and thread lists use the kit's Load more over the cursor envelope.
  - Approve/reject in the Approvals inbox now shows an error when the call fails instead of failing silently.
  - Server: the console's data block gains `viewer` and `signOut`. New `dashboard.viewer(ctx)` and `dashboard.signOut` options; without them the console reads `ctx.auth.user` and uses the sign-out authkit announces on the `agora.consoles` registry. A POST sign-out carries the request's CSRF token.

- [#576](https://github.com/DavideCarvalho/adonis-agora-agent/pull/576) [`f128f83`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/f128f83866fbcc0718841c14d459d1fd8e5e9810) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - The agent governance console joins the Agora console switcher. It registers itself (Agents, `@adonis-agora/agent`) into the shared `'agora.consoles'` registry; its brand becomes a menu of the other Agora consoles the viewer may open, and a Search button (Ctrl/⌘-K) searches every one of them. The agent's own search finds runs and threads by id and the latest runs of an actor or an agent. New routes: `GET /agent/governance/consoles` and `GET /agent/governance/consoles/search?q=`, behind `dashboard.authorize`. Runs and threads open from `#runs/<id>` and `#threads/<id>`. While the switcher asks other consoles, `ctx.agoraProbe` is `true`.

- [`5ff9157`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/5ff9157a7eba0bf2054957e5f3bb840731da8d9b) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - The console follows the viewer's capabilities: actions the viewer may not run are disabled with the reason, using the shared console capability rules (write implies read; a `*` counts only as the last segment of a capability). Ships with the federated-console authentication changes.

- [#638](https://github.com/DavideCarvalho/adonis-agora-agent/pull/638) [`c5493f1`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/c5493f15fa7a898e5a05fccf5b5e77404f728dbc) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Federated console: the governance console can also show other apps' agents (runs, tool calls, threads, spend, approvals, pricing), with an **App** selector (`?app=` in the URL). Each app keeps its own tables and runs its own agent. `dashboard` gains `apps` (`label`, `governance`, `pricing`, `controlPlane: { connection, prefix }`, `timeoutMs`) and `appLabel`; the console reads the other app's governance read-model and prices from its tables (read-only, never created or altered), and sends approvals, rejections and price changes to that app over Redis, which answers with `consoleCommands: { connection, prefix }` in its `config/agent.ts` (one instance runs each command, claimed with `SET NX`). New `GET <path>/governance/apps`; `authorize` may grant `apps`. An unknown app answers 404, an app that does not answer 503 (naming it), a command it does not run 501, its own refusals keep their status (404, 403, 409, 410).

- [#577](https://github.com/DavideCarvalho/adonis-agora-agent/pull/577) [`02b190b`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/02b190be36daa78fef4c13d5f55f8378e21bd0fd) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Organizations (tenancy). With `tenancy.enabled` in `config/context.ts` (new `tenancy` option in `config/agent.ts`, default `'inherit'`, `false` opts out), actors carry the active organization as `tenantRef` (a resolver that sets one wins), `recordUsage` stamps it, threads and runs of another organization answer 404 on every route, and `GET /agent/threads` lists only the organization's threads. `quota: { per: 'tenant' | 'actor-in-tenant' }` budgets per organization (new optional store method `usageBetweenForTenant`, index `(tenant_ref, created_at)` on the token ledger). The console reads only the viewer's organization, or the `tenants` (`'*'` or ids) its `authorize` returns; the header gets an Organization chip/picker kept in `?tenant=`, and `GET /agent/governance/tenants` feeds it. The Lucid governance read-model gains `forTenants(scope)` and `listTenants()`; the Lucid store gains `listThreadsInScope`, `getThreadTenantRef` and `getRunTenantRef`.

- [#654](https://github.com/DavideCarvalho/adonis-agora-agent/pull/654) [`52e6406`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/52e6406f308887111dfbd57f14aa88aa58e2ff8f) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Pricing lists when each rate was last updated (short date, full timestamp on hover, `—` for a row from before it was recorded), the thread detail shows when the thread was created and last updated, and the threads list's last activity shows the full timestamp on hover.

- [#632](https://github.com/DavideCarvalho/adonis-agora-agent/pull/632) [`3538323`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/35383239741c4fb673891d62b6b73382c75fbe75) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Console filters now live in the URL, so a filtered view can be shared, bookmarked and reloaded, and back/forward step through it: the day range (kept across pages), the Runs status, agent and actor, the Tools sort and the chart metric on Overview and Generative UI. They sit in the hash's query (`#runs?status=failed&agent=support`); a value at its default is left out, so existing `#<page>` and `#runs/<id>` links open as before, and opening a run keeps the list's filters.

### Patch Changes

- [#642](https://github.com/DavideCarvalho/adonis-agora-agent/pull/642) [`08d303e`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/08d303e5b6abd4f433f6e01cac3ad373a64c0f64) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Federated console: `GET <path>/governance/apps` now says how each other app is reached and who runs its actions (`mode: 'federated'`, `actions: 'app'`: approvals and price changes go to that app over its `controlPlane`). The App picker tags those apps **federated**, a note at the top of the page says where the picked app's data comes from and who acts on it, and the Approve / Reject and Save price buttons turn off, with the reason, for an app a server reports as read-only here (`actions: 'none'`). Syncs the console kit's `AppModeBadge` / `FederatedNotice`.

- [#611](https://github.com/DavideCarvalho/adonis-agora-agent/pull/611) [`54808c6`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/54808c6b54ab24e7eceadda214a8317b6723bea7) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Console sidebar matches the old authkit admin console exactly (Agora console kit): nav rows are 32px with no gap between them, section labels and the brand/switcher header use authkit's spacing, the footer role shows as sent (no forced uppercase), and the theme toggle sits left-aligned with a 13px icon next to a 26px sign-out button.

- [#604](https://github.com/DavideCarvalho/adonis-agora-agent/pull/604) [`cf5305c`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/cf5305c4f6e69cd2e7d4a2eacf2d2fc1ad12956e) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Server: the `agora.consoles` registry accepts the `flags` and `cms` icon keys, so those consoles show their own tile instead of `generic`. Console: the console switcher shows the CMS console with its own orange tile and glyph, and the kit gains a 16px `DocumentIcon`; the collapsible nav section toggle has a test pinning its focus ring (Agora console kit round 3).

- [#601](https://github.com/DavideCarvalho/adonis-agora-agent/pull/601) [`cfee356`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/cfee3564ebccda6f0cb943b91d2a748b6a0aaef8) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Console footer: the signed-in user's role now shows when no `viewer` hook is set. The structural read of `ctx.auth.user` takes `role`, `roles` (strings, `{ name }` or authz `{ role }` rows) and `globalRoles`, plus the global roles of authkit's per-request identity on `ctx.authkit` (read structurally, 250 ms cap). One role is shown: an admin-like one first, else the first.
  
  Console: inline SVG favicon in the console accent, so the browser no longer probes `/favicon.ico` and logs a 404 in the host app.

- [#621](https://github.com/DavideCarvalho/adonis-agora-agent/pull/621) [`77202c8`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/77202c8c41e2a11f3ca330ea036abde8c07eb3e5) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Charts now show a tooltip with the value when you hover or focus them: the usage trend (Overview and Generative UI: cost in USD or tokens per day), Reliability's runs vs failed bars, and the donuts (spend by model, run outcomes, failures by code: name, value and share per slice). They are built on the console kit's TanStack Charts components and follow the light/dark theme. The console kit gains charts on TanStack Charts (`agora-kit/charts`: TimeSeriesChart, BarChart, Sparkline, DonutChart) with a themed tooltip on hover and keyboard focus.

- [#639](https://github.com/DavideCarvalho/adonis-agora-agent/pull/639) [`3cbce4f`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/3cbce4fe6c804e0736962f7720817ddfb71923b5) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Console ⌘K: arrow keys now visibly move the selection. The highlighted item was styled with a bare `data-selected:` (cmdk marks every item `true` or `false`) and with the dialog's own surface color, so moving looked like nothing happened.

- [#641](https://github.com/DavideCarvalho/adonis-agora-agent/pull/641) [`9fb481c`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/9fb481ced1e0671e4038ed8cd3b2333d3311c862) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Console: autocomplete on the Runs agent and actor filters (agents from the reliability rollup, actors from spend; typed names still work), on the Pricing model id (priced models plus unpriced ones with recent usage), and on the App and Organization pickers (organizations match by name or id). Syncs the console kit's new `ComboSelect` / `ComboMultiSelect`.

- [#622](https://github.com/DavideCarvalho/adonis-agora-agent/pull/622) [`2ad02fe`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/2ad02fe216659fe267a80d6323cc2eed4f3757b0) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - ⌘K now navigates: it lists every page of the console's sidebar and every other Agora console you can open ("Go to Workflows", found by "durable" too), matched case- and accent-insensitively, before the console's own commands and the cross-console search hits. ⌘K opens even without a search endpoint, and shows the pages and consoles before anything is typed.

- [#648](https://github.com/DavideCarvalho/adonis-agora-agent/pull/648) [`4e4c18a`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/4e4c18a22a22fa0318c2494777549172bbc892cb) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - The App and Organization pickers are now the kit's shared header picker (the same as telescope's): the noun on the left, a searchable list, a chip when there is only one choice. Going to another console keeps `?app=` / `?tenant=`, so the picked app no longer falls back to this app after a trip through the switcher, ⌘K or search. Back/forward to an entry with another `?tenant=` now updates the Organization picker and reads the pages again for it.

- [#649](https://github.com/DavideCarvalho/adonis-agora-agent/pull/649) [`1f45fe4`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/1f45fe43d299b8331567e900d2265ee339cb4c93) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Scope picker: the button is named "App: Hub" / "Organization: Globex" for screen readers, search also matches the hint, the highlight stays on a real option when the list shrinks, and focus returns to the button after a pick.

- [#603](https://github.com/DavideCarvalho/adonis-agora-agent/pull/603) [`d4fa3d0`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/d4fa3d06bf4832e4ef810970321bfa25e5b0a37b) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Console ⌘K shows its loading state: a spinner in the search box while a request is in flight, skeleton rows until the first answer, earlier hits kept but dimmed during a re-search, "Nothing found" only after an empty answer, and a quiet "didn't answer" line with Retry when the search fails. Synced with the shared console kit (DataTable `rowClassName`/`subRow`, ⌘K console-local `commands`, collapsible nav sections).

## 1.0.0-rc.20

### Minor Changes

- [`5ff9157`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/5ff9157a7eba0bf2054957e5f3bb840731da8d9b) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - The console follows the viewer's capabilities: actions the viewer may not run are disabled with the reason, using the shared console capability rules (write implies read; a `*` counts only as the last segment of a capability). Ships with the federated-console authentication changes.

## 1.0.0-rc.19

### Minor Changes

- [#654](https://github.com/DavideCarvalho/adonis-agora-agent/pull/654) [`52e6406`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/52e6406f308887111dfbd57f14aa88aa58e2ff8f) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Pricing lists when each rate was last updated (short date, full timestamp on hover, `—` for a row from before it was recorded), the thread detail shows when the thread was created and last updated, and the threads list's last activity shows the full timestamp on hover.

## 1.0.0-rc.18

### Patch Changes

- [#649](https://github.com/DavideCarvalho/adonis-agora-agent/pull/649) [`1f45fe4`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/1f45fe43d299b8331567e900d2265ee339cb4c93) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Scope picker: the button is named "App: Hub" / "Organization: Globex" for screen readers, search also matches the hint, the highlight stays on a real option when the list shrinks, and focus returns to the button after a pick.

## 1.0.0-rc.17

### Patch Changes

- [#648](https://github.com/DavideCarvalho/adonis-agora-agent/pull/648) [`4e4c18a`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/4e4c18a22a22fa0318c2494777549172bbc892cb) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - The App and Organization pickers are now the kit's shared header picker (the same as telescope's): the noun on the left, a searchable list, a chip when there is only one choice. Going to another console keeps `?app=` / `?tenant=`, so the picked app no longer falls back to this app after a trip through the switcher, ⌘K or search. Back/forward to an entry with another `?tenant=` now updates the Organization picker and reads the pages again for it.

## 1.0.0-rc.16

### Patch Changes

- [#642](https://github.com/DavideCarvalho/adonis-agora-agent/pull/642) [`08d303e`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/08d303e5b6abd4f433f6e01cac3ad373a64c0f64) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Federated console: `GET <path>/governance/apps` now says how each other app is reached and who runs its actions (`mode: 'federated'`, `actions: 'app'`: approvals and price changes go to that app over its `controlPlane`). The App picker tags those apps **federated**, a note at the top of the page says where the picked app's data comes from and who acts on it, and the Approve / Reject and Save price buttons turn off, with the reason, for an app a server reports as read-only here (`actions: 'none'`). Syncs the console kit's `AppModeBadge` / `FederatedNotice`.

## 1.0.0-rc.15

### Patch Changes

- [#641](https://github.com/DavideCarvalho/adonis-agora-agent/pull/641) [`9fb481c`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/9fb481ced1e0671e4038ed8cd3b2333d3311c862) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Console: autocomplete on the Runs agent and actor filters (agents from the reliability rollup, actors from spend; typed names still work), on the Pricing model id (priced models plus unpriced ones with recent usage), and on the App and Organization pickers (organizations match by name or id). Syncs the console kit's new `ComboSelect` / `ComboMultiSelect`.

## 1.0.0-rc.14

### Patch Changes

- [#639](https://github.com/DavideCarvalho/adonis-agora-agent/pull/639) [`3cbce4f`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/3cbce4fe6c804e0736962f7720817ddfb71923b5) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Console ⌘K: arrow keys now visibly move the selection. The highlighted item was styled with a bare `data-selected:` (cmdk marks every item `true` or `false`) and with the dialog's own surface color, so moving looked like nothing happened.

## 1.0.0-rc.13

### Minor Changes

- [#638](https://github.com/DavideCarvalho/adonis-agora-agent/pull/638) [`c5493f1`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/c5493f15fa7a898e5a05fccf5b5e77404f728dbc) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Federated console: the governance console can also show other apps' agents (runs, tool calls, threads, spend, approvals, pricing), with an **App** selector (`?app=` in the URL). Each app keeps its own tables and runs its own agent. `dashboard` gains `apps` (`label`, `governance`, `pricing`, `controlPlane: { connection, prefix }`, `timeoutMs`) and `appLabel`; the console reads the other app's governance read-model and prices from its tables (read-only, never created or altered), and sends approvals, rejections and price changes to that app over Redis, which answers with `consoleCommands: { connection, prefix }` in its `config/agent.ts` (one instance runs each command, claimed with `SET NX`). New `GET <path>/governance/apps`; `authorize` may grant `apps`. An unknown app answers 404, an app that does not answer 503 (naming it), a command it does not run 501, its own refusals keep their status (404, 403, 409, 410).

## 1.0.0-rc.12

### Minor Changes

- [#632](https://github.com/DavideCarvalho/adonis-agora-agent/pull/632) [`3538323`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/35383239741c4fb673891d62b6b73382c75fbe75) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Console filters now live in the URL, so a filtered view can be shared, bookmarked and reloaded, and back/forward step through it: the day range (kept across pages), the Runs status, agent and actor, the Tools sort and the chart metric on Overview and Generative UI. They sit in the hash's query (`#runs?status=failed&agent=support`); a value at its default is left out, so existing `#<page>` and `#runs/<id>` links open as before, and opening a run keeps the list's filters.

## 1.0.0-rc.11

### Patch Changes

- [#622](https://github.com/DavideCarvalho/adonis-agora-agent/pull/622) [`2ad02fe`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/2ad02fe216659fe267a80d6323cc2eed4f3757b0) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - ⌘K now navigates: it lists every page of the console's sidebar and every other Agora console you can open ("Go to Workflows", found by "durable" too), matched case- and accent-insensitively, before the console's own commands and the cross-console search hits. ⌘K opens even without a search endpoint, and shows the pages and consoles before anything is typed.

## 1.0.0-rc.10

### Patch Changes

- [#621](https://github.com/DavideCarvalho/adonis-agora-agent/pull/621) [`77202c8`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/77202c8c41e2a11f3ca330ea036abde8c07eb3e5) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Charts now show a tooltip with the value when you hover or focus them: the usage trend (Overview and Generative UI: cost in USD or tokens per day), Reliability's runs vs failed bars, and the donuts (spend by model, run outcomes, failures by code: name, value and share per slice). They are built on the console kit's TanStack Charts components and follow the light/dark theme. The console kit gains charts on TanStack Charts (`agora-kit/charts`: TimeSeriesChart, BarChart, Sparkline, DonutChart) with a themed tooltip on hover and keyboard focus.

## 1.0.0-rc.9

### Patch Changes

- [#611](https://github.com/DavideCarvalho/adonis-agora-agent/pull/611) [`54808c6`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/54808c6b54ab24e7eceadda214a8317b6723bea7) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Console sidebar matches the old authkit admin console exactly (Agora console kit): nav rows are 32px with no gap between them, section labels and the brand/switcher header use authkit's spacing, the footer role shows as sent (no forced uppercase), and the theme toggle sits left-aligned with a 13px icon next to a 26px sign-out button.

## 1.0.0-rc.8

### Patch Changes

- [#604](https://github.com/DavideCarvalho/adonis-agora-agent/pull/604) [`cf5305c`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/cf5305c4f6e69cd2e7d4a2eacf2d2fc1ad12956e) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Server: the `agora.consoles` registry accepts the `flags` and `cms` icon keys, so those consoles show their own tile instead of `generic`. Console: the console switcher shows the CMS console with its own orange tile and glyph, and the kit gains a 16px `DocumentIcon`; the collapsible nav section toggle has a test pinning its focus ring (Agora console kit round 3).

## 1.0.0-rc.7

### Patch Changes

- [#603](https://github.com/DavideCarvalho/adonis-agora-agent/pull/603) [`d4fa3d0`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/d4fa3d06bf4832e4ef810970321bfa25e5b0a37b) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Console ⌘K shows its loading state: a spinner in the search box while a request is in flight, skeleton rows until the first answer, earlier hits kept but dimmed during a re-search, "Nothing found" only after an empty answer, and a quiet "didn't answer" line with Retry when the search fails. Synced with the shared console kit (DataTable `rowClassName`/`subRow`, ⌘K console-local `commands`, collapsible nav sections).

## 1.0.0-rc.6

### Patch Changes

- [#601](https://github.com/DavideCarvalho/adonis-agora-agent/pull/601) [`cfee356`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/cfee3564ebccda6f0cb943b91d2a748b6a0aaef8) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Console footer: the signed-in user's role now shows when no `viewer` hook is set. The structural read of `ctx.auth.user` takes `role`, `roles` (strings, `{ name }` or authz `{ role }` rows) and `globalRoles`, plus the global roles of authkit's per-request identity on `ctx.authkit` (read structurally, 250 ms cap). One role is shown: an admin-like one first, else the first.
  
  Console: inline SVG favicon in the console accent, so the browser no longer probes `/favicon.ico` and logs a 404 in the host app.

## 1.0.0-rc.5

### Minor Changes

- [#599](https://github.com/DavideCarvalho/adonis-agora-agent/pull/599) [`77558f4`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/77558f4547709ce3a881e6976991bb53a145896f) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - The agent console now runs on the shared Agora console kit, like durable's.
  
  - Layout: a sidebar grouped as MONITOR (Overview, Reliability), ACTIVITY (Runs, Threads, Tool calls, Generative UI), GOVERNANCE (Approvals, Quota) and CONFIG (Tools, Pricing). The organization picker and the day range moved to the top bar. Below 768px the sidebar becomes a drawer and the pickers move to the top of the page. The console switcher and ⌘K search are the kit's.
  - Look: authkit's palette with the agent's rose accent (`#fb7185`), Sora and JetBrains Mono bundled (no Google Fonts request), light mode on every page. Tailwind 4 and vendored shadcn/ui components (Base UI) replace the hand-written stylesheet.
  - Every page and data region has its own error boundary with a retry, a skeleton shaped like its content, and an empty state. Run and thread lists use the kit's Load more over the cursor envelope.
  - Approve/reject in the Approvals inbox now shows an error when the call fails instead of failing silently.
  - Server: the console's data block gains `viewer` and `signOut`. New `dashboard.viewer(ctx)` and `dashboard.signOut` options; without them the console reads `ctx.auth.user` and uses the sign-out authkit announces on the `agora.consoles` registry. A POST sign-out carries the request's CSRF token.

## 1.0.0-rc.4

### Major Changes

- [#593](https://github.com/DavideCarvalho/adonis-agora-agent/pull/593) [`b57f796`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/b57f796bd3b8ae868cbaf1045e55c43f401caf30) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Every HTTP list route speaks `@adonis-agora/filter`'s wire format: `filter[field]`, a fixed `sort`, cursor paging with `first`/`after` (and `last`/`before` where a list pages backward), and a `{ data, meta: { nextCursor, prevCursor, hasNext, hasPrev } }` body. Unknown filter fields, other sorts and forged cursors answer `400`.
  
  - `GET /agent/threads`, `/agent/attachments`, `/agent/approvals/mine`, `/agent/governance/tool-calls/recent`, `/agent/governance/threads/recent`: `{ data, meta }`, `first` + `after`/`before`. `?limit=` is gone.
  - `GET /agent/governance/approvals/pending`: `filter[actor]` instead of `?actor=`.
  - `GET /agent/governance/runs`: `filter[actor]`, `filter[agent]`, `filter[status]`, `filter[startedAt][gte|lte|between]` instead of `?actor=&agent=&status=&from=&to=`; the body is `{ data, meta }` instead of `{ items, nextCursor, … }`.
  - `GET /agent/threads/:id/action-proposals`: `{ data, meta }` with an opaque `after` cursor; the `X-Action-Proposals-Next` header is gone.
  - React: `AgentClient.listThreads(page?)` and `AgentBackend.listThreads` return `{ data, meta }`; `useThreads()` adds `hasMore` and `loadMore()`.
  - Dashboard client: `listRuns`, `recentThreads`, `recentToolCalls` and `pendingApprovals` return `{ data, meta }`; the feeds take `{ after?, first? }`; `PendingApprovalsFilter.limit` → `first`; the `limit` option → `pageSize`.

## 1.0.0-rc.3

### Minor Changes

- [#577](https://github.com/DavideCarvalho/adonis-agora-agent/pull/577) [`02b190b`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/02b190be36daa78fef4c13d5f55f8378e21bd0fd) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Organizations (tenancy). With `tenancy.enabled` in `config/context.ts` (new `tenancy` option in `config/agent.ts`, default `'inherit'`, `false` opts out), actors carry the active organization as `tenantRef` (a resolver that sets one wins), `recordUsage` stamps it, threads and runs of another organization answer 404 on every route, and `GET /agent/threads` lists only the organization's threads. `quota: { per: 'tenant' | 'actor-in-tenant' }` budgets per organization (new optional store method `usageBetweenForTenant`, index `(tenant_ref, created_at)` on the token ledger). The console reads only the viewer's organization, or the `tenants` (`'*'` or ids) its `authorize` returns; the header gets an Organization chip/picker kept in `?tenant=`, and `GET /agent/governance/tenants` feeds it. The Lucid governance read-model gains `forTenants(scope)` and `listTenants()`; the Lucid store gains `listThreadsInScope`, `getThreadTenantRef` and `getRunTenantRef`.

## 1.0.0-rc.2

### Minor Changes

- [#576](https://github.com/DavideCarvalho/adonis-agora-agent/pull/576) [`f128f83`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/f128f83866fbcc0718841c14d459d1fd8e5e9810) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - The agent governance console joins the Agora console switcher. It registers itself (Agents, `@adonis-agora/agent`) into the shared `'agora.consoles'` registry; its brand becomes a menu of the other Agora consoles the viewer may open, and a Search button (Ctrl/⌘-K) searches every one of them. The agent's own search finds runs and threads by id and the latest runs of an actor or an agent. New routes: `GET /agent/governance/consoles` and `GET /agent/governance/consoles/search?q=`, behind `dashboard.authorize`. Runs and threads open from `#runs/<id>` and `#threads/<id>`. While the switcher asks other consoles, `ctx.agoraProbe` is `true`.

## 1.0.0-rc.1

### Major Changes

- [#572](https://github.com/DavideCarvalho/adonis-agora-agent/pull/572) [`f480f1e`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/f480f1ed7e15fc8295d930898025504abcb8245b) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - One access option for the agent console: `dashboard.authorize` now gates both the console page and the `/agent/governance/*` routes it reads. `governanceAuthorize` is removed, with no alias, and the console always mounts unless `dashboard: { enabled: false }` (or `governanceQueries: false`).
  
  `authorize` takes what every `@adonis-agora` console takes: an inline function `(ctx) => ...` (the resolved actor comes as an optional second argument, `(ctx, actor) => ...`), an authorizer class (built by the container per request, so `@inject()` works), or a lazy import `() => import('#policies/console_access')` (imported once).
  
  **Breaking:**
  
  - Without `authorize`, the console and `/agent/governance/*` are open outside production and answer `403` to every request in production, with one boot warning. Before, they were not mounted at all without `governanceAuthorize`.
  - Move `governanceAuthorize` to `dashboard.authorize`, take `ctx` first, and read the actor as optional (`actor?.roles`).
  - `dashboard.onUnauthenticated` is removed: return `{ redirectTo: '/login' }` from `authorize` instead. A page navigation is redirected; an API call gets `401 { "error": "unauthenticated", "redirectTo" }`.
  - Denials answer `403 { "error": "forbidden" }` or `401 { "error": "unauthenticated" }`; a page navigation to the console gets the access-denied page.
  - `AgentGovernanceAuthorize` is removed; use `AgentDashboardAuthorize`.
  
  New: `authorizeByToken({ token })`, exported from `@adonis-agora/agent` and `@adonis-agora/agent/dashboard`, allows a request carrying `Authorization: Bearer <token>` (timing-safe) and answers `401` otherwise; it throws at boot when the token is empty. `GET /agent/approvals/mine` stays per-actor and is not gated by `authorize`.

## 1.0.0-rc.0

### Major Changes

- [#561](https://github.com/DavideCarvalho/adonis-agora-agent/pull/561) [`193e580`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/193e580c5bd8c6f0029d90054cc3ec0eeada48e4) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - 1.0. Breaking changes (see "Migrating to 1.0" in the docs):
  
  - `ChatQueueService`: the deprecated `personaFor` option is removed. Use `resolveTarget`.
  - Sandbox kit: `genuiSandboxKit()`, `genuiKitHook()`, `writeSandboxKitDocs()` and `defineSandbox()` no longer check for the options replaced in 0.75 (`entry`, `include`, `css`, `tailwind`, `tailwindCss`), and `assertNoLegacyKitOptions` is no longer exported from `@adonis-agora/agent/genui/kit`. Use `components` and `styles`.
  - `streamTransports` (an alias of `tokenSinks`) is removed. Use `tokenSinks`.
  - agent-dashboard: the console and `resolveApiBase()` no longer read `window.__AGENT_DASHBOARD_BASE__`. Use the injected `agent-dashboard-config` JSON data block, or pass `baseUrl` to `AgentClient`.
  - React: `ApprovalTarget` drops the unused `{ kind: 'legacy' }` member; only `{ kind: 'proposal' }` remains.
  - Requires Node 24 or later.
  
  Also:
  
  - The governance pricing routes are always mounted: with no pricing store bound they answer `501` instead of `404`. The console treats `404` from an older server the same way, and hides the spend-by-feature panel on servers without that route. `isUnavailable` is exported from `@adonis-agora/agent-dashboard/client`.
  - The `react-dom` peer is `^18.0.0 || ^19.0.0`, matching `react`.
  - The optional `@adonis-agora/*` peers (authz, diagnostics, durable, media, telescope) accept `<2.0.0`, release candidates included (`|| >=1.0.0-rc.0 <2.0.0`); `@adonis-agora/agent-dashboard` accepts `@adonis-agora/agent` the same way.
  - `@streamdown/code` 2 is accepted as a peer alongside 1.

## 0.12.0

### Minor Changes

- [#509](https://github.com/DavideCarvalho/adonis-agora-agent/pull/509) [`6dd2933`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/6dd293330760da5ceddd03d4b3245a405ed2f109) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - One usage ledger for every AI cost, and where a run's time goes.
  
  - `AgentService.recordUsage(input, { throwOnError? })` records AI spend from outside agent turns (transcription, TTS, batch embeddings, direct SDK calls) on `agent_token_usage`: `actorRef` (`null` → `PLATFORM_ACTOR_REF`, `'@platform'`), free-form `feature`, `modelId`, `provider`, tokens, `audioSeconds` / `characters` / `requests`, `costUsd` / `costSource`, optional `threadId` / `runId` / `tenantRef` / `metadata`. Never throws unless `throwOnError`; answers `{ recorded }`. Counts against the actor's quota (tokens in the token windows, cost in the USD windows, tokens bumped on the `QuotaStore`); platform cost counts against nobody.
  - The ledger gains `feature`, `provider`, `tenant_ref`, `audio_seconds`, `characters`, `requests`, `metadata`, and a nullable `thread_id` (made nullable in place on Postgres/MySQL, by a table rebuild on SQLite; the foreign key and cascade stay). Agent-turn rows are labelled `agent:<agent name>`. `RecordUsageInput.threadId` is now optional and `UsagePurpose` gains `'external'`.
  - Every ledger row is published as `agora:agent:usage.recorded` (amounts and attribution, never content).
  - Governance: `spendByFeature` / `usageBreakdown` (cost by actor × feature) on `AgentGovernanceQueries`, `GET <path>/governance/spend/feature` and `/governance/usage/breakdown`; `RunUsageRow.feature`.
  - Run timings: `agent_run` gains `queue_ms`, `model_ms`, `tools_ms`, `model_calls`, `tool_calls` and a per-step `timings` JSON. Queue time comes from the durable engine's run `createdAt` (≈0 inline), model time from the `llm.turn` span, tool time from the `tool.execution` measurement (`execution_ms`), wall-clock per step so parallel calls count once. Each figure is journaled with the step that measured it, so a resumed durable run counts every step once. `run.finished` carries `queueMs`, `modelMs`, `toolsMs`, `modelCalls`, `toolCalls`, `stepTimings`; `run.failed` / `run.cancelled` carry `queueMs` (and `run.failed` what it measured). `RunSummaryRow` and `RunDetail.timings` expose them.
  - Dashboard: a "Spend by feature" panel on the Overview (agent turns and recorded usage side by side) and a "Where the time went" panel on the run trace (queue / model / tools / other, and each step).

## 0.11.0

### Minor Changes

- [#440](https://github.com/DavideCarvalho/adonis-agora-agent/pull/440) [`c113c76`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/c113c76a890b076caab8bc143c7d2a10d570b7be) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - A run's time to first token, failure code and model are stored, and the governance dashboard and the Telescope tab chart them:
  
  - **Stored on the run.** `agent_run` gains nullable `ttft_ms`, `error_code` and `model_id`, added by `createAgentTables`' schema repair (run at boot; with `autoCreateTables: false`, re-run the `create_agent_tables` migration). `RecordRunEndInput` takes `ttftMs`, `errorCode` and `modelId`. A completed run records its time to first token and last model; a failed one records the same stable code its stream `error` frame carries (`quota_exceeded`, `model_no_output`, `run_failed`…), next to the `error` text as before. A run found dead, or failed by OpenCode, is `run_failed`. `RunSummaryRow` carries the three as optional fields.
  - **Tool timing.** A tool call's `execution_ms` is now filled, measured inside its `tool:<id>` checkpoint: how long the tool ran, not how long a replay took to read it back. A replayed call writes none.
  - **Read-model.** `RunReliability` gains optional `latency: { ttft, duration }` (`{ samples, p50Ms, p95Ms }`, nearest-rank, over completed turns a person started; a delegation's child run is left out) and `failuresByCode` (`{ code, count }[]`, most frequent first; a failure from before codes is `unknown`). `PerToolStatRow` gains optional `p50ExecutionMs` / `p95ExecutionMs`. `summarizeLatency` / `summarizeRunMetrics` are exported; `GenuiLatency` is now an alias of the shared `Latency`.
  - **Dashboard.** Reliability shows time to first token and turn duration (p50 / p95) and a failures-by-code donut and table; Tools shows p50 / p95 per tool.
  - **Telescope.** A new "Run latency" section: TTFT and turn-duration distributions (p50 / p95 / p99) from `run.finished`, and failures by code from `run.failed` (`agent.latency`, `agent.failuresByCode`). Active runs now subtract `run.failed` and `run.cancelled` too, and the tool-call counters skip a call re-published on replay.

## 0.10.0

### Minor Changes

- [#394](https://github.com/DavideCarvalho/adonis-agora-agent/pull/394) [`3328840`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/33288401f431901b6716ab5bdb814d4f083e0252) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Drop Node 20, which reached end-of-life on 2026-04-30, and Node 22, which AdonisJS 7 does not support (it requires Node >=24): `engines.node` is now `>=24`. The supported Node lines are 24 and 26, and CI runs the test suite on each of them.

## 0.9.0

### Minor Changes

- [#373](https://github.com/DavideCarvalho/adonis-agora-agent/pull/373) [`9e0c73f`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/9e0c73f4aef443de684257ddec676c1ba6119d63) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Generative UI: the sandbox's code is checked before a call is accepted, and every UI call is recorded as telemetry for a new dashboard page.
  
  - **Validated before accepted.** `ui__sandbox` (and a `Sandbox` inside a `ui__render` tree) parses its JSX with the frame's own transpiler plus acorn/acorn-jsx, and its HTML scripts, `on*=` handlers, `jsFunctions` and `jsExpressions` with acorn. It checks that `App` exists, refuses any bridge other than `agent.send` (`flippy.send(…)`, `window.x.send`, `agent.post`) and any `<Component>` the kit's docs do not have, and warns about undeclared props. The model gets a short error with line, column and a one-line fix: ``invalid Sandbox code: jsx line 12:5: `flippy.send` — the bridge is `agent.send(payload)` ``. A component of your own can do the same with `defineComponent({ check })`. The parsers load on first use, server side only. `validateSandboxCode` is exported.
  - **An example per mode.** `ui__sandbox`'s description ends with one minimal valid call: JSX with the kit, or HTML. The JSX is a quoted JSON string. It adds about 70–77 prompt tokens (o200k), only on turns that offer `ui__sandbox`.
  - **Telemetry.** Genui tools are marked `ToolSpec.genui` (`{ mode, telemetry? }`). For each UI call the loop records tool, channel, mode, model, attempt, validity (`first_try` / `retried` / `failed`), error category, the call's share of its step's tokens and cost, and the time from turn start to its first and complete frame. It goes through the new optional `AgentStore.recordGenuiCalls`, into the in-memory store, or into the Lucid store's library-owned table `agent_genui_call`, which its schema heal (`createAgentTables`, run at boot) creates.
  - **OpenCode.** The UI calls OpenCode's code mode makes through the MCP endpoint are recorded too, with attempts counted per run (`GenuiRunRecorder`). There the tokens are not split per call and the frames are not timed.
  - **Privacy.** A row is metadata only, with quoted values scrubbed from error messages. Nothing app-side needs migrating. `telemetry: { samplePayloads: true }` also stores the call's input, for debugging only. `telemetry: false` records nothing.
  - **Dashboard.** A new "Generative UI" page, backed by `GET <governance>/genui` and the optional `AgentGovernanceQueries.genuiStats`, shows first-try success per tool and model, common errors, UI cost per turn and per day, and p50/p95 time to first and complete frame.

## 0.8.1

### Patch Changes

- [#216](https://github.com/DavideCarvalho/adonis-agora-agent/pull/216) [`b032763`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/b03276346c6a7679b795a598da06f49c945a7f57) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - One way each, matching `@dudousxd/nestjs-agent`'s consolidation ([#230](https://github.com/DavideCarvalho/adonis-agora-agent/issues/230)):
  
  - **One `quota` option (BREAKING).** `quota: { limits: { day?: { tokens?, usd? }, month?: { tokens?, usd? } } }` or a `QuotaProvider`. The `quotas.*` factories (`ledger`, `memory`, `windows`), `LedgerQuotaStore` and `QuotaStore`-as-`quota` are removed; migrate `quota: quotas.ledger({ limitTokens: N })` to `quota: { limits: { day: { tokens: N } } }`. The check moved to the send (`429 quota_exceeded` before the turn starts). Drain in-flight durable runs started under the old option first — their journals hold the loop's quota checkpoints.
  - **`GET /agent/quota/today` removed** — read the day window of `GET /agent/quota`. The governance dashboard now does.
  - **`activeRunId` only.** Thread summaries and details carry `activeRunId` (the run streaming right now, `null` otherwise) instead of `ThreadDetail.activeStreamId`. The runners set it before a turn starts and clear it when it ends (`clearActiveStream`, optional on `AgentStore`, only clears a pointer still naming that run), so a reloading client resumes only a live run.
  - **`GET /agent/config`** — `{ attachments: { enabled, upload, maxBytes, allowedContentTypes, maxPerMessage }, models: { enabled }, quota: { enforced }, identity: { anonymous } }`, what the React `useAgentConfig` reads.

## 0.8.0

### Minor Changes

- [#111](https://github.com/DavideCarvalho/adonis-agora-agent/pull/111) [`4c9bfe2`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/4c9bfe2cae0e750d778dfaffd95118df122b6afc) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - **BREAKING** — pagination agora fala a MESMA interface de cursor de `@adonis-agora/filter`, em todo o ecossistema Agora
  
  Cada `@adonis-agora/*` paginava do seu jeito. Agora todos falam o `CursorParams`/`CursorPage` do
  `@adonis-agora/filter`: `{ after?, first? }` entra, `{ items, nextCursor, prevCursor, hasNext, hasPrev }`
  sai. Um consumidor que aprende a paginar uma lib paginou todas.
  
  Os tipos vivem em `@adonis-agora/agent` (`CursorPage`, `CursorParams`, exportados da raiz) e espelham os do
  `@adonis-agora/filter` **estruturalmente** — sem dependência entre os pacotes, por convenção do
  ecossistema. O `-dashboard` carrega a mesma declaração no seu `client/types.ts`, como já fazia com todas as
  outras wire shapes.
  
  **Forward-only, e isso está no tipo.** Os dois backends aqui só sabem avançar — o `scroll` do Qdrant
  devolve um `next_page_offset` opaco e nenhum token de volta, e o read-model de runs pagina com um cursor
  opaco pra frente. Então `CursorParams` NÃO tem `before`/`last` (um parâmetro que compila e não faz nada é
  pior que um que não existe), e todo `CursorPage` daqui sai com `prevCursor: null` / `hasPrev: false`. Esses
  dois campos ficam porque o ponto é ser a MESMA forma do `@adonis-agora/filter`: quem escreveu contra um
  renderiza o outro sem condicional, e uma superfície que ganhar paginação pra trás preenche os campos sem
  quebrar ninguém. São constantes, não bug.
  
  Como é 0.x, o breaking sai como **minor** (convenção semver de 0.x).
  
  ### 1. `QdrantStore.scrollChunks` — uma PÁGINA por chamada, não a coleção inteira
  
  `scrollChunks` drenava o cursor até o fim e devolvia um array. Agora é uma superfície paginada de verdade:
  uma ida de rede, `first` é o `limit` do scroll, `nextCursor` embrulha o `next_page_offset` do Qdrant em
  base64url — **opaco**, justamente pra ninguém passar a depender de ele ser um id de ponto. Devolver esse
  cursor adulterado agora falha com erro nomeado em vez de rebobinar em silêncio pra primeira página (um
  scroll que rebobina reprocessa chunks que um painel de deleção já tratou).
  
  `pageSize` virou `first` (mesmo default, 256) e `maxPages` sumiu: com uma página por chamada, o teto de
  páginas é o laço de quem chama. O `MAX_SCROLL_PAGES` interno segue guardando os scrolls que a store ainda
  drena sozinha (`listDocuments`, `listDocumentIds`, `updateMetadata`).
  
  ```ts
  // antes — drenava tudo, guardado por maxPages
  const payloads = await store.scrollChunks({ filter, payloadKeys: ['id'], pageSize: 256 });
  
  // depois — uma página; drenar é um laço seu sobre nextCursor
  const page = await store.scrollChunks({ filter, payloadKeys: ['id'], first: 256 });
  page.items; // Record<string, unknown>[]
  
  const all: Record<string, unknown>[] = [];
  let after: string | undefined;
  do {
    const p = await store.scrollChunks({ filter, ...(after ? { after } : {}) });
    all.push(...p.items);
    after = p.nextCursor ?? undefined;
  } while (after !== undefined);
  ```
  
  `facetValues(field, { limit })` virou `facetValues(field, { first })` — mesmo default (200), só o nome do
  tamanho de página alinhado ao `CursorParams`. Ele **não** virou `CursorPage`, de propósito: o endpoint
  `/facet` do Qdrant devolve os top-`first` valores de uma vez e não emite token de continuação nenhum, então
  um envelope de página aqui anunciaria um `nextCursor` que só poderia ser `null` pra sempre. Facet é
  agregado com teto; `scrollChunks` é a superfície paginada. `countChunks` (um número) segue igual.
  
  `PgVectorStore`/`MemoryVectorStore` não precisaram mudar: `scrollChunks`/`facetValues`/`countChunks` são
  capacidades do Qdrant, não estão na interface `VectorStore` que as três stores implementam, então não há
  como as duas formas divergirem.
  
  ### 2. `AgentGovernanceQueries.listRuns` — mesmos cursores, nomes do ecossistema
  
  Já era baseado em cursor, só com nomes próprios. `ListRunsResult` agora é literalmente
  `CursorPage<RunSummaryRow>`: as linhas saem em **`items`** (não `runs`), com `prevCursor`/`hasPrev`
  constantes.
  
  ```ts
  // antes
  const page = await gov.listRuns({ status: 'failed', limit: 50, cursor: prev });
  page.runs;
  page.nextCursor;
  
  // depois
  const page = await gov.listRuns({ status: 'failed', first: 50, after: prev });
  page.items;
  page.nextCursor; // + prevCursor: null, hasNext, hasPrev: false
  ```
  
  Quem implementa `AgentGovernanceQueries` por fora precisa renomear `runs` → `items` e devolver os três
  campos novos. As duas implementações que este pacote traz (`LucidGovernanceQueries` e a
  `InMemoryGovernanceQueries` de teste) já vieram atualizadas.
  
  **Rota HTTP** — `GET /agent/governance/runs` troca a query string e o corpo:
  
  ```diff
  - GET /agent/governance/runs?limit=50&cursor=<opaco>
  - { "runs": [...], "nextCursor": "<opaco>" }
  + GET /agent/governance/runs?first=50&after=<opaco>
  + { "items": [...], "nextCursor": "<opaco>", "prevCursor": null, "hasNext": true, "hasPrev": false }
  ```
  
  O `?limit=` continua existindo — só nas listas com TETO, que não são paginadas por cursor
  (`recentToolCalls`, `recentThreads`, a caixa de aprovações). A regra é essa: superfície com cursor fala
  `after`/`first`; top-N com teto fala `limit`.
  
  **Cliente do console** — `AgentClient.listRuns({ cursor, limit })` virou `listRuns({ after, first })` e
  devolve `CursorPage`. O provider do Telescope (`agent.runs.recent`) e o hook `useRuns` da SPA já
  acompanham; a UI do console não muda.

## 0.7.5

### Patch Changes

- [#90](https://github.com/DavideCarvalho/adonis-agora-agent/pull/90) [`c540ed5`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/c540ed5884d8dc2ad4a22c0f29f9ec9c68ace6be) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Governance console: a refused request now gets a real page instead of `{"error":"forbidden"}`.
  
  Opening the console without permission used to answer the browser with JSON. Both providers
  (the embedded `@adonis-agora/agent/dashboard_provider` and the standalone
  `@adonis-agora/agent-dashboard`) now serve a built-in access-denied page in the console's own
  visual language — the status, a sentence explaining the refusal and a "Back to app" link.
  Statuses are unchanged (`401` when no actor resolves, `403` when `authorize` denies), and a
  redirect written by `onUnauthenticated`/`authorize` still wins.
  
  The page carries no inline `<script>`, so a nonce'd `script-src` CSP cannot break it; its inline
  `<style>` takes `@adonisjs/shield`'s request nonce when one exists.
  
  New `dashboard.accessDenied` option on `config/agent.ts` to customise it — an object (`brand`,
  `title`, `message`, `homeHref`, `accent`, labels) to tweak the built-in page, or a function
  `(info, ctx) => html | void` to render it yourself or redirect. `@adonis-agora/agent/dashboard`
  exports the shared `answerDashboardDenial` + `renderAccessDeniedPage`.

## 0.7.4

### Patch Changes

- [#86](https://github.com/DavideCarvalho/adonis-agora-agent/pull/86) [`98b9c4f`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/98b9c4f97c1a04dd58bde67346cc194ef07a8e5f) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Dashboard: every API request 404 under a nonce CSP — fixed.
  
  The providers used to hand the SPA the agent API base as an inline `<script>` setting
  `window.__AGENT_DASHBOARD_BASE__`. A host with `script-src 'self' 'nonce-…'` (`@adonisjs/shield`'s
  `@nonce`, the recommended setup) drops that script silently; the SPA then derived a base from its
  own URL, which is right only for the default `<agent>/dashboard` mount, and on any other every
  request from a console that rendered perfectly well answered 404. `injectApiBase` now emits a
  `<script type="application/json">` data block, which is never executed and so cannot be refused,
  and `resolveApiBase` reads it first (the global is still honoured after it). Nothing to change on
  the host.

## 0.7.3

### Patch Changes

- [#84](https://github.com/DavideCarvalho/adonis-agora-agent/pull/84) [`1f71789`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/1f71789d1d6d6a0e15f6c67ca0b51dc375de79a0) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Dashboard rebuilt on Vite 8 with the tab controls carrying proper `tablist`/`tab` roles — same
  layout and tokens.

## 0.7.2

### Patch Changes

- [#82](https://github.com/DavideCarvalho/adonis-agora-agent/pull/82) [`59be4e9`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/59be4e9943b47d79ce5f006c1d24b9b39e052f84) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Add TanStack Intent agent skills. Both packages now ship a `skills/` directory
  (five skills under @adonis-agora/agent: setup, tools, governance, personas &
  multi-agent delegation, offline testing; one under @adonis-agora/agent-dashboard:
  the governance console client) that coding agents can load as structured,
  verified documentation. The directories are included in each package's `files`
  allowlist, and `@tanstack/intent` is added as a devDependency so CI can enforce
  skill validity via `intent validate`.

## 0.7.1

### Patch Changes

- [#71](https://github.com/DavideCarvalho/adonis-agora-agent/pull/71) [`24c8d6f`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/24c8d6f81da6fc335ec96e4154f36a22ad762a8a) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Delegation is authorizable, the actor directory is consumed, and `dashboard` is part of the typed config.

  - **`delegatesTo` accepts an object edge.** A synthesized `ask_<target>` tool goes through the same
    `RolesPolicy` gate as any other tool, and a bare-string edge carries neither `roles` nor `ability` —
    which is ADMIN-only under `DefaultToolAuthorizer` and an outright deny under `authzToolAuthorizer`,
    so delegation was unreachable under authz with no way to open it. `delegatesTo` now also takes
    `{ agent, roles?, ability? }` (`DelegateEdge`), whose annotation lands on the synthesized spec. Bare
    strings keep their existing fail-closed behaviour.
  - **`ActorDirectory.resolveDisplay` is now called.** `actorDirectory` resolved into a provider field
    that was never read, so governance surfaces always rendered raw refs. Every governance route
    returning an `actorRef` now carries an optional `actorLabel`, filled from one batched directory
    lookup per page and omitted for unknown refs. Fail-soft: an unbound or throwing directory leaves the
    rows exactly as the read-model produced them.
  - **`AgentConfig.dashboard` is typed.** The console's config block was read through an untyped
    `config.get('agent.dashboard')` string path, so writing it inside `defineConfig({ ... })` was an
    excess-property error. It is now a declared `AgentConfig` field and the provider reads it off the
    typed config.
  - **`engines.node` is a range again.** Both packages published an exact version (`v22.23.2` /
    `v26.7.0`), which warns on install for every consumer on any other Node and hard-fails under
    `engine-strict`. Renovate's global `rangeStrategy: "pin"` had rewritten the ranges; `engines` is now
    excluded from pinning so it cannot happen again.
  - JSDoc: the published source carried Portuguese doc comments (`sse.ts`, `spi/tool.ts`, `base-tool.ts`,
    `stores/factory.ts`, `rag/qdrant-store.ts`, `ai-tool-ref.ts`) — translated to English. Corrected the
    stale cost formula on `AgentGovernanceQueries` (it omitted the cache-token split), the attachment
    allow-list default (an exact-match list of 7 types, not `text/*`), and two NestJS-era references.

## 0.7.0

### Minor Changes

- [`ca0d9bb`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/ca0d9bb41c077d9ed68703d61d2300744f0c4b02) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Ported the console's visual identity to match `nestjs-agent/packages/dashboard`'s Aviary console 1:1, overruling the earlier "Agora keeps its own distinct brand identity" decision (see `thin-buttons-relax` changeset) now that side-by-side screenshots show it was never actually close.

  Verified by building both consoles against realistic seeded data (a thin API shim serving every governance endpoint on this side; the Nest sibling's own `preview.html` mock-data harness on the other) and screenshotting every section, light and dark, via an isolated headless Chrome.

  - Dark is now the unconditional default canvas (was light-by-default with dark as an opt-out) — the single biggest reason the two consoles read as unrelated at a glance. Light stays available as an Agora-only extra behind the explicit toggle; Nest's agent console has no light mode at all.
  - Token values now match Aviary's spec byte-for-byte: the shared dark neutrals (`--bg #09090b`, `--panel #0c0c0f`, `--panel-2 [#101017](https://github.com/DavideCarvalho/adonis-agent/issues/101017)`, `--line #1c1c22`, `--text #e7e7ea`, `--muted #76767f`) and the agent console's own accent (`#a78bfa` violet, replacing Agora's `#5a45ff`). The "in flight" status colour moved from cyan to Aviary's blue (`#60a5fa`).
  - Body font is now Space Grotesk (was the system sans stack); `.mono` now matches the reference's stack order. Both are loaded the same way the Nest sibling loads them, via Google Fonts links in `index.html`.
  - The active nav tab, and every semantic button (approve/reject), moved from a solid colour fill to a subtle tinted outline (`color-mix` border + background tint, text stays the console's normal foreground) — the loud filled-pill look was the second biggest source of "doesn't look anything alike".
  - Panel radius (14px → 12px) and button/tab radius (999px pill / 8px → 6-8px) now match the reference's card and button primitives.
  - Table bodies are fully monospace with tabular numerals now (previously only the numeric/id columns were), matching the reference's `TableBody` primitive.
  - The brand mark and header subtitle now use the same bordered/tinted-tile and mono-uppercase-tracked treatments as the reference instead of a solid gradient badge and a plain grey caption.

  Left alone, on purpose: the Nest sibling has no server-sent-events "Live" tab (no backend streaming plumbing here to back one — a real, pre-existing gap, not something this pass could close honestly); the Approvals/Runs sections keep this console's own table-based layout rather than the reference's stacked-card layout (same data, same button treatment, different list chrome — a lower-priority structural difference left for a follow-up); and no icon set was added to nav items/stat cards (the reference's SVG icon set was not ported in this pass).

## 0.6.1

### Patch Changes

- [`89c35f0`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/89c35f01b698715a4b39ae36b0bea9abd151499b) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Fixed three visual bugs found while running the console against real seeded data end-to-end (Chrome DevTools MCP, not just source-level review):

  - The "Set a price" form's cache-write/cache-read rate inputs had no minimum width, so their placeholder text ("cache write $/1M (optional)") was clipped mid-word by unconstrained flex-shrink. They now carry a `min-width` so the full placeholder is always legible; the row already wraps, so this never comes at the cost of a broken layout on narrow screens.
  - The shell's footer always rendered `Read-only governance data · {fromDay} → {toDay}`, even on the eight sections (Runs, Threads, Tool calls, Approvals, Tools, Reliability, Quota, Pricing) that are not scoped by that date range at all — visibly contradicting the data shown (e.g. a Runs row dated before the claimed range start). The range now only appears while Overview, the one section it actually filters, is active.
  - The Tools panel's empty state read "No tool calls recorded in this range.", a copy-paste leftover implying date-range scoping that section never had (unlike Overview's genuinely range-scoped empty states). It now reads "No tool calls recorded yet.", matching its sibling sections' phrasing.

## 0.6.0

### Minor Changes

- [`58783fb`](https://github.com/DavideCarvalho/adonis-agora-agent/commit/58783fb433fd3c641dc9a42b80eaba09f2c9a62b) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - `@adonis-agora/agent` now ships its own governance dashboard — `node ace configure @adonis-agora/agent` registers an embedded `dashboard_provider` that serves the `@adonis-agora/agent-dashboard` SPA straight out of `@adonis-agora/agent`'s own build (`../dashboard/dist/spa` is copied into `dist/assets/spa` at build time), so a new app needs no separate install or provider registration to get the console. Configure it via the same optional `config('agent').dashboard` block as before.

  This is purely additive: the standalone `@adonis-agora/agent-dashboard` package and its own `agent_dashboard_provider` keep working exactly as before for apps that already install and register it directly — both providers now share one implementation (`@adonis-agora/agent/dashboard`, a new subpath export) so their behavior is byte-for-byte identical. Register only one of the two in a given app; mounting both at the same path throws AdonisJS's "duplicate route" error at boot.

  `@adonis-agora/agent-dashboard`'s peer dependency floor on `@adonis-agora/agent` moves to `>=0.21.0` (the version that introduces the shared `@adonis-agora/agent/dashboard` export its provider now imports from); already-published `agent-dashboard` versions are unaffected.

## 0.5.0

### Minor Changes

- [`4e3a372`](https://github.com/DavideCarvalho/adonis-agent/commit/4e3a372e9ecf53ec4c34bbe31ab6177262b0dcd5) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Add `GET`/`POST /agent/governance/pricing` and a Pricing panel in the console.

  The `pricingStore` bound to the agent (default-mirrored from a Lucid `store`, or opt-in for other
  backends) was already driving cost accounting for runs, but had no read/write surface of its own —
  operators had to reach for the database directly to see or change a model's per-1M-token rates. The
  two new routes expose `AgentPricingStore.listCurrentPrices()`/`upsertModelPrice()` behind the same
  authenticated + authorized governance gate as every other `/agent/governance/*` route, mounted only
  when a pricing store is bound. The dashboard's new "Pricing" section reads and edits rates through
  them.

- [`4e3a372`](https://github.com/DavideCarvalho/adonis-agent/commit/4e3a372e9ecf53ec4c34bbe31ab6177262b0dcd5) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Add a thread governance drill-down: `GET /agent/governance/threads/:id` and a `ThreadDetailView` you
  reach by clicking a row in the console's Recent threads table.

  `AgentGovernanceQueries` gets a new optional `threadDetail(threadId)` method returning the thread's
  metadata plus a lifetime usage rollup (total tokens, cost, run/message counts) and its most recent
  runs/messages — implemented in both `LucidGovernanceQueries` and `InMemoryGovernanceQueries`. It's
  optional so a third-party or pre-existing adapter that predates it doesn't break: the route responds
  `501` instead of the dashboard hitting a missing endpoint.

  The Recent threads and Tool calls panels also gain "Load more" pagination instead of a fixed row cap.

- [`4e3a372`](https://github.com/DavideCarvalho/adonis-agent/commit/4e3a372e9ecf53ec4c34bbe31ab6177262b0dcd5) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - `RunReliability` (from `GET /agent/governance/reliability`) gains two optional fields: `byAgent` (run
  and failure counts per agent, highest call count first) and `trend` (daily run/failure counts over the
  same range, oldest first) — implemented in both `LucidGovernanceQueries` and
  `InMemoryGovernanceQueries`. Both are optional so an adapter that predates them can keep returning the
  existing shape; the dashboard's Reliability section renders a trend chart and a by-agent breakdown when
  present and stays as before when absent.

## 0.4.0

### Minor Changes

- [`05ea997`](https://github.com/DavideCarvalho/adonis-agent/commit/05ea997c6c9d4f20497ca0a1f81a1e09b77141b3) - O console de governança agora também se recusa a montar quando `governanceQueries: false`, não só quando falta o `governanceAuthorize`.

  Os dois casos produzem o MESMO console quebrado — 10 dos 11 endpoints de leitura do console são `/agent/governance/*`, e sem read-model essas rotas não existem, então todo painel menos o Quota dá 404 no clique. Antes, `governanceQueries: false` com um gate configurado passava pela checagem de mount e servia esse console morto sem nada explicando o motivo.

  **Como voltar a ter o console:** o aviso de boot agora nomeia QUAL das duas peças falta, porque as duas quebram igual e mensagem genérica não ajuda ninguém a diagnosticar.

  - Faltando o gate → configure `governanceAuthorize` em `config/agent.ts` (tipicamente uma checagem de ADMIN), ou `governanceAuthorize: () => true` pra restaurar deliberadamente o comportamento antigo de deixar QUALQUER ator autenticado ler.
  - `governanceQueries: false` → remova essa linha (omitir dá o read-model Lucid quando o store principal é Lucid) ou passe um store/factory explícito.
  - Pra manter o console desligado de propósito e sem aviso: `dashboard: { enabled: false }`.

  Só um `false` explícito em `governanceQueries` bloqueia o mount. `undefined` NÃO é esse caso: o provider do agent resolve o read-model Lucid por default quando o store principal é Lucid, então omitir a chave continua montando o console normalmente.

  `GET /agent/approvals/mine` segue inalterado — montado e escopado ao ator chamador.

- [`fa39b5f`](https://github.com/DavideCarvalho/adonis-agent/commit/fa39b5faef317fb47cf1fbb8fe29cec448270d21) - **If your governance console suddenly 404s, or every panel in it is failing: set `governanceAuthorize` in `config/agent.ts`.**

  ```ts
  // config/agent.ts
  export default defineConfig({
    // ...
    governanceAuthorize: (actor) => actor.roles?.includes("ADMIN") ?? false,
  });
  ```

  That one line brings both the console and its data back. If you deliberately want the old behaviour where any authenticated actor could read the platform-wide governance data, say so explicitly with `governanceAuthorize: () => true` — same effect, but greppable and reviewable.

  **Why.** The cross-actor `/agent/governance/*` read routes stopped mounting without a `governanceAuthorize` gate (see the previous `@adonis-agora/agent` release). Ten of the console's eleven read endpoints are those routes, and the SPA calls them **from the browser** — so an app with the dashboard installed and no gate got a console that loaded fine and then failed on every panel except Quota, with nothing in the logs explaining it.

  **What changed.** `@adonis-agora/agent-dashboard` now refuses to mount when the agent config has no `governanceAuthorize`, and logs a boot warning naming both fixes above. The console URL returns `404` instead of serving a shell that cannot work. Nothing that still worked is broken by this: every affected app already had a console dead in six of its seven views.

  Unaffected:

  - Apps that already set `governanceAuthorize` — no change whatsoever.
  - `dashboard: { enabled: false }` — still off, still silent, no warning.
  - `dashboard.authorize` — still an optional EXTRA gate on the SPA shell, unchanged. It is deliberately not what decides whether the console mounts: it gates the shell, not the data, so an app could set it and still have a console with nothing to render.
  - `GET /agent/approvals/mine` — never behind the governance gate; still mounted and still scoped to the calling actor.

  The `@adonis-agora/agent` half of this release is documentation only: the `governanceAuthorize` JSDoc and the `governance-gate.ts` comments still described the old open-by-default behaviour they no longer have. `evaluateGovernanceGate`'s behaviour is unchanged.

### Patch Changes

- [`63b9b08`](https://github.com/DavideCarvalho/adonis-agent/commit/63b9b08caa19a092965a465612215254fbb14997) - **No published version of either package is affected.** This is a repo-tooling fix with no runtime change — nothing in `src/` moved. Checked rather than assumed: the live tarballs for `@adonis-agora/agent@0.17.0` and `@adonis-agora/agent-dashboard@0.3.2` contain 105 and 13 `.js` files respectively, exactly what a full local build emits. The release workflow publishes from a cold `actions/checkout`, which has no `dist/` and no `.tsbuildinfo` to go stale, so the defect below could not reach npm. It could reach a contributor's working copy, and did.

  `pnpm build` could exit `0` having emitted no JavaScript. `tsc` ran with `incremental: true` against a `.tsbuildinfo` that records what it already wrote to `dist/`; delete `dist/` and leave the buildinfo behind and `tsc` concludes every output is current and emits nothing. In `@adonis-agora/agent`, `copy:stubs` is a plain `cp` and ran anyway, so `dist/` came out holding four stub files and zero `.js`. Turbo then cached that empty directory as a _successful_ `build` and replayed it onto clean trees — a later `pnpm build` on a freshly wiped checkout restored the vacuum as `FULL TURBO` in 32ms. Downstream, `packages/dashboard` failed with `TS2307: Cannot find module '@adonis-agora/agent'` against the package that had just "built".

  Both packages are fixed the same way:

  - `build` removes `dist/` up front and compiles through a new `tsconfig.build.json` with `incremental: false`, so an emit is always a full emit and no state survives to disagree with `dist/`.
  - A new `scripts/assert-build-output.mjs` runs as the last step of `build` and fails it if `dist/` holds no JavaScript or is missing the package entrypoint. It runs inside the build, so it also covers `prepack` — which never goes through turbo, and is the path a manual `pnpm publish` would take.
  - `build` and `typecheck` no longer share a buildinfo. `typecheck` keeps `.typecheck.tsbuildinfo`; `build` keeps none at all. `turbo.json` is unchanged.

  If you have a checkout in the broken state, the guard now prints the way out — and the command it prints works, which took a second pass to get right: the buildinfo files are dotfiles and a shell `*` does not match those.

  ```
  rm -rf dist .*tsbuildinfo *.tsbuildinfo
  pnpm run build
  ```

  The dashboard's exposure needed a different guard. Its `build` is `vite build && tsc`, and vite keeps populating `dist/spa/` whatever `tsc` does — a `dist/` with no provider in it still holds a dozen `.js` files. Counting JavaScript would have passed it, so `check:dist` there asserts the entrypoint by name.

  Neither a count nor a named entrypoint is enough on its own. A _partial_ emit was observed during this fix: `dist/` came out holding exactly one `.js`, `src/index.js`, which satisfies both checks — and because `index.d.ts` was there too, the dashboard compiled against it without a single `TS2307`. Every subpath export (`@adonis-agora/agent/rag-media`, `/durable`, `/testing`, …) pointed at a file that did not exist, and the first thing to notice would have been a consumer's failed import. So the guard also walks `package.json`'s `exports` and requires every target it declares. That list is the package's real publish contract, and it maintains itself — adding an export adds a post-condition, with nobody having to remember. It also covers `@adonis-agora/agent-dashboard/client`, which the by-name check never looked at.

## 0.3.2

### Patch Changes

- [#16](https://github.com/DavideCarvalho/adonis-agent/pull/16) [`07a46bd`](https://github.com/DavideCarvalho/adonis-agent/commit/07a46bd3d7efcc6861dee6c977ab0b19b6d4575b) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Widen the `@adonis-agora/agent` peer range to `>=0.4.0 <1.0.0`

  The dashboard only consumes the agent's stable HTTP routes and public types, which are
  compatible across the agent's pre-1.0 minor releases — so pinning the peer to `^0.4.0`
  (i.e. `>=0.4.0 <0.5.0`) was too tight: every agent minor pushed the installed agent out
  of range, producing a spurious peer warning in consumers and forcing an unwarranted major
  bump of the dashboard. The range now tolerates any `0.x` agent from `0.4.0` up, and will
  intentionally require a re-check at the agent's eventual `1.0.0`.

## 0.3.1

### Patch Changes

- [#12](https://github.com/DavideCarvalho/adonis-agent/pull/12) [`4021b6b`](https://github.com/DavideCarvalho/adonis-agent/commit/4021b6b5355ec7679f44f035a2c1dfafeb3c5e61) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Fix the dashboard provider crashing every app boot (and a duplicate-route crash)

  Two bugs that made the provider unbootable in a real app — surfaced the first time
  it was registered in one (entre-textos):

  - **`router` was `undefined` at boot.** The provider imported `router` from
    `@adonisjs/core/services/router` and called `router.get(...)` in `boot()`. That
    service's default export is only assigned inside an `app.booted()` hook, which
    runs AFTER every provider's `boot()`, so it was still `undefined` — `router.get`
    threw `Cannot read properties of undefined (reading 'get')` and crashed the whole
    app. It now resolves the router from the container (`app.container.make('router')`),
    available during boot, mirroring how the agent provider registers its routes.

  - **Duplicate `GET <mount>` route.** The provider registered a bare-mount redirect
    (`<mount>` → `<mount>/`) plus the shell at `<mount>/`. The AdonisJS router
    normalizes trailing slashes, so both are the SAME pattern — the second
    registration threw `Duplicate route found`. The shell now serves at the bare
    `<mount>` (one route), and `sendIndex` injects a `<base href="<mount>/">` so the
    SPA's relative `./assets/*` URLs (Vite `base: './'`) still resolve against the
    mount directory regardless of the URL's trailing slash.

## 0.3.0

### Minor Changes

- [#10](https://github.com/DavideCarvalho/adonis-agent/pull/10) [`c2ddde3`](https://github.com/DavideCarvalho/adonis-agent/commit/c2ddde3d4fdb5f87f3c49984c5cbbe145fbd1038) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Add an optional `authorize` gate to the dashboard config

  The console serves the governance read-model, which spans EVERY actor's spend and
  usage — so authenticating the caller (the default gate, shared with
  `/agent/governance/*`) is often not enough; you want to restrict it to admins.

  `config('agent').dashboard.authorize` is an optional `(actor, ctx) => boolean |
Promise<boolean>` run after the actor resolves. Return `false` (or throw) to deny
  — the request gets `403`. Omit it to keep the previous behavior (any resolved
  actor allowed). Typical use: `authorize: (actor) => actor.roles?.includes('ADMIN')
?? false`. The gate decision lives in a router-free `evaluateDashboardGate` helper
  so it is unit tested directly.

## 0.2.2

### Patch Changes

- [#6](https://github.com/DavideCarvalho/adonis-agent/pull/6) [`363382b`](https://github.com/DavideCarvalho/adonis-agent/commit/363382b5bd182f8de6184cd1c509209113710111) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - `pricingStore` and `governanceQueries` now default to mirroring the main `store`.

  When `store` is a `stores.lucid()` store, the agent now defaults the pricing store and the governance read-model to a Lucid store on the **same connection** (tables auto-created) with no extra config — so cost tracking and the `/agent/governance/*` routes work out of the box. Previously both were opt-in and omitting them left cost `null` and the governance routes unmounted.

  - Override by passing a factory/instance as before (e.g. a different connection, or `pricingStores.memory()` for tests).
  - Set `pricingStore: false` / `governanceQueries: false` to disable (cost stays `null`; governance routes not mounted).
  - When the main store is not Lucid, both stay off unless set explicitly.

  Adds `lucidStoreConnection(factory)` to read a `stores.lucid()` factory's connection (used internally for the mirroring). The `@adonis-agora/agent` peer range on `@adonis-agora/agent-dashboard` widens to `^0.4.0`.

## 0.2.1

### Patch Changes

- [#2](https://github.com/DavideCarvalho/adonis-agent/pull/2) [`3ed796f`](https://github.com/DavideCarvalho/adonis-agent/commit/3ed796f5106416726526651088fb98c1d2495172) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - `autoCreateTables` now defaults to **`true`** for the Lucid stores — the agent lib manages its own
  schema by default, completing the ecosystem convention (mirrors `@adonis-agora/durable` and
  `@adonis-agora/authz`). On first use a store provisions the six shared agent tables with `CREATE
TABLE IF NOT EXISTS`; set `autoCreateTables: false` (on `stores.lucid`, `pricingStores.lucid`, or
  `governanceQueries.lucid`) to opt out and run the published migration instead.

  Crucially, provisioning is no longer the agent store's job alone: the **pricing store** and the
  **governance read-model** also auto-provision on first use, sharing one memoized `CREATE TABLE` pass
  per db client (new exported `ensureAgentTables`). This closes two real gaps — seeding model prices
  before the first agent run, and opening the governance dashboard on a fresh deploy — that the
  store-only auto-create left broken.

  The dashboard's peer range is bumped to `@adonis-agora/agent@^0.3.0`.

## 0.2.0

### Minor Changes

- [`f1fea00`](https://github.com/DavideCarvalho/adonis-agent/commit/f1fea00e165ef6d106fa67ed9ceda6e03ddbca3b) - Acompanha o `@adonis-agora/agent` 0.2.x (o peer passa de `^0.1.0` para `^0.2.0`).

  O dashboard em si não mudou. Ele sobe junto porque o peer aponta para uma faixa que o agent acabou
  de deixar: publicar só o agent deixaria `agent-dashboard@0.1.0` exigindo um agent `^0.1.0` que não
  é mais a versão corrente.

  O peer já vai fixado em `^0.2.0` neste commit de propósito. Se ele ficasse em `^0.1.0`, o agent
  subindo para 0.2.0 o deixaria fora de range, e o changesets responde a isso bumpando o dependente
  para **major** (1.0.0) — mesmo com este changeset pedindo minor, porque ele toma o máximo dos dois.
  Com o peer já dentro da faixa nova, a cascata não dispara.
