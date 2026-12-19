import type { AgentAccountConsoleOptions } from './account-console/extension.js';
import type { ActionApprovalMode } from './action-proposal-receipt.js';
import type { TextActionProposalConfig } from './action-proposal-text.js';
import type { AgentTenancyOption } from './agora/tenancy.js';
import type { BrandedFunctionalTool } from './ai-tool-ref.js';
import type { AgentDashboardConfig } from './dashboard/define_config.js';
import type { AgentEngine, AgentEngineFactory } from './engine.js';
import type { ConsoleCryptoOptions } from './federation/redis_channel.js';
import type { TenantVerifierInput } from './federation/tenant_auth.js';
import type { GenuiFactory } from './genui/factory.js';
import type { McpServerConfig } from './mcp-client/options.js';
import type { MemoryEngineOptions } from './memory/types.js';
import type { MemoryConfig } from './memory.js';
import type { MessageTimestampsConfig } from './message-timestamps.js';
import type { PriceCatalogOptions } from './pricing/boot-pricing.js';
import type { SkillsConfig } from './skills.js';
import type { ActionProposalOutcome } from './spi/action-proposal-outcome-store.js';
import type { ActionProposal } from './spi/action-proposal-store.js';
import type { ActorDirectory } from './spi/actor-directory.js';
import type { ActorResolver } from './spi/actor-resolver.js';
import type { ApprovalPolicy, ApprovalRules } from './spi/approval-policy.js';
import type { AttachmentStagingStore } from './spi/attachment-staging.js';
import type { BackgroundActorResolver } from './spi/background-actor-resolver.js';
import type { AgentGovernanceQueries } from './spi/governance-queries.js';
import type { HistoryWindow } from './spi/history-window.js';
import type { ModelCatalog, ModelCatalogView } from './spi/model-catalog.js';
import type { ModelProvider } from './spi/model-provider.js';
import type { AgentPricingStore } from './spi/pricing-store.js';
import type { InputProcessor, OutputProcessor } from './spi/processors.js';
import type { ProtocolAdapter } from './spi/protocol-adapter.js';
import type { QuotaProvider } from './spi/quota-provider.js';
import type { Retriever } from './spi/retriever.js';
import type { RolesPolicy } from './spi/roles-policy.js';
import type { TokenStreamSink } from './spi/token-stream-sink.js';
import type { PresentationErrorHandler } from './spi/tool.js';
import type {
  ActorDirectoryFactory,
  AttachmentStagingContext,
  AttachmentStagingFactory,
  EmbeddingFactory,
  GovernanceQueriesContext,
  GovernanceQueriesFactory,
  LucidGovernanceConfig,
  LucidPricingConfig,
  LucidStoreConfig,
  LucidTokenSinkConfig,
  MemoryActorDirectoryConfig,
  MemoryRetrieverConfig,
  MemoryStoreConfig,
  PgVectorRetrieverConfig,
  PricingContext,
  PricingFactory,
  RedisTokenSinkConfig,
  RetrieverContext,
  RetrieverFactory,
  StoreContext,
  StoreFactory,
  TokenSinkFactory,
} from './stores/factory.js';
import {
  actorDirectories,
  attachmentStores,
  governanceQueries,
  pricingStores,
  retrievers,
  stores,
  tokenSinks,
} from './stores/factory.js';
import type { QuotaLimits, QuotaScope } from './stores/ledger-quota-provider.js';
import type { EmptyRoles } from './tool-registry.js';
import type { ToolTransientRetrySetting } from './tool-retry.js';
import type { Actor, AgentDefinition } from './types.js';

/** A lazy factory thunk, so the peer (`ai`/a provider SDK) is imported only when the config loads. */
export type ModelFactory = () => ModelProvider | Promise<ModelProvider>;
/** A lazy {@link TokenStreamSink} factory, receiving the app context (for container access). Omit to use the in-process sink. */
export type SinkFactory = (ctx: StoreContext) => TokenStreamSink | Promise<TokenStreamSink>;

/** The implicit default agent, configured inline — an {@link AgentDefinition} with `name` optional. */
export type DefaultAgentOptions = Omit<AgentDefinition, 'name'> & { name?: string };

/**
 * Shape of `config/agent.ts`. Only `model` is required (or an `engine` that runs the turns instead). Pick a `store` by name from the `stores` map
 * (built with the {@link stores} factory so each peer is imported lazily); omit it for the in-memory
 * store. The default runner is in-process (`durable: false`); with no actor resolver every browser is
 * its own anonymous actor (the routes are public, and the provider logs a boot warning saying so).
 *
 * ```ts
 * import { defineConfig, stores } from '@adonis-agora/agent'
 * import { aiSdkModel } from '@adonis-agora/agent/ai-sdk'
 *
 * export default defineConfig({
 *   model: () => aiSdkModel(openai('gpt-4o-mini')),
 *   store: 'lucid',
 *   stores: { lucid: stores.lucid(), memory: stores.memory() },
 *   actorResolver: new AuthActorResolver(),
 * })
 * ```
 */
