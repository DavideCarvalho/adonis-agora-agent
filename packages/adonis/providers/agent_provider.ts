import { pathToFileURL } from 'node:url';
import { configProvider } from '@adonisjs/core';
import type { HttpContext } from '@adonisjs/core/http';
import type { ApplicationService } from '@adonisjs/core/types';
import { personalAgentGate, personalAgentScopes } from '../src/a2a/gate.js';
import {
  ACCOUNT_EXTENSIONS_BINDING,
  type AccountExtensionRegistry,
} from '../src/account-console/contract.js';
import { agentAccountExtension } from '../src/account-console/extension.js';
import { notifyActionProposalAdmitted } from '../src/action-proposal-listeners.js';
import { assertIndependentActionRuntime } from '../src/action-proposal-runtime.js';
import {
  ActionProposalService,
  ActionProposalServiceError,
} from '../src/action-proposal-service.js';
import { validateActionProposalListQuery } from '../src/action-proposal-transitions.js';
import {
  currentTenantFilter,
  type ResolvedAgentTenancy,
  resolveAgentTenancy,
  tenantFillingResolver,
  tenantLabels,
} from '../src/agora/tenancy.js';
import { appKeyOf } from '../src/app_key_of.js';
import {
  DEFAULT_ALLOWED_ATTACHMENT_CONTENT_TYPES,
  DEFAULT_MAX_ATTACHMENT_BYTES,
} from '../src/attachment-limits.js';
import type { ConsoleTenants } from '../src/console-authorize.js';
import { warnNoConsoleAuthorizeOnce } from '../src/console-authorize.js';
import { listVisibleConsoles, readAgoraConsoles, searchConsoles } from '../src/console-switcher.js';
import { publicJwk } from '../src/crypto-kit/index.js';
import { resolveDashboardConfig } from '../src/dashboard/define_config.js';
import { answerConsoleDenialJson, evaluateDashboardGate } from '../src/dashboard/gate.js';
import { AGENT_CONSOLE_ID } from '../src/dashboard/switcher.js';
import { resolveConsoleTenantScope } from '../src/dashboard/tenant-scope.js';
import { agentDevTools } from '../src/dev-tools/agent-tools.js';
import { registerDevTools } from '../src/dev-tools/index.js';
import { registerDoctorChecks } from '../src/doctor/agora_doctor.js';
import { agentDoctorChecks } from '../src/doctor/checks.js';
import { type AgentEngine, assertRunnable, engineOnlyModel } from '../src/engine.js';
import {
  authkitClientOf,
  CONSOLE_KEY_PURPOSE,
  cryptoRuntimeOf,
  ensureConsoleCryptoKey,
  hasKeyDirectory,
  type OkpJwkLike,
} from '../src/federation/auto_crypto.js';
import {
  agentConsoleCapabilities,
  agentConsoleCommandHandler,
  buildFederatedAgentApp,
  consoleCommandKeys,
  type FederatedApp,
  FederatedAppError,
  type FederatedConsoleApp,
  validateFederatedConsoleApp,
} from '../src/federation/console.js';
import {
  type AppConsoleAuth,
  appConsoleModesLine,
  appUnauthenticatedMessage,
  ConsoleAuthConfigError,
  consoleUnauthenticatedMessage,
  resolveAppConsoleAuth,
  resolveFederatedAppAuth,
} from '../src/federation/console_auth.js';
import {
  AgentConsoleChannelError,
  RedisConsoleChannel,
  resolveRedisConnection,
} from '../src/federation/redis_channel.js';
import { AGENT_CONSOLE_SCOPES } from '../src/federation/tenant_auth.js';
import type { Catalog } from '../src/genui/index.js';
import type { SandboxClientConfig } from '../src/genui/sandbox-kit.js';
import { AgentGovernanceConsole } from '../src/governance-console.js';
import {
  governancePendingApprovalsPage,
  governanceRunDetail,
  governanceRunsPage,
  governanceThreadDetail,
  governanceThreadsPage,
  governanceToolCallsPage,
  plainList,
} from '../src/governance-reads.js';
import {
  ActionProposalExecutor,
  ActionProposalWorker,
  type Actor,
  type ActorDirectory,
  type ActorResolver,
  type AgentClientConfig,
  type AgentConfig,
  type AgentConsoleAuthorize,
  type AgentDefinition,
  AgentDepsFactory,
  type AgentDepsFactoryConfig,
  AgentGenui,
  type AgentGovernanceQueries,
  type AgentPricingStore,
  AgentRegistry,
  type AgentRunner,
  AgentService,
  type AgentServiceOptions,
  AgentSseEncoder,
  type AgentStore,
  ALL_AGENTS,
  AnonymousActorResolver,
  AttachmentInventoryError,
  AttachmentRefusedError,
  type AttachmentStagingStore,
  ChatQueueError,
  ChatQueueService,
  type ChatSendMode,
  type ChatSendResult,
  DefaultToolAuthorizer,
  defineConfig,
  discoverTools,
  evaluateGovernanceGate,
  evaluateOwnership,
  governanceQueries as governanceQueriesFactories,
  HumanReplyMismatchError,
  InlineAgentRunner,
  InProcessTokenStreamSink,
  isQuotaProvider,
  LedgerQuotaProvider,
  LucidAgentStore,
  lucidStoreConnection,
  lucidStoreSchema,
  type MemoryConfig,
  type ModelCatalog,
  ModelNotAllowedError,
  type ModelProvider,
  memoryForgetVerdict,
  offerMemories,
  offerSkills,
  type PageContext,
  PersonaNotFoundError,
  parseStreamCursor,
  pricingStores,
  QuotaBlockedError,
  RegenerateNeedsThreadError,
  ResilientTokenStreamSink,
  type Retriever,
  type RolesPolicy,
  RunNotActiveError,
  registerDelegateTools,
  registerFunctionalTool,
  registerToolsFromBarrel,
  resolveActorResolver,
  resolvePersonaAlias,
  type StoreContext,
  type TokenStreamSink,
  ToolRegistry,
  type ToolSpec,
  type ToolsBarrel,
  toApprovalPolicy,
  toModelCatalog,
  UnknownAgentError,
  withActorLabels,
} from '../src/index.js';
import { untilClosed } from '../src/interruptible.js';
import {
  cursorPage,
  decodeCursor,
  encodeCursor,
  InvalidColumnFilterError,
  type ListSizes,
  parseForwardParams,
  parseListWindow,
  windowFetchSize,
  windowPage,
} from '../src/list-api.js';
import type { McpToolImporter } from '../src/mcp-client/index.js';
import {
  createGovernanceMemoryHandlers,
  InMemoryMemoryStore,
  InProcessMemoryDispatcher,
  LucidMemoryStore,
  MemoryService,
  type MemoryStore,
  QueueMemoryDispatcher,
} from '../src/memory/index.js';
import {
  createToolUiChannelGuide,
  type ResolveToolUiCatalog,
  type ToolUiChannelGuide,
} from '../src/negotiated-tool-ui.js';
import { ensureModelPricing } from '../src/pricing/boot-pricing.js';
import { PRICE_INPUT_SHAPE, parseModelPriceInput } from '../src/pricing/price-input.js';
import type { ListActionProposals } from '../src/spi/action-proposal-store.js';
import { PLATFORM_ACTOR_REF } from '../src/spi/agent-store.js';
import { catalogModelIds, staticCatalogView } from '../src/spi/model-catalog.js';
import type { DescribedModel } from '../src/spi/model-provider.js';
import { toModelPriceDto } from '../src/spi/pricing-store.js';
import type { PresentationErrorHandler } from '../src/spi/tool.js';
import { describeStackUse, modelProviderUses, stackUsesOf } from '../src/stack.js';
import { assertSchemaName } from '../src/stores/db-schema.js';
import { factoryDescriptorOf } from '../src/stores/factory.js';
import type { LucidRawRunner } from '../src/stores/lucid.js';
import { setTelescopeGovernanceQueries } from '../src/telescope/governance-registry.js';
import { isValidThreadId } from '../src/thread-id.js';
import {
  decideToolCall,
  decisionRefusal,
  type ToolCallDecision,
} from '../src/tool-call-decision.js';
import type { UiCapabilities } from '../src/ui-capabilities.js';
import { validateUiCapabilities } from '../src/ui-capabilities.js';
import { recordUsageRow } from '../src/usage-ledger.js';

interface ChatBody {
  message: string;
  threadId?: string;
  agent?: string;
  persona?: string;
  pageContext?: PageContext;
  uiCapabilities?: UiCapabilities;
  /** Uploads to attach, by id alone: `[{ mediaId }]` (anything else is refused with `400`). */
  attachments?: unknown;
  /**
   * Run THIS turn on a catalog model (see `GET models`) instead of the thread's pinned one. Never
   * stored on the thread: `PATCH threads/:id { model }` is the only pin.
   */
  model?: string;
  /**
   * `true` → answer the thread's last user message again: requires `threadId`, ignores `message`,
   * stores no user message, drops the answer(s) after it, starts a new run.
   */
  regenerate?: unknown;
  /**
   * What to do when the thread already has a turn running: `'auto'` (default — run now, else queue),
   * `'queue'` (always queue, answering `202`), `'interrupt'` (cancel the running turn, run this next).
   */
  mode?: unknown;
  /** Shorthand for `mode: 'interrupt'`. */
  interrupt?: unknown;
  /** Start a NEW thread transient (left out of `GET threads` until promoted). Ignored with `threadId`. */
  transient?: unknown;
  /**
   * When the person sent the message (ISO 8601 or epoch ms), when it is not now — a client sending
   * what it buffered offline. See `ChatParams.sentAt`; anything else is ignored.
   */
  sentAt?: unknown;
}

/** A send's `mode`, or `null` when it names none of the three. `interrupt: true` is `'interrupt'`. */
function sendMode(body: ChatBody): ChatSendMode | null {
  if (body.mode === undefined) {
    return body.interrupt === true ? 'interrupt' : 'auto';
  }
  return body.mode === 'auto' || body.mode === 'queue' || body.mode === 'interrupt'
    ? body.mode
    : null;
}

/**
 * The models a provider describes for boot pricing — none when it describes none, or when its
 * `describeModels` throws: pricing is bookkeeping, never a reason for the app to stay down.
 */
function describedModels(model: ModelProvider): DescribedModel[] {
  try {
    return model.describeModels?.() ?? [];
  } catch (error) {
    console.warn('[@adonis-agora/agent] describeModels() threw; boot pricing skipped.', error);
    return [];
  }
}

/** The catalog a model provider carries (`aiSdkModels(…).catalog`), if it carries one. */
/**
 * Fail boot on an agent or persona `model` the configured catalog does not list — when the catalog
 * is a fixed one (`aiSdkModels({ … })`, or a `models` view in config/agent.ts). A catalog that
 * decides per caller is checked on every turn instead, and without a catalog a configured model goes
 * to the provider as written.
 */