export interface AgentConfig {
  actionApprovalMode?: ActionApprovalMode;
  backgroundActorResolver?: BackgroundActorResolver;
  actionProposalWorker?: {
    pollIntervalMs?: number;
    leaseMs?: number;
    maxConcurrency?: number;
    /**
     * Called once a proposal's execution settles (`proposal.outcome?.executionStatus` says how), on the replica
     * that ran it — the push for a channel that is not the web chat (a WhatsApp bridge, a Slack
     * message) instead of polling. The outcome is still written to the thread as usual. A throw is
     * logged, never retried.
     */
    onSettled?(proposal: ActionProposal): void | Promise<void>;
    /** Once a settled proposal's outcome is written to its thread — to continue the conversation. */
    onAdmitted?(outcome: ActionProposalOutcome): void | Promise<void>;
  };
  /**
   * How a chat message decides an independent proposal (`actionApprovalMode: 'independent'`). A
   * message that is exactly an approve/reject word — optionally the remember phrase, an `#ID`, a
   * trailing `.`/`!` — decides instead of starting a turn. `vocabulary` replaces the word lists
   * (default: English — `yes`/`approve`, `no`/`reject`, `always in this conversation`, …); `replies`
   * replaces the answers (default: English). Each field you omit keeps its default. Portuguese ships
   * ready as `ptBrActionProposalText`.
   *
   * ```ts
   * import { ptBrActionProposalText } from '@adonis-agora/agent'
   *
   * actionProposalText: ptBrActionProposalText,
   * // or your own:
   * actionProposalText: {
   *   replies: { approved: 'Approved — it will run shortly.', rejected: 'Rejected; nothing ran.' },
   * }
   * ```
   */
  actionProposalText?: TextActionProposalConfig;
  /**
   * Called when a tool's `present` fails after its `execute` succeeded — the action stays done and is
   * never retried; only its rendering is lost. `details` names the tool and, inside a turn or a
   * proposal execution, the call, run and thread. Omit → a warning on the app's logger.
   */
  onPresentationError?: PresentationErrorHandler;
  /**
   * The LLM provider, or a lazy factory thunk so the provider SDK peer loads lazily. Required unless
   * an {@link AgentConfig.engine} runs the turns instead.
   */
  model?: ModelProvider | ModelFactory;
  /**
   * Run turns on something other than this library's loop — e.g. `openCode({ host })` from
   * `@adonis-agora/agent/opencode`. The engine builds the runner; the routes, store, sink, approvals,
   * questions and queue stay the library's. An engine, or a lazy factory returning one. With an engine
   * `model` is optional, and `durable: true` is refused unless the engine is durable itself
   * (`openCodeDurable()`). Omit → the loop, on `model`.
   */
  engine?: AgentEngine | AgentEngineFactory;
  /**
   * The database schema (a Postgres schema, a MySQL database) every SQL-backed piece of the agent
   * keeps its tables in — the Lucid store, pricing, governance, the Lucid token sink, the pgvector
   * retriever, the channel state, and the A2A / Poppy stores — e.g. `'agent'` →
   * `"agent"."agent_thread"`, while the app's own tables stay in `public`. Each piece takes its own
   * `schema` to override it. Every statement names the schema; never put it in a Lucid connection's
   * `searchPath` (behind PgBouncer in transaction mode that setting leaks to other clients). Created
   * at boot when the tables are. Refused on SQLite. Default: none (each connection's current schema).
   */
  schema?: string;
  /** Name of the store (a key of `stores`). Omit for the in-memory store (single-process). */
  store?: string;
  /** Named stores, built with the {@link stores} factory. Provide `lucid` and/or `memory`. */
  stores?: Record<string, StoreFactory>;
  /**
   * Live token transport ("data plane"), or a lazy factory. Defaults to the in-process sink (single
   * replica). Use `tokenSinks.redis({...})` for the multi-replica
   * Redis sink so any pod can serve any run's SSE stream — the SSE envelope is unchanged either way.
   * With several replicas and no Redis, `tokenSinks.lucid()` keeps the frames in the app's SQL
   * database instead (polled; see `LucidTokenStreamSink`).
   */
  sink?: TokenStreamSink | SinkFactory;
  /**
   * The caller's budget. `{ limits: { day?: { tokens?, usd? }, month?: { tokens?, usd? } } }` puts
   * ceilings on the built-in ledger provider, and `warnAt` (`0..1`, e.g. `0.8`) a soft limit past
   * which the report carries a `warning`; a `QuotaProvider` of your own replaces it. Either way
   * `GET <path>/quota` reports it and a send whose report comes back `blocked` is refused with `429`
   * before the turn starts. Omit → reported (usage off the ledger), never enforced — for a public
   * (anonymous) deployment that means unbounded model spend, so set limits there; they apply per
   * actor, which is per browser in anonymous mode.
   *
   * The USD windows sum the ledger's `cost_usd`: provider-reported cost AND the loop's estimate for a
   * provider that reports none (marked `cost_source = 'estimate'`). `countEstimatedCost: false` counts
   * reported cost only. The default (`true`) is there because otherwise a USD ceiling on Bedrock /
   * OpenAI / Anthropic direct would read $0 and never block.
   */
  quota?:
    | {
        limits: QuotaLimits;
        warnAt?: number;
        countEstimatedCost?: boolean;
        /**
         * Whose usage counts: `'actor'` (default), `'tenant'` (the whole active organization shares
         * one budget), or `'actor-in-tenant'` (the caller inside that organization).
         */
        per?: QuotaScope;
      }
    | QuotaProvider;
  /**
   * Scope threads, runs and usage by the active tenant (e.g. the organization) that
   * `@adonis-agora/context` publishes. `'inherit'` (default) follows `tenancy.enabled` in
   * `config/context.ts`; `false` opts the agent out. An actor resolver that sets `tenantRef` wins.
   */
  tenancy?: AgentTenancyOption;
  /**
   * The agent's pages in the authkit account console (`/account/ai`, conversations, connected
   * agents, approvals), registered automatically when `@adonis-agora/authkit-server` runs in the
   * app. `false` registers nothing; the object maps an account to the agent actor, links
   * conversations to your chat, and turns single pages off.
   */
  accountConsole?: false | AgentAccountConsoleOptions;
  /**
   * Prices each turn's tokens into the assistant message's `usage.costUsd`. A provider-reported cost
   * (a gateway) always wins; otherwise the loop estimates from this store's current price rows (fetched
   * once per run).
   *
   * Defaults to mirroring the main {@link store}: when `store` is a `stores.lucid()` store, pricing is
   * a Lucid store on the SAME connection (table auto-created) with no config needed. Pass a factory /
   * instance to override (e.g. a different connection or `pricingStores.memory()` for tests), or
   * `false` to disable — with no pricing store, `costUsd` is always `null` (never a fabricated `0`).
   * When the main store is not Lucid, pricing is off unless set explicitly.
   */
  pricingStore?: AgentPricingStore | PricingFactory | false;
  /**
   * Where a configured model with no price row gets one, at boot. On start the provider checks every
   * model the `model` provider describes (`aiSdkModel` / `aiSdkModels`): one the pricing table does not
   * price gets a row — only when it has none, so a price you set is never overwritten — from, in order:
   * `prices` (your own rate card), the built-in AWS GovCloud Bedrock table (for a GovCloud model), then
   * the current [models.dev](https://models.dev) list price (commercial; never used for a GovCloud /
   * China Bedrock model). A model that still has no price, and whose provider reports no cost (anything
   * but OpenRouter / the Vercel AI Gateway), is named in one boot warning with the reason and the
   * `prices` entry that fixes it, because it would record `cost_usd = NULL` on every turn.
   *
   * Bedrock ids are normalized: an entry for the base id or the `us-gov.` profile id also prices the
   * inference-profile ARN a turn reports. The AWS partition comes from the id (ARN, `us-gov.` prefix),
   * else `region`, else `AWS_REGION` / `AWS_DEFAULT_REGION`.
   *
   * ```ts
   * priceCatalog: {
   *   region: 'us-gov-west-1',
   *   prices: [
   *     { model: 'us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0', input: 3.6, output: 18, cacheRead: 0.36, cacheWrite: 4.5 },
   *   ],
   * }
   * ```
   *
   * Omit → models.dev, except under `NODE_ENV=test` (no network from a test suite unless asked). Pass
   * `{ url, fetch }` to point at a mirror, `modelsDev: false` to never fetch, or `false` to turn off
   * every source but the built-in table (the warning still runs).
   */
  priceCatalog?: PriceCatalogOptions | false;
  /**
   * The governance read-model the `/agent/governance/*` read routes serve from — per-model / per-actor
   * cost & usage rollups, the daily usage trend, and recent tool-call / thread activity over the
   * persisted agent tables.
   *
   * Defaults to mirroring the main {@link store}: when `store` is a `stores.lucid()` store, this is a
   * Lucid read-model on the SAME connection (and the routes are mounted) with no config needed. Pass a
   * factory / instance to override, or `false` to disable — with it off, the `/agent/governance/*`
   * routes are not mounted. When the main store is not Lucid, governance is off unless set explicitly.
   * Read-only.
   */
  governanceQueries?: AgentGovernanceQueries | GovernanceQueriesFactory | false;
  /**
   * Enables always-on ("inject") RAG: before each turn the loop retrieves passages for the user message
   * and folds them into the system prompt (replay-safe under durable). Pass a {@link Retriever} directly
   * or a lazy factory — `retrievers.pgvector({ embedder, table, dimension })` for the production pgvector
   * store, or `retrievers.memory({ embedder, documents })` for the in-memory cosine store. Omit → no injection.
   */
  retriever?: Retriever | RetrieverFactory;
  /** How many passages inject-mode retrieval requests per run. Default 5. */
  retrievalTopK?: number;
  /**
   * Derives the metadata filter applied to inject-mode RAG retrieval, from the run's actor.
   * Without it, retrieval is UNSCOPED: every passage in the corpus is eligible for every
   * actor's system prompt. Any deployment sharing one corpus across tenants must set this.
   * The returned object is passed verbatim as `RetrieveOptions.filter` and is interpreted by
   * the store (see the `audience` ACL pattern in docs/retrieval/rag.mdx).
   */
  retrievalFilter?: (actor: Actor) => Record<string, unknown>;
  /**
   * Where chat attachments are stored — the bring-your-own-storage seam. `attachmentStores.media()`
   * keeps them in `@adonis-agora/media` (any Drive disk: S3, GCS, R2, the filesystem);
   * `attachmentStores.memory()` inlines them for tests and demos; or pass your own
   * `AttachmentStagingStore`. When set, `POST <path>/attachments` accepts uploads (the store's
   * `describe()` sets the size cap and content types; default 20 MiB, images/PDF/text/CSV) and a send
   * names them as `attachments: [{ mediaId }]` — the url the model fetches is resolved by the store,
   * never taken from the request. Omit → attachments are off.
   */
  attachments?: AttachmentStagingStore | AttachmentStagingFactory;
  /**
   * Other wire protocols served over the same runs, each mounting its own routes under `path`.
   * `agUiAdapter()` from `@adonis-agora/agent/ag-ui` serves AG-UI 1.0 (`POST <path>/ag-ui`, see
   * `docs/ag-ui.mdx`); a `ProtocolAdapter` of your own works the same way. Omit → only the native
   * routes.
   */
  adapters?: ProtocolAdapter[];
  /**
   * Tool authorization gate. Defaults to `DefaultToolAuthorizer` (role-set intersection over each
   * tool's `roles`, else {@link AgentConfig.defaultRoles}; an empty list follows
   * {@link AgentConfig.emptyRoles}, unrestricted by default). `authorizer` and `rolesPolicy` are
   * aliases — pass either.
   */
  authorizer?: RolesPolicy;
  /** Alias of {@link AgentConfig.authorizer}. */
  rolesPolicy?: RolesPolicy;
  /**
   * Roles a tool requires when it declares none. Default `[]` — no restriction: every tool is
   * callable by whoever `actorResolver` resolved (an anonymous visitor included, when none is
   * configured). `action` tools still park on approval regardless. `['ADMIN']` restores the old
   * fail-closed default.
   */
  defaultRoles?: string[];
  /**
   * What an empty roles list means to the default authorizer: `'allow'` (default) — no restriction;
   * `'deny'` — nobody, so a tool needs `roles` (or a non-empty `defaultRoles`) to be reachable. Only
   * consulted when no `authorizer` is set.
   */
  emptyRoles?: EmptyRoles;
  /**
   * Resolves the acting actor per request (the identity seam). Defaults to `AnonymousActorResolver`:
   * the routes are PUBLIC and every browser is its own anonymous actor (the provider logs a boot
   * warning). Wire `AuthActorResolver` / `HeaderActorResolver` to require login.
   */
  actorResolver?: ActorResolver;
  /**
   * Read-side lookup from opaque persisted `actorRef`s to human display labels for governance/dashboard
   * surfaces (the read-side dual of {@link AgentConfig.actorResolver}). Pass an {@link ActorDirectory}
   * instance, or a lazy `actorDirectories.memory({ labels })` factory. Omit → surfaces render raw refs.
   */
  actorDirectory?: ActorDirectory | ActorDirectoryFactory;
  /** Route prefix the `/agent/*` routes mount under. Defaults to `'agent'`. */
  path?: string;
  /**
   * Who has to approve an `action` tool call, and for how long the request stays open. Omit → the
   * person chatting approves, with no expiry (the behaviour before this option).
   *
   * The shorthand covers most deployments — `{ ttlMs: 15 * 60_000 }` expires every request after
   * 15 minutes; `{ tools: { refund: { approver: 'admin' } } }` routes refunds to holders of the
   * `admin` role. Pass a whole `ApprovalPolicy` to decide per actor, thread or agent, or to plug an
   * authz gate into `canDecide`. A non-requester approver is enforced on the approve/reject routes
   * (`403`), and a lapsed request answers `410`.
   */
  approvalPolicy?: ApprovalPolicy | ApprovalRules;
  /**
   * Which models a caller may pick — `GET <path>/models`, a send's `model`, a thread's pinned model
   * (`PATCH <path>/threads/:id { model }`). The picked id reaches the model provider as
   * `ModelTurnArgs.model` (`aiSdkModels` runs the turn on it).
   *
   * A fixed list is a literal — `{ default: 'gpt-4o-mini', providers: [{ id: 'openai', label:
   * 'OpenAI', models: [{ id: 'gpt-4o-mini', label: 'GPT-4o mini', available: true }] }] }`; pass a
   * `ModelCatalog` (`list({ actor, agent })`) to decide per caller (plan, budget, provider health).
   * Omit → the catalog the model provider carries (`aiSdkModels({ … })`), else an empty one, and a
   * request naming a model is refused with `400`.
   */
  models?: ModelCatalog | ModelCatalogView;
  /**
   * Generative UI: `genui({ catalog, … })` from `@adonis-agora/agent/genui` (no extra peer). Registers
   * tools that let the model push catalog components into the conversation, and binds the catalog in the container as `AgentGenui`.
   */
  genui?: GenuiFactory;
  /**
   * Run each turn as a replay-safe durable workflow (over `@adonis-agora/durable`) instead of
   * in-process: LLM turns / tool executions become memoized durable steps, HITL approval suspends the
   * run on a signal (resuming across a restart), and sub-agent delegation is a tracked child run. Opt
   * in with `true` — requires `@adonis-agora/durable` installed and configured (`config/durable.ts`).
   * If the durable peer can't be wired, the provider logs a warning and falls back to the in-process
   * (inline) runner, so setting it is always safe.
   */
  durable?: boolean;
  /** Additional named agents (an orchestrator delegates to them via `delegatesTo`). */
  agents?: AgentDefinition[];
  /** The implicit single agent's config (base prompt, personas, tool allow-list). Omit for a bare assistant. */
  defaultAgent?: DefaultAgentOptions;
  /** Static functional tools (`defineTool(...)`) to register at boot, in addition to discovery. */
  tools?: BrandedFunctionalTool[];
  /** Cap on model↔tool iterations per turn. Default 8. */
  maxSteps?: number;
  /**
   * Retries a tool's own invocation, in place, when it throws a classified-transient error (a DB
   * deadlock, a lock-wait timeout, a serialization failure) — a bounded retry inside the tool's
   * durable step, so a replay reuses the memoized result and side effects run once. Default ON
   * (`{ attempts: 2, backoffMs: 150 }` with the default classifier); pass `{ classify }` to
   * widen/narrow which errors count as transient, or `false` to disable. Non-transient failures are
   * never retried — they stay a one-shot business outcome.
   */
  toolTransientRetry?: ToolTransientRetrySetting;
  /**
   * Bounds how much of the persisted thread rides the model call each turn, applied once per run.
   * Without it the ENTIRE thread history is sent every turn — fine for short-lived threads, but
   * input tokens (cost + latency, and eventually the model's context limit) grow without bound as a
   * thread accumulates messages. This package ships
   * {@link import('./history-window.js').SlidingWindowHistory}: a message count, a token budget, or
   * both, optionally folding what it left out into a leading summary
   * ({@link import('./history-window.js').summarizeWithModel}). Pass any {@link HistoryWindow} impl
   * for a window it cannot express.
   */
  historyWindow?: HistoryWindow;
  /**
   * Show the model WHEN the person sent each message: every user message of the history it reads
   * (old ones included) starts with a label — `[sent 2026-10-23T11:17-03:00] …` by default, in
   * `timeZone`, or whatever `format` returns. The send time is the message's `sentAt` (a text
   * channel's provider timestamp, a queued send's queue time, `sentAt` on a send) else its
   * `createdAt`. Only the model's view: the stored content, `getThread` and the UI are untouched, and
   * a {@link AgentConfig.historyWindow} selects over the labelled messages. Omit → messages reach the
   * model as stored (the prompt is exactly what it was before this option existed).
   */
  messageTimestamps?: MessageTimestampsConfig;
  /**
   * Authored procedures the model can pull in mid-turn, scoped by tokens a host resolver orders —
   * see `skills.ts`. The catalog costs one line per skill in the system prompt; a body arrives as a
   * tool result, on the transcript, under {@link AgentConfig.historyWindow}. Omit → no catalog block
   * and no `skill` tool.
   */
  skills?: SkillsConfig;
  /**
   * What the assistant has concluded about an actor and their organisation, carried across turns and
   * across threads — see `memory.ts`. Scoped by the SAME tokens and normally the same
   * {@link SkillsConfig.scopes} resolver, so one deployment has one answer to which scopes an actor
   * has. Omit → no memory block and no `remember` tool; `GET`/`DELETE <path>/memories` are still
   * mounted and answer as though nothing is on file.
   */
  memory?: MemoryConfig;
  /**
   * Hindsight-style structured memory engine (`@adonis-agora/agent/memory`):
   * atomic `world`/`experience`/`observation` units, entity graph, bitemporal supersession,
   * 4-way hybrid RRF `recall`, `reflect`, and background `consolidate` with pluggable
   * `embedder` and `dispatcher` (`'auto'` | `'durable'` | `'queue'` | `'in-process'` | `'sync'` | custom).
   * Use `structuredMemory({ ... })` from `@adonis-agora/agent/memory`.
   */
  memoryEngine?: MemoryEngineOptions | (() => MemoryEngineOptions | Promise<MemoryEngineOptions>);
  /**
   * Rewrite the prompt before EVERY model call of a turn, for every agent — masking identifiers,
   * stamping a policy preamble. Each adds a `process:input:<step>` checkpoint. `createGuardrails`
   * (`@adonis-agora/agent/guardrails`) provides one. Omit → the prompt is sent as composed.
   */
  inputProcessors?: InputProcessor[];
  /**
   * Rule on each step's answer before anything downstream sees it — pass, rewrite or refuse. See
   * `AgentLoopDeps.outputProcessors` for what registering one costs the live stream.
   */
  outputProcessors?: OutputProcessor[];
  /**
   * External MCP servers whose tools this deployment imports into its own `ToolRegistry` — see
   * `src/mcp-client/`. Each is connected inside `app.booted()`, after the app's own tools are
   * discovered, so a remote tool claiming a name the app already owns is refused rather than
   * substituted.
   *
   * An imported tool defaults to `kind: 'action'`, so a remote tool of unknown effect waits for a
   * human before it runs; widening that per server is the host saying out loud that it trusts the
   * server. An unreachable server costs its own tools and not the app, unless it says
   * `required: true`.
   *
   * This is the OTHER direction to `config/mcp.ts`, which exposes THIS deployment's tools to an
   * external MCP client.
   */
  mcpServers?: McpServerConfig[];
  /** Emit `agora:agent:*` diagnostics events when `@adonis-agora/diagnostics` is installed. Default true. */
  emitDiagnostics?: boolean;
  /**
   * The bundled governance console (`@adonis-agora/agent/dashboard_provider`). Read at
   * `agent.dashboard`, so it belongs in this same `config/agent.ts` object rather than a file of its
   * own. Defaults to `{ enabled: true }`, mounting the SPA at `<path>/dashboard`.
   *
   * Its `authorize` decides who may use the console: the SPA shell AND the cross-actor
   * `/agent/governance/*` routes it reads (and, when set, who may act on another actor's runs and
   * threads). Omitted, the console is open outside production and refuses every request in
   * production. The console refuses to mount only when `enabled: false`, or when
   * `governanceQueries: false` turns its read-model off.
   */
  dashboard?: AgentDashboardConfig;
  /**
   * Answer another app's federated agent console (its `dashboard.apps` in `config/agent.ts`): that
   * console reads this app's governance tables itself and sends here, over Redis, what only this app
   * can do — settle a pending approval, change a model price. Every web process listens; one claims
   * each command and runs it, and logs it with who sent it.
   *
   * ```ts
   * // With @adonis-agora/crypto (and/or authkit's calls between apps) in the app: nothing else.
   * consoleCommands: { connection: 'main', prefix: 'entretextos', actions: true },
   * // Without them: a shared secret (or `verifyTenant`, or `crypto` of your own).
   * consoleCommands: { prefix: 'entretextos', actions: true, secret: env.get('AGENT_CONSOLE_SECRET') },
   * ```
   *
   * Needs `@adonisjs/redis`, and a way to authenticate the console: automatic when
   * `@adonis-agora/crypto` is booted in this app (the key `console-agent`), else `secret`,
   * `verifyTenant` or `crypto`. With none, the web process fails to start, saying which line to add.
   * Off when omitted.
   */
  consoleCommands?: AgentConsoleCommandsConfig;
}

/** {@link AgentConfig.consoleCommands}. */
export interface AgentConsoleCommandsConfig {
  /** The `@adonisjs/redis` connection. Defaults to its default connection. */
  connection?: string;
  /**
   * This app's name on the channel (`<prefix>-agent-console`): the same `prefix` the other app's
   * console names in its `dashboard.apps` entry. Not the connection's `keyPrefix`.
   */
  prefix: string;
  /**
   * Take actions from another console: settle pending tool calls (`decide`) and change model
   * prices (`upsertPrice`). Default `false`: the console can read this app's tables, and every
   * action it sends is refused with a `403`.
   */
  actions?: boolean;
  /**
   * This app's partition, as the console's token names it (token mode): a token for any other
   * partition is refused with a `403`. Default: `prefix`.
   */
  partition?: string;
  /**
   * How this app tells a real console from anyone who can publish on Redis. With none of
   * `verifyTenant`, `crypto` or `secret` set, the automatic modes apply: `@adonis-agora/crypto`
   * booted in this app seals commands with its key `console-agent`, and authkit's calls between apps
   * (`authkit.client`) adds a token check. Set one of them and only what is set is used. Several may
   * be set at once (while moving from one to another): every configured way is accepted.
   *
   * Token mode (with authkit): `verifyTenant` checks the token each command carries, e.g.
   * `authkitTenantVerifier({ issuer, resource: 'urn:agora:agent' })`. The token's `partition` must
   * be `app`, and its capabilities cap what the console may do (`agent:approvals:decide` for
   * approvals, `agent:pricing:write` for prices). Commands arrive sealed to a key derived from
   * `APP_KEY`; `node ace agent:console-key` prints its public half for the console's
   * `controlPlane.publicKey` (the boot log shows only its short id). A verifier answering `audienceBound:
   * true` (an app-call token whose audience is this app) skips the partition rule. `false` turns off
   * the automatic authkit token check.
   */
  verifyTenant?: TenantVerifierInput | false;
  /**
   * Sealed with `@adonis-agora/crypto` (in the Agora Hub, in a separate crypto app, or embedded in
   * this one): commands arrive encrypted with a crypto key (`console-agent` by default) that this
   * app may `decrypt` and the console may `encrypt`. Crypto keeps, rotates and audits the key.
   * `cipher` is `() => crypto.client!` on a tenant of a crypto server. With `verifyTenant` set too,
   * each command must also carry a valid token; without it, whoever may encrypt with the key is the
   * console. Any cipher with `encrypt`/`decrypt` works (a KMS, Vault transit); give `owns` when its
   * ciphertext is not `agora:ct1:…`. `false` turns off the automatic crypto mode.
   */
  crypto?: ConsoleCryptoOptions | false;
  /**
   * Shared-secret mode (no authkit, no crypto): the secret this app and the console share (the
   * console's `dashboard.apps.<app>.controlPlane.secret`), at least 16 characters. Every command and
   * answer carries an HMAC under it.
   */
  secret?: string | { release(): string };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate the shape `defineConfig` accepts before the provider builds anything from it. Covers the
 * container-level values (routes, tools, agents, approval rules) so a reload rejects a malformed
 * config with a clear error instead of partially applying it; provider-dependent checks (model
 * resolution, catalog membership, schema provisioning, independent-action runtime, dashboard apps)
 * run in the provider before the swap.
 */
function validateAgentConfig(config: AgentConfig): void {
  const configError = (message: string) =>
    new Error(`[@adonis-agora/agent] config/agent.ts: ${message}`);
  const fail = (message: string): never => {
    throw configError(message);
  };
  if (!isPlainRecord(config)) fail('expected an object');
  if (config.path !== undefined && (typeof config.path !== 'string' || config.path.trim() === '')) {
    fail('`path` must be a non-empty string');
  }
  if (config.durable !== undefined && typeof config.durable !== 'boolean') {
    fail('`durable` must be a boolean');
  }
  if (
    config.store !== undefined &&
    typeof config.store !== 'string' &&
    !isPlainRecord(config.store)
  ) {
    fail('`store` must be a string naming an entry of `stores`');
  }
  if (config.stores !== undefined && !isPlainRecord(config.stores)) {
    fail('`stores` must be an object of store factories');
  }
  if (
    config.defaultRoles !== undefined &&
    (!Array.isArray(config.defaultRoles) ||
      config.defaultRoles.some((role) => typeof role !== 'string'))
  ) {
    fail('`defaultRoles` must be an array of strings');
  }
  if (
    config.emptyRoles !== undefined &&
    config.emptyRoles !== 'allow' &&
    config.emptyRoles !== 'deny'
  ) {
    fail("`emptyRoles` must be 'allow' or 'deny'");
  }
  if (config.defaultAgent !== undefined) {
    if (!isPlainRecord(config.defaultAgent)) fail('`defaultAgent` must be an object');
    if (
      config.defaultAgent.name !== undefined &&
      (typeof config.defaultAgent.name !== 'string' || config.defaultAgent.name.trim() === '')
    ) {
      fail('`defaultAgent.name` must be a non-empty string');
    }
  }
  if (config.agents !== undefined) {
    if (!Array.isArray(config.agents)) fail('`agents` must be an array');
    const names = new Set<string>();
    for (const [index, definition] of config.agents.entries()) {
      if (!isPlainRecord(definition)) fail(`agents[${index}] must be an object`);
      if (typeof definition.name !== 'string' || definition.name.trim() === '') {
        fail(`agents[${index}].name must be a non-empty string`);
      }
      if (names.has(definition.name)) fail(`agent "${definition.name}" is defined more than once`);
      names.add(definition.name);
    }
  }
  if (config.tools !== undefined) {
    if (!Array.isArray(config.tools)) fail('`tools` must be an array');
    for (const [index, tool] of config.tools.entries()) {
      if (!isPlainRecord(tool) || !isPlainRecord(tool.spec)) {
        fail(`tools[${index}] must be a defineTool() result ({ spec, handler })`);
      }
      if (typeof tool.spec.name !== 'string' || tool.spec.name.trim() === '') {
        fail(`tools[${index}].spec.name must be a non-empty string`);
      }
      if (typeof tool.handler !== 'object' || tool.handler === null) {
        fail(`tools[${index}].handler must be a tool handler`);
      }
    }
  }
  if (config.models !== undefined && !isPlainRecord(config.models)) {
    fail('`models` must be a ModelCatalog or a ModelCatalogView');
  }
  if (config.approvalPolicy !== undefined) {
    if (!isPlainRecord(config.approvalPolicy)) {
      fail('`approvalPolicy` must be an ApprovalPolicy or an ApprovalRules object');
    }
    const policy = config.approvalPolicy as { ttlMs?: unknown; tools?: unknown };
    if (
      policy.ttlMs !== undefined &&
      (typeof policy.ttlMs !== 'number' || !Number.isFinite(policy.ttlMs) || policy.ttlMs < 0)
    ) {
      fail('`approvalPolicy.ttlMs` must be a non-negative number');
    }
    if (policy.tools !== undefined) {
      const tools = policy.tools;
      if (!isPlainRecord(tools)) throw configError('`approvalPolicy.tools` must be an object');
      for (const [name, rule] of Object.entries(tools)) {
        if (!isPlainRecord(rule)) {
          throw configError(`approvalPolicy.tools.${name} must be an object`);
        }
        const ttlMs = (rule as { ttlMs?: unknown }).ttlMs;
        if (
          ttlMs !== undefined &&
          (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs < 0)
        ) {
          fail(`approvalPolicy.tools.${name}.ttlMs must be a non-negative number`);
        }
      }
    }
  }
  if (
    config.actionApprovalMode !== undefined &&
    config.actionApprovalMode !== 'blocking' &&
    config.actionApprovalMode !== 'independent'
  ) {
    fail("`actionApprovalMode` must be 'blocking' or 'independent'");
  }
  if (
    config.maxSteps !== undefined &&
    (!Number.isInteger(config.maxSteps) || config.maxSteps < 1)
  ) {
    fail('`maxSteps` must be a positive integer');
  }
}

/** Identity helper giving `config/agent.ts` full type-checking (and basic shape validation). */
export function defineConfig(config: AgentConfig): AgentConfig {
  validateAgentConfig(config);
  return config;
}

export type {
  ActorDirectoryFactory,
  AttachmentStagingContext,
  AttachmentStagingFactory,
  EmbeddingFactory,
  GovernanceQueriesContext,
  GovernanceQueriesFactory,
  LucidGovernanceConfig,
  LucidPricingConfig,
  LucidStoreConfig,
  LucidTokenSinkConfig,
  MemoryActorDirectoryConfig,
  MemoryRetrieverConfig,
  MemoryStoreConfig,
  PgVectorRetrieverConfig,
  PricingContext,
  PricingFactory,
  RedisTokenSinkConfig,
  RetrieverContext,
  RetrieverFactory,
  StoreContext,
  StoreFactory,
  TokenSinkFactory,
};
export {
  actorDirectories,
  attachmentStores,
  governanceQueries,
  pricingStores,
  retrievers,
  stores,
  tokenSinks,
};