function assertConfiguredModels(agents: AgentRegistry, catalog: ModelCatalog | undefined): void {
  const view = staticCatalogView(catalog);
  // A locked catalog runs every turn on its lock: a configured model never applies, so it is not
  // checked.
  if (view === undefined || view.locked !== undefined) return;
  const ids = catalogModelIds(view);
  const offered = new Set(ids);
  const problems: string[] = [];
  for (const definition of agents.list()) {
    if (definition.model !== undefined && !offered.has(definition.model)) {
      problems.push(`agent "${definition.name}" sets model "${definition.model}"`);
    }
    for (const persona of definition.personas ?? []) {
      if (persona.model !== undefined && !offered.has(persona.model)) {
        problems.push(
          `persona "${persona.id}" of agent "${definition.name}" sets model "${persona.model}"`,
        );
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `[@adonis-agora/agent] ${problems.join('; ')} — not in the model catalog (${ids.map((id) => `"${id}"`).join(', ') || 'empty'}). ` +
        'Use one of the catalog ids, or add the model to the catalog (aiSdkModels({ … }) or `models` in config/agent.ts).',
    );
  }
}

function catalogOf(model: unknown): ModelCatalog | undefined {
  const catalog = (model as { catalog?: unknown } | null)?.catalog;
  return typeof catalog === 'object' &&
    catalog !== null &&
    typeof (catalog as ModelCatalog).list === 'function'
    ? (catalog as ModelCatalog)
    : undefined;
}

/** A decision's `via` is provenance persisted on the call — bounded like any other stored label. */
/**
 * The MCP client (and through it `@modelcontextprotocol/sdk`) loads on first use: an app that
 * configures no `mcpServers` never pays its parse time or heap. One import per process; a failed
 * import is not cached, so the next boot attempt retries.
 */
let mcpImporterModule: Promise<typeof import('../src/mcp-client/importer.js')> | undefined;
function loadMcpImporter(): Promise<typeof import('../src/mcp-client/importer.js')> {
  mcpImporterModule ??= import('../src/mcp-client/importer.js').catch((error: unknown) => {
    mcpImporterModule = undefined;
    throw error;
  });
  return mcpImporterModule;
}

const MAX_VIA_LENGTH = 64;

/** `remember` from a decision body: `false` when absent, `null` when malformed. */
function decisionRemember(claimed: unknown): boolean | null {
  if (claimed === undefined) return false;
  return typeof claimed === 'boolean' ? claimed : null;
}

/** `via` from a decision body: `'web'` when absent (an HTTP decision), `null` when malformed. */
function decisionVia(claimed: unknown): string | null {
  if (claimed === undefined) return 'web';
  return typeof claimed === 'string' && claimed.length > 0 && claimed.length <= MAX_VIA_LENGTH
    ? claimed
    : null;
}

/** How many attachments one message may name. */
const MAX_ATTACHMENTS_PER_MESSAGE = 10;

/**
 * How many entries `GET <path>/attachments` returns. Fixed rather than caller-supplied: the route
 * exists so a composer can show the files someone uploaded; a host that needs real paging over a
 * large inventory has `AgentService.listAttachments` and its own store's `list`.
 */
/** Page sizes of the actor's own lists (threads, attachments, approvals inbox). */
const OWN_LIST_SIZES: ListSizes = { defaultSize: 50, maxSize: 200 };
/** Page sizes of a thread's action proposals (the store reads at most 1000 at once). */
const PROPOSAL_LIST_SIZES: ListSizes = { defaultSize: 100, maxSize: 1000 };

/**
 * Answer a list route: `run` reads the request and returns the body; a refused filter, sort or
 * cursor (`InvalidColumnFilterError`) answers `400`.
 */
async function answerList(ctx: HttpContext, run: () => Promise<unknown>): Promise<unknown> {
  try {
    const body = await run();
    if (body === undefined) return;
    return ctx.response.json(body);
  } catch (error) {
    if (error instanceof InvalidColumnFilterError) {
      return ctx.response.badRequest({ message: error.message });
    }
    throw error;
  }
}

/**
 * Reduce a send's `attachments` to `{ mediaId }` refs, or say why not. One shape: a ref names an
 * upload, nothing more — a full attachment (url, name, …) is refused rather than trimmed, so a client
 * that still sends one learns it instead of relying on it; the url is the store's to mint.
 */
function attachmentRefs(claimed: unknown): { mediaId: string }[] | string {
  if (claimed === undefined || claimed === null) return [];
  if (!Array.isArray(claimed)) return 'attachments must be an array of { mediaId }';
  if (claimed.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    return `a message may carry at most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments`;
  }
  const refs: { mediaId: string }[] = [];
  for (const entry of claimed) {
    if (typeof entry !== 'object' || entry === null || !('mediaId' in entry)) {
      return 'each attachment must be an object with a mediaId';
    }
    if (Object.keys(entry).some((key) => key !== 'mediaId')) {
      return 'attachments are { mediaId } refs — send nothing but the id';
    }
    const { mediaId } = entry as { mediaId: unknown };
    if (typeof mediaId !== 'string' || mediaId.length === 0) {
      return 'each attachment must carry a non-empty string mediaId';
    }
    refs.push({ mediaId });
  }
  return refs;
}

/**
 * Wires `@adonis-agora/agent` into the AdonisJS application from `config/agent.ts`:
 *
 * - `register()` binds the shared `ToolRegistry` + `AgentRegistry` singletons.
 * - `boot()` discovers tools (the generated `hooks/tools` barrel first, then an `app/agent_tools`
 *   readdir fallback), registers config-level functional tools and synthesizes `agent`-kind delegate
 *   tools for `delegatesTo` edges, builds the runtime graph (store/sink/quota/authorizer/actor-resolver
 *   → deps factory → the inline runner → the `AgentService` facade), and mounts the `/agent` routes
 *   under `config.path` — plus optional routes (`POST /agent/attachments` when `attachments` is
 *   configured; `/agent/approvals/mine` and the cross-actor `/agent/governance/*` read-model when
 *   `governanceQueries` is configured).
 *
 * Every route resolves the acting actor (401 if it can't). Run/thread routes (stream re-attach,
 * cancel, tool-call approve/reject, `threads/:id` read/delete/fork) are additionally owner-scoped:
 * a caller may act only on runs/threads it owns, unless the console's `authorize`
 * (`dashboard.authorize`) allows it. The cross-actor `/agent/governance/*` read-model runs that same
 * `authorize` (omitted: open outside production, `403` in production). `approvals/mine` is always
 * scoped to the caller's own pending approvals and is never gated by it.
 *
 * The selected store (`lucid`/`memory`) is built lazily from the config so its peer (`@adonisjs/lucid`)
 * loads only when chosen. Agent lifecycle events are emitted structurally by core onto the
 * `agora:agent:*` diagnostics channel when `@adonis-agora/diagnostics` is installed — no bridge needed.
 */
/** How long shutdown waits for in-process memory jobs. */
const MEMORY_FLUSH_TIMEOUT_MS = 10_000;

export default class AgentProvider {
  #store: AgentStore | null = null;
  #memoryService: MemoryService | null = null;
  /** Erases people as their accounts are deleted (`memoryEngine.eraseOn`). */
  #memoryErasure: { stop(): Promise<void> } | null = null;
  /** What the app told memory to follow (`memoryEngine.sources`), and it being followed. */
  #memorySourceList: import('../src/memory/types.js').MemoryEngineOptions['sources'];
  #memorySources: { stop(): Promise<void> } | null = null;
  /** The agent's resolved `tenancy` (off unless `config/context.ts` turns it on). */
  #tenancy: ResolvedAgentTenancy = { enabled: false, nullRows: 'tenantless' };
  #actionProposalWorker: ActionProposalWorker | null = null;
  #sink: TokenStreamSink | null = null;
  #actorDirectory: ActorDirectory | null = null;
  /** The configured other apps (federated console, `dashboard.apps`), each built on first use. */
  #federated = new Map<string, Promise<FederatedApp>>();
  #federatedApps: Record<string, FederatedConsoleApp> = {};
  #appLabel = 'This app';
  /** What `consoleCommands` answers with, set at boot and wired in `start()` (web only). */
  #consoleCommands: {
    service: AgentService;
    pricing: AgentPricingStore | undefined;
    auth: AppConsoleAuth;
  } | null = null;
  #consoleChannel: RedisConsoleChannel | null = null;
  #mcpTools: McpToolImporter | null = null;
  /** Whatever was built at boot that may own a schema: the store, the pricing store, the read-model. */
  #schemaOwners: unknown[] = [];
  /** What boot pricing checks once the tables exist (see `start`); `null` once it ran. */
  #pricingCheck: {
    models: DescribedModel[];
    pricingStore: AgentPricingStore | undefined;
    config: AgentConfig;
  } | null = null;
  /** The boot pricing check in flight (awaited by `shutdown` so a test never leaks it). */
  #pricingCheckRun: Promise<unknown> | null = null;
  /** The engine running the turns instead of the loop (`engine` in the config), when there is one. */
  #engine: AgentEngine | undefined;
  #genuiCatalog: Catalog | undefined;
  #sandboxClient: (() => SandboxClientConfig) | undefined;

  /** The live service + config generation swapped in place by `AgentService.reload()`. */
  #service: AgentService | null = null;
  #activeConfig: AgentConfig | undefined;
  #factory: AgentDepsFactory | null = null;
  #factoryConfig: AgentDepsFactoryConfig | undefined;
  #serviceOptions: AgentServiceOptions | undefined;
  #toolRegistry: ToolRegistry | null = null;
  #agents: AgentRegistry | null = null;
  #pricingStore: AgentPricingStore | undefined;
  #governance: AgentGovernanceQueries | undefined;
  #governanceConsole: AgentGovernanceConsole | null = null;
  #defaultPresentationError: PresentationErrorHandler | undefined;
  /** Config-level tools/delegates this provider registered, so reload can replace them safely. */
  #configTools = new Map<string, ToolSpec>();
  #delegateTools = new Map<string, ToolSpec>();
  #reloadQueue: Promise<void> = Promise.resolve();
  #started = false;

  constructor(protected app: ApplicationService) {}

  register() {
    this.app.container.singleton(ToolRegistry, () => new ToolRegistry());
    this.app.container.singleton(AgentRegistry, () => new AgentRegistry());
  }

  async boot() {
    this.#resolvedAppKey = await appKeyOf(this.app);
    const config = await this.#loadConfig();
    this.#activeConfig = config;
    const registry = await this.app.container.make(ToolRegistry);
    const agents = await this.app.container.make(AgentRegistry);
    this.#registerAgentDefinitions(agents, config);
    this.#toolRegistry = registry;
    this.#agents = agents;
    const defaultRoles = config.defaultRoles ?? [];

    // ── Tool discovery: generated barrel first, else the app/agent_tools readdir fallback ──
    // Deferred to `app.booted()` because discovery IMPORTS each tool file, running its top-level
    // side effects. A tool that imports an Adonis service singleton at module top (e.g.
    // `@adonisjs/lucid/services/db`) evaluates it right here — and during `boot()` that singleton's
    // own `app` can still be uninitialized (notably in a pruned production build, surfacing as
    // `Cannot read properties of undefined (reading 'booted')`), so the import throws. The per-file
    // guard in `discoverTools` now turns that into a skipped tool rather than zero tools, but the
    // tool is still MISSING. Importing after the app is booted lets those top-level service
    // singletons resolve, so tools may use ordinary top-level imports. Safe to populate here: the
    // registry is a container singleton captured by the deps factory (built below) and read
    // per-request, and `booted` callbacks run before the HTTP server accepts traffic.
    const barrel = await this.#loadGeneratedToolsBarrel();
    this.app.booted(async () => {
      if (barrel) {
        await registerToolsFromBarrel(registry, barrel, defaultRoles, this.app);
      } else {
        await discoverTools(registry, this.app.makePath('app/agent_tools'), defaultRoles, this.app);
      }
      // AFTER the app's own tools: the registry is keyed by name and nothing else, so importing
      // first would let a remote server's `search` silently take the name the app's own `search`
      // holds — a substitution invisible from everywhere else. Ordered here, the collision is
      // detected and the remote tool is skipped with a warning naming both claimants.
      await this.#importMcpTools(config, registry);
    });
    // Config-level functional tools (defineTool), then synthesized delegate tools. Both helpers
    // track what this provider registered so a reload can replace exactly those entries — app tools,
    // discovered tools and MCP tools registered elsewhere stay untouched.
    this.#registerConfigTools(registry, config, defaultRoles);
    this.#registerDelegateTools(registry, agents);
    // Generative UI: the catalog's tools, registered like config-level functional tools, and the
    // boot-time catalog bound for injection.
    let resolveUiCatalog: ResolveToolUiCatalog | undefined;
    let uiChannelGuide: ToolUiChannelGuide | undefined;
    if (config.genui !== undefined) {
      const setup = await config.genui({
        make: (klass) => this.app.container.make(klass as never),
        app: this.app,
      });
      resolveUiCatalog = async (scope) => {
        const serverScope = {
          ...scope,
          ...(scope.actor.tenantRef !== undefined ? { tenant: scope.actor.tenantRef } : {}),
        };
        return (await (setup.resolveCatalog?.(serverScope) ?? setup.catalog)) as Catalog;
      };
      if (setup.channels !== undefined) {
        uiChannelGuide = createToolUiChannelGuide({
          channels: setup.channels,
          ...(setup.base !== undefined ? { base: setup.base } : {}),
          resolveCatalog: resolveUiCatalog,
        });
      }
      for (const tool of setup.tools) {
        registerFunctionalTool(registry, tool, defaultRoles);
      }
      this.app.container.bindValue(
        AgentGenui,
        new AgentGenui(
          setup.catalog,
          setup.resolveCatalog,
          setup.channels,
          setup.base ?? {},
          setup.sandboxClient,
        ),
      );
      this.#genuiCatalog = setup.catalog as Catalog;
      this.#sandboxClient = setup.sandboxClient;
    }

    // ── Runtime graph ──
    // An engine (`engine` in the config) runs the turns instead of the loop: `model` is optional
    // then, and `durable: true` (the LOOP's durable runner) is refused unless the engine is durable.
    const engine = typeof config.engine === 'function' ? await config.engine() : config.engine;
    assertRunnable({ model: config.model, engine, durable: config.durable });
    this.#engine = engine;
    const model =
      config.model === undefined && engine !== undefined
        ? engineOnlyModel(engine)
        : await this.#resolveModel(config);
    // The stack view reads `config/agent.ts`: a `model` thunk says nothing until it runs, so it
    // carries what the resolved provider runs on (`anthropic` / `claude-sonnet-4-5`, …).
    describeModelThunk(config.model, model);
    const store = await this.#resolveStore(config);
    const memoryService = await this.#resolveMemoryEngine(
      config,
      model,
      store,
      agents,
      registry,
      defaultRoles,
    );
    this.#memoryService = memoryService ?? null;
    if (memoryService !== undefined) {
      this.app.container.bindValue(MemoryService, memoryService);
    }
    const sink = await this.#resolveSink(config);
    // One budget: `{ limits }` over the usage ledger, or a `QuotaProvider` of your own — reported by
    // `GET <path>/quota` and gating a send (`429`). Omitted → reported off the ledger, never gated.
    const quotaProvider =
      config.quota === undefined
        ? undefined
        : isQuotaProvider(config.quota)
          ? config.quota
          : new LedgerQuotaProvider(store, undefined, config.quota.limits, {
              ...(config.quota.warnAt !== undefined ? { warnAt: config.quota.warnAt } : {}),
              ...(config.quota.countEstimatedCost !== undefined
                ? { countEstimatedCost: config.quota.countEstimatedCost }
                : {}),
              ...(config.quota.per !== undefined ? { per: config.quota.per } : {}),
            });
    const pricingStore = await this.#resolvePricing(config);
    // Governance read-model is resolved after pricing so the Lucid read-model prices its rollups
    // against the same live prices the loop's cost fold uses.
    const governance = await this.#resolveGovernance(config, pricingStore);
    this.#pricingStore = pricingStore;
    this.#governance = governance;
    // Push it into the telescope extension's internal registry so its governance-backed data
    // providers can read the SAME authoritative read-model the `/agent/governance/*` routes use —
    // see `src/telescope/governance-registry.ts` for why this isn't a container binding. A no-op
    // import when the host never wires `agentTelescopeExtension()` into `config/telescope.ts`.
    setTelescopeGovernanceQueries(governance);
    const retriever = await this.#resolveRetriever(config);
    const attachmentStaging = await this.#resolveAttachmentStaging(config, store);
    const authorizer = this.#resolveAuthorizer(config, defaultRoles);
    // No resolver → the routes are PUBLIC and each browser is its own anonymous actor (an HttpOnly
    // cookie). Said at boot, with the one line that switches to authenticated mode.
    if (config.actorResolver === undefined) {
      console.warn(
        `[@adonis-agora/agent] No actorResolver configured: the /${(config.path ?? 'agent').replace(/^\/+|\/+$/g, '')}/* endpoints are PUBLIC and every browser is its own anonymous actor. ` +
          'To require login, set `actorResolver: new AuthActorResolver()` in config/agent.ts.',
      );
    }
    // With tenancy on (`config/context.ts`), every actor carries the active tenant unless the resolver
    // already named one.
    const tenancy = resolveAgentTenancy(config.tenancy);
    this.#tenancy = tenancy;
    const actorResolver = tenantFillingResolver(
      config.actorResolver ?? new AnonymousActorResolver(),
      tenancy,
    );
    // Read-side identity lookup for governance/dashboard surfaces (optional; renders raw refs if unset).
    const actorDirectory = await this.#resolveActorDirectory(config);
    this.#store = store;
    this.#sink = sink;
    this.#actorDirectory = actorDirectory;
    this.#schemaOwners = [store, pricingStore, governance, sink];
    this.#pricingCheck = { models: describedModels(model), pricingStore, config };
    // No `models` → the catalog the model provider carries (`aiSdkModels`), else none.
    const catalog: ModelCatalog | undefined =
      config.models !== undefined ? toModelCatalog(config.models) : catalogOf(model);
    assertConfiguredModels(agents, catalog);
    this.#defaultPresentationError = await this.#logPresentationErrors();
    const onPresentationError = config.onPresentationError ?? this.#defaultPresentationError;

    const factoryConfig: AgentDepsFactoryConfig = {
      ...(onPresentationError !== undefined ? { onPresentationError } : {}),
      model,
      ...(catalog !== undefined ? { models: catalog } : {}),
      store,
      ...(attachmentStaging !== undefined ? { attachments: attachmentStaging } : {}),
      sink,
      rolesPolicy: authorizer,
      registry,
      agents,
      ...(resolveUiCatalog !== undefined ? { resolveUiCatalog } : {}),
      ...(uiChannelGuide !== undefined ? { uiChannelGuide } : {}),
      ...(config.actionApprovalMode !== undefined
        ? { actionApprovalMode: config.actionApprovalMode }
        : {}),
      defaultAgentName: config.defaultAgent?.name ?? 'default',
      ...(config.approvalPolicy !== undefined
        ? { approvalPolicy: toApprovalPolicy(config.approvalPolicy) }
        : {}),
      ...(pricingStore !== undefined ? { pricingStore } : {}),
      ...(retriever !== undefined ? { retriever } : {}),
      ...(config.retrievalTopK !== undefined ? { retrievalTopK: config.retrievalTopK } : {}),
      ...(config.retrievalFilter !== undefined ? { retrievalFilter: config.retrievalFilter } : {}),
      ...(config.toolTransientRetry !== undefined
        ? { toolTransientRetry: config.toolTransientRetry }
        : {}),
      ...(config.historyWindow !== undefined ? { historyWindow: config.historyWindow } : {}),
      ...(config.messageTimestamps !== undefined
        ? { messageTimestamps: config.messageTimestamps }
        : {}),
      // Personal agents (A2A) resolve no memory or skill scope — see `personalAgentScopes`.
      ...(config.skills !== undefined
        ? { skills: { ...config.skills, scopes: personalAgentScopes(config.skills.scopes) } }
        : {}),
      ...(config.memory !== undefined
        ? { memory: { ...config.memory, scopes: personalAgentScopes(config.memory.scopes) } }
        : {}),
      ...(memoryService !== undefined ? { memoryService } : {}),
      ...(config.inputProcessors !== undefined ? { inputProcessors: config.inputProcessors } : {}),
      ...(config.outputProcessors !== undefined
        ? { outputProcessors: config.outputProcessors }
        : {}),
    };
    const factory = new AgentDepsFactory(factoryConfig);
    this.#factory = factory;
    this.#factoryConfig = factoryConfig;
    // `durable: true` runs each turn as a replay-safe `@adonis-agora/durable` workflow; it degrades
    // gracefully to the in-process runner when the durable peer isn't installed/configured.
    // The thread message queue: a send on a thread whose turn is still running waits here and
    // starts when that turn settles. One instance, shared by the service (which queues) and the
    // runner (which drains); inert on a store that is not a `ChatQueueStore`.
    const queue = new ChatQueueService(store, sink, {
      ...(quotaProvider !== undefined ? { quota: quotaProvider } : {}),
      ...(attachmentStaging !== undefined ? { attachments: attachmentStaging } : {}),
      resolveTarget: (message) => service.queuedTarget(message),
    });
    assertIndependentActionRuntime(
      config.actionApprovalMode,
      store,
      config.backgroundActorResolver,
      queue.supported,
    );
    if (config.actionApprovalMode === 'independent') {
      const executionStore = store;
      const executor = new ActionProposalExecutor({
        resolver: config.backgroundActorResolver!,
        resolveExecution: async (proposal) => {
          const name = proposal.executionContext?.agentName ?? factory.defaultAgentName();
          if (!factory.isAgent(name))
            throw new Error(`Action proposal agent no longer exists: ${name}`);
          const deps = factory.forAgent(name);
          const personaId = proposal.executionContext?.persona;
          if (personaId !== undefined && !deps.personas.has(personaId))
            throw new Error(`Action proposal persona no longer exists: ${personaId}`);
          const persona = personaId === undefined ? undefined : deps.personas.get(personaId);
          const allowedTools =
            persona?.allowedTools === undefined
              ? deps.toolAllowList
              : deps.toolAllowList === undefined
                ? persona.allowedTools
                : deps.toolAllowList.filter((tool) => persona.allowedTools!.includes(tool));
          const presentationError = factory.currentConfig.onPresentationError;
          return {
            registry: deps.registry,
            rolesPolicy: deps.rolesPolicy,
            ...(presentationError !== undefined ? { onPresentationError: presentationError } : {}),
            ...(resolveUiCatalog !== undefined ? { resolveUiCatalog } : {}),
            ...(persona !== undefined ? { persona } : {}),
            ...(allowedTools !== undefined ? { allowedTools } : {}),
          };
        },
      });
      this.#actionProposalWorker = new ActionProposalWorker({
        store: executionStore,
        executor,
        workerId: `agora-${crypto.randomUUID()}`,
        ...config.actionProposalWorker,
        onAdmitted: async (outcome) => {
          try {
            await config.actionProposalWorker?.onAdmitted?.(outcome);
          } finally {
            await notifyActionProposalAdmitted(outcome);
          }
        },
        onError: (error) =>
          console.error('[@adonis-agora/agent] Action proposal worker failed', error),
      });
    }
    if (this.#actionProposalWorker)
      this.app.container.bindValue(ActionProposalWorker, this.#actionProposalWorker);
    const runner: AgentRunner =
      engine !== undefined
        ? await engine.createRunner({
            factory,
            store,
            sink,
            registry,
            queue,
            make: (binding) => this.app.container.make(binding as never),
            ...this.#appKey(),
            ...(pricingStore !== undefined ? { pricingStore } : {}),
            ...(config.priceCatalog !== undefined
              ? { priceCatalog: config.priceCatalog }
              : this.app.getEnvironment() === 'test'
                ? { priceCatalog: { modelsDev: false } }
                : {}),
          })
        : config.durable === true
          ? ((await this.#resolveDurableRunner(factory, store, queue, sink)) ??
            new InlineAgentRunner(factory, store, queue))
          : new InlineAgentRunner(factory, store, queue);
    const serviceOptions: AgentServiceOptions = {
      queue,
      tenancy,
      config,
      ...(config.backgroundActorResolver !== undefined
        ? { backgroundActorResolver: config.backgroundActorResolver }
        : {}),
      ...(config.actionApprovalMode === 'independent'
        ? {
            actionProposals: new ActionProposalService(
              store,
              factory.forAgent().approvalPolicy,
              config.actionProposalText,
            ),
          }
        : {}),
      ...(catalog !== undefined ? { models: catalog } : {}),
      ...(attachmentStaging !== undefined ? { attachments: attachmentStaging } : {}),
      ...(memoryService !== undefined ? { memory: memoryService } : {}),
      quota:
        quotaProvider !== undefined
          ? { provider: quotaProvider, gated: true }
          : { provider: new LedgerQuotaProvider(store), gated: false },
    };
    const service: AgentService = new AgentService(runner, store, factory, serviceOptions);
    service.bindReload((nextConfig) => this.#reload(service, nextConfig));
    this.#service = service;
    this.#serviceOptions = serviceOptions;
    this.app.container.bindValue(AgentService, service);
    // What the governance console reads and writes, for the `agent:*` ace commands.
    const governanceConsole = new AgentGovernanceConsole({
      queries: governance,
      pricing: pricingStore,
      actorDirectory,
      tenancy,
    });
    this.#governanceConsole = governanceConsole;
    this.app.container.bindValue(AgentGovernanceConsole, governanceConsole);

    // The governance console's read-model, as read-only dev tools on `/mcp/agora` (when
    // `mcp_provider` serves them), behind the same `dashboard.authorize` as the console.
    if (governance !== undefined && resolveDashboardConfig(config.dashboard).enabled) {
      const authorize = config.dashboard?.authorize;
      await registerDevTools(this.app, {
        lib: 'agent',
        title: 'Agent governance',
        authorize: async (ctx) => {
          const verdict = await evaluateDashboardGate(ctx, {
            actorResolver,
            authorize,
            inProduction: this.app.inProduction,
          });
          if (verdict.ok) return { allowed: true };
          return {
            allowed: false,
            reason: verdict.error,
            ...(verdict.redirectTo !== undefined ? { redirectTo: verdict.redirectTo } : {}),
          };
        },
        tools: agentDevTools({ governance, actorDirectory }),
      });
    }

    // The agent's pages in the authkit account console (AI usage, conversations, connected agents,
    // approvals), when authkit's registry is in the app. No import of authkit: a binding name and an
    // object literal.
    await this.#registerAccountPages(config, service, governance);

    // `node ace agora:doctor` reads these after boot.
    await registerDoctorChecks(
      this.app.container,
      agentDoctorChecks({
        store: () => (this.#store ?? undefined) as unknown as Record<string, unknown> | undefined,
        ...(this.#store instanceof LucidAgentStore && this.#store.databaseSchema !== undefined
          ? {
              schemaStore: () => (this.#store instanceof LucidAgentStore ? this.#store : undefined),
            }
          : {}),
        ...(this.#memoryService ? { memory: () => this.#memoryService ?? undefined } : {}),
        consolelessLibs: async () => {
          if (!this.app.container.hasBinding('agora.devTools' as never)) return [];
          const hub = (await this.app.container.make('agora.devTools' as never)) as {
            endpointGatedLibs?: () => Array<{ lib: string }>;
          };
          return hub.endpointGatedLibs?.().map((lib) => lib.lib) ?? [];
        },
      }),
    ).catch(() => undefined);

    const dashboard = resolveDashboardConfig(config.dashboard);
    const redisConnections = this.#redisConnections();
    const keyDirectory =
      Object.keys(dashboard.apps).length > 0 &&
      hasKeyDirectory(await authkitClientOf(this.app.container as never));
    for (const [key, entry] of Object.entries(dashboard.apps)) {
      validateFederatedConsoleApp(key, entry, redisConnections, keyDirectory);
    }
    this.#federatedApps = await this.#resolveFederatedApps(dashboard.apps);
    this.#appLabel = dashboard.appLabel;
    // The channel only starts in a web process: resolve its authentication here, in `boot()`, so a
    // misconfiguration fails before the HTTP server listens, naming the line to add.
    if (config.consoleCommands !== undefined && this.app.getEnvironment() === 'web') {
      const appKey = this.#appKey().appKey;
      const auth = resolveAppConsoleAuth(config.consoleCommands, {
        crypto: await cryptoRuntimeOf(this.app.container as never),
        authkit: await authkitClientOf(this.app.container as never),
        hasAppKey: appKey !== undefined,
        ...(appKey !== undefined
          ? {
              appKeyId: `key ${consoleCommandKeys(appKey, config.consoleCommands.prefix).publicKey.kid.slice(0, 8)}`,
            }
          : {}),
        logKey: (note) => void this.#log(note.level, note.line),
      });
      if (auth.modes.length === 0) {
        throw new ConsoleAuthConfigError(appUnauthenticatedMessage(auth.notes));
      }
      this.#consoleCommands = { service, pricing: pricingStore, auth };
    }

    await this.#registerRoutes(
      config,
      service,
      actorResolver,
      agents,
      attachmentStaging,
      governance,
      config.dashboard?.authorize,
      actorDirectory,
    );
  }

  async #registerAccountPages(
    config: AgentConfig,
    service: AgentService,
    governance: AgentGovernanceQueries | undefined,
  ): Promise<void> {
    if (config.accountConsole === false) return;
    if (!this.app.container.hasBinding(ACCOUNT_EXTENSIONS_BINDING as never)) return;
    const registry = (await this.app.container.make(ACCOUNT_EXTENSIONS_BINDING as never)) as
      | Partial<AccountExtensionRegistry>
      | undefined;
    if (typeof registry?.register !== 'function' || (registry.contract ?? 0) < 1) return;
    const app = this.app;
    registry.register(
      agentAccountExtension({
        service,
        governance,
        tenancy: this.#tenancy,
        options: config.accountConsole ?? {},
        memory: service.memory,
        // Loaded on use: the Poppy client stays out of apps that never open the page.
        connections: async () => {
          const { PoppyConnections } = await import('../src/poppy-connections/service.js');
          return app.container.hasBinding(PoppyConnections)
            ? await app.container.make(PoppyConnections)
            : undefined;
        },
      }),
    );
  }

  /**
   * Provision (or repair) the agent tables once, as the app starts — before the HTTP server takes a
   * request and before a test runner opens its first transaction. Left to first use, the DDL ran
   * inside whatever the first caller had open: a Japa suite's global transaction held the locks the
   * DDL needed and the run hung.
   *
   * Every store that manages its own schema exposes `ensureSchema()` (the three Lucid stores and the
   * Lucid token sink do, and it is a no-op under `autoCreateTables: false`); a custom store may too. Skipped for ace commands
   * (`console`): `migration:run` must not find the tables already made by the app it is booting, and
   * `list:routes` must not need a database. A command that does use the agent (a durable worker)
   * falls back to first use, which is the same idempotent call.
   *
   * A failure here is reported, not fatal: the app may be starting ahead of its database, and the
   * first use retries — and surfaces the error to the caller if it is still there.
   */
  async start() {
    this.#started = true;
    const owners = this.#schemaOwners;
    this.#schemaOwners = [];
    // Here, not at boot: a source may need what another provider registers when it boots.
    if (this.#memoryService && this.#memorySourceList?.length) {
      const { startMemorySources } = await import('../src/memory/sources.js');
      this.#memorySources = await startMemorySources(this.#memorySourceList, this.#memoryService, {
        app: this.app as never,
      });
    }
    if (this.app.getEnvironment() === 'console') return;
    for (const owner of owners) {
      const ensureSchema = (owner as { ensureSchema?: unknown } | null | undefined)?.ensureSchema;
      if (typeof ensureSchema !== 'function') continue;
      try {
        await ensureSchema.call(owner);
      } catch (error) {
        console.warn(
          '[@adonis-agora/agent] Could not provision the agent tables at startup; it will be retried on first use.',
          error,
        );
      }
    }
    this.#actionProposalWorker?.start();
    this.#pricingCheckRun = this.#checkPricing();
    await this.#answerConsoleCommands();
  }

  /**
   * Answer another app's federated agent console (`consoleCommands` in config/agent.ts). Web
   * processes only: a short-lived `ace` command that won a command's claim could exit before it
   * answers. A Redis connection that cannot claim a command (no `SET NX`) answers nothing, and says so.
   */
  async #answerConsoleCommands(): Promise<void> {
    const deps = this.#consoleCommands;
    this.#consoleCommands = null;
    const options = this.#activeConfig?.consoleCommands;
    if (deps === null || options === undefined || this.app.getEnvironment() !== 'web') return;
    const appKey = this.#appKey().appKey;
    const auth = deps.auth;
    await this.#log('info', appConsoleModesLine(auth.modes, options.actions === true));
    // The key: created now where crypto is embedded (the first command retries), checked once with
    // a decrypt probe on a crypto tenant (the commands' own decrypts are the retry).
    await auth.checkKey?.();
    const loggedReasons = new Set<string>();
    try {
      const app = options.partition ?? options.prefix;
      // Token mode without crypto: commands arrive sealed to a key derived from APP_KEY, whose
      // public half the console is given out of band (`node ace agent:console-key`), never Redis.
      const keys =
        auth.sealedToAppKey && appKey !== undefined
          ? consoleCommandKeys(appKey, options.prefix)
          : undefined;
      // Token mode: publish the public half in authkit's key directory, so consoles find it with no
      // `controlPlane.publicKey` to copy. Background and retried by authkit-client; never fails boot.
      // §13e: only when token mode is how consoles reach this app. With crypto on, it stays
      // unpublished (and quiet): a console finding no key here uses crypto; unless crypto commands
      // must carry a token too (explicit crypto + verifyTenant, migrating), as config does.
      if (keys !== undefined && (auth.crypto === undefined || auth.tokenRequired === true)) {
        const authkit = await authkitClientOf(this.app.container as never);
        if (typeof authkit?.publishAppKey === 'function') {
          void authkit
            .publishAppKey({
              purpose: CONSOLE_KEY_PURPOSE,
              jwk: publicJwk(keys.publicKey) as unknown as OkpJwkLike,
            })
            .catch(() => undefined);
        } else if (auth.secret === undefined) {
          // Token mode is this app's only way to be reached, and no console can find its key.
          await this.#log(
            'warn',
            "[@adonis-agora/agent] console commands: token mode is this app's only way to be reached, but authkit-client's `service` is not configured, so its key is not in authkit's key directory: configure it, or give each console controlPlane.publicKey (`node ace agent:console-key` prints it)",
          );
        }
      }
      const channel = new RedisConsoleChannel({
        client: await resolveRedisConnection(this.app.container as never, options.connection),
        prefix: options.prefix,
        app,
        ...(auth.secret !== undefined ? { secret: auth.secret } : {}),
        ...(auth.crypto !== undefined ? { crypto: auth.crypto } : {}),
        ...(auth.verifyTenant !== undefined ? { verifyTenant: auth.verifyTenant } : {}),
        ...(auth.tokenOptional === true ? { tokenOptional: true } : {}),
        ...(keys !== undefined ? { keys } : {}),
      });
      await channel.answer(
        agentConsoleCommandHandler({
          service: deps.service,
          pricing: () => this.#pricingStore,
          actions: options.actions === true,
          app,
          log: (line) => void this.#log('info', line),
        }),
        {
          // Each reason once: a stream of garbage on Redis does not flood the log.
          onError: (error) => {
            const reason =
              error instanceof AgentConsoleChannelError && error.reason !== undefined
                ? error.reason
                : undefined;
            const line =
              reason !== undefined
                ? `[@adonis-agora/agent] console commands: refused a command (${reason})`
                : `[@adonis-agora/agent] console commands: a command failed (${error instanceof Error ? error.message : String(error)})`;
            if (loggedReasons.has(line)) return;
            if (loggedReasons.size < 100) loggedReasons.add(line);
            void this.#log('warn', line);
          },
        },
      );
      this.#consoleChannel = channel;
    } catch (error) {
      await this.#log(
        'error',
        `[@adonis-agora/agent] consoleCommands is on, but ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** A line on the app's logger (`console` when none is bound). */
  async #log(level: 'info' | 'warn' | 'error', line: string): Promise<void> {
    try {
      if (this.app.container.hasBinding('logger')) {
        const logger = (await this.app.container.make('logger')) as unknown as Record<
          string,
          (message: string) => void
        >;
        if (typeof logger[level] === 'function') {
          logger[level](line);
          return;
        }
      }
    } catch {
      // No usable logger yet: the console below.
    }
    console[level](line);
  }

  /**
   * The console side of `dashboard.apps`, in a web process: each entry's authentication resolved
   * (explicit, else automatic with `@adonis-agora/crypto` / authkit in this app). An entry that
   * may take actions and resolves none fails the boot; ace commands never do (they send nothing).
   */
  async #resolveFederatedApps(
    apps: Record<string, FederatedConsoleApp>,
  ): Promise<Record<string, FederatedConsoleApp>> {
    const keys = Object.keys(apps);
    if (keys.length === 0 || this.app.getEnvironment() !== 'web') return apps;
    const env = {
      crypto: await cryptoRuntimeOf(this.app.container as never),
      authkit: await authkitClientOf(this.app.container as never),
      warn: (line: string) => void this.#log('warn', line),
      info: (line: string) => void this.#log('info', line),
    };
    const resolved: Record<string, FederatedConsoleApp> = {};
    for (const key of keys) {
      const auth = resolveFederatedAppAuth(key, apps[key] as FederatedConsoleApp, env);
      if (auth.actions && auth.modes.length === 0) {
        throw new ConsoleAuthConfigError(consoleUnauthenticatedMessage(key, auth.notes));
      }
      await this.#log(
        'info',
        `[@adonis-agora/agent] console commands to "${key}": ${auth.actions ? auth.modes.join(' + ') : 'browse-only (actions: false)'}`,
      );
      if (auth.ensureKey !== undefined && env.crypto?.service !== undefined) {
        const { partition, key: name } = auth.ensureKey;
        // Never fails the boot: the first command creates it again (the encrypt-only cipher retries).
        try {
          if ((await ensureConsoleCryptoKey(env.crypto.service, partition, name)) === 'created') {
            await this.#log(
              'info',
              `[@adonis-agora/agent] console commands: created the crypto key "${name}" in partition ${partition}`,
            );
          }
        } catch (error) {
          await this.#log(
            'warn',
            `[@adonis-agora/agent] console commands: could not create the crypto key "${name}" in partition ${partition} (${error instanceof Error ? error.message : String(error)}); retried on the first command. Or run \`node ace crypto:keys:create ${name} --type aes256-gcm --application ${partition}\`.`,
          );
        }
      }
      resolved[key] = auth.entry;
    }
    return resolved;
  }

  /**
   * The other app this request is about (`?app=`): its key, `undefined` for this app, or `null` for
   * a key that is not configured or that `authorize`'s `apps` grant does not name.
   */
  #pickedApp(ctx: HttpContext, granted: ConsoleTenants | undefined): string | null | undefined {
    if (Object.keys(this.#federatedApps).length === 0) return undefined;
    const picked = (ctx.request.qs() as { app?: unknown }).app;
    if (typeof picked !== 'string' || picked === '') return undefined;
    if (!Object.hasOwn(this.#federatedApps, picked)) return null;
    return granted === undefined || granted === '*' || granted.includes(picked) ? picked : null;
  }

  /** The connection names of `config/redis.ts`, or `undefined` without one. */
  #redisConnections(): { names: string[]; default: string | undefined } | undefined {
    const redis = this.app.config.get<
      { connection?: unknown; connections?: Record<string, unknown> } | undefined
    >('redis', undefined);
    if (!redis || typeof redis !== 'object' || !redis.connections) return undefined;
    return {
      names: Object.keys(redis.connections),
      default: typeof redis.connection === 'string' ? redis.connection : undefined,
    };
  }

  /** The configured app `id`, built (its read-model, prices and channel) on first use. */
  #federatedApp(id: string): Promise<FederatedApp> {
    let app = this.#federated.get(id);
    if (!app) {
      const spec = this.#federatedApps[id];
      if (!spec) return Promise.reject(new FederatedAppError('unknown app', 404));
      app = buildFederatedAgentApp(id, spec, this.app, { via: this.#appLabel }).catch(
        (error: unknown) => {
          // A console-side failure to set the app up (its Redis connection, a store factory that
          // throws): the documented 503 naming the app, the cause in this app's log.
          throw new FederatedAppError(
            `${spec.label ?? id}: the console could not reach this app`,
            503,
            error instanceof Error ? error.message : String(error),
          );
        },
      );
      // A failed build (a bad connection name) is retried on the next request, not cached.
      app.catch(() => this.#federated.delete(id));
      this.#federated.set(id, app);
    }
    return app;
  }

  /**
   * Run `work` against the picked other app, answering its errors: `404` unknown app, `503` not
   * answering (named), `501` not run there, the app's own refusal status, `502` its own failure
   * (the detail stays in this log).
   */
  async #onApp(ctx: HttpContext, id: string, work: (app: FederatedApp) => Promise<unknown>) {
    try {
      return await work(await this.#federatedApp(id));
    } catch (error) {
      if (error instanceof FederatedAppError) {
        if (error.detail !== undefined) {
          console.warn(
            `[@adonis-agora/agent] federated console: ${error.message}: ${error.detail}`,
          );
        }
        ctx.response.status(error.status).json({ message: error.message, error: error.message });
        return undefined;
      }
      throw error;
    }
  }

  /**
   * Seed a configured model's missing price row from models.dev and warn about one that would record
   * no cost (see `priceCatalog`). In the background: a slow catalog must not hold the boot up. Skipped
   * under `NODE_ENV=test` unless `priceCatalog` is set explicitly.
   */
  async #checkPricing(): Promise<void> {
    const check = this.#pricingCheck;
    this.#pricingCheck = null;
    if (check === null || check.models.length === 0) return;
    const catalogConfig = check.config.priceCatalog;
    if (catalogConfig === undefined && this.app.getEnvironment() === 'test') return;
    await ensureModelPricing({
      models: check.models,
      pricingStore: check.pricingStore,
      catalog: catalogConfig ?? {},
      log: {
        info: (message) => console.info(message),
        warn: (message) => console.warn(message),
      },
    }).catch(() => undefined);
  }

  /**
   * Runs the memory jobs still waiting on an in-process timer, which die with the process. Bounded:
   * a slow model must not hold a deploy.
   */
  async #flushMemory(): Promise<void> {
    if (!this.#memoryService) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, MEMORY_FLUSH_TIMEOUT_MS);
    });
    try {
      const memory = this.#memoryService;
      const finish = async () => {
        await this.#memorySources?.stop();
        await memory.flush();
      };
      await Promise.race([finish(), timeout]);
    } catch (error) {
      console.warn(
        `[@adonis-agora/agent] pending memory jobs were not flushed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(timer);
      this.#memorySources = null;
    }
  }

  async shutdown() {
    await this.#memoryErasure?.stop();
    this.#memoryErasure = null;
    await this.#flushMemory();
    await this.#pricingCheckRun;
    this.#pricingCheckRun = null;
    this.#pricingCheck = null;
    await this.#engine?.shutdown?.();
    this.#engine = undefined;
    await this.#actionProposalWorker?.stop();
    this.#actionProposalWorker = null;
    // The Lucid store shares the app's `db` (it owns no connection to close); the in-process sink
    // holds only per-run buffers that GC with the provider. Drop refs so a hot reload starts clean.
    // An MCP client DOES own a connection — a spawned stdio child or an HTTP session — so it closes.
    await this.#mcpTools?.close();
    this.#mcpTools = null;
    await this.#consoleChannel?.close();
    this.#consoleChannel = null;
    const federated = [...this.#federated.values()];
    this.#federated.clear();
    await Promise.all(federated.map((app) => app.then((a) => a.close()).catch(() => undefined)));
    this.#store = null;
    this.#memoryService?.dispose();
    this.#memoryService = null;
    this.#sink = null;
    this.#actorDirectory = null;
    this.#schemaOwners = [];
    this.#service = null;
    this.#activeConfig = undefined;
    this.#factory = null;
    this.#factoryConfig = undefined;
    this.#serviceOptions = undefined;
    this.#toolRegistry = null;
    this.#agents = null;
    this.#pricingStore = undefined;
    this.#governance = undefined;
    this.#governanceConsole = null;
    this.#configTools.clear();
    this.#delegateTools.clear();
    this.#started = false;
  }

  /**
   * Import each configured MCP server's tools into the shared registry.
   *
   * A failure here is the importer's own to report: a server that cannot be reached costs its own
   * tools and leaves the app booting, unless it declared `required: true` — in which case the throw
   * propagates and boot fails, which is what that flag asks for.
   */
  async #importMcpTools(config: AgentConfig, registry: ToolRegistry): Promise<void> {
    const servers = config.mcpServers ?? [];
    if (servers.length === 0) {
      return;
    }
    const { McpToolImporter } = await loadMcpImporter();
    const importer = new McpToolImporter(servers, registry, {
      warn: (message) => console.warn(`[@adonis-agora/agent] ${message}`),
    });
    this.#mcpTools = importer;
    await importer.start();
  }

  // ── config resolution + live reload ──────────────────────────────────────

  /**
   * Resolve `config/agent.ts` (plain config object or `configProvider`), validate its shape with
   * `defineConfig` and check the top-level schema name. A direct `reload(nextConfig)` goes through
   * the same path, so an inline config provider can be passed too.
   */
  async #loadConfig(input?: unknown): Promise<AgentConfig> {
    const raw = input !== undefined ? input : this.app.config.get<unknown>('agent', {});
    const resolved = ((await configProvider.resolve<AgentConfig>(this.app, raw as never)) ??
      raw ??
      {}) as AgentConfig;
    const config = defineConfig(resolved);
    this.#storeContext(config);
    return config;
  }

  #currentConfig(): AgentConfig {
    if (this.#activeConfig === undefined) {
      throw new Error('[@adonis-agora/agent] the agent provider is not booted');
    }
    return this.#activeConfig;
  }

  #agentDefinitions(config: AgentConfig): AgentDefinition[] {
    return [
      { name: config.defaultAgent?.name ?? 'default', ...config.defaultAgent },
      ...(config.agents ?? []),
    ];
  }

  #registerAgentDefinitions(agents: AgentRegistry, config: AgentConfig): void {
    agents.replaceAll(this.#agentDefinitions(config));
  }

  /** Drop only entries this provider registered and that nobody else replaced afterwards. */
  #unregisterOwnedTools(registry: ToolRegistry, owned: Map<string, ToolSpec>): void {
    for (const [name, spec] of owned) {
      if (registry.spec(name) === spec) registry.unregister(name);
    }
    owned.clear();
  }

  #registerConfigTools(registry: ToolRegistry, config: AgentConfig, defaultRoles: string[]): void {
    this.#unregisterOwnedTools(registry, this.#configTools);
    for (const tool of config.tools ?? []) {
      const name = tool.spec.name;
      const before = registry.spec(name);
      registerFunctionalTool(registry, tool, defaultRoles);
      const after = registry.spec(name);
      if (after !== undefined && after !== before) {
        this.#configTools.set(name, after);
      }
    }
  }

  #registerDelegateTools(registry: ToolRegistry, agents: AgentRegistry): void {
    this.#unregisterOwnedTools(registry, this.#delegateTools);
    const before = new Set(registry.allSpecs().map((spec) => spec.name));
    registerDelegateTools(registry, agents);
    for (const spec of registry.allSpecs()) {
      if (!before.has(spec.name)) this.#delegateTools.set(spec.name, spec);
    }
  }

  /**
   * Queue a reload behind any in-flight one so concurrent calls apply in order and the last one
   * wins cleanly. The returned promise is the one the caller awaits.
   */
  #reload(service: AgentService, nextConfig?: unknown): Promise<AgentConfig> {
    const run = (): Promise<AgentConfig> => this.#doReload(service, nextConfig);
    const task = this.#reloadQueue.then(run, run);
    this.#reloadQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  async #doReload(service: AgentService, nextConfigInput?: unknown): Promise<AgentConfig> {
    if (
      this.#service !== service ||
      this.#activeConfig === undefined ||
      this.#factory === null ||
      this.#factoryConfig === undefined ||
      this.#serviceOptions === undefined ||
      this.#toolRegistry === null ||
      this.#agents === null
    ) {
      throw new Error(
        '[@adonis-agora/agent] reload() called after the provider shut down or for another AgentService instance',
      );
    }
    const previousConfig = this.#activeConfig;
    const nextConfig = await this.#loadConfig(nextConfigInput);
    this.#assertReloadable(previousConfig, nextConfig);

    // ── Build + validate everything config-dependent before the synchronous swap ──
    assertRunnable({ model: nextConfig.model, engine: this.#engine, durable: nextConfig.durable });
    const nextModel =
      nextConfig.model === undefined && this.#engine !== undefined
        ? engineOnlyModel(this.#engine)
        : await this.#resolveModel(nextConfig);

    // Validate configured agent/persona models against a temporary registry first: the live
    // registry is only touched during the swap.
    const nextAgents = new AgentRegistry();
    this.#registerAgentDefinitions(nextAgents, nextConfig);
    const nextCatalog: ModelCatalog | undefined =
      nextConfig.models !== undefined ? toModelCatalog(nextConfig.models) : catalogOf(nextModel);
    assertConfiguredModels(nextAgents, nextCatalog);

    const defaultRoles = nextConfig.defaultRoles ?? [];
    const nextAuthorizer = this.#resolveAuthorizer(nextConfig, defaultRoles);
    const nextApprovalPolicy =
      nextConfig.approvalPolicy !== undefined
        ? toApprovalPolicy(nextConfig.approvalPolicy)
        : undefined;

    const pricingChanged = !sameFactoryValue(previousConfig.pricingStore, nextConfig.pricingStore);
    let nextPricing = this.#pricingStore;
    let pricingRebuilt = false;
    if (pricingChanged) {
      nextPricing = await this.#resolvePricing(nextConfig);
      pricingRebuilt = true;
    }

    const governanceChanged =
      pricingChanged ||
      !sameFactoryValue(previousConfig.governanceQueries, nextConfig.governanceQueries);
    let nextGovernance = this.#governance;
    let governanceRebuilt = false;
    if (governanceChanged) {
      nextGovernance = await this.#resolveGovernance(nextConfig, nextPricing);
      governanceRebuilt = true;
    }
    if ((this.#governance !== undefined) !== (nextGovernance !== undefined)) {
      throw new Error(
        '[@adonis-agora/agent] reload() cannot change whether `governanceQueries` is configured (the /agent/governance/* routes are mounted at boot); restart the app',
      );
    }

    const nextOnPresentationError =
      nextConfig.onPresentationError ?? this.#defaultPresentationError;
    const previousFactory = this.#factoryConfig;
    const nextFactoryConfig: AgentDepsFactoryConfig = {
      ...(previousFactory.resolveUiCatalog !== undefined
        ? { resolveUiCatalog: previousFactory.resolveUiCatalog }
        : {}),
      ...(previousFactory.uiChannelGuide !== undefined
        ? { uiChannelGuide: previousFactory.uiChannelGuide }
        : {}),
      ...(nextOnPresentationError !== undefined
        ? { onPresentationError: nextOnPresentationError }
        : {}),
      model: nextModel,
      ...(nextCatalog !== undefined ? { models: nextCatalog } : {}),
      store: previousFactory.store,
      ...(previousFactory.attachments !== undefined
        ? { attachments: previousFactory.attachments }
        : {}),
      sink: previousFactory.sink,
      rolesPolicy: nextAuthorizer,
      registry: previousFactory.registry,
      agents: previousFactory.agents,
      ...(nextConfig.actionApprovalMode !== undefined
        ? { actionApprovalMode: nextConfig.actionApprovalMode }
        : {}),
      defaultAgentName: nextConfig.defaultAgent?.name ?? 'default',
      ...(nextApprovalPolicy !== undefined ? { approvalPolicy: nextApprovalPolicy } : {}),
      ...(nextPricing !== undefined ? { pricingStore: nextPricing } : {}),
      ...(previousFactory.retriever !== undefined ? { retriever: previousFactory.retriever } : {}),
      ...(nextConfig.retrievalTopK !== undefined
        ? { retrievalTopK: nextConfig.retrievalTopK }
        : {}),
      ...(nextConfig.retrievalFilter !== undefined
        ? { retrievalFilter: nextConfig.retrievalFilter }
        : {}),
      ...(nextConfig.toolTransientRetry !== undefined
        ? { toolTransientRetry: nextConfig.toolTransientRetry }
        : {}),
      ...(nextConfig.historyWindow !== undefined
        ? { historyWindow: nextConfig.historyWindow }
        : {}),
      ...(nextConfig.messageTimestamps !== undefined
        ? { messageTimestamps: nextConfig.messageTimestamps }
        : {}),
      ...(nextConfig.skills !== undefined
        ? {
            skills: { ...nextConfig.skills, scopes: personalAgentScopes(nextConfig.skills.scopes) },
          }
        : {}),
      ...(nextConfig.memory !== undefined
        ? {
            memory: { ...nextConfig.memory, scopes: personalAgentScopes(nextConfig.memory.scopes) },
          }
        : {}),
      ...(previousFactory.memoryService !== undefined
        ? { memoryService: previousFactory.memoryService }
        : {}),
      ...(nextConfig.inputProcessors !== undefined
        ? { inputProcessors: nextConfig.inputProcessors }
        : {}),
      ...(nextConfig.outputProcessors !== undefined
        ? { outputProcessors: nextConfig.outputProcessors }
        : {}),
    };

    const previousServiceOptions = this.#serviceOptions;
    const {
      models: _previousModels,
      config: _previousConfig,
      actionProposals: _previousActionProposals,
      ...keptServiceOptions
    } = previousServiceOptions;
    let nextActionProposals: ActionProposalService | undefined;
    if (nextConfig.actionApprovalMode === 'independent') {
      const store = this.#store;
      if (store === null) {
        throw new Error('[@adonis-agora/agent] reload(): no agent store is bound');
      }
      assertIndependentActionRuntime(
        'independent',
        store,
        nextConfig.backgroundActorResolver,
        previousServiceOptions.queue?.supported === true,
      );
      nextActionProposals = new ActionProposalService(
        store,
        nextApprovalPolicy,
        nextConfig.actionProposalText,
      );
    }
    const nextServiceOptions: AgentServiceOptions = {
      ...keptServiceOptions,
      config: nextConfig,
      ...(nextCatalog !== undefined ? { models: nextCatalog } : {}),
      ...(nextActionProposals !== undefined ? { actionProposals: nextActionProposals } : {}),
    };

    if (pricingRebuilt) await this.#ensureSchemaBestEffort(nextPricing, 'pricing store');
    if (governanceRebuilt)
      await this.#ensureSchemaBestEffort(nextGovernance, 'governance read-model');

    // ── Atomic, synchronous swap: same service/factory/registry/store instances ──
    describeModelThunk(nextConfig.model, nextModel);
    this.#unregisterOwnedTools(this.#toolRegistry, this.#delegateTools);
    this.#registerConfigTools(this.#toolRegistry, nextConfig, defaultRoles);
    this.#registerAgentDefinitions(this.#agents, nextConfig);
    this.#registerDelegateTools(this.#toolRegistry, this.#agents);
    this.#factory.applyConfig(nextFactoryConfig);
    service.applyOptions(nextServiceOptions);
    this.#factoryConfig = nextFactoryConfig;
    this.#serviceOptions = nextServiceOptions;
    this.#activeConfig = nextConfig;
    this.#pricingStore = nextPricing;
    this.#governance = nextGovernance;
    setTelescopeGovernanceQueries(nextGovernance);
    this.#governanceConsole?.applyOptions({
      queries: nextGovernance,
      pricing: nextPricing,
      actorDirectory: this.#actorDirectory,
      tenancy: this.#tenancy,
    });
    if (this.#consoleCommands !== null) this.#consoleCommands.pricing = nextPricing;
    this.#pricingCheck = {
      models: describedModels(nextModel),
      pricingStore: nextPricing,
      config: nextConfig,
    };
    if (this.#started && this.app.getEnvironment() !== 'console') {
      const previousRun = this.#pricingCheckRun ?? Promise.resolve();
      this.#pricingCheckRun = previousRun.then(() => this.#checkPricing()).catch(() => undefined);
    }
    return nextConfig;
  }

  async #ensureSchemaBestEffort(owner: unknown, label: string): Promise<void> {
    const ensureSchema = (owner as { ensureSchema?: unknown } | null | undefined)?.ensureSchema;
    if (typeof ensureSchema !== 'function') return;
    try {
      await ensureSchema.call(owner);
    } catch (error) {
      console.warn(
        `[@adonis-agora/agent] Could not provision the reloaded ${label} schema; it will be retried on first use.`,
        error,
      );
    }
  }

  /**
   * Refuse changes to the wiring that is fixed at boot (routes, providers, runner, store, sink,
   * identity/tenancy, attachments, genui/mcp, workers) with a clear error. Everything the runtime
   * can rebuild — model, catalog, config tools/agents, approval policy, pricing store, governance
   * read-model, factory options — is reloadable instead.
   */
  #assertReloadable(previous: AgentConfig, next: AgentConfig): void {
    for (const field of BOOT_ONLY_CONFIG_FIELDS) {
      if (configFingerprint(previous[field]) !== configFingerprint(next[field])) {
        throw new Error(
          `[@adonis-agora/agent] reload() cannot change \`${field}\` in config/agent.ts; it is wired at boot — restart the app (the previous config is kept)`,
        );
      }
    }
  }

  // ── resolution helpers ────────────────────────────────────────────────────

  /** The app's `APP_KEY` (a `Secret` in `config/app.ts`), for an engine that signs something. */
  #appKey(): { appKey?: string } {
    const appKey = this.#resolvedAppKey;
    return appKey !== undefined ? { appKey } : {};
  }

  /** The app's APP_KEY ({@link appKeyOf}: app.appKey → config/encryption.ts → APP_KEY), at boot. */
  #resolvedAppKey: string | undefined;

  async #resolveModel(config: AgentConfig): Promise<ModelProvider> {
    const model = config.model as AgentConfig['model'] & {};
    if (typeof model === 'function') {
      return model();
    }
    return model;
  }

  /**
   * What every configured factory thunk receives: the app, and the top-level `schema` the SQL-backed
   * ones put their tables in unless they name their own. The name is checked here, once, at boot.
   */
  #storeContext(config: AgentConfig): StoreContext {
    const schema = assertSchemaName(config.schema, 'config/agent.ts');
    return schema === undefined ? { app: this.app } : { app: this.app, schema };
  }

  /** The main store's own `schema` when it is a `stores.lucid({ schema })` store, mirrored by defaults. */
  #mainStoreLucidSchema(config: AgentConfig): { schema?: string } {
    const name = config.store;
    const schema = lucidStoreSchema(name ? config.stores?.[name] : undefined);
    return schema === undefined ? {} : { schema };
  }

  async #resolveStore(config: AgentConfig): Promise<AgentStore> {
    const name = config.store;
    if (name && config.stores?.[name]) {
      return config.stores[name](this.#storeContext(config));
    }
    const { InMemoryAgentStore } = await import('../src/testing/in-memory-store.js');
    return new InMemoryAgentStore();
  }

  async #resolveSink(config: AgentConfig): Promise<TokenStreamSink> {
    const sink = config.sink;
    const resolved =
      sink === undefined
        ? new InProcessTokenStreamSink()
        : typeof sink === 'function'
          ? await sink(this.#storeContext(config))
          : sink;
    // A broken live stream (Redis out of memory, a dropped connection) must not fail the run: the
    // answer is persisted either way, and a reload shows it. See `ResilientTokenStreamSink`.
    return new ResilientTokenStreamSink(resolved);
  }

  /**
   * Build the read-side actor directory from config (an `ActorDirectoryFactory` thunk or a ready
   * instance). `undefined` → governance/dashboard surfaces render raw opaque `actorRef`s.
   */
  async #resolveActorDirectory(config: AgentConfig): Promise<ActorDirectory | null> {
    const directory = config.actorDirectory;
    if (directory === undefined) return null;
    return typeof directory === 'function' ? directory(this.#storeContext(config)) : directory;
  }

  /**
   * The Lucid connection of the main store when it is a `stores.lucid()` store (`null` = the app's
   * default connection), or `undefined` when the main store isn't Lucid. Used to default the pricing
   * store and governance read-model to the same connection the agent already persists on.
   */
  #mainStoreLucidConnection(config: AgentConfig): string | null | undefined {
    const name = config.store;
    const factory = name ? config.stores?.[name] : undefined;
    return lucidStoreConnection(factory);
  }

  /**
   * Build the pricing store. `false` disables it (cost stays `null`). Omitted → mirror the main store:
   * a Lucid pricing store on the same connection when the main store is Lucid, otherwise off.
   */
  async #resolvePricing(config: AgentConfig): Promise<AgentPricingStore | undefined> {
    const pricingStore = config.pricingStore;
    if (pricingStore === false) return undefined;
    if (pricingStore === undefined) {
      const connection = this.#mainStoreLucidConnection(config);
      if (connection === undefined) return undefined;
      return pricingStores.lucid({
        ...(connection === null ? {} : { connection }),
        ...this.#mainStoreLucidSchema(config),
      })(this.#storeContext(config));
    }
    return typeof pricingStore === 'function'
      ? pricingStore(this.#storeContext(config))
      : pricingStore;
  }

  /**
   * Build the governance read-model. `false` disables it (the `/agent/governance/*` routes aren't
   * mounted). Omitted → mirror the main store: a Lucid read-model on the same connection when the main
   * store is Lucid, otherwise off. The factory receives the already-resolved `pricingStore` so the
   * Lucid read-model prices its rollups against the loop's live prices.
   */
  async #resolveGovernance(
    config: AgentConfig,
    pricingStore: AgentPricingStore | undefined,
  ): Promise<AgentGovernanceQueries | undefined> {
    const governance = config.governanceQueries;
    if (governance === false) return undefined;
    const ctx = {
      ...this.#storeContext(config),
      ...(pricingStore !== undefined ? { pricingStore } : {}),
    };
    if (governance === undefined) {
      const connection = this.#mainStoreLucidConnection(config);
      if (connection === undefined) return undefined;
      return governanceQueriesFactories.lucid({
        ...(connection === null ? {} : { connection }),
        ...this.#mainStoreLucidSchema(config),
      })(ctx);
    }
    return typeof governance === 'function' ? governance(ctx) : governance;
  }

  /** Build the inject-mode retriever from config (a `RetrieverFactory` thunk or a ready instance). */
  async #resolveRetriever(config: AgentConfig): Promise<Retriever | undefined> {
    const retriever = config.retriever;
    if (retriever === undefined) return undefined;
    return typeof retriever === 'function' ? retriever(this.#storeContext(config)) : retriever;
  }

  /**
   * Build the attachment-staging store from config (an `AttachmentStagingFactory` thunk or a ready
   * instance). `undefined` → no upload route is mounted (a client sends already-staged references).
   */
  async #resolveAttachmentStaging(
    config: AgentConfig,
    agentStore: AgentStore,
  ): Promise<AttachmentStagingStore | undefined> {
    const staging = config.attachments;
    if (staging === undefined) return undefined;
    return typeof staging === 'function'
      ? staging({ ...this.#storeContext(config), agentStore })
      : staging;
  }

  #resolveAuthorizer(config: AgentConfig, defaultRoles: string[]): RolesPolicy {
    // Whatever the app configured, personal agents (A2A) reach only tools that name them — see
    // `personalAgentGate`. A no-op for every other actor.
    return personalAgentGate(
      config.authorizer ??
        config.rolesPolicy ??
        new DefaultToolAuthorizer(defaultRoles, { emptyRoles: config.emptyRoles ?? 'allow' }),
    );
  }

  /**
   * Build the durable runner when `durable: true`, or `null` to fall back to inline. The optional
   * `@adonis-agora/durable` peer is imported lazily (so the agent package never hard-depends on it),
   * its {@link WorkflowEngine} resolved from the container (bound by the durable provider), the agent
   * workflow registered on it, and the module-level durable context wired. A missing peer, an
   * unresolvable engine, or any wiring error logs a warning and degrades to the in-process runner
   * rather than breaking boot.
   */
  async #resolveMemoryEngine(
    config: AgentConfig,
    model: ModelProvider,
    store: AgentStore,
    agents: AgentRegistry,
    registry: ToolRegistry,
    defaultRoles: string[],
  ): Promise<MemoryService | undefined> {
    if (config.memoryEngine === undefined) return undefined;
    const opts =
      typeof config.memoryEngine === 'function' ? await config.memoryEngine() : config.memoryEngine;

    let memoryStore: MemoryStore;
    if (opts.store && typeof opts.store === 'object') {
      memoryStore = opts.store;
    } else if (opts.store === 'memory') {
      memoryStore = new InMemoryMemoryStore();
    } else if (opts.lucidDb !== undefined) {
      memoryStore = new LucidMemoryStore(opts.lucidDb, {
        schema: opts.schema ?? config.schema,
        autoCreateTables: opts.autoCreateTables,
      });
    } else {
      // `null` = the agent's own store is Lucid on the app's default connection.
      const agentConnection = this.#mainStoreLucidConnection(config);
      const connection = opts.connection ?? agentConnection ?? undefined;
      const wantLucid =
        opts.store === 'lucid' || config.store === 'lucid' || agentConnection !== undefined;
      let resolvedDb: LucidRawRunner | null = null;
      if (wantLucid) {
        try {
          const manager = (await this.app.container.make('lucid.db')) as unknown as {
            connection?: (name?: string) => LucidRawRunner;
            rawQuery?: LucidRawRunner['rawQuery'];
          };
          resolvedDb =
            connection && typeof manager.connection === 'function'
              ? manager.connection(connection)
              : (manager as unknown as LucidRawRunner);
        } catch (error) {
          if (opts.store === 'lucid') throw error;
          resolvedDb = null;
        }
      }
      if (resolvedDb === null && this.app.getEnvironment() !== 'test') {
        console.warn(
          "[@adonis-agora/agent] memoryEngine keeps memories in this process only (no Lucid store): they are lost on restart. Set memoryEngine.store: 'lucid', or 'memory' to keep it this way.",
        );
      }
      memoryStore =
        resolvedDb !== null
          ? new LucidMemoryStore(resolvedDb, {
              schema: opts.schema ?? config.schema,
              autoCreateTables: opts.autoCreateTables,
            })
          : new InMemoryMemoryStore();
    }

    // The engine owns embeddings and where vectors live (Hindsight's model): both resolved — and
    // provisioned — here, so a missing runtime, key or pgvector fails the boot with the fix.
    const { resolveMemoryEmbeddings } = await import('../src/memory/embeddings.js');
    type ModelCacheDisk = import('../src/memory/model-cache.js').ModelCacheDisk;
    const { resolveMemoryVectorIndex } = await import('../src/memory/engine-setup.js');
    // `cache: { disk: 's3' }` on a local model reads the disk from @adonisjs/drive.
    const resolveDisk = async (name: string) => {
      if (!this.app.container.hasBinding('drive.manager' as never)) {
        throw new Error(
          `[@adonis-agora/agent] memoryEngine cache.disk '${name}' needs @adonisjs/drive (node ace add @adonisjs/drive).`,
        );
      }
      const drive = (await this.app.container.make('drive.manager' as never)) as {
        use(disk: string): ModelCacheDisk;
      };
      return drive.use(name);
    };
    const embeddings = await resolveMemoryEmbeddings(opts.embeddings, { resolveDisk });
    const { resolveMemoryReranker } = await import('../src/memory/local-reranker.js');
    const reranker = await resolveMemoryReranker(opts.reranker, { resolveDisk });
    const vectorIndex = await resolveMemoryVectorIndex(opts.vectorIndex, memoryStore, {
      vectorType: opts.vectorType,
    });

    const userOnUsage = opts.onUsage;
    const memoryService = new MemoryService({
      store: memoryStore,
      embedder: embeddings?.embedder,
      embeddingModel: embeddings?.model,
      vectorIndex,
      modelProvider: opts.modelProvider ?? model,
      extractionModel: opts.extractionModel,
      reflectionModel: opts.reflectionModel,
      reranker,
      maxExtractFacts: opts.maxExtractFacts,
      retainChunkSize: opts.retainChunkSize,
      files:
        typeof opts.files === 'function'
          ? await opts.files({ app: this.app as never })
          : opts.files,
      fileText: opts.fileText,
      person: opts.person,
      defaultMaxTokens: opts.defaultMaxTokens,
      autoRetain: opts.autoRetain,
      debounceMs: opts.debounceMs,
      onUsage: async (event) => {
        try {
          await recordUsageRow(store, {
            actorRef: event.actorRef ?? PLATFORM_ACTOR_REF,
            ...(event.tenantId !== null ? { tenantRef: event.tenantId } : {}),
            modelId: event.modelId ?? opts.extractionModel ?? 'memory',
            purpose: event.feature === 'memory_embed' ? 'embedding' : 'external',
            feature: event.feature,
            usage: {
              inputTokens: event.inputTokens,
              outputTokens: event.outputTokens,
            },
            ...(event.costUsd !== undefined
              ? { costUsd: event.costUsd, costSource: 'provider' as const }
              : {}),
            countsTowardsQuota: false,
          });
        } catch {
          // Usage ledger write failure must not break memory extraction/recall.
        }
        await userOnUsage?.(event);
      },
    });

    this.#memorySourceList = opts.sources;
    if (opts.eraseOn !== undefined) {
      if (!opts.person) {
        throw new Error(
          '[@adonis-agora/agent] memoryEngine.eraseOn needs memoryEngine.person, which says where the memories of a person are.',
        );
      }
      const { erasePeopleOn } = await import('../src/memory/person-erasure.js');
      this.#memoryErasure = erasePeopleOn(opts.eraseOn, memoryService, {
        emitter: (await this.app.container.make('emitter')) as never,
      });
    }

    // Pluggable background job dispatcher (mirrors `@adonis-agora/payments` & `@adonis-agora/flags`):
    // - `'auto'` (default): `@adonis-agora/durable` → `@adonisjs/queue` → `'in-process'`
    // - `'durable'`: requires `@adonis-agora/durable` (throws at boot if missing)
    // - `'queue'` (or `memoryDispatchers.queue(...)`): requires `@adonisjs/queue` (throws at boot if missing)
    // - `'in-process'`: in-process debounced timers (zero external peer dependencies)
    // - `'sync'`: runs inline synchronously (no background dispatcher)
    // - custom `MemoryJobDispatcher` or factory (BullMQ, pg-boss, SQS, etc.)
    const setting = opts.dispatcher ?? 'auto';
    if (setting === 'sync') {
      // leave dispatcher undefined
    } else if (setting === 'in-process') {
      memoryService.setDispatcher(new InProcessMemoryDispatcher(memoryService));
    } else if (setting === 'queue') {
      if (!this.app.container.hasBinding('queue.manager' as never)) {
        throw new Error(
          '[@adonis-agora/agent] memoryEngine.dispatcher is set to "queue" but @adonisjs/queue is not configured (node ace add @adonisjs/queue).',
        );
      }
      const queueDispatcher = new QueueMemoryDispatcher(memoryService);
      await queueDispatcher.setup();
      memoryService.setDispatcher(queueDispatcher);
    } else if (typeof setting === 'function') {
      memoryService.setDispatcher(await setting(memoryService, { app: this.app as never }));
    } else if (typeof setting === 'object') {
      memoryService.setDispatcher(setting);
    } else {
      let wired = false;
      try {
        const durable = await import('@adonis-agora/durable');
        const durableEngine = await this.app.container.make(durable.WorkflowEngine);
        const { createDurableMemoryDispatcher } = await import(
          '../src/memory/durable-workflows.js'
        );
        memoryService.setDispatcher(createDurableMemoryDispatcher(durableEngine, memoryService));
        wired = true;
      } catch (error) {
        if (setting === 'durable') {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(
            `[@adonis-agora/agent] memoryEngine.dispatcher is set to 'durable' but @adonis-agora/durable could not be resolved (${message}). Install and register @adonis-agora/durable or set dispatcher: 'queue' / 'in-process' / 'auto'.`,
          );
        }
      }

      if (!wired && this.app.container.hasBinding('queue.manager' as never)) {
        try {
          const queueDispatcher = new QueueMemoryDispatcher(memoryService);
          await queueDispatcher.setup();
          memoryService.setDispatcher(queueDispatcher);
          wired = true;
        } catch {
          // `@adonisjs/queue` peer unavailable — fall through to in-process.
        }
      }

      if (!wired) {
        memoryService.setDispatcher(new InProcessMemoryDispatcher(memoryService));
      }
    }

    // Auto-register `memory__recall` and `memory__reflect` tools when any agent enables structuredMemory tools.
    const optedAgents = agents
      .list()
      .filter((def) => def.structuredMemory !== undefined && def.structuredMemory.tools !== false);
    if (optedAgents.length > 0) {
      const toolOpts = optedAgents
        .map((def) => def.structuredMemory?.tools)
        .find((t): t is { roles?: string[]; ability?: string } => typeof t === 'object');
      const tools = memoryService.createTools({
        roles: toolOpts?.roles ?? (defaultRoles.length > 0 ? defaultRoles : undefined),
        ability: toolOpts?.ability,
        resolveScope: async (toolCtx) => {
          const def =
            (toolCtx.agentName ? agents.get(toolCtx.agentName) : undefined) ??
            agents.get(config.defaultAgent?.name ?? 'default') ??
            optedAgents[0];
          if (!def?.structuredMemory) return null;
          const scope = await def.structuredMemory.resolveBank({
            actor: toolCtx.actor,
            threadId: toolCtx.threadId,
            ...(toolCtx.agentName !== undefined ? { agentName: toolCtx.agentName } : {}),
            ...(toolCtx.pageContext !== undefined ? { pageContext: toolCtx.pageContext } : {}),
          });
          if (!scope) return null;
          return {
            bankId: scope.bankId,
            tenantId: scope.tenantId,
            scopeFilter:
              scope.scopeFilter ??
              (scope.scopeTags && scope.scopeTags.length > 0
                ? { allowedTags: scope.scopeTags }
                : undefined),
          };
        },
      });
      for (const entry of tools) {
        if (!registry.has(entry.spec.name)) {
          registry.register(entry.spec, entry.handler);
        }
      }
    }

    return memoryService;
  }

  async #resolveDurableRunner(
    factory: AgentDepsFactory,
    store: AgentStore,
    queue: ChatQueueService,
    sink: TokenStreamSink,
  ): Promise<AgentRunner | null> {
    try {
      const durable = await import('@adonis-agora/durable');
      const engine = await this.app.container.make(durable.WorkflowEngine);
      const { DurableAgentRunner, registerAgentWorkflow, setDurableAgentContext } = await import(
        '../src/durable/index.js'
      );
      // Where the engine serves dispatched steps (its transport): the text channels run their
      // phases there, in whichever process takes them. Absent (an older durable, a role without
      // one) → the channels run their phases in the workflow's process.
      const { rememberAgentStepServer } = await import('../src/durable/agent-run-context.js');
      const transportBinding = '@adonis-agora/durable:transport' as never;
      let transport: unknown;
      try {
        if (this.app.container.hasBinding(transportBinding))
          transport = await this.app.container.make(transportBinding);
      } catch {
        transport = undefined;
      }
      rememberAgentStepServer(
        typeof (transport as { handle?: unknown } | undefined)?.handle === 'function'
          ? transport
          : undefined,
      );
      setDurableAgentContext({ factory, store, queue, engine });
      registerAgentWorkflow(engine);
      return new DurableAgentRunner(engine, store, queue, sink);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `[@adonis-agora/agent] \`durable: true\` was requested but the durable runner could not be wired (${message}) — is \`@adonis-agora/durable\` installed and configured? Falling back to the in-process (inline) runner.`,
      );
      return null;
    }
  }

  /** Best-effort import of the build-time tools barrel; `null` when absent (fall back to the scan). */
  async #loadGeneratedToolsBarrel(): Promise<ToolsBarrel | null> {
    const path = this.app.makePath('.adonisjs/agent/tools.js');
    try {
      const mod = (await import(pathToFileURL(path).href)) as { tools?: ToolsBarrel };
      return mod.tools ?? null;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ERR_MODULE_NOT_FOUND' || code === 'ENOENT') return null;
      throw err;
    }
  }

  // ── routes ────────────────────────────────────────────────────────────────

  async #registerRoutes(
    config: AgentConfig,
    service: AgentService,
    actorResolver: ActorResolver,
    agents: AgentRegistry,
    attachmentStaging: AttachmentStagingStore | undefined,
    governance: AgentGovernanceQueries | undefined,
    consoleAuthorize: AgentConsoleAuthorize | undefined,
    /** Read-side ref→label lookup; `null` when unbound, in which case rows keep their raw refs. */
    actorDirectory: ActorDirectory | null,
  ): Promise<void> {
    const router = await this.app.container.make('router');
    const path = (config.path ?? 'agent').replace(/^\/+|\/+$/g, '');
    const p = (suffix: string) => `${path}/${suffix}`;
    // One source of attachment limits: what the store declares, else the defaults.
    const declared = attachmentStaging?.describe?.() ?? {};
    const attachmentLimits = {
      maxBytes: declared.maxBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES,
      allowedContentTypes: declared.allowedContentTypes ?? DEFAULT_ALLOWED_ATTACHMENT_CONTENT_TYPES,
    };
    const defaultAgentName = () => this.#currentConfig().defaultAgent?.name ?? 'default';

    // 1. POST /agent/chat — resolve actor, start the run, SSE-pipe the token stream. When the caller
    // continues an EXISTING thread (`body.threadId`), it must own it: otherwise an authenticated caller
    // could pass another actor's threadId to load that thread's full history into the model (read it
    // back over SSE) and append its own turn into the victim's thread. A new-thread chat (no threadId)
    // has no owner to check. Owner-scoped exactly like the `threads/:id` routes.
    router.post(p('chat'), async (ctx: HttpContext) => {
      // Read the body first so the target agent is known: an agent with its own `actorResolver`
      // (e.g. one that reads the caller from the body) resolves the actor with it, else the global.
      const body = (ctx.request.body() ?? {}) as ChatBody;
      // A name a persona took over (`Persona.aliases`) is answered by the agent that owns it.
      const named = body.agent ?? defaultAgentName();
      const agentName =
        agents.get(named) !== undefined
          ? named
          : (resolvePersonaAlias(agents.list(), named)?.agent ?? named);
      const resolver = resolveActorResolver(actorResolver, agents.get(agentName));
      const actor = await this.#resolveActor(ctx, resolver);
      if (actor === null) return;
      if (body.threadId !== undefined && !isValidThreadId(body.threadId)) {
        // The id is echoed in the `X-Agent-Thread-Id` response header: refuse what a header cannot
        // carry (or should not) before it reaches a store or `writeHead`.
        return ctx.response.badRequest({
          message: 'threadId must be 1-200 letters, digits or _ - . : @',
          code: 'invalid_thread_id',
        });
      }
      if (body.threadId !== undefined) {
        const owner = await service.threadOwner(body.threadId);
        if (!(await this.#assertOwner(ctx, actor, owner, 'thread', consoleAuthorize))) return;
      }
      const regenerate = body.regenerate === true;
      if (regenerate && body.threadId === undefined) {
        return ctx.response.badRequest({
          message: 'regenerate requires an existing threadId',
          code: 'thread_required',
        });
      }
      const refs = attachmentRefs(body.attachments);
      if (typeof refs === 'string') {
        return ctx.response.badRequest({ message: refs });
      }
      const mode = sendMode(body);
      if (mode === null) {
        return ctx.response.badRequest({ message: "mode must be 'auto', 'queue' or 'interrupt'" });
      }
      let uiCapabilities: UiCapabilities | undefined;
      try {
        if (body.uiCapabilities !== undefined)
          uiCapabilities = validateUiCapabilities(body.uiCapabilities);
      } catch {
        return ctx.response.badRequest({
          message: 'uiCapabilities must be valid UI capabilities',
          code: 'invalid_ui_capabilities',
        });
      }
      let started: ChatSendResult;
      try {
        started = await service.send({
          actor,
          mode,
          // A regenerate answers the stored user message; whatever `message` says is ignored.
          message: regenerate ? '' : body.message,
          ...(regenerate ? { regenerate: true } : {}),
          ...(body.transient === true ? { transient: true } : {}),
          ...(typeof body.model === 'string' && body.model.length > 0 ? { model: body.model } : {}),
          ...(body.threadId !== undefined ? { threadId: body.threadId } : {}),
          ...(body.agent !== undefined ? { agentName: body.agent } : {}),
          ...(typeof body.persona === 'string' && body.persona.length > 0
            ? { personaId: body.persona }
            : {}),
          ...(body.pageContext !== undefined ? { pageContext: body.pageContext } : {}),
          ...(uiCapabilities !== undefined ? { uiCapabilities } : {}),
          ...(refs.length > 0 ? { attachments: refs } : {}),
          ...(typeof body.sentAt === 'string' || typeof body.sentAt === 'number'
            ? { sentAt: body.sentAt }
            : {}),
        });
      } catch (error) {
        if (error instanceof ActionProposalServiceError)
          return ctx.response.status(error.status).json({ message: error.message });
        if (error instanceof AttachmentRefusedError) {
          return ctx.response.status(error.status).json({ message: error.message });
        }
        if (error instanceof ModelNotAllowedError) {
          return ctx.response.badRequest({ message: error.message, code: 'model_not_allowed' });
        }
        if (error instanceof PersonaNotFoundError) {
          return ctx.response.badRequest({ message: error.message, code: error.code });
        }
        if (error instanceof RegenerateNeedsThreadError) {
          return ctx.response.badRequest({ message: error.message, code: 'thread_required' });
        }
        if (error instanceof ChatQueueError) {
          return this.#refuseQueue(ctx, error);
        }
        if (error instanceof QuotaBlockedError) {
          return ctx.response.status(429).json({
            code: 'quota_exceeded',
            period: error.period,
            message: error.message,
          });
        }
        throw error;
      }
      if ('proposalDecision' in started) return ctx.response.json(started);
      if (started.queued === true) {
        // The thread already has a turn running: the message waits in its queue (`202`, JSON — no
        // stream). `runId` is there when it started straight away; attach to it with `GET …/stream`.
        return ctx.response.status(202).json(started);
      }
      await this.#pipe(ctx, service, started.runId, started.threadId);
    });

    // 2. GET /agent/chat/:runId/stream — re-attach SSE. Authenticated: the actor resolver reads the
    // request's session/cookies (an EventSource can't set headers), 401 on failure — so an anonymous
    // caller can never re-attach to a run's live token stream.
    router.get(p('chat/:runId/stream'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      const runId = String(ctx.params.runId);
      const owner = await service.runOwner(runId);
      if (!(await this.#assertOwner(ctx, actor, owner, 'run', consoleAuthorize))) return;
      // Nothing buffered under the run — it ended while the client was away, or its buffer went with
      // a restarted process. A 404 reads as "nothing to resume"; subscribing would wait forever.
      if (!(await service.hasStream(runId))) {
        return ctx.response.notFound({ message: 'Nothing is streaming under that run.' });
      }
      // `?after=<seq>` (or the `Last-Event-ID` a browser EventSource sends on its own) skips the
      // events a reconnecting client already has; `after` wins when both are present.
      const after =
        parseStreamCursor(ctx.request.qs().after) ??
        parseStreamCursor(ctx.request.header('last-event-id')) ??
        0;
      await this.#pipe(ctx, service, runId, undefined, after);
    });

    // 3. POST /agent/chat/:runId/cancel — authenticated + owner-scoped (a caller cancels only its own
    // runs, unless governance-privileged).
    router.post(p('chat/:runId/cancel'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      const runId = String(ctx.params.runId);
      const owner = await service.runOwner(runId);
      if (!(await this.#assertOwner(ctx, actor, owner, 'run', consoleAuthorize))) return;
      await service.cancel(runId);
      return ctx.response.json({ aborted: true });
    });

    // 3b. Protocol adapters (`adapters` in the config): other wire protocols over the same runs —
    // e.g. `agUiAdapter()` mounts `POST <path>/ag-ui`. Each gets the checks these routes use, so an
    // adapter cannot be more permissive than the native routes by forgetting one.
    // An engine's own routes (the MCP endpoint OpenCode reaches the app's tools through) mount the
    // same way, after the configured adapters.
    for (const adapter of [...(config.adapters ?? []), ...(this.#engine?.adapters?.() ?? [])]) {
      await adapter.mount({
        service,
        defaultAgentName: defaultAgentName(),
        ...(this.#genuiCatalog !== undefined ? { genuiCatalog: this.#genuiCatalog } : {}),
        post: (suffix, handler) => void router.post(p(suffix), handler),
        get: (suffix, handler) => void router.get(p(suffix), handler),
        resolveActor: (ctx, agentName) =>
          this.#resolveActor(
            ctx,
            agentName === undefined
              ? actorResolver
              : resolveActorResolver(actorResolver, agents.get(agentName)),
          ),
        assertOwner: (ctx, actor, ownerRef, kind) =>
          this.#assertOwner(ctx, actor, ownerRef, kind, consoleAuthorize),
        mayDecide: (ctx, actor, runId, toolCallId) =>
          this.#mayDecide(ctx, service, actor, runId, toolCallId, consoleAuthorize),
        refuseSend: (ctx, error) => this.#refuseSend(ctx, error),
        conflictOnMismatch: (ctx, error) => this.#conflictOnMismatch(ctx, error),
        ...(attachmentStaging !== undefined
          ? {
              attachments: {
                store: attachmentStaging,
                maxBytes: attachmentLimits.maxBytes,
                allowedContentTypes: attachmentLimits.allowedContentTypes,
                maxPerMessage: MAX_ATTACHMENTS_PER_MESSAGE,
              },
            }
          : {}),
      });
    }

    // 4. POST /agent/tool-call/approve — authenticated + owner-scoped. Delivering a HITL decision is a
    // privileged control: only the actor that OWNS the run (or a governance-privileged actor) may
    // approve its pending tool call — an authenticated non-owner who learns a runId/toolCallId cannot.
    router.post(p('tool-call/approve'), async (ctx: HttpContext) => {
      if (this.#appParam(ctx) !== undefined) {
        return this.#decideOnApp(ctx, actorResolver, consoleAuthorize, 'approve');
      }
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      const body = (ctx.request.body() ?? {}) as {
        runId?: string;
        toolCallId: string;
        remember?: unknown;
        via?: unknown;
      };
      const remember = decisionRemember(body.remember);
      const via = decisionVia(body.via);
      if (remember === null || via === null) {
        return ctx.response.badRequest({
          message: `remember must be a boolean and via a string of 1-${MAX_VIA_LENGTH} characters`,
        });
      }
      return this.#decide(ctx, service, actor, body, consoleAuthorize, {
        kind: 'approve',
        ...(remember !== undefined ? { remember } : {}),
        ...(via !== undefined ? { via } : {}),
      });
    });

    // 5. POST /agent/tool-call/reject — authenticated + owner-scoped (mirrors approve).
    router.post(p('tool-call/reject'), async (ctx: HttpContext) => {
      if (this.#appParam(ctx) !== undefined) {
        return this.#decideOnApp(ctx, actorResolver, consoleAuthorize, 'reject');
      }
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      const body = (ctx.request.body() ?? {}) as {
        runId?: string;
        toolCallId: string;
        reason?: string;
        via?: unknown;
      };
      const via = decisionVia(body.via);
      if (via === null) {
        return ctx.response.badRequest({
          message: `via must be a string of 1-${MAX_VIA_LENGTH} characters`,
        });
      }
      return this.#decide(ctx, service, actor, body, consoleAuthorize, {
        kind: 'reject',
        ...(body.reason !== undefined ? { reason: body.reason } : {}),
        ...(via !== undefined ? { via } : {}),
      });
    });

    // 5b. POST /agent/tool-call/answer — authenticated + owner-scoped (mirrors approve). Settles a
    // parked question set with the user's answers; an omitted question takes its own pre-picked
    // default, resolved server-side against the request the run already holds.
    router.post(p('tool-call/answer'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      const body = (ctx.request.body() ?? {}) as {
        runId?: string;
        toolCallId: string;
        answers?: Record<string, string[]>;
        via?: unknown;
      };
      const via = decisionVia(body.via);
      if (via === null) {
        return ctx.response.badRequest({
          message: `via must be a string of 1-${MAX_VIA_LENGTH} characters`,
        });
      }
      const runId = await this.#runOfToolCall(ctx, service, body);
      if (runId === null) return;
      const owner = await service.runOwner(runId);
      if (!(await this.#assertOwner(ctx, actor, owner, 'run', consoleAuthorize))) return;
      // A value a question's rules refuse, or a `required` question left empty, is refused HERE so
      // the person who typed it hears why — rather than signalled and quietly dropped by the loop.
      const problem = await service.answerProblem(body.toolCallId, body.answers ?? {}, runId);
      if (problem !== null) {
        return ctx.response.badRequest({ message: problem });
      }
      try {
        await service.answer({
          runId,
          toolCallId: body.toolCallId,
          answers: body.answers ?? {},
          answeredByRef: actor.id,
          answeredVia: via,
        });
      } catch (error) {
        return this.#conflictOnMismatch(ctx, error);
      }
      return ctx.response.json({ ok: true });
    });

    // 5c. POST /agent/tool-call/skip — the user declining to answer. Same values as a confirmation,
    // recorded as a different fact.
    router.post(p('tool-call/skip'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      const body = (ctx.request.body() ?? {}) as {
        runId?: string;
        toolCallId: string;
        via?: unknown;
      };
      const via = decisionVia(body.via);
      if (via === null) {
        return ctx.response.badRequest({
          message: `via must be a string of 1-${MAX_VIA_LENGTH} characters`,
        });
      }
      const runId = await this.#runOfToolCall(ctx, service, body);
      if (runId === null) return;
      const owner = await service.runOwner(runId);
      if (!(await this.#assertOwner(ctx, actor, owner, 'run', consoleAuthorize))) return;
      try {
        await service.skip({
          runId,
          toolCallId: body.toolCallId,
          answeredByRef: actor.id,
          answeredVia: via,
        });
      } catch (error) {
        return this.#conflictOnMismatch(ctx, error);
      }
      return ctx.response.json({ ok: true });
    });

    // 6. GET /agent/threads — the actor's threads, most recently updated first. Cursor paging
    // (`after`/`before` + `first`/`last`); no filter fields; sort fixed to `-updatedAt`.
    router.get(p('threads'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      return answerList(ctx, async () => {
        const qs = ctx.request.qs();
        await plainList(qs, '-updatedAt');
        const window = parseListWindow(qs, OWN_LIST_SIZES);
        const threads = await service.listThreads(actor.id, { limit: windowFetchSize(window) });
        return windowPage(threads, window);
      });
    });

    // 6a. POST /agent/messages/:id/feedback — the thread owner rates a message. Only the OWNER: a
    // rating is the owner's opinion of their own conversation, so no governance bypass here.
    router.post(p('messages/:id/feedback'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      const messageId = String(ctx.params.id);
      const threadId = await service.threadOfMessage(messageId);
      if (threadId === undefined) {
        return ctx.response.status(501).json({
          message:
            'Message feedback requires an AgentStore that implements threadOfMessage() and setMessageFeedback().',
        });
      }
      if (threadId === null) {
        return ctx.response.notFound({ message: 'message not found' });
      }
      const owner = await service.threadOwner(threadId);
      if (!(await this.#assertOwner(ctx, actor, owner, 'thread', undefined))) return;
      const body = (ctx.request.body() ?? {}) as { value?: unknown; comment?: unknown };
      const result = await service.setMessageFeedback(messageId, {
        value: body.value ?? null,
        ...(body.comment !== undefined ? { comment: body.comment } : {}),
      });
      if (!result.ok) {
        return ctx.response.status(result.status).json({ message: result.error });
      }
      return ctx.response.json({ feedback: result.feedback });
    });

    // 6c. GET /agent/models?agent=&persona= — the models the caller may pick, grouped by provider,
    // with availability, `default` being what that agent (and persona) runs on when nobody picks;
    // an empty catalog when none is configured. GET /agent/agents — the registered agents for a
    // picker, the default flagged.
    router.get(p('models'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      const qs = ctx.request.qs();
      const agent = typeof qs.agent === 'string' && qs.agent !== '' ? qs.agent : undefined;
      const persona = typeof qs.persona === 'string' && qs.persona !== '' ? qs.persona : undefined;
      return ctx.response.json(await service.listModels(actor, agent, persona));
    });
    router.get(p('agents'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      return ctx.response.json(await service.listAgents(actor));
    });

    // 6b. GET /agent/tools?agent= — the tools this caller can reach through an agent, with how a chat
    // surface should talk about each (`presentation`). The same list the model is offered; nothing the
    // caller passes widens it — `agent` only narrows to that agent's allow-list, and an unknown name is
    // a 404 rather than the widest answer (no allow-list at all). `?agent=*` is the union across every
    // agent: each tool this caller reaches through any of them, once, under the same gates.
    router.get(p('tools'), async (ctx: HttpContext) => {
      const agent = ctx.request.qs().agent as string | undefined;
      if (agent === ALL_AGENTS) {
        const actor = await this.#resolveActor(ctx, actorResolver);
        if (actor === null) return;
        return ctx.response.json(await service.toolCatalogForAllAgents(actor));
      }
      const currentDefaultAgent = defaultAgentName();
      if (agent !== undefined && agent !== currentDefaultAgent && agents.get(agent) === undefined) {
        return ctx.response.notFound({ message: `No agent named "${agent}"` });
      }
      const actor = await this.#resolveActor(
        ctx,
        resolveActorResolver(actorResolver, agents.get(agent ?? currentDefaultAgent)),
      );
      if (actor === null) return;
      return ctx.response.json(await service.toolCatalog(actor, agent));
    });

    // 7. GET /agent/threads/personas/catalog (before :id so it isn't captured by the param).
    // Authenticated — an anonymous caller reads nothing from the agent surface.
    router.get(p('threads/personas/catalog'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      return ctx.response.json(service.personaCatalog());
    });

    const proposalResponse = async (ctx: HttpContext, action: () => Promise<unknown>) => {
      try {
        return ctx.response.json(await action());
      } catch (error) {
        if (error instanceof ActionProposalServiceError)
          return ctx.response.status(error.status).json({ message: error.message });
        throw error;
      }
    };
    router.get(p('threads/:id/action-proposals'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (!actor) return;
      return proposalResponse(ctx, async () => {
        const qs = ctx.request.qs();
        let params: ReturnType<typeof parseForwardParams>;
        try {
          await plainList(qs, 'createdAt');
          params = parseForwardParams(qs, PROPOSAL_LIST_SIZES);
        } catch (error) {
          if (error instanceof InvalidColumnFilterError)
            throw new ActionProposalServiceError(400, error.message);
          throw error;
        }
        let after: ListActionProposals['after'];
        if (params.after !== undefined) {
          const values = decodeCursor(params.after);
          try {
            if (values?.length !== 2) throw new Error('cursor');
            after = { createdAt: values[0] as number, id: values[1] as string };
            validateActionProposalListQuery({ after });
          } catch {
            throw new ActionProposalServiceError(400, 'Invalid cursor.');
          }
        }
        const page = await service.listActionProposalsPage(
          actor,
          ctx.params.id,
          after,
          params.size,
        );
        return cursorPage(page.items, {
          nextCursor: page.next ? encodeCursor([page.next.createdAt, page.next.id]) : null,
        });
      });
    });
    for (const [route, decision] of [
      ['approve', 'approved'],
      ['reject', 'rejected'],
    ] as const) {
      router.post(
        p(`threads/:id/action-proposals/:proposalId/${route}`),
        async (ctx: HttpContext) => {
          const actor = await this.#resolveActor(ctx, actorResolver);
          if (!actor) return;
          return proposalResponse(ctx, () =>
            service.decideActionProposal(
              actor,
              ctx.params.id,
              ctx.params.proposalId,
              decision,
              ctx.request.body() ?? {},
            ),
          );
        },
      );
    }

    // 8. GET /agent/threads/:id — detail or null. Authenticated + owner-scoped (a caller reads only its
    // own threads, unless governance-privileged).
    router.get(p('threads/:id'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      const threadId = String(ctx.params.id);
      const owner = await service.threadOwner(threadId);
      if (!(await this.#assertOwner(ctx, actor, owner, 'thread', consoleAuthorize))) return;
      return ctx.response.json(await service.getThread(threadId, actor));
    });

    // 8b. PATCH /agent/threads/:id — rename (`{ title }`), what a thread list's rename calls.
    // Authenticated + owner-scoped. Unknown keys are ignored, so a client that also sends fields this
    // server does not store yet is not refused for it.
    router.patch(p('threads/:id'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      const threadId = String(ctx.params.id);
      const owner = await service.threadOwner(threadId);
      if (!(await this.#assertOwner(ctx, actor, owner, 'thread', consoleAuthorize))) return;
      const body = (ctx.request.body() ?? {}) as {
        title?: unknown;
        model?: unknown;
        defaultAgent?: unknown;
        persona?: unknown;
      };
      if (body.model !== undefined && body.model !== null && typeof body.model !== 'string') {
        return ctx.response.badRequest({ message: 'model must be a string or null' });
      }
      if (
        body.defaultAgent !== undefined &&
        body.defaultAgent !== null &&
        typeof body.defaultAgent !== 'string'
      ) {
        return ctx.response.badRequest({ message: 'defaultAgent must be a string or null' });
      }
      if (body.persona !== undefined && body.persona !== null && typeof body.persona !== 'string') {
        return ctx.response.badRequest({ message: 'persona must be a string or null' });
      }
      if (
        body.model !== undefined ||
        body.defaultAgent !== undefined ||
        body.persona !== undefined
      ) {
        try {
          const saved = await service.updateThreadSettings(actor, threadId, {
            ...(body.model !== undefined ? { model: body.model as string | null } : {}),
            ...(body.defaultAgent !== undefined
              ? { defaultAgent: body.defaultAgent as string | null }
              : {}),
            ...(body.persona !== undefined ? { persona: body.persona as string | null } : {}),
          });
          if (!saved) {
            return ctx.response.status(501).json({
              message:
                "Setting a thread's model, default agent or persona requires an AgentStore that implements updateThread().",
            });
          }
        } catch (error) {
          if (error instanceof ModelNotAllowedError || error instanceof UnknownAgentError) {
            return ctx.response.badRequest({ message: error.message });
          }
          if (error instanceof PersonaNotFoundError) {
            return ctx.response.badRequest({ message: error.message, code: error.code });
          }
          throw error;
        }
      }
      if (body.title !== undefined) {
        const title = typeof body.title === 'string' ? body.title.trim() : '';
        if (title.length === 0 || title.length > 200) {
          return ctx.response.badRequest({ message: 'title must be a string of 1-200 characters' });
        }
        await service.renameThread(threadId, title);
      }
      return ctx.response.json({ ok: true });
    });

    // 8d. The thread message queue — messages sent while a turn was running, waiting to run after
    // it. Owner-scoped like the thread routes; each answers the queue (`{ items, paused }`) and
    // publishes it into the stream of the run holding the thread. `501` on a store without a queue.
    router.get(p('threads/:id/queue'), async (ctx: HttpContext) => {
      const threadId = await this.#ownedThread(ctx, service, actorResolver, consoleAuthorize);
      if (threadId === null) return;
      return this.#queueAnswer(ctx, () => service.getQueue(threadId));
    });
    router.delete(p('threads/:id/queue'), async (ctx: HttpContext) => {
      const threadId = await this.#ownedThread(ctx, service, actorResolver, consoleAuthorize);
      if (threadId === null) return;
      return this.#queueAnswer(ctx, () => service.clearQueue(threadId));
    });
    router.post(p('threads/:id/queue/resume'), async (ctx: HttpContext) => {
      const threadId = await this.#ownedThread(ctx, service, actorResolver, consoleAuthorize);
      if (threadId === null) return;
      return this.#queueAnswer(ctx, () => service.resumeQueue(threadId));
    });
    router.patch(p('queue/:messageId'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      const messageId = String(ctx.params.messageId);
      if (!(await this.#ownsQueuedMessage(ctx, service, actor, messageId, consoleAuthorize)))
        return;
      const body = (ctx.request.body() ?? {}) as {
        message?: unknown;
        attachments?: unknown;
        position?: unknown;
      };
      if (body.message !== undefined && typeof body.message !== 'string') {
        return ctx.response.badRequest({ message: 'message must be a string' });
      }
      if (body.position !== undefined && typeof body.position !== 'number') {
        return ctx.response.badRequest({ message: 'position must be a non-negative integer' });
      }
      const refs =
        body.attachments === undefined || body.attachments === null
          ? body.attachments
          : attachmentRefs(body.attachments);
      if (typeof refs === 'string') {
        return ctx.response.badRequest({ message: refs });
      }
      return this.#queueAnswer(ctx, () =>
        service.updateQueuedMessage(actor, messageId, {
          ...(typeof body.message === 'string' ? { message: body.message } : {}),
          ...(refs !== undefined ? { attachments: refs } : {}),
          ...(typeof body.position === 'number' ? { position: body.position } : {}),
        }),
      );
    });
    // Run a waiting message now — the "send this one now" button on a queued bubble. Answers the
    // queue plus `interrupting` (the run it cancelled) or `runId` (nothing was running; it started).
    router.post(p('queue/:messageId/interrupt'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      const messageId = String(ctx.params.messageId);
      if (!(await this.#ownsQueuedMessage(ctx, service, actor, messageId, consoleAuthorize)))
        return;
      return this.#queueAnswer(ctx, () => service.interruptQueuedMessage(messageId));
    });
    router.delete(p('queue/:messageId'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      const messageId = String(ctx.params.messageId);
      if (!(await this.#ownsQueuedMessage(ctx, service, actor, messageId, consoleAuthorize)))
        return;
      return this.#queueAnswer(ctx, () => service.removeQueuedMessage(messageId));
    });

    // 9. DELETE /agent/threads/:id. Authenticated + owner-scoped.
    router.delete(p('threads/:id'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      const threadId = String(ctx.params.id);
      const owner = await service.threadOwner(threadId);
      if (!(await this.#assertOwner(ctx, actor, owner, 'thread', consoleAuthorize))) return;
      await service.deleteThread(threadId);
      return ctx.response.json({ ok: true });
    });

    // 10. POST /agent/threads/:id/fork-from/:messageId. Authenticated + owner-scoped.
    router.post(p('threads/:id/fork-from/:messageId'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      const threadId = String(ctx.params.id);
      const owner = await service.threadOwner(threadId);
      if (!(await this.#assertOwner(ctx, actor, owner, 'thread', consoleAuthorize))) return;
      return ctx.response.json(await service.forkThread(threadId, String(ctx.params.messageId)));
    });

    // 10b. POST /agent/threads/:id/promote — keep a transient thread (it joins `GET threads`).
    router.post(p('threads/:id/promote'), async (ctx: HttpContext) => {
      const threadId = await this.#ownedThread(ctx, service, actorResolver, consoleAuthorize);
      if (threadId === null) return;
      if (!(await service.promoteThread(threadId))) {
        return ctx.response.status(501).json({
          message: 'Promoting a thread requires an AgentStore that implements promoteThread().',
        });
      }
      return ctx.response.json({ ok: true });
    });

    // 10c. DELETE /agent/threads/:id/from/:messageId — drop a message and everything after it, the
    // "edit and resend" primitive.
    router.delete(p('threads/:id/from/:messageId'), async (ctx: HttpContext) => {
      const threadId = await this.#ownedThread(ctx, service, actorResolver, consoleAuthorize);
      if (threadId === null) return;
      await service.truncateThreadFrom(threadId, String(ctx.params.messageId));
      return ctx.response.json({ ok: true });
    });

    // 10d. GET /agent/skills?threadId= — the skills THIS caller can invoke right now, scope-resolved:
    // the same list the model is offered, built by the same call, so what a composer suggests after
    // a `/` and what the agent can reach cannot drift apart. No skills configured → an empty list.
    // `threadId` only ever reaches the host's own resolver and provider; nothing here reads the
    // thread, so an unknown id widens nothing.
    router.get(p('skills'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      const skills = this.#currentConfig().skills;
      if (skills === undefined) return ctx.response.json([]);
      const threadId = ctx.request.qs().threadId;
      const offer = await offerSkills(skills, {
        actor,
        threadId: typeof threadId === 'string' ? threadId : '',
      });
      return ctx.response.json(offer.entries);
    });

    // 11. GET /agent/memories + DELETE /agent/memories/:id — what the assistant believes about THIS
    // caller, and how they take one of those beliefs back.
    //
    // WHY THIS EXISTS WHERE SKILLS HAVE NO SUCH SIBLING. A skill is authored by a person who already
    // knows it exists; a memory is written by the agent, about someone who does not. So the
    // read-back is not a convenience on top of the feature, it IS half of the feature: a belief
    // nobody can inspect is one nobody can correct, and a belief nobody can delete is one the
    // deployment keeps whether or not it is true. That is also why `MemoryProvider.forget` is
    // required rather than optional.
    // DELIBERATELY IGNORES `maxMemories`. That ceiling is a budget on what one TURN carries;
    // applying it here would mean a person could not see — and so could not delete — a belief the
    // assistant is one write away from acting on again. Showing someone more than the model sees is
    // harmless; showing them less is the failure this endpoint exists to prevent. For the same
    // reason it never passes a query: a relevance selection is what a turn wants, not what a person
    // owed the whole picture wants.
    const everyMemoryOf = (actor: Actor, memory: MemoryConfig) =>
      offerMemories({
        config: { ...memory, maxMemories: Number.POSITIVE_INFINITY },
        ctx: { actor, threadId: '' },
      });

    router.get(p('memories'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      const memory = this.#currentConfig().memory;
      if (memory === undefined) return ctx.response.json([]);
      return ctx.response.json((await everyMemoryOf(actor, memory)).entries);
    });

    // Authorized against the actor's OWN resolved list, the same way a `skill` load is authorized
    // against the turn's catalog: an id this actor cannot see is answered as missing rather than
    // refused, so the endpoint cannot be used to find out which memories exist about other people.
    router.delete(p('memories/:id'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      const memory = this.#currentConfig().memory;
      if (memory === undefined) {
        return ctx.response.notFound({ message: 'No memory is configured in this deployment.' });
      }
      const id = String(ctx.params.id);
      const entry = (await everyMemoryOf(actor, memory)).entries.find(
        (candidate) => candidate.id === id,
      );
      if (entry === undefined) {
        return ctx.response.notFound({ message: `No memory with id "${id}".` });
      }
      const verdict = memoryForgetVerdict({ record: entry, actor });
      if (!verdict.allowed) {
        return ctx.response.forbidden({ message: verdict.reason });
      }
      return ctx.response.json({
        forgotten: await memory.provider.forget({ id: entry.id, ctx: { actor, threadId: '' } }),
      });
    });

    // 11a. GET /agent/config — server facts a client would otherwise repeat (attachment limits, whether
    // a picker / quota / anonymous identity is in play). Resolves the actor like every route, so an
    // anonymous browser gets its identity on whichever request comes first.
    router.get(p('config'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      const clientConfig: AgentClientConfig = {
        attachments: {
          enabled: attachmentStaging !== undefined,
          upload: attachmentStaging === undefined ? null : (declared.upload ?? 'multipart'),
          maxBytes: attachmentLimits.maxBytes,
          allowedContentTypes: attachmentLimits.allowedContentTypes,
          maxPerMessage: MAX_ATTACHMENTS_PER_MESSAGE,
        },
        models: { enabled: service.hasModelCatalog() },
        quota: { enforced: this.#currentConfig().quota !== undefined },
        identity: { anonymous: actorResolver instanceof AnonymousActorResolver },
        ...(this.#sandboxClient !== undefined ? { genui: { sandbox: this.#sandboxClient() } } : {}),
      };
      return ctx.response.json(clientConfig);
    });

    // 11b. GET /agent/quota — every budget window with what was spent in it, and `blocked` naming
    // the exhausted one.
    router.get(p('quota'), async (ctx: HttpContext) => {
      const actor = await this.#resolveActor(ctx, actorResolver);
      if (actor === null) return;
      return ctx.response.json(await service.quotaReport(actor));
    });

    // 12. POST /agent/attachments — OPTIONAL. Mounted only when `attachments` is configured, so
    // an app without it never exposes an upload surface. Buffers the multipart `file` field, validates
    // it against the size cap + content-type allowlist, then stages it into a model-fetchable
    // MessageAttachment the client sends back on its next `chat` call. Mirrors the SSE routes' envelope
    // (JSON body, actor resolved via the shared resolver, precise HTTP status on rejection).
    if (attachmentStaging !== undefined) {
      const staging = attachmentStaging;
      const { maxBytes, allowedContentTypes } = attachmentLimits;
      router.post(p('attachments'), async (ctx: HttpContext) => {
        const actor = await this.#resolveActor(ctx, actorResolver);
        if (actor === null) return;
        const file = ctx.request.file('file');
        if (file === null || file.tmpPath === undefined) {
          return ctx.response.status(400).json({ message: 'multipart field "file" is required' });
        }
        const contentType =
          file.headers?.['content-type']?.split(';')[0]?.trim() ?? `${file.type}/${file.subtype}`;
        if (!allowedContentTypes.includes(contentType)) {
          return ctx.response.status(415).json({
            message: `content type "${contentType}" is not allowed (allowed: ${allowedContentTypes.join(', ')})`,
          });
        }
        const sizeBytes = file.size;
        if (sizeBytes > maxBytes) {
          return ctx.response
            .status(413)
            .json({ message: `file exceeds the ${maxBytes}-byte limit` });
        }
        const { readFile } = await import('node:fs/promises');
        const data = await readFile(file.tmpPath);
        const attachment = await staging.stage({
          data,
          filename: file.clientName,
          contentType,
          sizeBytes,
          actor,
        });
        return ctx.response.json(attachment);
      });

      // 12a. GET /agent/attachments — the caller's own staged files, newest first, metadata only
      // (no url: one is minted per request by the store's `resolve`). The one question
      // `GET threads/:id` cannot answer, since an upload that was never sent belongs to no thread.
      // `501` when the store keeps no inventory (`list`) — never an empty list in its place.
      // Collection is NOT a route: a sweep needs a host-chosen age and ends in deleting bytes, so it
      // stays in-process (`AgentService.collectableAttachments`).
      router.get(p('attachments'), async (ctx: HttpContext) => {
        const actor = await this.#resolveActor(ctx, actorResolver);
        if (actor === null) return;
        try {
          const qs = ctx.request.qs();
          await plainList(qs, '-createdAt');
          const window = parseListWindow(qs, OWN_LIST_SIZES);
          return ctx.response.json(
            windowPage(
              await service.listAttachments(actor, { limit: windowFetchSize(window) }),
              window,
            ),
          );
        } catch (error) {
          if (error instanceof AttachmentInventoryError) {
            return ctx.response.status(error.status).json({ message: error.message });
          }
          if (error instanceof InvalidColumnFilterError) {
            return ctx.response.badRequest({ message: error.message });
          }
          throw error;
        }
      });
    }

    // 12b. Resumable (tus) attachment uploads — mounted only when the store serves them
    // (`attachmentStores.media()` over a media library with `uploads.resumable`). These routes never
    // carry a byte: they open an owned, validated tus session, confirm the bytes arrived, and drop an
    // attachment the user removed. The bytes go to `@adonis-agora/media`'s own tus routes.
    const resumable = resumableStaging(attachmentStaging);
    if (resumable !== undefined) {
      const answer = async (
        ctx: HttpContext,
        work: (actor: Actor) => Promise<unknown>,
      ): Promise<unknown> => {
        const actor = await this.#resolveActor(ctx, actorResolver);
        if (actor === null) return;
        try {
          return await work(actor);
        } catch (error) {
          const status = (error as { status?: unknown }).status;
          if (typeof status === 'number' && status >= 400 && status < 600) {
            return ctx.response
              .status(status)
              .json({ message: error instanceof Error ? error.message : String(error) });
          }
          throw error;
        }
      };
      // `{ filename, contentType, size }` → `{ mediaId, uploadId, location }`.
      router.post(p('attachments/uploads'), (ctx: HttpContext) =>
        answer(ctx, async (actor) => {
          const body = ctx.request.body() as Record<string, unknown>;
          return ctx.response.json(
            await resumable.beginUpload({
              actor,
              filename: body.filename as string,
              contentType: body.contentType as string,
              size: body.size as number,
            }),
          );
        }),
      );
      router.post(p('attachments/uploads/:mediaId/complete'), (ctx: HttpContext) =>
        answer(ctx, async (actor) => {
          const mediaId = String(ctx.params.mediaId);
          const attachment = await resumable.completeUpload({ actor, mediaId });
          if (attachment === null) {
            return ctx.response.status(404).json({ message: `attachment ${mediaId} not found` });
          }
          return ctx.response.json(attachment);
        }),
      );
      router.delete(p('attachments/uploads/:mediaId'), (ctx: HttpContext) =>
        answer(ctx, async (actor) => {
          const mediaId = String(ctx.params.mediaId);
          if (!(await resumable.discard({ actor, mediaId }))) {
            return ctx.response.status(404).json({ message: `attachment ${mediaId} not found` });
          }
          return ctx.response.status(204).send('');
        }),
      );
    }

    // The console's `authorize` (`dashboard.authorize`) gates the cross-actor `/agent/governance/*`
    // routes below. Omitted: open outside production, `403` in production — said once at boot.
    if (governance !== undefined && consoleAuthorize === undefined) {
      warnNoConsoleAuthorizeOnce(this.app, console.warn);
    }

    // ── Per-actor approvals inbox. Mounted with the governance read-model (it reads the same store),
    // but NOT behind the console's `authorize`: it is ALWAYS scoped to the calling actor's OWN pending
    // approvals (`pendingApprovals({ actor })` filters by the owning run's `actor_ref`). This is the
    // route a non-admin surface (e.g. a coordinator's chat) polls to discover its own suspended
    // tool calls, even when the cross-actor governance read-model below is ADMIN-only.
    if (governance !== undefined) {
      // GET /agent/approvals/mine — the authenticated actor's own pending HITL approvals, oldest
      // first. Cursor paging; no filter fields; sort fixed to `requestedAt`.
      router.get(p('approvals/mine'), async (ctx: HttpContext) => {
        const actor = await this.#resolveActor(ctx, actorResolver);
        if (actor === null) return;
        return answerList(ctx, async () => {
          const qs = ctx.request.qs();
          await plainList(qs, 'requestedAt');
          const window = parseListWindow(qs, OWN_LIST_SIZES);
          const gov = this.#governance;
          if (gov === undefined) {
            return { items: [], next: null };
          }
          // With tenancy on, only the calls of the request's own tenant.
          const scope = service.tenantScope();
          const inbox = scope === undefined ? gov : gov.forTenants?.(scope);
          const rows =
            inbox === undefined
              ? []
              : await inbox.pendingApprovals({ limit: windowFetchSize(window), actor: actor.id });
          const page = windowPage(rows, window);
          return { ...page, data: await withActorLabels(page.data, actorDirectory) };
        });
      });
    }

    // ── OPTIONAL cross-actor governance read routes, mounted whenever `governanceQueries` resolves.
    // Every one reads PLATFORM-WIDE data, so each runs the console's `authorize` first
    // (`#consoleGate`): omitted, they are open outside production and `403` in production. Restricting
    // them (e.g. ADMIN-only) never locks the per-actor `approvals/mine` route above. All read-only
    // except the pricing writes. `from`/`to` are inclusive UTC days (`YYYY-MM-DD`), defaulting to
    // today. The lists page with `after`/`first` (default 50, at most 200).
    if (governance !== undefined) {
      const g = (suffix: string) => p(`governance/${suffix}`);
      const range = (ctx: HttpContext) => {
        const today = new Date().toISOString().slice(0, 10);
        const from = ctx.request.input('from', today);
        const to = ctx.request.input('to', today);
        return { fromDay: String(from), toDay: String(to) };
      };

      // GET /agent/governance/tenants — the organizations this viewer may pick (the console picker).
      router.get(g('tenants'), async (ctx: HttpContext) => {
        const verdict = await this.#consoleVerdict(ctx, actorResolver, consoleAuthorize);
        if (verdict === null) return;
        ctx.response.header('cache-control', 'private, no-store');
        // Another app's organizations are not this app's: no picker while it is shown.
        if (!this.#tenancy.enabled || this.#pickedApp(ctx, verdict.apps) !== undefined) {
          return ctx.response.json({ enabled: false, all: false, tenants: [], selected: null });
        }
        const resolved = this.#consoleTenants(ctx, verdict.tenants);
        const ids =
          resolved.allowed === '*'
            ? ((await this.#governance?.listTenants?.()) ?? [])
            : [...resolved.allowed];
        const labels = await tenantLabels(ids);
        const own = currentTenantFilter(this.#tenancy);
        return ctx.response.json({
          enabled: true,
          all: resolved.allowed === '*',
          own: own.mode === 'tenant' ? own.tenant.id : null,
          tenants: ids.map((id) => ({ id, label: labels[id] ?? id })),
          selected: resolved.selected,
        });
      });

      // GET /agent/governance/apps — the federated console's selector: this app, then the other apps
      // this viewer may pick (`dashboard.apps`, filtered by an `apps` grant). Every other app is
      // `federated` (its data is read from its own tables) and runs its own actions (`actions:
      // 'app'`): approvals and price edits go to it over its `controlPlane`, which is required.
      router.get(g('apps'), async (ctx: HttpContext) => {
        const verdict = await this.#consoleVerdict(ctx, actorResolver, consoleAuthorize);
        if (verdict === null) return;
        ctx.response.header('cache-control', 'private, no-store');
        const granted = verdict.apps;
        const apps = Object.entries(this.#federatedApps)
          .filter(([id]) => granted === undefined || granted === '*' || granted.includes(id))
          .map(([id, app]) => ({
            id,
            label: app.label ?? id,
            mode: 'federated' as const,
            actions: app.actions === false ? ('none' as const) : ('app' as const),
          }));
        return ctx.response.json({
          local: { label: this.#appLabel },
          // What this viewer may do (authorize's `capabilities` / `access`), for the UI to disable
          // the rest: `null` = everything.
          viewer: {
            capabilities:
              verdict.access === 'read' || verdict.capabilities !== undefined
                ? viewerConsoleCapabilities(verdict)
                : null,
          },
          apps,
          selected: this.#pickedApp(ctx, granted) ?? null,
        });
      });

      // GET /agent/governance/consoles — the other Agora consoles this viewer may open (switcher).
      router.get(g('consoles'), async (ctx: HttpContext) => {
        if (!(await this.#consoleGate(ctx, actorResolver, consoleAuthorize))) return;
        ctx.response.header('cache-control', 'private, no-store');
        return ctx.response.json(
          await listVisibleConsoles(await readAgoraConsoles(this.app), AGENT_CONSOLE_ID, ctx),
        );
      });

      // GET /agent/governance/consoles/search?q= — global search across the consoles this viewer may open.
      router.get(g('consoles/search'), async (ctx: HttpContext) => {
        if (!(await this.#consoleGate(ctx, actorResolver, consoleAuthorize))) return;
        ctx.response.header('cache-control', 'private, no-store');
        const q = ctx.request.input('q', '');
        return ctx.response.json(
          await searchConsoles(
            await readAgoraConsoles(this.app),
            AGENT_CONSOLE_ID,
            ctx,
            typeof q === 'string' ? q : '',
          ),
        );
      });

      // GET /agent/governance/spend/model — per-model token + cost rollup over the range.
      router.get(g('spend/model'), async (ctx: HttpContext) => {
        const gov = await this.#consoleView(ctx, actorResolver, consoleAuthorize);
        if (gov === null) return;
        return ctx.response.json(await gov.spendByModel(range(ctx)));
      });

      // GET /agent/governance/spend/actor — per-actor token + cost rollup over the range.
      router.get(g('spend/actor'), async (ctx: HttpContext) => {
        const gov = await this.#consoleView(ctx, actorResolver, consoleAuthorize);
        if (gov === null) return;
        return ctx.response.json(
          await withActorLabels(await gov.spendByActor(range(ctx)), actorDirectory),
        );
      });

      // GET /agent/governance/usage/trend — the daily token + cost trend over the range.
      router.get(g('usage/trend'), async (ctx: HttpContext) => {
        const gov = await this.#consoleView(ctx, actorResolver, consoleAuthorize);
        if (gov === null) return;
        return ctx.response.json(await gov.usageTrend(range(ctx)));
      });

      // GET /agent/governance/spend/feature — spend per feature over the range: agent turns and the
      // usage recorded outside them (`AgentService.recordUsage`) side by side. `501` when the bound
      // governance adapter predates features (an optional SPI method).
      router.get(g('spend/feature'), async (ctx: HttpContext) => {
        const gov = await this.#consoleView(ctx, actorResolver, consoleAuthorize);
        if (gov === null) return;
        if (gov.spendByFeature === undefined) {
          return ctx.response
            .status(501)
            .json({ message: 'this governance adapter does not report spend by feature' });
        }
        return ctx.response.json(await gov.spendByFeature(range(ctx)));
      });

      // GET /agent/governance/usage/breakdown — spend per actor × feature over the range (the
      // report behind "cost by actor and by feature"). Query: from?, to? (UTC days) or since?, until?
      // (ISO instants), actor?, feature?, reprice? (`false` → recorded cost only). `501`
      // when the bound adapter predates it.
      router.get(g('usage/breakdown'), async (ctx: HttpContext) => {
        const gov = await this.#consoleView(ctx, actorResolver, consoleAuthorize);
        if (gov === null) return;
        if (gov.usageBreakdown === undefined) {
          return ctx.response
            .status(501)
            .json({ message: 'this governance adapter does not report a usage breakdown' });
        }
        const filterActor = ctx.request.input('actor');
        const feature = ctx.request.input('feature');
        // `since` / `until` (ISO instants, `until` exclusive) replace the day range when both are given.
        const since = ctx.request.input('since');
        const until = ctx.request.input('until');
        if ((since === undefined) !== (until === undefined)) {
          return ctx.response
            .status(400)
            .json({ message: 'since and until go together: pass both, or neither (from/to days)' });
        }
        const window =
          since !== undefined && until !== undefined
            ? { from: String(since), to: String(until) }
            : range(ctx);
        if (
          'from' in window &&
          (Number.isNaN(Date.parse(window.from)) || Number.isNaN(Date.parse(window.to)))
        ) {
          return ctx.response.status(400).json({ message: 'since and until must be ISO instants' });
        }
        const reprice = ctx.request.input('reprice');
        return ctx.response.json(
          await withActorLabels(
            await gov.usageBreakdown(window, {
              ...(filterActor !== undefined ? { actor: String(filterActor) } : {}),
              ...(feature !== undefined ? { feature: String(feature) } : {}),
              ...(reprice === 'false' || reprice === false ? { reprice: false } : {}),
            }),
            actorDirectory,
          ),
        );
      });

      // GET /agent/governance/tool-calls/recent — newest-first recent tool-call activity feed.
      // Cursor paging; no filter fields; sort fixed to `-createdAt`.
      router.get(g('tool-calls/recent'), async (ctx: HttpContext) => {
        const gov = await this.#consoleView(ctx, actorResolver, consoleAuthorize);
        if (gov === null) return;
        return answerList(ctx, () => governanceToolCallsPage(gov, ctx.request.qs()));
      });

      // GET /agent/governance/threads/recent — newest-first recent thread activity feed.
      // Cursor paging; no filter fields; sort fixed to `-lastActivityAt`.
      router.get(g('threads/recent'), async (ctx: HttpContext) => {
        const gov = await this.#consoleView(ctx, actorResolver, consoleAuthorize);
        if (gov === null) return;
        return answerList(ctx, () => governanceThreadsPage(gov, actorDirectory, ctx.request.qs()));
      });

      // GET /agent/governance/threads/:id — one thread's governance drill-down (metadata + lifetime
      // usage rollup + recent runs/messages), or `null` when unknown. `501` when the bound governance
      // adapter predates `threadDetail` (an optional SPI method — a third-party adapter may omit it).
      router.get(g('threads/:id'), async (ctx: HttpContext) => {
        const gov = await this.#consoleView(ctx, actorResolver, consoleAuthorize);
        if (gov === null) return;
        const detail = await governanceThreadDetail(gov, actorDirectory, String(ctx.params.id));
        if (detail === undefined) {
          return ctx.response
            .status(501)
            .json({ message: 'this governance adapter does not support thread detail' });
        }
        return ctx.response.json(detail);
      });

      // GET /agent/governance/genui — generative-UI telemetry over the range (first-try success by
      // tool and model, common errors, UI cost per turn/day, time to first/complete frame). `501`
      // when the bound governance adapter does not record genui telemetry (optional SPI method).
      router.get(g('genui'), async (ctx: HttpContext) => {
        const gov = await this.#consoleView(ctx, actorResolver, consoleAuthorize);
        if (gov === null) return;
        if (gov.genuiStats === undefined) {
          return ctx.response
            .status(501)
            .json({ message: 'this governance adapter does not support generative UI telemetry' });
        }
        return ctx.response.json(await gov.genuiStats(range(ctx)));
      });

      // ── Run lifecycle governance (the run tracking read-model). Same read-only + authenticated +
      // authorized envelope; the runs are cross-actor governance data.
      const optionalRange = (ctx: HttpContext) => {
        const from = ctx.request.input('from');
        const to = ctx.request.input('to');
        return {
          ...(from !== undefined ? { from: String(from) } : {}),
          ...(to !== undefined ? { to: String(to) } : {}),
        };
      };

      // GET /agent/governance/runs — filterable run list, newest first. `filter[actor]`,
      // `filter[agent]`, `filter[status]`, `filter[startedAt][gte|lte|between]` (UTC days); sort
      // fixed to `-startedAt`; forward cursor paging (`after` + `first`).
      router.get(g('runs'), async (ctx: HttpContext) => {
        const gov = await this.#consoleView(ctx, actorResolver, consoleAuthorize);
        if (gov === null) return;
        return answerList(ctx, () => governanceRunsPage(gov, actorDirectory, ctx.request.qs()));
      });

      // GET /agent/governance/runs/:id — one run's full trace (run + messages + tool calls +
      // approvals + usage), or null.
      router.get(g('runs/:id'), async (ctx: HttpContext) => {
        const gov = await this.#consoleView(ctx, actorResolver, consoleAuthorize);
        if (gov === null) return;
        return ctx.response.json(
          await governanceRunDetail(gov, actorDirectory, String(ctx.params.id)),
        );
      });

      // GET /agent/governance/approvals/pending — cross-actor HITL approvals inbox, oldest first. This
      // is the platform-wide inbox (every actor's pending calls); it is governance-gated. A caller that
      // only needs its OWN pending approvals uses `GET /agent/approvals/mine` instead.
      router.get(g('approvals/pending'), async (ctx: HttpContext) => {
        const gov = await this.#consoleView(ctx, actorResolver, consoleAuthorize);
        if (gov === null) return;
        return answerList(ctx, () =>
          governancePendingApprovalsPage(gov, actorDirectory, ctx.request.qs()),
        );
      });

      // GET /agent/governance/tools/stats — per-tool call/failure/rejection/latency rollup.
      router.get(g('tools/stats'), async (ctx: HttpContext) => {
        const gov = await this.#consoleView(ctx, actorResolver, consoleAuthorize);
        if (gov === null) return;
        return ctx.response.json(await gov.perToolStats(optionalRange(ctx)));
      });

      // GET /agent/governance/reliability — success/failure/cancel rates + mean settled duration.
      router.get(g('reliability'), async (ctx: HttpContext) => {
        const gov = await this.#consoleView(ctx, actorResolver, consoleAuthorize);
        if (gov === null) return;
        return ctx.response.json(await gov.runReliability(optionalRange(ctx)));
      });

      // ── Model pricing CRUD — the console's Pricing panel reads and writes the same store the loop's
      // cost fold prices against (`#resolvePricing`), gated like every other cross-actor governance
      // surface. Always mounted: with no pricing store bound (`pricingStore: false`) both routes
      // answer `501`, so a client can tell "not configured" apart from a missing route.
      {
        const pricing = () => this.#pricingStore;
        const noPricing = (ctx: HttpContext) =>
          ctx.response.status(501).json({ message: 'no pricing store is configured' });

        // GET /agent/governance/pricing — every model's current per-1M rates.
        router.get(g('pricing'), async (ctx: HttpContext) => {
          const verdict = await this.#consoleVerdict(ctx, actorResolver, consoleAuthorize);
          if (verdict === null) return;
          const picked = this.#pickedApp(ctx, verdict.apps);
          if (picked === null) return ctx.response.status(404).json({ message: 'unknown app' });
          if (picked !== undefined) {
            return this.#onApp(ctx, picked, async (app) =>
              app.pricing === undefined
                ? noPricing(ctx)
                : ctx.response.json((await app.pricing.listCurrentPrices()).map(toModelPriceDto)),
            );
          }
          const currentPricing = pricing();
          if (currentPricing === undefined) return noPricing(ctx);
          return ctx.response.json((await currentPricing.listCurrentPrices()).map(toModelPriceDto));
        });

        // POST /agent/governance/pricing — upsert one model's rate (atomic supersede; see
        // `AgentPricingStore.upsertModelPrice`). Body: `{modelId, inputPricePer1m, outputPricePer1m,
        // cacheWritePricePer1m?, cacheReadPricePer1m?}`.
        router.post(g('pricing'), async (ctx: HttpContext) => {
          const verdict = await this.#consoleVerdict(ctx, actorResolver, consoleAuthorize);
          if (verdict === null) return;
          const picked = this.#pickedApp(ctx, verdict.apps);
          if (picked === null) return ctx.response.status(404).json({ message: 'unknown app' });
          if (picked === undefined && pricing() === undefined) return noPricing(ctx);
          // The viewer's grant (authorize's `capabilities` / `access`) applies here as on another app.
          if (!viewerConsoleCapabilities(verdict).includes(PRICING_WRITE)) {
            return ctx.response.status(403).json({
              error: 'forbidden',
              message: `the viewer lacks ${PRICING_WRITE}`,
            });
          }
          const price = parseModelPriceInput(ctx.request.body());
          if (price === null) {
            return ctx.response.status(400).json({ message: `body must be ${PRICE_INPUT_SHAPE}` });
          }
          if (picked !== undefined) {
            // The price lives in that app's store, and is changed by that app.
            return this.#onApp(ctx, picked, async (app) => {
              await app.send(
                'upsertPrice',
                [price],
                await this.#consoleActorId(ctx, actorResolver, verdict.actor),
                viewerConsoleCapabilities(verdict),
              );
              return ctx.response.json({ ok: true });
            });
          }
          // Narrowed for the compiler: the no-store case answered above.
          const currentPricing = pricing();
          if (currentPricing === undefined) return noPricing(ctx);
          await currentPricing.upsertModelPrice(price);
          return ctx.response.json({ ok: true });
        });
      }

      // ── Structured Memory Governance (/agent/governance/memory/*) ────────────────────────────
      {
        const memHandlers = createGovernanceMemoryHandlers(service.memory);
        const resolveMemoryTenant = (
          ctx: HttpContext,
          verdict: { tenants?: ConsoleTenants },
        ): { ok: true; tenantId?: string | null | undefined } | { ok: false } => {
          const scope = this.#consoleTenants(ctx, verdict.tenants);
          if (scope.forged) return { ok: false };
          const raw = ctx.request.input('tenant');
          if (typeof raw === 'string' && raw.trim()) return { ok: true, tenantId: raw.trim() };
          if (this.#tenancy.enabled && scope.scope?.tenants && scope.scope.tenants.length === 1) {
            return { ok: true, tenantId: scope.scope.tenants[0] };
          }
          return { ok: true };
        };

        // GET /agent/governance/memory/banks
        router.get(g('memory/banks'), async (ctx: HttpContext) => {
          const verdict = await this.#consoleVerdict(ctx, actorResolver, consoleAuthorize);
          if (verdict === null) return;
          const tenant = resolveMemoryTenant(ctx, verdict);
          if (!tenant.ok) return ctx.response.json({ banks: [] });
          const res = await memHandlers.listBanks(
            tenant.tenantId !== undefined ? { tenantId: tenant.tenantId } : {},
          );
          return ctx.response.status(res.status).json(res.body);
        });

        // POST /agent/governance/memory/banks
        router.post(g('memory/banks'), async (ctx: HttpContext) => {
          const verdict = await this.#consoleVerdict(ctx, actorResolver, consoleAuthorize);
          if (verdict === null) return;
          const res = await memHandlers.upsertBank(ctx.request.body());
          return ctx.response.status(res.status).json(res.body);
        });

        // DELETE /agent/governance/memory/banks/:bankId
        router.delete(g('memory/banks/:bankId'), async (ctx: HttpContext) => {
          const verdict = await this.#consoleVerdict(ctx, actorResolver, consoleAuthorize);
          if (verdict === null) return;
          const tenant = resolveMemoryTenant(ctx, verdict);
          if (!tenant.ok)
            return ctx.response.status(404).json({ message: 'memory bank not found' });
          const res = await memHandlers.purgeBank(ctx.params.bankId, tenant.tenantId);
          return ctx.response.status(res.status).json(res.body);
        });

        // GET /agent/governance/memory/banks/:bankId/units
        router.get(g('memory/banks/:bankId/units'), async (ctx: HttpContext) => {
          const verdict = await this.#consoleVerdict(ctx, actorResolver, consoleAuthorize);
          if (verdict === null) return;
          const tenant = resolveMemoryTenant(ctx, verdict);
          if (!tenant.ok)
            return ctx.response.json({ bankId: ctx.params.bankId, total: 0, items: [] });
          const res = await memHandlers.listUnits(ctx.params.bankId, {
            ...(tenant.tenantId !== undefined ? { tenantId: tenant.tenantId } : {}),
            kind: ctx.request.input('kind'),
            includeSuperseded: ctx.request.input('includeSuperseded'),
            q: ctx.request.input('q'),
            limit: ctx.request.input('limit'),
            offset: ctx.request.input('offset'),
          });
          return ctx.response.status(res.status).json(res.body);
        });

        // DELETE /agent/governance/memory/banks/:bankId/units/:unitId
        router.delete(g('memory/banks/:bankId/units/:unitId'), async (ctx: HttpContext) => {
          const verdict = await this.#consoleVerdict(ctx, actorResolver, consoleAuthorize);
          if (verdict === null) return;
          const tenant = resolveMemoryTenant(ctx, verdict);
          if (!tenant.ok)
            return ctx.response.status(404).json({ message: 'memory unit not found' });
          const res = await memHandlers.deleteUnit(
            ctx.params.bankId,
            ctx.params.unitId,
            tenant.tenantId,
          );
          return ctx.response.status(res.status).json(res.body);
        });

        // GET /agent/governance/memory/banks/:bankId/entities
        router.get(g('memory/banks/:bankId/entities'), async (ctx: HttpContext) => {
          const verdict = await this.#consoleVerdict(ctx, actorResolver, consoleAuthorize);
          if (verdict === null) return;
          const tenant = resolveMemoryTenant(ctx, verdict);
          if (!tenant.ok) return ctx.response.json({ bankId: ctx.params.bankId, entities: [] });
          const res = await memHandlers.listEntities(ctx.params.bankId, tenant.tenantId);
          return ctx.response.status(res.status).json(res.body);
        });

        // GET /agent/governance/memory/banks/:bankId/mental-models
        router.get(g('memory/banks/:bankId/mental-models'), async (ctx: HttpContext) => {
          const verdict = await this.#consoleVerdict(ctx, actorResolver, consoleAuthorize);
          if (verdict === null) return;
          const tenant = resolveMemoryTenant(ctx, verdict);
          if (!tenant.ok) return ctx.response.json({ bankId: ctx.params.bankId, mentalModels: [] });
          const res = await memHandlers.listMentalModels(ctx.params.bankId, tenant.tenantId);
          return ctx.response.status(res.status).json(res.body);
        });

        // POST /agent/governance/memory/banks/:bankId/recall
        router.post(g('memory/banks/:bankId/recall'), async (ctx: HttpContext) => {
          const verdict = await this.#consoleVerdict(ctx, actorResolver, consoleAuthorize);
          if (verdict === null) return;
          const tenant = resolveMemoryTenant(ctx, verdict);
          if (!tenant.ok)
            return ctx.response.status(404).json({ message: 'memory bank not found' });
          const res = await memHandlers.recallDebug(
            ctx.params.bankId,
            ctx.request.body(),
            tenant.tenantId,
          );
          return ctx.response.status(res.status).json(res.body);
        });

        // POST /agent/governance/memory/banks/:bankId/consolidate
        router.post(g('memory/banks/:bankId/consolidate'), async (ctx: HttpContext) => {
          const verdict = await this.#consoleVerdict(ctx, actorResolver, consoleAuthorize);
          if (verdict === null) return;
          const tenant = resolveMemoryTenant(ctx, verdict);
          if (!tenant.ok)
            return ctx.response.status(404).json({ message: 'memory bank not found' });
          const actorId = await this.#consoleActorId(ctx, actorResolver, verdict.actor);
          const res = await memHandlers.triggerConsolidate(
            ctx.params.bankId,
            ctx.request.body(),
            tenant.tenantId,
            actorId,
          );
          return ctx.response.status(res.status).json(res.body);
        });

        // POST /agent/governance/memory/banks/:bankId/reembed
        router.post(g('memory/banks/:bankId/reembed'), async (ctx: HttpContext) => {
          const verdict = await this.#consoleVerdict(ctx, actorResolver, consoleAuthorize);
          if (verdict === null) return;
          const tenant = resolveMemoryTenant(ctx, verdict);
          if (!tenant.ok)
            return ctx.response.status(404).json({ message: 'memory bank not found' });
          const res = await memHandlers.triggerReembed(ctx.params.bankId, tenant.tenantId);
          return ctx.response.status(res.status).json(res.body);
        });
      }
    }
  }

  /**
   * Resolve the actor; on failure reply 401 and return `null` so the handler short-circuits. A
   * resolver is contracted to THROW when it can't establish an identity, but a misbehaving custom
   * resolver that returns a nullish value instead is also treated as unauthorized (401) rather than
   * letting `undefined`/`null` reach the service as a fabricated actor.
   */
  async #resolveActor(ctx: HttpContext, actorResolver: ActorResolver) {
    try {
      const actor = await actorResolver.resolve(ctx);
      if (actor === null || actor === undefined) {
        ctx.response.status(401).json({ message: 'unauthorized', code: 'unauthorized' });
        return null;
      }
      return actor;
    } catch (error) {
      // The resolver's `.message` is meant for the developer wiring `actorResolver`, not the caller —
      // in production, every request here is untrusted by definition, so the detail stays server-side
      // (dev/test keeps it, matching `evaluateDashboardGate`/`evaluateGovernanceGate`'s `debug` knob).
      const debug = !this.app.inProduction;
      ctx.response.status(401).json({
        message: debug && error instanceof Error ? error.message : 'unauthorized',
        code: 'unauthorized',
      });
      return null;
    }
  }

  /**
   * The console's access check on a cross-actor governance route: `authorize` (when set) runs with
   * `ctx` and the actor, if one resolves; omitted, the route is open outside production and `403` in
   * production. A refusal answers JSON `{ error }` (or redirects a page navigation that got
   * `{ redirectTo }`), unless the hook already answered. Returns `true` to proceed.
   */
  /** The console gate's allowing verdict, or `null` after answering the refusal. */
  async #consoleVerdict(
    ctx: HttpContext,
    actorResolver: ActorResolver,
    consoleAuthorize: AgentConsoleAuthorize | undefined,
  ): Promise<{
    tenants?: ConsoleTenants;
    apps?: ConsoleTenants;
    actor?: Actor;
    access?: 'read' | 'write';
    capabilities?: string[];
  } | null> {
    const verdict = await evaluateDashboardGate(ctx, {
      actorResolver,
      authorize: consoleAuthorize,
      inProduction: this.app.inProduction,
      // A change (`POST /governance/pricing`, a federated approval) needs a write-level grant: an
      // `authorize` answering `access: 'read'` (e.g. `authorizeByToken`) only reads.
      action: requestAction(ctx),
    });
    if (!verdict.ok) {
      answerConsoleDenialJson(ctx, verdict);
      return null;
    }
    return {
      ...(verdict.tenants !== undefined ? { tenants: verdict.tenants } : {}),
      ...(verdict.apps !== undefined ? { apps: verdict.apps } : {}),
      ...(verdict.actor !== undefined ? { actor: verdict.actor } : {}),
      ...(verdict.access !== undefined ? { access: verdict.access } : {}),
      ...(verdict.capabilities !== undefined ? { capabilities: verdict.capabilities } : {}),
    };
  }

  /** What the console viewer may see under tenancy (`?tenant=` narrows it; a forged one is logged). */
  #consoleTenants(ctx: HttpContext, granted: ConsoleTenants | undefined) {
    const raw = ctx.request.input('tenant');
    const resolved = resolveConsoleTenantScope({
      granted,
      own: currentTenantFilter(this.#tenancy),
      selected: typeof raw === 'string' ? raw : undefined,
      nullRows: this.#tenancy.nullRows,
    });
    if (resolved.forged) {
      console.warn(
        `[@adonis-agora/agent] console: ?tenant=${JSON.stringify(String(raw)).slice(0, 80)} is outside the organizations this viewer may see; answered empty.`,
      );
    }
    return resolved;
  }

  /**
   * Run the console gate and return the governance read-model the viewer may read: the whole of it
   * with tenancy off, else a view scoped to the organizations `authorize` granted (or the viewer's
   * own), narrowed by `?tenant=`. `null` after answering a refusal (or a `501` when the read-model
   * cannot be scoped).
   */
  async #consoleView(
    ctx: HttpContext,
    actorResolver: ActorResolver,
    consoleAuthorize: AgentConsoleAuthorize | undefined,
  ): Promise<AgentGovernanceQueries | null> {
    const verdict = await this.#consoleVerdict(ctx, actorResolver, consoleAuthorize);
    if (verdict === null) return null;
    // The federated console: another app's governance tables, read as they are (its own tenancy is
    // not this app's).
    const picked = this.#pickedApp(ctx, verdict.apps);
    if (picked === null) {
      ctx.response.status(404).json({ message: 'unknown app', error: 'unknown app' });
      return null;
    }
    if (picked !== undefined) {
      const other = await this.#onApp(ctx, picked, async (app) => app.governance);
      return (other as AgentGovernanceQueries | undefined) ?? null;
    }
    const governance = this.#governance;
    if (governance === undefined) {
      ctx.response
        .status(501)
        .json({ error: 'not_configured', message: 'governanceQueries is off' });
      return null;
    }
    if (!this.#tenancy.enabled) return governance;
    const { scope } = this.#consoleTenants(ctx, verdict.tenants);
    if (scope === undefined) return governance;
    const view = governance.forTenants?.(scope);
    if (view === undefined) {
      ctx.response.status(501).json({
        error: 'not_implemented',
        message:
          'The bound governance read-model cannot be scoped by organization (no forTenants); tenancy is on.',
      });
      return null;
    }
    return view;
  }

  async #consoleGate(
    ctx: HttpContext,
    actorResolver: ActorResolver,
    consoleAuthorize: AgentConsoleAuthorize | undefined,
  ): Promise<boolean> {
    const verdict = await evaluateDashboardGate(ctx, {
      actorResolver,
      authorize: consoleAuthorize,
      inProduction: this.app.inProduction,
    });
    if (!verdict.ok) {
      answerConsoleDenialJson(ctx, verdict);
      return false;
    }
    return true;
  }

  /**
   * Object-level authorization: assert the already-resolved `actor` may act on a per-actor resource
   * (a run or thread) whose owning ref is `ownerRef`. A caller may act on a resource it OWNS; a
   * cross-actor caller is allowed only when it passes the console's `authorize` (the app's "may act
   * across actors" seam — so with no `authorize` configured, ownership is strict). Replies
   * `404` (unknown resource — never confirms an id the caller doesn't own) or `403` (not owner, not
   * privileged) and returns `false`; returns `true` to proceed. Decision core is the router-free
   * {@link evaluateOwnership}.
   */
  async #assertOwner(
    ctx: HttpContext,
    actor: Actor,
    ownerRef: string | null,
    kind: 'run' | 'thread',
    consoleAuthorize: AgentConsoleAuthorize | undefined,
  ): Promise<boolean> {
    const privileged = (await this.#privileged(ctx, actor, consoleAuthorize)) === true;
    const verdict = evaluateOwnership(actor.id, ownerRef, privileged);
    if (!verdict.ok) {
      const error = verdict.status === 404 ? `${kind} not found` : 'forbidden';
      ctx.response.status(verdict.status).json({ message: error });
      return false;
    }
    return true;
  }

  /**
   * Answers addressed at a tool call that is waiting for an approve/reject are a `409`, not a `500`:
   * nothing is broken, the caller sent the wrong kind of reply for that call. The run is left parked
   * on the approval it was always waiting for, rather than recording a decision nobody made.
   */
  /**
   * The run a HITL decision addresses. `runId` is optional on the body: the shared React client
   * (`@dudousxd/nestjs-agent-react`) names the call alone, since a tool call id is unique. Absent, it
   * is read off the call's own row; an unknown call answers `404` and returns `null`. A supplied
   * `runId` is trusted only as far as the owner check that follows it, exactly as before.
   */
  async #runOfToolCall(
    ctx: HttpContext,
    service: AgentService,
    body: { runId?: string; toolCallId?: string },
  ): Promise<string | null> {
    if (typeof body.runId === 'string' && body.runId.length > 0) return body.runId;
    const runId =
      typeof body.toolCallId === 'string' ? await service.toolCallRun(body.toolCallId) : null;
    if (runId === null) {
      ctx.response.notFound({ message: 'Unknown tool call.' });
      return null;
    }
    return runId;
  }

  /**
   * May `actor` settle this call, and is it still open? {@link decisionRefusal} — the rules the
   * approve/reject routes and the CLI share — answered here when it refuses (the protocol adapters'
   * `mayDecide`).
   */
  async #mayDecide(
    ctx: HttpContext,
    service: AgentService,
    actor: Actor,
    runId: string,
    toolCallId: string,
    consoleAuthorize: AgentConsoleAuthorize | undefined,
  ): Promise<boolean> {
    let lacks: string | undefined;
    const refusal = await decisionRefusal(service, {
      actor,
      runId,
      toolCallId,
      privileged: async () => {
        const verdict = await this.#privileged(ctx, actor, consoleAuthorize, DECIDE);
        if (verdict === 'lacks') lacks = DECIDE;
        return verdict === true;
      },
    });
    if (refusal === null) return true;
    ctx.response.status(refusal.status).json({
      message:
        refusal.status === 403 && lacks !== undefined
          ? `the viewer lacks ${lacks}`
          : refusal.message,
    });
    return false;
  }

  /**
   * May `actor` act across actors? It passes the console's `authorize` (none configured → no). With
   * `capability`, the viewer's grant must also hold it (`'lacks'` when `authorize` narrowed it away:
   * the same rule as for another app's console, applied to this one).
   */
  async #privileged(
    ctx: HttpContext,
    actor: Actor,
    consoleAuthorize: AgentConsoleAuthorize | undefined,
    capability?: string,
  ): Promise<boolean | 'lacks'> {
    if (consoleAuthorize === undefined) return false;
    const verdict = await evaluateGovernanceGate(
      actor,
      ctx,
      consoleAuthorize,
      !this.app.inProduction,
      requestAction(ctx),
    );
    if (!verdict.ok) return false;
    if (capability !== undefined && !viewerConsoleCapabilities(verdict).includes(capability)) {
      return 'lacks';
    }
    return true;
  }

  /**
   * Deliver an approve/reject through {@link decideToolCall} — the HITL rules the CLI shares — and
   * answer it: `{ ok: true }`, or the refusal's status. A cross-actor caller counts as privileged
   * when it passes the console's `authorize` (the ownership check of {@link #assertOwner}).
   */
  /**
   * Who acts in the federated console, for the owning app's log and records: the actor the gate
   * resolved, else the resolver's answer, else `undefined` (the owning app logs `unknown`).
   */
  async #consoleActorId(
    ctx: HttpContext,
    actorResolver: ActorResolver,
    resolved: Actor | undefined,
  ): Promise<string | undefined> {
    if (resolved !== undefined) return resolved.id;
    try {
      return (await actorResolver.resolve(ctx))?.id;
    } catch {
      return undefined;
    }
  }

  /** The `?app=` of a request, when the console has other apps and one is named. */
  #appParam(ctx: HttpContext): string | undefined {
    if (Object.keys(this.#federatedApps).length === 0) return undefined;
    const picked = (ctx.request.qs() as { app?: unknown }).app;
    return typeof picked === 'string' && picked !== '' ? picked : undefined;
  }

  /**
   * Settle another app's pending tool call from the federated console: the console's `authorize`
   * decides who may (as for every cross-actor console action), and that app runs the decision.
   */
  async #decideOnApp(
    ctx: HttpContext,
    actorResolver: ActorResolver,
    consoleAuthorize: AgentConsoleAuthorize | undefined,
    kind: 'approve' | 'reject',
  ): Promise<unknown> {
    const verdict = await this.#consoleVerdict(ctx, actorResolver, consoleAuthorize);
    if (verdict === null) return;
    const picked = this.#pickedApp(ctx, verdict.apps);
    if (picked === null || picked === undefined) {
      return ctx.response.status(404).json({ message: 'unknown app' });
    }
    if (!viewerConsoleCapabilities(verdict).includes(DECIDE)) {
      return ctx.response
        .status(403)
        .json({ error: 'forbidden', message: `the viewer lacks ${DECIDE}` });
    }
    const body = (ctx.request.body() ?? {}) as {
      runId?: unknown;
      toolCallId?: unknown;
      reason?: unknown;
      remember?: unknown;
      via?: unknown;
    };
    if (typeof body.toolCallId !== 'string' || body.toolCallId === '') {
      return ctx.response.badRequest({ message: 'toolCallId is required' });
    }
    const via = decisionVia(body.via);
    const remember = kind === 'approve' ? decisionRemember(body.remember) : undefined;
    if (via === null || remember === null) {
      return ctx.response.badRequest({
        message: `remember must be a boolean and via a string of 1-${MAX_VIA_LENGTH} characters`,
      });
    }
    const decision =
      kind === 'approve'
        ? {
            kind,
            ...(remember !== undefined ? { remember } : {}),
            ...(via !== undefined ? { via } : {}),
          }
        : {
            kind,
            ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
            ...(via !== undefined ? { via } : {}),
          };
    const toolCallId = body.toolCallId;
    const by = await this.#consoleActorId(ctx, actorResolver, verdict.actor);
    return this.#onApp(ctx, picked, async (app) => {
      await app.send(
        'decide',
        [
          {
            toolCallId,
            ...(typeof body.runId === 'string' && body.runId !== '' ? { runId: body.runId } : {}),
            decision,
          },
        ],
        by,
        viewerConsoleCapabilities(verdict),
      );
      return ctx.response.json({ ok: true });
    });
  }

  async #decide(
    ctx: HttpContext,
    service: AgentService,
    actor: Actor,
    body: { runId?: string; toolCallId: string },
    consoleAuthorize: AgentConsoleAuthorize | undefined,
    decision: ToolCallDecision,
  ): Promise<void> {
    let lacks: string | undefined;
    const outcome = await decideToolCall(service, {
      actor,
      toolCallId: body.toolCallId,
      runId: body.runId,
      decision,
      privileged: async () => {
        const verdict = await this.#privileged(ctx, actor, consoleAuthorize, DECIDE);
        if (verdict === 'lacks') lacks = DECIDE;
        return verdict === true;
      },
    });
    if (outcome.ok) return ctx.response.json({ ok: true });
    const { status, code } = outcome.refusal;
    const message =
      status === 403 && lacks !== undefined ? `the viewer lacks ${lacks}` : outcome.refusal.message;
    ctx.response.status(status).json({ message, ...(code !== undefined ? { code } : {}) });
  }

  /** A refused queue request: the error's own status, as `{ message, code? }`. */
  #refuseQueue(ctx: HttpContext, error: ChatQueueError): void {
    ctx.response
      .status(error.status)
      .json({ message: error.message, ...(error.code !== undefined ? { code: error.code } : {}) });
  }

  /** Answer a queue route: the service's result, or the refusal it threw. */
  async #queueAnswer(ctx: HttpContext, work: () => Promise<unknown>): Promise<void> {
    try {
      ctx.response.json(await work());
    } catch (error) {
      if (error instanceof ChatQueueError) {
        return this.#refuseQueue(ctx, error);
      }
      if (error instanceof AttachmentRefusedError) {
        ctx.response.status(error.status).json({ message: error.message });
        return;
      }
      throw error;
    }
  }

  /** The `:id` thread once the caller is shown to own it; `null` after replying 401/403/404. */
  async #ownedThread(
    ctx: HttpContext,
    service: AgentService,
    actorResolver: ActorResolver,
    consoleAuthorize: AgentConsoleAuthorize | undefined,
  ): Promise<string | null> {
    const actor = await this.#resolveActor(ctx, actorResolver);
    if (actor === null) return null;
    const threadId = String(ctx.params.id);
    const owner = await service.threadOwner(threadId);
    return (await this.#assertOwner(ctx, actor, owner, 'thread', consoleAuthorize))
      ? threadId
      : null;
  }

  /**
   * Does `actor` own the thread a queued message waits on? Replies `404` for a message that does
   * not exist (or a store without a queue answers `501`), `403` for another actor's.
   */
  async #ownsQueuedMessage(
    ctx: HttpContext,
    service: AgentService,
    actor: Actor,
    messageId: string,
    consoleAuthorize: AgentConsoleAuthorize | undefined,
  ): Promise<boolean> {
    let threadId: string | null;
    try {
      threadId = await service.queuedMessageThread(messageId);
    } catch (error) {
      if (error instanceof ChatQueueError) {
        this.#refuseQueue(ctx, error);
        return false;
      }
      throw error;
    }
    if (threadId === null) {
      ctx.response.notFound({ message: `queued message ${messageId} not found` });
      return false;
    }
    const owner = await service.threadOwner(threadId);
    return this.#assertOwner(ctx, actor, owner, 'thread', consoleAuthorize);
  }

  /** The default `onPresentationError`: a warning on the app's logger (none bound → `undefined`). */
  async #logPresentationErrors(): Promise<PresentationErrorHandler | undefined> {
    if (!this.app.container.hasBinding('logger')) return undefined;
    const logger = await this.app.container.make('logger');
    return (error, details) => {
      logger.warn(
        { err: error, ...details },
        'Tool presentation failed after successful execution',
      );
    };
  }

  #conflictOnMismatch(ctx: HttpContext, error: unknown): void {
    // The run the decision was for has ended: nothing is waiting for it (`409 run_not_active`).
    if (error instanceof RunNotActiveError) {
      ctx.response.conflict({ code: error.code, message: error.message });
      return;
    }
    if (!(error instanceof HumanReplyMismatchError)) {
      throw error;
    }
    ctx.response.conflict({ message: error.message });
  }

  /**
   * Answer a refused send — an attachment, a model, a busy thread, an exhausted budget — the way
   * `POST <path>/chat` does. `false` for an error that is none of those (the caller rethrows).
   */
  #refuseSend(ctx: HttpContext, error: unknown): boolean {
    if (error instanceof ActionProposalServiceError) {
      ctx.response.status(error.status).json({ message: error.message });
      return true;
    }
    if (error instanceof AttachmentRefusedError) {
      ctx.response.status(error.status).json({ message: error.message });
      return true;
    }
    if (error instanceof ModelNotAllowedError) {
      ctx.response.badRequest({ message: error.message, code: 'model_not_allowed' });
      return true;
    }
    if (error instanceof PersonaNotFoundError) {
      ctx.response.badRequest({ message: error.message, code: error.code });
      return true;
    }
    if (error instanceof ChatQueueError) {
      this.#refuseQueue(ctx, error);
      return true;
    }
    if (error instanceof QuotaBlockedError) {
      ctx.response.status(429).json({
        code: 'quota_exceeded',
        period: error.period,
        message: error.message,
      });
      return true;
    }
    return false;
  }

  /**
   * Pipe the run's live token stream to the client as SSE: `event: meta` (runId/threadId), the run's
   * frames, then `event: done`. Sets the `X-Agent-Run-Id` / `X-Agent-Thread-Id` headers. Writes the
   * raw Node response directly (Adonis has no SSE helper) and ends only on stream completion — the
   * sink closes on run finish, not on suspend.
   *
   * The sink carries typed `StreamFrame`s; each becomes the `AgentStreamEvent`s it stands for
   * (`AgentSseEncoder`, the protocol shared with `@dudousxd/nestjs-agent`), and a failure ends the
   * stream with `event: error` instead of `done`.
   */
  async #pipe(
    ctx: HttpContext,
    service: AgentService,
    runId: string,
    threadId?: string,
    after = 0,
  ): Promise<void> {
    const raw = ctx.response.response;
    const headers: Record<string, string> = {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Agent-Run-Id': runId,
      // Validated at the door; checked again here so no store-supplied id reaches `writeHead` raw.
      ...(isValidThreadId(threadId) ? { 'X-Agent-Thread-Id': threadId } : {}),
    };
    // Headers the request already set on Adonis's response (the anonymous identity cookie, a
    // session) — `writeHead` on the raw response would otherwise skip them.
    const pending = ctx.response.getHeaders();
    for (const [name, value] of Object.entries(pending)) {
      if (value !== undefined && !(name in headers))
        raw.setHeader(name, value as string | string[]);
    }
    raw.writeHead(200, headers);
    raw.write(`event: meta\ndata: ${JSON.stringify({ runId, threadId })}\n\n`);
    const encoder = new AgentSseEncoder(after);
    for await (const frame of untilClosed(raw, service.subscribe(runId))) {
      const text = encoder.encode(frame);
      if (text.length > 0) raw.write(text);
    }
    raw.write(encoder.close());
    raw.end();
  }
}

/** The resumable half of an attachment store, when it has one — what the tus routes call. */
interface ResumableAttachmentStaging {
  beginUpload(input: {
    actor: Actor;
    filename: string;
    contentType: string;
    size: number;
  }): Promise<unknown>;
  completeUpload(input: { actor: Actor; mediaId: string }): Promise<unknown | null>;
  discard(input: { actor: Actor; mediaId: string }): Promise<boolean>;
}

/**
 * The store's resumable methods, only when it has all three AND declares itself resumable — a
 * `MediaAttachmentStaging` over a media library without `uploads.resumable` has the methods but
 * would answer every one with a 501.
 */
function resumableStaging(
  staging: AttachmentStagingStore | undefined,
): ResumableAttachmentStaging | undefined {
  const candidate = staging as Partial<ResumableAttachmentStaging> | undefined;
  if (
    typeof candidate?.beginUpload !== 'function' ||
    typeof candidate.completeUpload !== 'function' ||
    typeof candidate.discard !== 'function' ||
    staging?.describe?.().upload !== 'resumable'
  ) {
    return undefined;
  }
  return candidate as ResumableAttachmentStaging;
}

/**
 * Config fields whose wiring is created once at boot (routes, runner/engine, store/sink, identity,
 * attachments, genui/mcp, workers). `reload()` refuses a change to any of them; every other field
 * is rebuilt by the provider and swapped in place.
 */
const BOOT_ONLY_CONFIG_FIELDS: ReadonlyArray<keyof AgentConfig> = [
  'path',
  'actorResolver',
  'actorDirectory',
  'adapters',
  'engine',
  'durable',
  'store',
  'stores',
  'schema',
  'sink',
  'quota',
  'tenancy',
  'accountConsole',
  'attachments',
  'retriever',
  'defaultRoles',
  'genui',
  'mcpServers',
  'memoryEngine',
  'actionApprovalMode',
  'backgroundActorResolver',
  'actionProposalWorker',
  'dashboard',
  'consoleCommands',
  'emitDiagnostics',
];

/** Structural normalization for comparing boot-only config values across configProvider resolves. */
function normalizedConfigValue(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'function') {
    const descriptor = factoryDescriptorOf(value);
    const stack = stackUsesOf(value);
    return {
      $fn: String(value),
      ...(descriptor !== undefined ? { $descriptor: descriptor } : {}),
      ...(stack.length > 0 ? { $stack: stack } : {}),
    };
  }
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((entry) => normalizedConfigValue(entry, seen));
  if (value instanceof Date) return { $date: value.toISOString() };
  if (value instanceof RegExp) return { $regexp: String(value) };
  const constructorName = (value as { constructor?: { name?: string } }).constructor?.name;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    out[key] = normalizedConfigValue((value as Record<string, unknown>)[key], seen);
  }
  return constructorName !== undefined && constructorName !== 'Object'
    ? { $ctor: constructorName, ...out }
    : out;
}

function configFingerprint(value: unknown): string {
  return JSON.stringify(normalizedConfigValue(value, new WeakSet<object>()));
}

/**
 * Did a config factory field change between two resolutions? Reference equality for instances and
 * custom functions, plus built-in factory descriptors so a `configProvider` re-creating
 * `pricingStores.lucid({...})` on every resolve compares equal when its options did not change.
 */
function sameFactoryValue(previous: unknown, next: unknown): boolean {
  if (previous === next) return true;
  if (typeof previous === 'function' && typeof next === 'function') {
    const before = factoryDescriptorOf(previous);
    const after = factoryDescriptorOf(next);
    return before !== undefined && before === after;
  }
  return false;
}

/** Copy the resolved provider's LLM uses onto the `model` thunk the config holds. */
function describeModelThunk(configured: AgentConfig['model'], model: ModelProvider): void {
  if (typeof configured !== 'function') return;
  const uses = modelProviderUses(model);
  if (uses.length > 0) describeStackUse(configured, uses);
}

/**
 * What a console request intends, for `authorize`: a `GET`/`HEAD`/`OPTIONS` reads, anything else
 * changes something (and needs a write-level grant).
 */
function requestAction(ctx: HttpContext): 'read' | 'write' {
  const method = (ctx.request as { method?: () => string } | undefined)?.method?.();
  return method === undefined || ['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())
    ? 'read'
    : 'write';
}

/**
 * The viewer capabilities the console sends with an action to another app (§4b of the Agora
 * contract): what `authorize` returned, narrowed to the agent's console set, or the full set when it
 * returned none. A read-level grant (`access: 'read'`) carries no write capability.
 */
function viewerConsoleCapabilities(verdict: {
  access?: 'read' | 'write';
  capabilities?: string[];
}): string[] {
  if (verdict.access === 'read') return [];
  return agentConsoleCapabilities(verdict.capabilities);
}

const DECIDE = AGENT_CONSOLE_SCOPES.decide;
const PRICING_WRITE = AGENT_CONSOLE_SCOPES.pricingWrite;
