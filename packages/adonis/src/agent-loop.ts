import { turnChannel } from './genui/channels.js';
import { GenuiTurnTelemetry, observeGenuiFrames } from './genui-telemetry.js';
import { DEFAULT_REFUSAL_REASON } from './refusal.js';
import { rollupRunTimings, toolsWallClockMs } from './run-timings.js';
import { observeFirstText } from './turn-timing.js';
import { usageAttribution } from './usage-attribution.js';
import { recordUsageRow } from './usage-ledger.js';

export { DEFAULT_REFUSAL_REASON } from './refusal.js';

import { createHash } from 'node:crypto';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { resolveActionProposalApproval } from './action-proposal-approval.js';
import { prepareActionProposal } from './action-proposal-preparation.js';
import { type ActionApprovalMode, actionProposalReceipt } from './action-proposal-receipt.js';
import { danglingToolCallIds, settleDanglingToolCalls } from './dangling-tool-calls.js';
import {
  type DetachedDelegationReceipt,
  detachedDelivered,
  detachedStarted,
} from './delegation.js';
import {
  type AgentRunContext,
  publishAgentDelegated,
  publishAgentMessage,
  publishAgentRetrieved,
  publishAgentRunCancelled,
  publishAgentRunFailed,
  publishAgentRunFinished,
  publishAgentRunStarted,
  publishAgentToolCall,
  publishAgentToolRetry,
  spannedAgent,
  timedSpan,
} from './diagnostics.js';
import {
  type AgentIntake,
  ASK_TOOL_NAME,
  askInputSchema,
  askToolDefinition,
  DEFAULT_INTAKE_PREAMBLE,
  type ElicitationReply,
  type ElicitationRequest,
  type HumanReply,
  isHumanDecision,
  normalizeElicitationReply,
  settleElicitation,
} from './elicitation.js';
import { renderHistorySummary } from './history-window.js';
import { tailOf } from './memory/extraction.js';
import { formatRecallBlock } from './memory/memory-service.js';
import { documentPartId } from './memory/scope-tags.js';
import {
  buildMemoryBlock,
  type MemoryConfig,
  type MemoryDigest,
  type MemoryRecord,
  offerMemories,
  REMEMBER_TOOL_NAME,
  rememberInputSchema,
  rememberToolDefinition,
  writeMemory,
} from './memory.js';
import { type MessageTimestampsConfig, messageTimestampLabeller } from './message-timestamps.js';
import {
  channelChoiceLimits,
  createNegotiatedUiCollector,
  type ResolveToolUiCatalog,
  type ToolUiChannelGuide,
  withDelivered,
} from './negotiated-tool-ui.js';
import { personaFromTurn } from './personas.js';
import { resolveUsageCost } from './pricing/resolve.js';
import {
  createFrameBuffer,
  createIncrementalGate,
  type GateRejection,
  gateTail,
  releaseGatedFrames,
  resolveGateLookback,
  resolveOutputGateMode,
  runInputProcessors,
  runOutputProcessors,
} from './processors.js';
import { isReplayIntegrityError } from './replay-integrity.js';
import {
  buildSkillsBlock,
  loadSkill,
  offerSkills,
  SKILL_TOOL_NAME,
  type SkillContext,
  type SkillOffer,
  type SkillsConfig,
  skillInputSchema,
  skillToolDefinition,
} from './skills.js';
import type {
  ActionProposalStore,
  ActionProposalSupersessionStore,
} from './spi/action-proposal-store.js';
import type { AgentStore, RunStepTiming, ThreadTurnReader } from './spi/agent-store.js';
import { type ApprovalPolicy, DefaultApprovalPolicy } from './spi/approval-policy.js';
import type { AttachmentStagingStore } from './spi/attachment-staging.js';
import type { HistoryWindow, HistoryWindowContext } from './spi/history-window.js';
import { withSelectedModel } from './spi/model-catalog.js';
import type { ModelProvider, ModelTurnResult } from './spi/model-provider.js';
import {
  type AgentPricingStore,
  type CurrentModelPrice,
  estimateCost,
  resolveModelPrice,
} from './spi/pricing-store.js';
import {
  type InputProcessor,
  type OutputProcessor,
  OutputRejectedError,
  type ProcessedPrompt,
  type ProcessorContext,
} from './spi/processors.js';
import type { QuotaStore } from './spi/quota-store.js';
import type { Passage, RetrievalResult, RetrieveOptions, Retriever } from './spi/retriever.js';
import type { RolesPolicy } from './spi/roles-policy.js';
import type { SinkWriter, StreamFrame } from './spi/token-stream-sink.js';
import type {
  AiToolCtx,
  PresentationErrorDetails,
  PresentationErrorHandler,
  ToolPreflightResult,
} from './spi/tool.js';
import type { AgentStreamErrorCode, AgentStreamEvent, AgentUiComponent } from './stream-events.js';
import {
  DEFAULT_STRUCTURED_OUTPUT_INSTRUCTION,
  repairInstruction,
  StructuredOutputError,
  validateStructured,
} from './structured-output.js';
import {
  previewToolInputs,
  type ShownPreview,
  withdrawPreviewFrame,
} from './tool-input-preview.js';
import { fillToolConfirmation, resolveToolConfirmation } from './tool-presentation.js';
import {
  ToolForbiddenError,
  ToolInputInvalidError,
  ToolPreflightDeniedError,
  type ToolRegistry,
} from './tool-registry.js';
import { invokeWithTransientRetry, type ToolTransientRetrySetting } from './tool-retry.js';
import {
  createNoopEmitUi,
  escapeUnsafeToolUiText,
  mergeUi,
  unwrapToolStepOutput,
  wrapToolStepOutput,
} from './tool-ui.js';
import { observeTurnFrames, withTurnFrames } from './turn-frames.js';
import type {
  Actor,
  AgentRunInput,
  Decision,
  MessageUsage,
  ModelMessage,
  Persona,
  PromptBuilder,
  PromptContext,
  StoredMessage,
  ToolCallRequest,
  ToolDefinition,
  ToolKind,
  ToolResult,
  ToolSpec,
  TurnPersona,
} from './types.js';

export interface AgentLoopDeps<TOutput = unknown> {
  actionApprovalMode?: ActionApprovalMode;
  resolveUiCatalog?: ResolveToolUiCatalog;
  /**
   * genui `channels`: on a channel the server draws for (WhatsApp, Telegram, email), a prompt block
   * saying how each component reaches the user there, and — on each tool result that pushed UI —
   * `delivered`, what the user actually received. Undefined → neither.
   */
  uiChannelGuide?: ToolUiChannelGuide;
  /** Where a tool's failed `present` is reported, with the call's ids. Undefined → a console warning. */
  onPresentationError?: PresentationErrorHandler;
  model: ModelProvider;
  store: AgentStore;
  /** Re-mints the url of attachments recorded in old messages, inside `load:thread`. */
  attachments?: AttachmentStagingStore;
  registry: ToolRegistry;
  rolesPolicy: RolesPolicy;
  /**
   * Who has to approve an `action` call, and for how long the request stays open. Undefined →
   * {@link DefaultApprovalPolicy}: the requester, with no expiry — the behaviour before the SPI.
   */
  approvalPolicy?: ApprovalPolicy;
  quota?: QuotaStore;
  /**
   * Prices each step's token usage into `usage.costUsd` on the persisted assistant message. The
   * current price list is fetched ONCE per run (not per step) and reused for every step's estimate.
   * Undefined → `costUsd` is always `null` (never a fabricated `0`). A provider-reported cost always
   * wins over the estimate.
   */
  pricingStore?: AgentPricingStore;
  /**
   * Fallback accounting label when the provider's turn result doesn't report a `modelId`. The loop
   * sets it to the turn's model (`AgentRunInput.model`) when the run has one. Optional — a provider
   * that reports its own model makes this unnecessary.
   */
  modelId?: string;
  /**
   * The model a delegation to `target` runs on — the target agent's own model resolution (its
   * configured `model`, or its catalog lock), never this turn's. Resolved inside the delegation's
   * `persist:toolcall` checkpoint, so a replay starts the child on the model the first attempt
   * chose. Throwing refuses the delegation (the model reads the error as the tool result).
   * Undefined, or answering `undefined` → the child runs on the provider's default.
   */
  resolveDelegateModel?: (actor: Actor, target: string) => Promise<string | undefined>;
  /** Pre-computed (YYYY-MM-DD) so the loop body stays deterministic under durable replay. */
  day: string;
  /** The agent's base prompt. A flat string, or a {@link PromptBuilder} resolved per turn. */
  systemPrompt: string | PromptBuilder;
  maxSteps?: number;
  /** Optional host handle threaded to tool ctx (e.g. an ORM EntityManager). */
  host?: unknown;
  /** Agent-level tool allow-list (intersected with the persona's). Undefined → all tools. */
  toolAllowList?: string[];
  /**
   * The agent's personas, by id. Read ONLY when the run names one by id (`AgentRunInput.persona`),
   * and then only once, inside the `persona:resolve` checkpoint — so a replay runs under the persona
   * the turn started with even after this changed. Undefined → no personas.
   */
  personas?: ReadonlyMap<string, Persona>;
  /**
   * How many agent→agent delegations deep a chain may go. Defaults to {@link MAX_DELEGATION_DEPTH}.
   *
   * The backstop for a chain that is merely LONG; a chain going in circles is caught by
   * {@link maxAgentAppearances} instead, and named as such.
   */
  maxDelegationDepth?: number;
  /**
   * How many times one agent may appear on a single delegation chain. Defaults to
   * {@link DEFAULT_MAX_AGENT_APPEARANCES}. It counts APPEARANCES, so 2 admits exactly one
   * deliberate return to an earlier agent.
   */
  maxAgentAppearances?: number;
  /**
   * Enables always-on ("inject") RAG: before the turn, retrieve passages for the user message and fold
   * them into the system prompt. Its presence IS inject mode (a retriever wired as a `read` tool for
   * agentic retrieval sets nothing here). Retrieval runs inside `hooks.step` so durable replay reuses
   * the same passages deterministically. Undefined → no injection (unchanged behavior).
   */
  retriever?: Retriever;
  /** How many passages inject-mode retrieval requests. Undefined → 5. */
  retrievalTopK?: number;
  /**
   * Derives the metadata filter applied to inject-mode RAG retrieval, from the run's actor.
   * Without it, retrieval is UNSCOPED: every passage in the corpus is eligible for every actor's
   * system prompt. Any deployment sharing one corpus across tenants must set this. The returned
   * object is passed verbatim as `RetrieveOptions.filter` and is interpreted by the store (see the
   * `audience` ACL pattern in docs/retrieval/rag.mdx). A throwing hook fails the turn rather than
   * falling back to unfiltered retrieval — a filter that fails open is worse than no filter.
   */
  retrievalFilter?: (actor: Actor) => Record<string, unknown>;
  /**
   * Retries a tool's own invocation, in place, when it throws a classified-transient error (a DB
   * deadlock, a lock-wait timeout, a serialization failure — see {@link isTransientToolError}) —
   * never a new durable step/checkpoint, just repeated attempts inside the same `tool:<call.id>` step
   * body (so a durable replay reuses the memoized successful result and side effects run once).
   * Default ON (`{ attempts: 2, backoffMs: 150 }` with the default classifier) when undefined; set
   * `{ classify }` to widen/narrow which errors count as transient, or `false` to disable entirely. A
   * tool's other (non-transient) failures are unaffected — they remain a one-shot business outcome.
   */
  toolTransientRetry?: ToolTransientRetrySetting;
  /**
   * Bounds how much of the persisted thread rides into the model call each turn. Undefined → the
   * WHOLE thread, every message the store holds, which is unbounded: a long-lived thread eventually
   * exceeds the provider's context limit, and pays for the full transcript on every turn until it
   * does. Applied once per run. See {@link SlidingWindowHistory} for the built-in.
   */
  historyWindow?: HistoryWindow;
  /**
   * Show the model when the person sent each message — a label in front of every user message of
   * the history it reads (`[sent 2026-10-23T11:17-03:00] …`), from `StoredMessage.sentAt`, else the
   * message's `createdAt`. Only the model's view: stored content and thread reads are untouched.
   * Undefined → messages reach the model as stored, and `load:thread` records byte-identical
   * payloads. See {@link MessageTimestampsConfig}.
   */
  messageTimestamps?: MessageTimestampsConfig;
  /**
   * Rewrites `{ system, messages }` before EVERY model call of the turn — masking identifiers,
   * stamping a policy preamble, collapsing an oversized tool result. Every step, not once per run,
   * because the transcript grows between steps. Adds one `process:input:<step>` checkpoint per step;
   * empty/undefined adds none, so a deployment with no processors records byte-identical
   * checkpoints.
   *
   * Not a second {@link HistoryWindow}: that owns WHICH messages ride into the turn (pure, outside
   * any checkpoint), this owns what they SAY (may call a model, journaled). The loop's canonical
   * `modelMessages` is untouched — a redaction is what leaves the process, never the thread's own
   * memory of what was said.
   */
  inputProcessors?: InputProcessor[];
  /**
   * Rules on each step's answer before anything downstream sees it, and may redact or refuse it.
   * Adds one `process:output:<step>` checkpoint per step.
   *
   * **Registering any of these takes the turn's model call off the run's live sink**, because a gate
   * that must read the answer cannot run after the answer has reached the reader. What that costs is
   * proportional to what the chain declares: a chain whose every member declares
   * {@link import('./spi/processors.js').OutputProcessor.incremental} keeps streaming a
   * lookback-bounded prefix; one undeclared member holds the whole answer and releases it as a
   * single `text` frame once the chain has passed.
   */
  outputProcessors?: OutputProcessor[];
  /**
   * Constrain the turn's answer to a schema — any [Standard Schema](https://standardschema.dev) —
   * returned validated as `object` on the loop's result and recorded on the assistant message as a
   * synthetic auto-executed `structured_output` tool call, the same device inject-mode retrieval
   * uses, so no store gains a column for it.
   *
   * HOW IT COMPOSES WITH TOOL CALLING: as a separate formatting pass, ALWAYS. The turn runs its
   * model→tools iteration exactly as it would without a schema; once a step comes back with no tool
   * calls, one extra non-streamed call (`structured:<step>:<attempt>`, `tools: []`, `outputSchema`
   * set) restates that answer as the schema. Most providers cannot serve a response format and a
   * tool set in one request, and skipping the pass for an agent that happens to have no tools would
   * make the checkpoint sequence depend on a tool-registry lookup — the registry of whichever
   * process is replaying — which is exactly how a run ends up asking for a position its history has
   * no room for. So the pass is unconditional, and it costs one model call per turn, billed as its
   * own `structured_output` usage row.
   */
  outputSchema?: StandardSchemaV1<unknown, TOutput>;
  /** Overrides the formatting pass's system prompt. Undefined → {@link DEFAULT_STRUCTURED_OUTPUT_INSTRUCTION}. */
  outputInstruction?: string;
  /**
   * How many extra model calls may try to fix an answer that failed `outputSchema`, each shown the
   * previous attempt's validation issues. Undefined → 1; `0` → fail on the first invalid reply.
   * Bounded because a model that cannot satisfy a schema usually cannot satisfy it on the fourth try
   * either, and every attempt is billed.
   */
  outputRepairAttempts?: number;
  /**
   * Show the formatting pass the turn's whole transcript instead of just the question and the
   * answer. For an agent whose answer cannot be restated from its own words — one that reports on
   * rows a tool returned and names only their total in the prose, say.
   *
   * OFF by default because the pass is a translation, and a translation needs the thing being
   * translated. The transcript it would otherwise carry is the turn's entire prompt a second time,
   * at no discount: the pass swaps the system block for the schema instruction, and the system block
   * is the prompt cache's prefix, so nothing of the first call's cache survives into it.
   */
  outputFromTranscript?: boolean;
  /**
   * A question set the agent puts to the user BEFORE it starts working — collecting the scope, as
   * against `awaitApproval`, which sanctions work already proposed. The questions are AUTHORED, so
   * the turn spends no model call producing them and a client knows the total ("Question 1 of 3")
   * the moment the form appears.
   *
   * The turn parks on the answers exactly as it parks on an approval, and the request persists as
   * the same tool-call row the model's `ask` writes — see {@link AgentLoopDeps.ask}. Undefined → no
   * intake, and a turn's checkpoint sequence is byte-identical to one that never had the option.
   */
  intake?: AgentIntake;
  /**
   * Offer the model the built-in `ask` tool, so it can put its own question set to the user when it
   * judges the scope is missing — the same surface as {@link AgentLoopDeps.intake}, minus the "known
   * in advance".
   *
   * `ask` is NOT a registered tool: it has no handler (the loop settles it against a human), and
   * keeping it out of the `ToolRegistry` is what keeps its kind out of a process-local lookup. The
   * loop appends its definition to the turn's tool list from THIS flag, which is module config and
   * therefore uniform across a deployment. Undefined/false → the model never sees it.
   */
  ask?: boolean;
  /**
   * Authored procedures the model can pull in mid-turn, scoped to the actor's own scope tokens — see
   * `skills.ts`. Undefined → no catalog block, no `skill` tool, and a turn's checkpoint sequence is
   * byte-identical to one that never had the option.
   *
   * WHAT IT COSTS THE PROMPT. Four things write the system block — the agent's own prompt, the
   * persona's, injected retrieval, and this — and the catalog is the cheapest of them by
   * construction: one line per skill, carrying a name, a scope and a description. A skill's BODY
   * never enters the system block at all; it arrives as a tool result, on the transcript, where
   * {@link AgentLoopDeps.historyWindow} already governs it. So a deployment with fifty skills pays
   * for fifty lines and for whichever bodies a turn actually asked to read.
   */
  skills?: SkillsConfig;
  /**
   * What the assistant has concluded about this actor and their organisation, carried into every
   * turn against the same scope tokens skills use — see `memory.ts`. Undefined → no memory block, no
   * `remember` tool, and a turn's checkpoint sequence is byte-identical to one that never had the
   * option.
   *
   * WHY IT IS IN THE SYSTEM BLOCK AT ALL, when a skill's body deliberately is not. A body is read
   * when the model decides a task needs it; a memory is worthless unless it is already in front of
   * the model on the turn nobody thought to look for it. That is the whole capability, and it costs
   * one line per memory, bounded by `maxMemories` here and by `maxFactChars` at write time.
   */
  memory?: MemoryConfig;
  /** Structured Hindsight-style memory bound to this agent when opted in via `AgentDefinition.structuredMemory`. */
  structuredMemory?: import('./agent-deps.js').AgentDeps['structuredMemory'];
}

/**
 * What the `llm:<step>` checkpoint returns once an output gate is in play: the model's own result
 * plus the state of the gate that ran alongside it. All of it rides the CHECKPOINT rather than a
 * local variable — a run that suspends between the model call and the verdict resumes in a process
 * that never saw the model's stream, and a release decided from local state would either drop the
 * turn's whole stream or flush the same prefix into the reader a second time.
 */
interface BufferedModelTurnResult extends ModelTurnResult {
  /** Whole-answer mode: every frame the model wrote, held back from the subscriber. */
  bufferedFrames?: StreamFrame[];
  /** Incremental mode: the transformed prefix that already reached the reader. */
  releasedText?: string;
  /** A refusal an incremental gate reached on a prefix, carried out rather than thrown. */
  gateRejection?: GateRejection;
  /** Previews of streaming tool input the turn showed (`ToolHandler.previewInput`). */
  previews?: ShownPreview[];
  /**
   * How long the model call took — the `llm.turn` span's own reading — journaled with the turn, so a
   * replay counts the time the call really took, once. Absent on a turn journaled before it was.
   */
  modelMs?: number;
}

/** Renders retrieved passages as a numbered, citable context block appended to the system prompt. */
function buildContextBlock(passages: Passage[]): string {
  const items = passages
    .map((passage, index) => {
      const label = passage.source !== undefined ? ` (${passage.source})` : '';
      return `[${index + 1}]${label} ${passage.text}`;
    })
    .join('\n\n');
  return `<retrieved_context>\n${items}\n</retrieved_context>\nUse the retrieved context above to answer when relevant, and cite sources by their bracket number.`;
}

/** Intersect two allow-lists where `undefined` means "no restriction". */
function intersectAllow(a?: string[], b?: string[]): string[] | undefined {
  if (a === undefined) {
    return b;
  }
  if (b === undefined) {
    return a;
  }
  const second = new Set(b);
  return a.filter((name) => second.has(name));
}

/** One task's outcome under {@link AgentLoopHooks.parallel}, reported instead of thrown. */
export type SettledTask<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * The {@link AgentLoopHooks.parallel} implementation for a runner whose checkpoint positions are
 * handed out on the CALL — `@adonis-agora/durable`'s `ctx.localStep` is: it takes `pos.next()`
 * before its first `await`. Every task is invoked here, synchronously and in list order, before any
 * of them is awaited, which is what fixes the block of positions they occupy whatever order they
 * then settle in. Nothing rejects: the caller decides what an individual failure means.
 */
export function settleAll<T>(tasks: readonly (() => Promise<T>)[]): Promise<SettledTask<T>[]> {
  const started = tasks.map((task) => task());
  return Promise.all(
    started.map((work) =>
      work.then<SettledTask<T>, SettledTask<T>>(
        (value) => ({ ok: true, value }),
        (error: unknown) => ({ ok: false, error }),
      ),
    ),
  );
}

export interface AgentLoopHooks {
  runId: string;
  /**
   * True when this run executes as a replay-safe durable workflow, false/undefined for the inline
   * runner. Recorded on the `agent_run` row so governance can tell durable runs apart.
   */
  durable?: boolean;
  /** A writer for this run's live token stream (data plane). */
  openSink(): SinkWriter | Promise<SinkWriter>;
  /**
   * HITL gate for an action tool. Inline resolves a pending promise; durable awaits a signal.
   *
   * `opts.timeoutMs` is the request's time to live, from the turn's `ApprovalPolicy`. When it
   * elapses with no decision the runner resolves `{ approved: false, expired: true }` — it must not
   * throw — and the loop settles the call `expired`. The value comes out of the call's
   * `persist:toolcall` checkpoint, so it is the same on every replay; a durable runner hands it to
   * its own timed wait (whose deadline the runtime journals), an inline one arms a timer.
   */
  awaitApproval(
    call: ToolCallRequest,
    ctx: AiToolCtx,
    opts?: { timeoutMs?: number },
  ): Promise<Decision>;
  /**
   * The wait an elicitation parks on. Both shipped runners map it to the SAME channel an approval
   * uses — `tool:<runId>:<callId>` — so an answer and an approval reach a parked run by one path.
   *
   * Optional, and its absence changes no checkpoint: the loop falls back to `awaitApproval` and
   * reads the decision as "the user confirmed the pre-picked answers" (approved) or "the user
   * skipped" (rejected). That is the honest reduction of a yes/no channel, and it means a host that
   * only ever implemented approval still runs an elicitation to completion instead of hanging.
   *
   * Declared as {@link HumanReply} rather than `ElicitationReply` because that is what the channel
   * really carries: a question set is parked as a `pending_approval` action, so a `Decision` can
   * arrive on this wait from the approvals inbox even where the host implements it. The loop reduces
   * one to the other, so an implementer never has to.
   */
  awaitAnswers?(request: ElicitationRequest, ctx: AiToolCtx): Promise<HumanReply>;
  /**
   * Run another named agent and return its answer. Provided only when the host wired multi-agent
   * support (durable → child workflow, inline → nested loop). Exposed to tools as `ctx.runAgent`.
   */
  runAgent?(
    agentName: string,
    task: string,
    options?: { model?: string },
  ): Promise<{ text: string }>;
  /**
   * Start another named agent and return its run id WITHOUT waiting for it, so the calling turn can
   * finish while the delegate is still working. The durable runner maps this to `ctx.startChild` (a
   * `spawn:<id>` position, no suspend — unlike the `ctx.child` behind {@link runAgent}); the inline
   * runner to a nested loop nobody awaits.
   *
   * `toolCallId` is the delegation's own call, which the started run carries as its delivery address
   * (`AgentRunInput.deliverTo`): it posts its answer back into the calling thread against that row.
   *
   * Called from the loop BODY, never from inside a {@link step}: it takes a position of its own.
   *
   * Absent → a delegation the journal declares detached is AWAITED instead. The loop writes the same
   * checkpoint names either way, so a runner that cannot detach still answers the user; only the
   * runner's own positions differ, and a given runner always makes the same choice for the same call.
   */
  startAgent?(args: {
    agentName: string;
    task: string;
    toolCallId: string;
    /** The model the delegate runs on (its own resolution). Absent → the provider's default. */
    model?: string;
  }): Promise<{ runId: string }>;
  /**
   * Checkpoint wrapper. Inline = call fn directly; durable = ctx.step(name, fn).
   * EVERY side-effect and control-flow read goes through this so durable replay returns
   * cached results (stable ids, no double-write, no re-streaming).
   */
  step<T>(name: string, fn: () => Promise<T>): Promise<T>;
  /**
   * How long this run waited between being started and its body running, in ms — read ONCE, inside
   * the `persist:run:start` checkpoint, and journaled with it, so a replay or a resume reports the
   * first reading instead of the time since. The durable runner answers from the engine's run row
   * (`createdAt`, stamped when the run was enqueued); the inline runner from its own `start`. Absent
   * (or `undefined`) → no queue time is recorded.
   */
  queueMs?(): number | undefined | Promise<number | undefined>;
  /**
   * Recognizes the runner's control-flow signals (durable suspend / continue-as-new) so the tool
   * transient-retry loop never mistakes one for a retryable tool error. Provided only by the durable
   * runner; the inline runner has no such notion and leaves it unset.
   */
  isControlFlowError?(error: unknown): boolean;
  /**
   * Run `tasks` concurrently, resolving once EVERY one has settled — one outcome per task, in INPUT
   * order, never rejecting. Supplying it is a statement about the runner's checkpointing: each task
   * MUST be invoked synchronously, in list order, before any is awaited, so a runner that hands out
   * positions on the call assigns them in that order regardless of which task finishes first.
   * {@link settleAll} is exactly that, and is what both bundled runners pass.
   *
   * Waiting for ALL of them is the other half of the contract. A durable runner unwinds a turn by
   * THROWING, and a sibling abandoned part-way through its own step is a tool nobody ever runs.
   *
   * Absent → the loop runs a turn's tool calls one at a time, which is the honest answer for a
   * runner whose positions are assigned anywhere other than the call.
   */
  parallel?<T>(tasks: readonly (() => Promise<T>)[]): Promise<SettledTask<T>[]>;
  /**
   * Does this run take the loop shape guarded by `id`? A runner replaying against recorded
   * checkpoints answers `false` for a run that started before the shape changed, so that run keeps
   * replaying the shape its history holds (`@adonis-agora/durable`'s `ctx.patched`, which consumes a
   * position for a new run and gives it back to an old one). Absent → `true`: a runner that records
   * no positions has no older shape to preserve.
   */
  patched?(id: string): Promise<boolean>;
  /**
   * Has someone asked this run to stop? Asked between steps and again once a step's model call has
   * answered (before anything of it is persisted); `true` unwinds the turn with
   * {@link RunCancelledError}. To also cut short the call the run is in, give it
   * {@link AgentLoopHooks.abortSignal}.
   *
   * For a runner that records NO positions (the inline runner): the question is asked live, outside
   * any checkpoint, so a runner that replays a journal must leave it undefined — its runtime's own
   * cancel stops the run.
   */
  cancelled?(): Promise<boolean>;
  /**
   * Aborted when someone stops this run. Handed to the model call (`ModelTurnArgs.abortSignal`, the
   * AI SDK's `abortSignal`) and to each tool (`AiToolCtx.abortSignal`), so a Stop cuts short what the
   * run is waiting on instead of letting it run to the end of the step. A model call that fails
   * because of it unwinds the turn with {@link RunCancelledError}, like {@link cancelled}; a tool
   * that honours it settles failed, and the turn stops at its next safe point.
   *
   * For a runner that records no positions (the inline runner), like {@link cancelled}.
   */
  abortSignal?: AbortSignal;
}

/**
 * Someone asked this run to stop, and it did. NOT a failure: the runner that set
 * {@link AgentLoopHooks.cancelled} settles the run `cancelled` and ends its stream with a
 * `cancelled` frame rather than an error.
 */
export class RunCancelledError extends Error {
  constructor() {
    super('Run cancelled');
    this.name = 'RunCancelledError';
  }
}

/**
 * Make a model call under the run's {@link AgentLoopHooks.abortSignal}. A call that fails once the
 * run was stopped failed BECAUSE it was stopped (the AI SDK rejects with an `AbortError`, or with
 * "no output" after an aborted stream): that is the run's cancel, not a failure.
 */
async function abortableModelCall<T>(
  hooks: AgentLoopHooks,
  call: (signal: { abortSignal?: AbortSignal }) => Promise<T>,
): Promise<T> {
  const signal = hooks.abortSignal;
  try {
    return await call(signal !== undefined ? { abortSignal: signal } : {});
  } catch (error) {
    if (signal?.aborted === true) throw new RunCancelledError();
    throw error;
  }
}

/** Unwind the turn if the runner says it was asked to stop (see {@link AgentLoopHooks.cancelled}). */
async function haltIfCancelled(hooks: AgentLoopHooks): Promise<void> {
  if (hooks.cancelled !== undefined && (await hooks.cancelled())) {
    throw new RunCancelledError();
  }
}

export class QuotaExceededError extends Error {
  constructor() {
    super('Daily token quota exceeded');
    this.name = 'QuotaExceededError';
  }
}

/** Resolve a prompt that may be a flat string or a {@link PromptBuilder}. */
async function resolvePrompt(prompt: string | PromptBuilder, ctx: PromptContext): Promise<string> {
  return typeof prompt === 'function' ? prompt(ctx) : prompt;
}

/**
 * The effective system prompt for a turn. A persona that carries a prompt stands in for the base —
 * already resolved, with the base it may wrap, in {@link resolveTurnPersona} (inside `persona:resolve`
 * for a run that names its persona by id), so a replay reads back the exact text the turn started
 * with. Otherwise the agent's base prompt, which sees the persona too.
 */
async function resolveSystemPrompt(
  deps: AgentLoopDeps,
  input: AgentRunInput,
  persona: TurnPersona | undefined,
): Promise<string> {
  if (persona?.prompt !== undefined) {
    return persona.prompt;
  }
  return resolvePrompt(deps.systemPrompt, { ...promptContext(input, persona), basePrompt: '' });
}

/** What every prompt builder of a turn is handed, short of `basePrompt`. */
function promptContext(
  input: AgentRunInput,
  persona: TurnPersona | undefined,
): Omit<PromptContext, 'basePrompt'> {
  return {
    actor: input.actor,
    ...(persona !== undefined ? { persona: personaFromTurn(persona) } : {}),
    ...(input.pageContext !== undefined ? { pageContext: input.pageContext } : {}),
    ...(input.uiCapabilities !== undefined ? { uiCapabilities: input.uiCapabilities } : {}),
    channel: turnChannel(input.pageContext),
  };
}

/**
 * Freeze `persona` for this turn: its id, label and allow-list, and its prompt resolved against the
 * agent's base prompt. A flat prompt stands in for the base; a builder is handed the base as
 * `ctx.basePrompt`; no prompt → the base, resolved per turn like any agent's.
 */
async function freezePersona(
  deps: AgentLoopDeps,
  input: AgentRunInput,
  persona: Persona,
): Promise<TurnPersona> {
  const ref: TurnPersona = {
    id: persona.id,
    label: persona.label,
    ...(persona.allowedTools !== undefined ? { allowedTools: [...persona.allowedTools] } : {}),
  };
  if (persona.systemPrompt === undefined) {
    return ref;
  }
  const ctx = promptContext(input, ref);
  const basePrompt =
    typeof persona.systemPrompt === 'function'
      ? await resolvePrompt(deps.systemPrompt, { ...ctx, basePrompt: '' })
      : '';
  return { ...ref, prompt: await resolvePrompt(persona.systemPrompt, { ...ctx, basePrompt }) };
}

/**
 * The `persona:resolve` checkpoint's body: the persona the run names, looked up in this process's
 * config and FROZEN ({@link freezePersona}). `null` when the agent no longer declares it, which the
 * turn runs as no persona at all.
 *
 * Reached only for a run whose input names a persona by id, and every such run was started by a
 * release that has this checkpoint; a run started before it names none (or carries the whole persona
 * in its input), spends no position here, and replays on the sequence it recorded.
 */
async function resolveTurnPersona(
  deps: AgentLoopDeps,
  input: AgentRunInput,
  id: string,
): Promise<TurnPersona | null> {
  const persona = deps.personas?.get(id);
  return persona === undefined ? null : freezePersona(deps, input, persona);
}

/**
 * A persona handed over WHOLE in the run's input — by a direct caller, or recorded so by a release
 * before 0.60. Applied as given, with no checkpoint (its journal has none). Its input went through
 * JSON on a durable run, which drops a builder prompt, so a prompt the input lost is looked up by id
 * in this process's config.
 */
async function inlineTurnPersona(
  deps: AgentLoopDeps,
  input: AgentRunInput,
  persona: Persona,
): Promise<TurnPersona> {
  const prompt = persona.systemPrompt ?? deps.personas?.get(persona.id)?.systemPrompt;
  return freezePersona(deps, input, {
    ...persona,
    ...(prompt !== undefined ? { systemPrompt: prompt } : {}),
  });
}

/** `{ persona: id }` for a message the turn writes, when it runs under one. */
function personaProvenance(input: AgentRunInput): { persona?: string } {
  const persona = personaOf(input);
  return persona === undefined ? {} : { persona: persona.id };
}

/** `{ persona }` for a tool's context, when the turn runs under one. */
function personaContext(input: AgentRunInput): { persona?: Persona } {
  const persona = personaOf(input);
  return persona === undefined ? {} : { persona };
}

/** The turn's persona as a whole {@link Persona} — what the run input carries once it is resolved. */
function personaOf(input: AgentRunInput): Persona | undefined {
  return typeof input.persona === 'object' ? input.persona : undefined;
}

/** An `agent`-kind tool's input is `{ task }` by convention; fall back to a JSON dump. */
function extractTask(input: unknown): string {
  if (typeof input === 'object' && input !== null && 'task' in input) {
    const task = (input as { task: unknown }).task;
    if (typeof task === 'string') {
      return task;
    }
  }
  return JSON.stringify(input);
}

/** Either the delegation target and its task, or why the gates refused the call. */
type DelegationOutcome =
  | { targetAgent: string; task: string; detached?: true; model?: string; error?: undefined }
  | {
      targetAgent?: undefined;
      task?: undefined;
      detached?: undefined;
      model?: undefined;
      error: string;
    };

/**
 * What the `persist:toolcall:<callId>` checkpoint returns: the kind this call was resolved to, plus
 * the delegation verdict decided in the same checkpoint. Travels as a checkpoint output, so it must
 * stay JSON-round-trippable.
 */
interface PersistedToolCall {
  /** Journaled opt-in for completed-preflight UI; older claims keep their original positions. */
  presentCompletedPreflight?: true;
  proposalId?: string;
  preflight?: ToolPreflightResult | { status: 'failed'; error: string };
  kind: ToolKind;
  /** `agent` kind only. */
  delegation?: DelegationOutcome;
  /** `action` kind only; absent on a call claimed before approval policies existed. */
  approval?: ClaimedApproval;
  /** A successful call ends the turn. Absent unless the tool declared it. */
  terminal?: true;
}

/**
 * The approval branch an `action` call takes, settled inside its `persist:toolcall` checkpoint:
 *  - `ask`        → park on a person (`approver`), for at most `ttlMs` when set;
 *  - `auto`       → the policy did not require one: run straight away;
 *  - `remembered` → an earlier decision in this thread approved this tool for good: run straight away.
 */
type ClaimedApproval =
  | { mode: 'ask'; approver: string; ttlMs?: number; expiresAt?: string }
  | { mode: 'auto' }
  | { mode: 'remembered'; approver: string };

/** What a decided action call records next to its outcome, and streams as `approval-settled`. */
interface ApprovalMeta {
  approver?: string;
  decidedBy: string;
  decidedVia?: string;
  remember?: boolean;
  /**
   * Stream `approval-settled` with the outcome. False for a call claimed before approval policies
   * existed: its decision is still recorded, but that run keeps writing the frames it always wrote.
   */
  streamed: boolean;
}

/**
 * How many agent→agent delegations deep a chain may go when the host names no ceiling.
 *
 * A backstop for a chain that is merely LONG. The cycle it would otherwise stand in for is detected
 * directly — see {@link DEFAULT_MAX_AGENT_APPEARANCES}.
 *
 * WHEN IT ACTUALLY BINDS. At one appearance per agent a chain cannot be longer than the number of
 * registered agents, so a deployment with fewer agents than this number never reaches it: the cycle
 * guard always fires first. It starts mattering with a larger fleet than the ceiling, or once a host
 * raises {@link AgentLoopDeps.maxAgentAppearances}, which is what lets a chain revisit an agent and
 * therefore grow past the fleet's size.
 */
export const MAX_DELEGATION_DEPTH = 5;

/**
 * How many times one agent may appear on a single delegation chain, when the host names no other
 * number. Once: a chain that reaches an agent it has already passed through is going in circles.
 *
 * Override with {@link AgentLoopDeps.maxAgentAppearances} — a supervisor that genuinely hands work
 * back to an earlier agent needs a larger number, and it is the count of APPEARANCES, so 2 admits
 * exactly one return.
 */
export const DEFAULT_MAX_AGENT_APPEARANCES = 1;

/**
 * Why this delegation must not happen, or `null` to let it through.
 *
 * Two different refusals, and the order matters: a CYCLE is named before a depth, because they
 * describe different faults and the depth is the vaguer of the two. `alpha → beta → alpha` points at
 * the wiring; "depth limit of 5 reached" leaves a reader to work out whether the chain was looping or
 * merely long, which is exactly the question a count cannot answer.
 *
 * Decided from the run's own input and the agent's configured ceilings, inside the checkpoint that
 * settles the call's kind — so the verdict is what a replay reads back rather than something each
 * process re-derives.
 */
function delegationRefusal(args: {
  deps: Pick<AgentLoopDeps, 'maxAgentAppearances' | 'maxDelegationDepth'>;
  input: Pick<AgentRunInput, 'agentName' | 'delegationDepth' | 'delegationPath'>;
  targetAgent: string;
}): string | null {
  const { deps, input, targetAgent } = args;
  // `delegationPath` is the chain that REACHED this run, so this run's own agent is the last link of
  // the chain a delegation from here would extend. Naming it is what makes the refusal describe the
  // wiring: a mutual handoff reads `alpha → beta → alpha` rather than an `alpha → alpha` that no
  // edge in the deployment declares. It also makes an agent delegating to ITSELF a cycle on the spot
  // rather than one hop later.
  const ancestry = [
    ...(input.delegationPath ?? []),
    ...(input.agentName !== undefined ? [input.agentName] : []),
  ];
  const appearances = ancestry.filter((name) => name === targetAgent).length;
  const maxAppearances = deps.maxAgentAppearances ?? DEFAULT_MAX_AGENT_APPEARANCES;
  if (appearances >= maxAppearances) {
    const chain = [...ancestry, targetAgent].join(' → ');
    const times = appearances + 1;
    return `delegation cycle: ${chain} — ${targetAgent} ${times} times on one chain`;
  }
  const maxDepth = deps.maxDelegationDepth ?? MAX_DELEGATION_DEPTH;
  if ((input.delegationDepth ?? 0) >= maxDepth) {
    return `delegation depth limit of ${maxDepth} reached`;
  }
  return null;
}

/**
 * The gates a delegation must clear. Delegation bypasses `ToolRegistry.invoke` (it is a ctx-level
 * suspend point), so the three checks `invoke` applies have to be re-applied here in the same order
 * — authorization first, then shape:
 *  - the offered-tools (persona/agent allow-list) filter: a tool the model was not offered must not
 *    run, even if the model names it anyway;
 *  - the role/ability re-check. A synthesized delegate spec (`registerDelegateTools` in
 *    agent-deps-factory.ts) carries whatever `roles`/`ability` its `delegatesTo` edge declared, and
 *    nothing at all when the edge is a bare string — under `DefaultRolesPolicy` that is ADMIN-only,
 *    and under an authz posture a tool with no `ability` is always denied;
 *  - input validation, so a malformed input is rejected rather than silently coerced.
 *
 * Then the two nesting guards, once the target is known: {@link delegationRefusal} refuses a chain
 * that is going in circles, or one that is merely too deep.
 *
 * Returns the verdict rather than throwing it: this runs inside the call's checkpoint, whose output
 * is what a replay reads back, and it has to run BEFORE any event publication so a refusal never
 * emits `agent.delegated`.
 */
async function resolveDelegation(
  deps: AgentLoopDeps,
  input: AgentRunInput,
  call: ToolCallRequest,
  spec: ToolSpec | undefined,
): Promise<DelegationOutcome> {
  try {
    if (spec === undefined) {
      // Unreachable while the kind is read off this same spec, but an `agent`-kind call with no
      // resolvable spec must fail closed rather than fall through.
      throw new ToolForbiddenError(call.name);
    }
    const offeredAllow = intersectAllow(personaOf(input)?.allowedTools, deps.toolAllowList);
    if (offeredAllow !== undefined && !offeredAllow.includes(call.name)) {
      throw new ToolForbiddenError(call.name);
    }
    if (!(await deps.rolesPolicy.can(input.actor, spec))) {
      throw new ToolForbiddenError(call.name);
    }
    const validation = await spec.inputSchema['~standard'].validate(call.input);
    if (validation.issues !== undefined) {
      throw new ToolInputInvalidError(call.name, validation.issues);
    }
    const targetAgent = spec.targetAgent ?? call.name;
    const refusal = delegationRefusal({ deps, input, targetAgent });
    if (refusal !== null) {
      return { error: refusal };
    }
    // Settled HERE, inside the call's `persist:toolcall` checkpoint, so a replay reads the branch
    // back instead of asking a registry that may have changed while the run was parked. Absent unless
    // declared: a deployment with no detached edge writes the bytes this checkpoint always held, and
    // a call journaled before the flag existed replays as the awaited delegation it was.
    // The delegate's model is its OWN (configured model or catalog lock), resolved here for the same
    // reason: a replay starts the child on the model the first attempt chose. A model the catalog
    // does not offer this actor refuses the delegation.
    const model = await deps.resolveDelegateModel?.(input.actor, targetAgent);
    return {
      targetAgent,
      task: extractTask(validation.value),
      ...(spec.detached === true ? { detached: true as const } : {}),
      ...(model !== undefined ? { model } : {}),
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function deriveTitle(userText: string): string {
  const trimmed = userText.trim().replace(/\s+/g, ' ');
  return trimmed.length > 60 ? `${trimmed.slice(0, 57)}...` : trimmed || 'New chat';
}

/**
 * A step's cost: the provider's own reported figure when it has one (a gateway), else an estimate
 * from `price` when the model has a current price row, else `null` — never a fabricated `0` for
 * "we don't know". Mirrors the reference resolution order exactly.
 */
function resolveCostUsd(
  usage: MessageUsage,
  reportedCostUsd: number | undefined,
  price: CurrentModelPrice | undefined,
): number | null {
  if (reportedCostUsd !== undefined) {
    return reportedCostUsd;
  }
  return price === undefined ? null : estimateCost(usage, price);
}

/** The cost a usage row persists — see {@link resolveUsageCost}, the rule every engine records by. */
const usageCost = resolveUsageCost;

/**
 * Split a windowed history into the `system` messages it leads with — the folded summary — and the
 * conversation after them. The summary reaches the model through the system prompt, never as a
 * message: AI SDK 7 refuses `system` messages in `messages` (`AI_InvalidPromptError`), and a
 * provider that tolerates them still reads them as part of the conversation rather than as standing
 * instructions.
 *
 * The window's result keeps its old shape (the summary as a leading `system` message) on purpose: a
 * run that recorded the single `history:window` checkpoint journaled exactly that array, and its
 * replay is lifted here the same way a fresh run is.
 */
function liftLeadingSystem(messages: ModelMessage[]): {
  system: string[];
  messages: ModelMessage[];
} {
  let index = 0;
  while (messages[index]?.role === 'system') {
    index += 1;
  }
  return {
    system: messages.slice(0, index).map((message) => message.content),
    messages: messages.slice(index),
  };
}

/**
 * Identifies the split shape to {@link AgentLoopHooks.patched}: a run whose journal holds one
 * `history:window` checkpoint has to keep replaying against that, not against a pure selection that
 * spends no position at all. Reached only when a window is configured, so a deployment with none
 * never spends the marker's position and records byte-identical checkpoints.
 */
const HISTORY_SELECT_PATCH = 'agent:history-select';

/** The three things a turn reads off its thread, however the store was able to answer them. */
interface ThreadForTurn {
  actionApprovalMode?: ActionApprovalMode;
  resolveUiCatalog?: ResolveToolUiCatalog;
  /** Oldest-first, and at most what the ceiling was going to keep. */
  messages: ModelMessage[];
  title: string | null;
  hasAssistantMessage: boolean;
}

/**
 * `load:thread`'s payload as a replay can hand it back: its messages may be the store's own rows,
 * and a payload that names no `hasAssistantMessage` holds the thread's whole transcript, where
 * scanning the rows answers the same question the flag does. `null` is a thread the store did not
 * have.
 */
interface RecordedThreadLoad {
  actionApprovalMode?: ActionApprovalMode;
  resolveUiCatalog?: ResolveToolUiCatalog;
  messages: (ModelMessage | StoredMessage)[];
  title?: string | null;
  hasAssistantMessage?: boolean;
}

/** The three answers, normalized out of whatever shape `load:thread` recorded them in. */
function threadForTurn(recorded: RecordedThreadLoad | null): ThreadForTurn {
  // Settled once more on the way out of the journal: a payload recorded before the read settled
  // dangling calls itself, or by a store that cannot read a call's row, still has to reach the model
  // as a prompt a provider accepts. A no-op on a payload that is already whole.
  const messages = settleDanglingToolCalls((recorded?.messages ?? []).map(toModelMessage));
  return {
    // Blank assistant messages are left out here, on every path a turn's history takes (recorded,
    // replayed, windowed after this), so a thread that stored one before the loop stopped writing
    // them heals on its next turn.
    messages: messages.filter((message) => !isBlankAssistantMessage(message)),
    actionApprovalMode: recorded?.actionApprovalMode ?? 'blocking',
    title: recorded?.title ?? null,
    hasAssistantMessage:
      recorded?.hasAssistantMessage ?? messages.some((message) => message.role === 'assistant'),
  };
}

/**
 * An assistant message that says nothing to the model: blank text, no tool call, no tool result.
 *
 * A step can end that way — the model stops right after a tool whose result IS the answer — and
 * Anthropic and Bedrock refuse a request that replays one ("content … is empty"), so a single such
 * message fails every later turn on its thread. A tool-call-only message is NOT blank: it is the
 * valid assistant half of a tool exchange and has to stay.
 */
function isBlankAssistantMessage(message: ModelMessage): boolean {
  return (
    message.role === 'assistant' &&
    message.content.trim().length === 0 &&
    (message.toolCalls?.length ?? 0) === 0 &&
    (message.toolResults?.length ?? 0) === 0
  );
}

/**
 * A message as the model sees it — the store's own bookkeeping (`id`, `createdAt`, `usage`,
 * `followUps`, `runId`, `persona`) left behind, so what `load:thread` records is the prompt's rows
 * rather than the table's.
 */
function toModelMessage(message: ModelMessage | StoredMessage): ModelMessage {
  return {
    role: message.role,
    content: message.content,
    ...(message.toolCalls !== undefined ? { toolCalls: message.toolCalls } : {}),
    ...(message.toolResults !== undefined ? { toolResults: message.toolResults } : {}),
    ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
  };
}

/**
 * How a stored message reaches the model this turn: {@link toModelMessage}, and with
 * `messageTimestamps` configured, each user message labelled with when it was sent. Applied inside
 * `load:thread`, so the labels are part of the recorded payload (a replay reads them back rather than
 * labelling again) and a `historyWindow` selects over labelled messages. Without the option this is
 * exactly `toModelMessage`, and `load:thread` records what it always did.
 */
function modelViewOf(
  deps: AgentLoopDeps,
  input: Pick<AgentRunInput, 'threadId' | 'actor'>,
): (message: ModelMessage | StoredMessage) => ModelMessage {
  const config = deps.messageTimestamps;
  if (config === undefined) return toModelMessage;
  const label = messageTimestampLabeller(config, input);
  return (message) => label(message, toModelMessage(message));
}

/**
 * Re-mint the url of an attachment recorded in an old message. The store keeps the url minted at
 * upload time, and a short-lived signed link is dead by the next turn — the provider then fails to
 * download it and the whole turn is lost. Asking the host store again inside `load:thread` journals
 * the fresh url with the checkpoint, so a replay reads it back without a second lookup. A store that
 * refuses an attachment, or throws, leaves the recorded one as it was: the turn still runs.
 */
async function reMintAttachments(
  deps: AgentLoopDeps,
  actor: Actor,
  messages: ModelMessage[],
): Promise<ModelMessage[]> {
  const staging = deps.attachments;
  if (staging === undefined || !messages.some((m) => (m.attachments?.length ?? 0) > 0)) {
    return messages;
  }
  return Promise.all(
    messages.map(async (message) => {
      if (message.attachments === undefined || message.attachments.length === 0) return message;
      const attachments = await Promise.all(
        message.attachments.map(async (attachment) => {
          try {
            return (await staging.resolve({ mediaId: attachment.mediaId, actor })) ?? attachment;
          } catch {
            return attachment;
          }
        }),
      );
      return { ...message, attachments };
    }),
  );
}

/**
 * How many of the thread's newest rows to ask for — the window's own row ceiling, or nothing at all,
 * which asks for the transcript.
 *
 * A window that SUMMARIZES gets no limit. `summarize` is handed what `select` dropped, and a read
 * bounded to what `select` keeps drops nothing: the turn would fold an empty summary into a prompt
 * that is missing the messages it stands in for, with no error anywhere.
 *
 * A ceiling expressed only in TOKENS gets no limit either, and none can be derived from it: one
 * message can be four tokens or forty thousand, so no row count follows from a token budget. Naming
 * one too low reads fewer rows than `select` would have kept, which changes the prompt itself;
 * leaving it out only costs the read.
 */
function turnMessageLimit(window: HistoryWindow | undefined): number | undefined {
  if (window === undefined || window.summarize !== undefined) {
    return undefined;
  }
  return window.maxMessages;
}

/** Messages per part when a conversation is retained (see `documentPartId`). */
const RETAIN_PART_MESSAGES = 20;
/** Messages before a part the extraction model sees, to understand how the part begins. */
const RETAIN_CONTEXT_MESSAGES = 4;

/**
 * Read the thread: the store's bounded WINDOW where it offers one, else its whole transcript cut to
 * the same bound in process.
 *
 * The probe is structural — the window is an optimization a store either offers or does not, and one
 * that offers none still answers correctly. Which branch ran is invisible to the journal on purpose:
 * both produce the same three answers over the same rows, so the payload `load:thread` records is
 * identical either way and a deployment's choice of store can never decide a run's checkpoints. That
 * is also why the probe lives INSIDE `load:thread` — it adds no position, and a replaying process
 * reads the recorded payload back without calling the store at all.
 *
 * `hasAssistantMessage` is answered over the whole thread, never over the window. It decides a
 * `thread-start` intake, and a window that happens to hold only the user's last questions belongs to
 * a conversation that has still been answered — scanned off the window, such a thread re-introduces
 * itself every turn.
 */
async function readThreadForTurn(
  deps: AgentLoopDeps,
  input: Pick<AgentRunInput, 'threadId' | 'actor'>,
  messageLimit: number | undefined,
): Promise<ThreadForTurn> {
  const { threadId } = input;
  const toModel = modelViewOf(deps, input);
  const windowing = deps.store as Partial<ThreadTurnReader>;
  if (typeof windowing.loadThreadForTurn === 'function') {
    const page = await windowing.loadThreadForTurn({
      threadId,
      ...(messageLimit !== undefined ? { messageLimit } : {}),
    });
    return page === null
      ? { messages: [], title: null, hasAssistantMessage: false }
      : {
          messages: await reMintAttachments(
            deps,
            input.actor,
            await settleHistory(deps, page.messages.map(toModel)),
          ),
          title: page.title,
          hasAssistantMessage: page.hasAssistantMessage,
        };
  }
  const thread = await deps.store.getThread(threadId);
  const stored = thread?.messages ?? [];
  const window =
    messageLimit === undefined
      ? stored
      : stored.slice(Math.max(0, stored.length - Math.max(0, messageLimit)));
  return {
    messages: await reMintAttachments(
      deps,
      input.actor,
      await settleHistory(deps, window.map(toModel)),
    ),
    title: thread?.title ?? null,
    hasAssistantMessage: stored.some((message) => message.role === 'assistant'),
  };
}

/**
 * Settle the history's dangling tool calls (see {@link settleDanglingToolCalls}) from the calls' own
 * rows where the store can read them. Runs INSIDE `load:thread`, so what the rows said is part of
 * the recorded payload and a replay composes the same prompt without asking again. A store that
 * cannot answer, or fails to, leaves the calls to be put to the model as never completed.
 */
async function settleHistory(
  deps: AgentLoopDeps,
  messages: ModelMessage[],
): Promise<ModelMessage[]> {
  const dangling = danglingToolCallIds(messages);
  if (dangling.length === 0) {
    return messages;
  }
  const outcomes = await (deps.store.toolCallOutcomes?.(dangling) ?? Promise.resolve([])).catch(
    () => [],
  );
  return settleDanglingToolCalls(messages, outcomes);
}

/**
 * Apply the configured ceiling to the thread's messages. `select` runs OUTSIDE any checkpoint — it
 * is contractually pure and its input is already `load:thread`'s cached result, so a replay reaches
 * the same split without a checkpoint of its own.
 *
 * Summarizing is the opposite: it calls a model. Journaled under `history:summarize`, so a resumed
 * run reads back the summary the suspended attempt produced (and does not pay for it twice) instead
 * of prompting with a different one. Both that checkpoint and the usage row below are reachable
 * only through a window that actually summarizes.
 */
async function applyHistoryWindow(
  window: HistoryWindow,
  deps: AgentLoopDeps,
  input: AgentRunInput,
  hooks: AgentLoopHooks,
  messages: ModelMessage[],
  step: AgentLoopHooks['step'],
): Promise<ModelMessage[]> {
  const ctx: HistoryWindowContext = { actor: input.actor, threadId: input.threadId };
  const { keep, drop } = window.select(messages, ctx);
  const summarize = window.summarize?.bind(window);
  if (drop.length === 0 || summarize === undefined) {
    return keep;
  }
  const summary = await step('history:summarize', () => summarize(drop, ctx));
  if (summary.usage !== undefined) {
    const usage = summary.usage;
    await step('persist:usage:history', () =>
      recordUsageRow(deps.store, {
        threadId: input.threadId,
        ...usageAttribution(input),
        actorRef: input.actor.id,
        runId: hooks.runId,
        modelId: summary.modelId ?? deps.modelId ?? 'unknown',
        purpose: 'summary',
        usage,
      }),
    );
  }
  const render = window.renderSummary?.bind(window) ?? renderHistorySummary;
  return [{ role: 'system', content: render(summary.text) }, ...keep];
}

/**
 * The turn's tool list plus the built-ins the module offers — `ask`, `skill`. Appended from CONFIG
 * rather than the registry, because neither is ever registered: see {@link AgentLoopDeps.ask} and
 * {@link AgentLoopDeps.skills}.
 */
export function withBuiltInTools(args: {
  tools: ToolDefinition[];
  ask: boolean | undefined;
  skills: boolean;
  memory: boolean;
}): ToolDefinition[] {
  return [
    ...args.tools,
    ...(args.ask === true ? [askToolDefinition()] : []),
    ...(args.skills ? [skillToolDefinition()] : []),
    ...(args.memory ? [rememberToolDefinition()] : []),
  ];
}

/**
 * Does this deployment offer `remember` at all? A provider that serves memory read-only omits
 * `write`, and then the tool is never offered — so a turn's tool list is the same on every process,
 * decided by module config rather than by what a given pod happens to hold.
 */
function memoryIsWritable(deps: AgentLoopDeps): boolean {
  return deps.memory?.provider.write !== undefined;
}

/**
 * Park on a question set, through whichever wait the host implemented, and read back whatever that
 * wait delivered as answers.
 *
 * The reduction of a yes/no channel — approve is "confirmed the pre-picked answers", reject is
 * "skipped" — applies to BOTH branches, because the shape of the reply is decided by whoever settled
 * the tool call, not by which hook the host wired. The question set sits in the approvals inbox as a
 * `pending_approval` action, so an operator pressing Approve there sends a `Decision` into a run
 * whose host implements `awaitAnswers` perfectly well.
 *
 * Neither branch moves a checkpoint: the wait sits at the same position either way, so the choice of
 * hook cannot change the sequence a replay lines up with.
 */
async function awaitElicitation(args: {
  hooks: AgentLoopHooks;
  request: ElicitationRequest;
  ctx: AiToolCtx;
}): Promise<ElicitationReply> {
  const { hooks, request, ctx } = args;
  if (hooks.awaitAnswers !== undefined) {
    return normalizeElicitationReply(await hooks.awaitAnswers(request, ctx));
  }
  return normalizeElicitationReply(
    await hooks.awaitApproval({ id: request.id, name: ASK_TOOL_NAME, input: request }, ctx),
  );
}

/** How many wrong-shaped replies one approval wait absorbs before {@link awaitDecision} gives up. */
const MAX_DISCARDED_APPROVAL_REPLIES = 100;

/**
 * Park on an `action`'s approval until a human's yes/no actually arrives.
 *
 * The wait carries both reply shapes, because a question set parks as a `pending_approval` action
 * too — so a client can address `POST /agent/tool-call/answer` at a call that is in fact waiting on
 * an approve/reject. A set of answers is not a verdict on proposed work; reading its absent
 * `approved` as `false` would persist a rejection nobody made, against a tool whose operator only
 * ever submitted a form. The reply is discarded and the approval stays pending, which is what it is.
 *
 * Waiting again spends another position, and a replay lines up with it: the reply that was discarded
 * is itself journaled at the position it arrived on, so every process replaying the turn discards
 * the same replies in the same order and reaches the same wait.
 */
async function awaitDecision(args: {
  hooks: AgentLoopHooks;
  call: ToolCallRequest;
  ctx: AiToolCtx;
  /** The policy's time to live. Only passed when set, so a pre-policy wait is the same call it was. */
  timeoutMs?: number;
}): Promise<Decision> {
  const { hooks, call, ctx, timeoutMs } = args;
  for (let discarded = 0; discarded < MAX_DISCARDED_APPROVAL_REPLIES; discarded += 1) {
    const reply: HumanReply =
      timeoutMs !== undefined
        ? await hooks.awaitApproval(call, ctx, { timeoutMs })
        : await hooks.awaitApproval(call, ctx);
    if (isHumanDecision(reply)) {
      return reply;
    }
  }
  // Both shipped runners wait here, so the ceiling is out of reach: a person would have to misdirect
  // the whole budget at one tool call. What it rules out is a HOST whose `awaitApproval` resolves
  // WITHOUT waiting — which would otherwise spin this loop on the only thread the process has.
  throw new Error(
    `Tool call "${call.id}" was sent ${MAX_DISCARDED_APPROVAL_REPLIES} replies that carried no approve/reject`,
  );
}

/**
 * Does the configured intake run this turn? Both inputs are facts the journal already holds — the
 * config, and `load:thread`'s record of whether the thread had an assistant message when the turn
 * began. Neither is re-read from the store here, and that is the point: by the time a replay reaches
 * this line the first attempt has already appended the intake's own assistant message to the thread,
 * so a fresh read would answer differently on the resume than it did on the way in — and the answer
 * decides how many checkpoints follow it.
 */
function intakeApplies(args: { intake: AgentIntake; threadHasAssistant: boolean }): boolean {
  return args.intake.when === 'every-turn' || !args.threadHasAssistant;
}

/**
 * The configured intake: post the authored question set, park until a human settles it, and leave
 * the exchange on the transcript as an ordinary tool round-trip so the model reads the answers the
 * same way it reads its own `ask`'s.
 *
 * COSTS NO MODEL CALL. The questions, their options and their pre-picked defaults are all authored
 * on the agent, so nothing here is generated and nothing here is billed — which is also why the
 * total is knowable before the first question is shown.
 *
 * One checkpoint whenever an `intake` is configured, plus two more on the turns it actually asks —
 * all reachable only through that config, so a run that predates the option cannot land on any of
 * them and no {@link AgentLoopHooks.patched} marker is spent keeping the sequence stable for it.
 */
async function runIntake(args: {
  intake: AgentIntake;
  deps: AgentLoopDeps;
  input: AgentRunInput;
  hooks: AgentLoopHooks;
  writer: SinkWriter;
  threadHasAssistant: boolean;
}): Promise<ModelMessage | null> {
  const { intake, deps, input, hooks, writer, threadHasAssistant } = args;
  const preamble = intake.preamble ?? DEFAULT_INTAKE_PREAMBLE;
  // Derived from the run, so a replay rebuilds the same id without minting one — the id is a
  // checkpoint name's suffix and the signal's own key, so it cannot come from a random source.
  const request: ElicitationRequest = {
    id: `intake-${hooks.runId}`,
    source: 'intake',
    preamble,
    questions: intake.questions,
  };
  const call: ToolCallRequest = {
    id: request.id,
    name: ASK_TOOL_NAME,
    input: { preamble, questions: intake.questions },
  };
  const asked = (await hooks.step('intake:ask', async (): Promise<string | null> => {
    if (!intakeApplies({ intake, threadHasAssistant })) {
      return null;
    }
    const message = await deps.store.appendMessage({
      threadId: input.threadId,
      role: 'assistant',
      content: preamble,
      runId: hooks.runId,
      toolCalls: [call],
      ...personaProvenance(input),
    });
    await deps.store.recordToolCall({
      toolCallId: request.id,
      messageId: message.id,
      toolName: ASK_TOOL_NAME,
      // The store knows read/action only. An unanswered question is work waiting on a human, which
      // is what `action` + `pending_approval` already mean — so it surfaces in an approvals inbox
      // rather than needing one of its own.
      toolType: 'action',
      input: call.input,
      status: 'pending_approval',
      runId: hooks.runId,
    });
    await writer.write({ t: 'elicitation', runId: hooks.runId, id: request.id, request });
    return message.id;
  })) as string | boolean | null;
  if (asked === null || asked === false) {
    return null;
  }
  // A checkpoint that recorded only WHETHER the intake ran carries no message id, so such a run
  // settles the tool-call row alone.
  const messageId = typeof asked === 'string' ? asked : null;
  const reply = await awaitElicitation({
    hooks,
    request,
    ctx: elicitationContext(deps, input, hooks),
  });
  const result = settleElicitation({ request, reply });
  await hooks.step('intake:answers', async () => {
    await deps.store.updateToolCall({
      toolCallId: request.id,
      runId: hooks.runId,
      // A skip is not an answer. Both leave the agent holding the same values, but only one of them
      // is evidence the user chose them, and a reader auditing what the agent was told has to be
      // able to tell those apart.
      status: result.skipped ? 'rejected' : 'executed',
      output: result,
      ...(result.skipped ? { error: 'skipped by the user' } : {}),
      ...(reply.answeredByRef !== undefined ? { executedByRef: reply.answeredByRef } : {}),
    });
    if (messageId !== null) {
      await deps.store.setMessageToolResults(messageId, [
        { id: request.id, name: ASK_TOOL_NAME, output: result },
      ]);
    }
  });
  return {
    role: 'assistant',
    content: preamble,
    toolCalls: [call],
    toolResults: [{ id: request.id, name: ASK_TOOL_NAME, output: result }],
  };
}

/** The context a wait is handed. The intake has no tool ctx of its own — it is not a tool call. */
function elicitationContext(
  deps: AgentLoopDeps,
  input: AgentRunInput,
  hooks: AgentLoopHooks,
): AiToolCtx {
  return {
    actor: input.actor,
    threadId: input.threadId,
    runId: hooks.runId,
    requestId: hooks.runId,
    emitUi: createNoopEmitUi(hooks.runId),
    ...(input.agentName !== undefined ? { agentName: input.agentName } : {}),
    ...personaContext(input),
    ...(input.pageContext !== undefined ? { pageContext: input.pageContext } : {}),
    ...(input.uiCapabilities !== undefined ? { uiCapabilities: input.uiCapabilities } : {}),
    channel: turnChannel(input.pageContext),
    ...(deps.host !== undefined ? { host: deps.host } : {}),
  };
}

/**
 * Identifies the batched tool-call shape to {@link AgentLoopHooks.patched}: batching hoists a turn's
 * `persist:toolcall` checkpoints ahead of its first tool execution, so a run whose journal
 * interleaves them one call at a time has to keep replaying against THAT.
 */
const PARALLEL_TOOLS_PATCH = 'agent:parallel-tools';

/**
 * Identifies the message-borne tool results to {@link AgentLoopHooks.patched}: attaching them adds a
 * checkpoint after a turn's last tool, a position a run recorded under the shape without it cannot
 * supply.
 */
const MESSAGE_TOOL_RESULTS_PATCH = 'agent:message-tool-results';

/** What every per-call helper below needs from the turn that requested the call. */
interface ToolTurnContext {
  deps: AgentLoopDeps;
  input: AgentRunInput;
  hooks: AgentLoopHooks;
  /** The assistant message the calls hang off. */
  messageId: string;
  /** The run's live stream, so a tool can push a component into it. */
  writer: SinkWriter;
  /**
   * What each call pushed through `ctx.emitUi`, by call id, read off the tool steps' results. The
   * turn persists them onto the message in call order once every tool has settled.
   */
  toolUi: Map<string, AgentUiComponent[]>;
  toolText: Map<string, string>;
  /** Set when a `terminal` tool succeeded: the turn ends after this step. */
  halt: { terminal: boolean; independentProposal?: boolean };
  actionApprovalMode?: ActionApprovalMode;
  resolveUiCatalog?: ResolveToolUiCatalog;
  /**
   * What `skills:catalog` recorded this turn, absent where skills are not configured. A `skill` call
   * is served against THIS, never against a fresh provider read — see {@link loadSkill}.
   */
  skills?: SkillOffer;
  /**
   * What `memory:digest` recorded this turn, absent where memory is not configured. A `remember`
   * call is authorized against THIS digest's scopes, never against a fresh resolution.
   */
  memory?: MemoryDigest;
  /**
   * The step's tool calls that ran, with their windows, read off their `persist:toolexec` /
   * `persist:toolfail` checkpoints — the run's tool time. Absent → nothing is collected.
   */
  toolTimings?: ToolTimingEntry[];
}

/** One executed tool call's window, as its persist checkpoint journaled it. */
interface ToolTimingEntry {
  toolCallId: string;
  toolName: string;
  /** Epoch ms the call started, when known. */
  at?: number;
  ms: number;
}

/** What a tool's persist checkpoint journals about its execution (`{}` when it was not measured). */
type JournaledToolTiming = { ms?: number; at?: number } | undefined;

/** Note a settled call's journaled execution window on its step. */
function noteToolTiming(
  turn: ToolTurnContext,
  call: ToolCallRequest,
  journaled: JournaledToolTiming,
): void {
  if (turn.toolTimings === undefined || journaled === undefined || journaled === null) return;
  if (typeof journaled.ms !== 'number') return;
  turn.toolTimings.push({
    toolCallId: call.id,
    toolName: call.name,
    ms: journaled.ms,
    ...(typeof journaled.at === 'number' ? { at: journaled.at } : {}),
  });
}

/** The execution window a persist checkpoint journals, from the outcome measured in this process. */
function journalTiming(outcome: ToolOutcome): { ms?: number; at?: number } {
  return {
    ...(outcome.durationMs !== undefined ? { ms: outcome.durationMs } : {}),
    ...(outcome.startedAt !== undefined ? { at: outcome.startedAt } : {}),
  };
}

/** A tool call whose kind has been settled by its `persist:toolcall` checkpoint. */
interface ClaimedToolCall {
  /** Read from the claim checkpoint, never from the current registry during replay. */
  presentCompletedPreflight?: true;
  proposalId?: string;
  preflight?: ToolPreflightResult | { status: 'failed'; error: string };
  call: ToolCallRequest;
  toolType: ToolKind;
  /** `agent` kind only: the verdict the same checkpoint decided. */
  delegation?: DelegationOutcome;
  /** `action` kind only: how the journal says it is approved (absent → the pre-policy wait). */
  approval?: ClaimedApproval;
  /** The journal says a successful call ends the turn (`ToolSpec.terminal`). */
  terminal?: boolean;
  ctx: AiToolCtx;
}

/**
 * A tool call the LOOP makes on the model's behalf — inject-mode retrieval, the structured answer.
 * It rides the assistant message and the tool-call table exactly as a model-issued read does, so a
 * reader renders it through the machinery it already has.
 */
interface SyntheticToolCall {
  /** The checkpoint that records the row, minus its `:<messageId>` suffix. */
  step: string;
  call: ToolCallRequest;
  result: ToolResult;
}

/** One invocation's result, already reduced to what the persist checkpoint writes. */
/** How long the tool ran in this process; `replayed` when its checkpoint came from the journal. */
type ToolTiming = { durationMs?: number; startedAt?: number; replayed?: true };

type ToolOutcome =
  | ({ status: 'executed'; output: unknown } & ToolTiming)
  | ({ status: 'failed'; error: string; denied?: true } & ToolTiming);

/**
 * Record the call and settle its KIND, which decides this call's control flow: an `action` suspends
 * the run on an approval signal (`tool:<runId>:<callId>`), an `agent` delegates to a child run,
 * anything else records a plain step. Resolving it from `deps.registry` in the loop body would tie
 * that branch to the registry of WHICHEVER PROCESS runs the body — and a process whose registry
 * lacks the tool reads `undefined`, falls back to 'read', and then asks for a `tool:` checkpoint
 * where the history holds the approval signal. That is a non-determinism refusal on resume, and it
 * is an approval-gated action about to run with nobody's approval.
 *
 * So the lookup — and the delegation gates that hang off it — happen INSIDE the `persist:toolcall`
 * step, and the verdict is RETURNED from it. The first process to reach this call writes the kind
 * into the journal; every later replay reads it back instead of asking its own registry.
 */
async function claimToolCall(
  turn: ToolTurnContext,
  call: ToolCallRequest,
): Promise<ClaimedToolCall> {
  const { deps, input, hooks, messageId, writer } = turn;
  const persona = personaOf(input);
  const ctx: AiToolCtx = {
    actor: input.actor,
    threadId: input.threadId,
    runId: hooks.runId,
    requestId: hooks.runId,
    // Replaced by the call's own collector inside its `tool:` step (see invokeClaimedTool); a
    // kind that never reaches a handler keeps this no-op.
    emitUi: createNoopEmitUi(call.id),
    ...(hooks.abortSignal !== undefined ? { abortSignal: hooks.abortSignal } : {}),
    ...(deps.onPresentationError !== undefined
      ? {
          onPresentationError: (error: unknown, details: PresentationErrorDetails) =>
            deps.onPresentationError!(error, {
              ...details,
              toolCallId: call.id,
              runId: hooks.runId,
              threadId: input.threadId,
            }),
        }
      : {}),
    ...(input.agentName !== undefined ? { agentName: input.agentName } : {}),
    ...(persona !== undefined ? { persona } : {}),
    ...(input.pageContext !== undefined ? { pageContext: input.pageContext } : {}),
    ...(input.uiCapabilities !== undefined ? { uiCapabilities: input.uiCapabilities } : {}),
    channel: turnChannel(input.pageContext),
    ...(deps.host !== undefined ? { host: deps.host } : {}),
  };
  const persisted = (await hooks.step(
    `persist:toolcall:${call.id}`,
    async (): Promise<PersistedToolCall> => {
      // The kind the llm checkpoint stamped WINS: it came from the process that offered the tool,
      // whereas this one is only the process claiming the call — and the two disagree exactly when
      // that matters. The fallback is for a journal written before kinds travelled.
      const kind: ToolKind = call.kind ?? declaredKind(deps, call.name);
      if (kind === 'agent') {
        const delegation = await resolveDelegation(
          deps,
          input,
          call,
          deps.registry.spec(call.name),
        );
        await deps.store.recordToolCall({
          toolCallId: call.id,
          messageId,
          toolName: call.name,
          // The store knows read/action only; a delegation is neither approved nor rejected by a
          // human, so it persists as a read. A refused one is recorded `failed` directly — never
          // `auto_executed` even transiently.
          toolType: 'read',
          input: call.input,
          status: delegation.error !== undefined ? 'failed' : 'auto_executed',
          runId: hooks.runId,
        });
        return { kind, delegation };
      }
      // An `ask` persists exactly as an `action` does: the store knows read/action only, and an
      // unanswered question is work waiting on a human — which is what `pending_approval` already
      // means, so it lands in the approvals inbox a deployment already has.
      const awaitsHuman = kind === 'action' || kind === 'ask';
      // Decided HERE, inside the checkpoint, and returned from it: the policy and the remembered
      // set can both change while a run is parked, and the branch below (park or run) has to be the
      // one the journal recorded. A run claimed before this existed reads `approval` back as
      // undefined and waits on the requester, exactly as it did.
      let actionApproval = call.actionApproval;
      if (
        kind === 'action' &&
        turn.actionApprovalMode === 'independent' &&
        actionApproval === undefined
      )
        actionApproval = await resolveActionProposalApproval({
          actor: input.actor,
          thread: {
            threadId: input.threadId,
            runId: hooks.runId,
            ...(input.agentName !== undefined ? { agentName: input.agentName } : {}),
          },
          tool: {
            name: call.name,
            kind: 'action',
            ...(deps.registry.spec(call.name) !== undefined
              ? { spec: deps.registry.spec(call.name)! }
              : {}),
          },
          store: deps.store,
          ...(deps.approvalPolicy !== undefined ? { policy: deps.approvalPolicy } : {}),
        });
      let preflight: PersistedToolCall['preflight'] = call.preflight;
      let prepared = call.prepared;
      if (kind === 'action' && preflight === undefined && deps.registry.has(call.name)) {
        try {
          const allowedTools = intersectAllow(persona?.allowedTools, deps.toolAllowList);
          if (turn.actionApprovalMode === 'independent' && actionApproval?.mode === 'ask') {
            prepared = await prepareActionProposal(
              deps.registry,
              call.name,
              call.input,
              { ...ctx, toolCallId: call.id, idempotencyKey: `${hooks.runId}:${call.id}` },
              deps.rolesPolicy,
              allowedTools === undefined ? {} : { allowedTools },
            );
            preflight = prepared.preflight;
          } else
            preflight = await deps.registry.prepare(
              call.name,
              call.input,
              {
                ...ctx,
                toolCallId: call.id,
                idempotencyKey: `${hooks.runId}:${call.id}`,
              },
              deps.rolesPolicy,
              allowedTools === undefined ? {} : { allowedTools },
            );
        } catch (error) {
          if (isReplayIntegrityError(error) || hooks.isControlFlowError?.(error) === true)
            throw error;
          preflight = {
            status: 'failed',
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
      const early = preflight !== undefined && preflight.status !== 'ready';
      let confirmation = preflight?.status === 'ready' ? preflight.confirmation : undefined;
      const approval =
        kind === 'action' && !early
          ? (actionApproval ?? (await claimApproval(turn, call)))
          : undefined;
      let proposalId: string | undefined;
      if (turn.actionApprovalMode === 'independent' && approval?.mode === 'ask') {
        if (!prepared) throw new Error('Independent action lacks trusted prepared input');
        const store = deps.store as AgentStore & ActionProposalStore;
        if (typeof store.createActionProposal !== 'function')
          throw new Error('Independent proposal store unavailable');
        proposalId = `proposal-${createHash('sha256')
          .update(JSON.stringify([hooks.runId, call.id]))
          .digest('hex')}`;
        const create =
          prepared.replacementKey === undefined
            ? store.createActionProposal.bind(store)
            : (
                store as AgentStore & ActionProposalStore & ActionProposalSupersessionStore
              ).createReplacingActionProposal.bind(store);
        const created = await create({
          ...(prepared.replacementKey !== undefined
            ? { replacementKey: prepared.replacementKey }
            : {}),
          id: proposalId,
          tenantRef: input.actor.tenantRef ?? null,
          actorRef: input.actor.id,
          threadId: input.threadId,
          originRunId: hooks.runId,
          originMessageId: messageId,
          originToolCallId: call.id,
          toolName: call.name,
          input: prepared.input,
          preparationInput: prepared.preparationInput,
          executionContext: {
            requestId: hooks.runId,
            ...(input.agentName !== undefined ? { agentName: input.agentName } : {}),
            ...(persona !== undefined ? { persona: persona.id } : {}),
            ...(input.pageContext !== undefined ? { pageContext: input.pageContext } : {}),
            ...(input.uiCapabilities !== undefined ? { uiCapabilities: input.uiCapabilities } : {}),
          },
          // The preflight's own words, else the tool's `confirm` filled by the shared filler, else
          // its label / name in words — the card a channel or the proposal inbox shows.
          confirmation:
            confirmation ??
            resolveToolConfirmation(
              call.name,
              prepared.input,
              deps.registry.spec(call.name)?.presentation,
            ),
          approver: approval.approver,
          expiresAt: approval.expiresAt === undefined ? null : Date.parse(approval.expiresAt),
          idempotencyKey: `${hooks.runId}:${call.id}`,
        });
        if (created.status === 'conflict')
          throw new Error('Action proposal replay payload conflict');
        confirmation = created.proposal?.confirmation ?? confirmation;
      }
      // An ordinary approval carries the tool's own prompt ("Refund order #1002?") filled from the
      // call's input on the server, so a transport whose client has no tool catalog (AG-UI, A2UI,
      // A2A) words it as the native page does instead of naming the tool.
      if (approval?.mode === 'ask' && proposalId === undefined && confirmation === undefined) {
        const declared = deps.registry.spec(call.name)?.presentation?.confirm;
        if (declared !== undefined) confirmation = fillToolConfirmation(declared, call.input);
      }
      const parks = kind === 'ask' || (approval?.mode === 'ask' && proposalId === undefined);
      await deps.store.recordToolCall({
        toolCallId: call.id,
        messageId,
        toolName: call.name,
        toolType: awaitsHuman ? 'action' : 'read',
        input: call.input,
        ...(proposalId !== undefined ? { proposalId } : {}),
        status:
          proposalId !== undefined
            ? 'proposed'
            : early
              ? preflight?.status === 'denied'
                ? 'rejected'
                : preflight?.status === 'failed'
                  ? 'failed'
                  : 'executed'
              : parks
                ? 'pending_approval'
                : 'auto_executed',
        ...(confirmation !== undefined ? { confirmation } : {}),
        runId: hooks.runId,
        ...(approval !== undefined && approval.mode !== 'auto'
          ? { approver: approval.approver }
          : {}),
        ...(approval?.mode === 'ask' && approval.expiresAt !== undefined
          ? { expiresAt: approval.expiresAt }
          : {}),
      });
      if (early) {
        await deps.store.updateToolCall({
          toolCallId: call.id,
          runId: hooks.runId,
          status:
            preflight?.status === 'denied'
              ? 'rejected'
              : preflight?.status === 'failed'
                ? 'failed'
                : 'executed',
          ...(preflight?.status === 'completed' ? { output: preflight.output } : {}),
          ...(preflight?.status === 'denied' ? { error: preflight.reason } : {}),
          ...(preflight?.status === 'failed' ? { error: preflight.error } : {}),
        });
      }
      // Written from INSIDE this checkpoint, so the frame is streamed once and a replay — which
      // returns the memoized result without re-running the body — never re-posts a form for a
      // decision already made. That is also why it spends no position of its own.
      //
      // An `ask` is left out: `elicitToolCall` posts its `elicitation` frame, which carries the
      // whole question set. Two frames for one parked call would be two forms.
      if (approval?.mode === 'ask') {
        await writer.write({
          t: 'approval',
          ...(proposalId !== undefined
            ? { target: { kind: 'proposal' as const, proposalId } }
            : {}),
          runId: hooks.runId,
          id: call.id,
          toolName: call.name,
          input: call.input,
          approver: approval.approver,
          ...(confirmation !== undefined ? { confirmation } : {}),
          ...(approval.expiresAt !== undefined ? { expiresAt: approval.expiresAt } : {}),
        });
      }
      // Absent unless declared, so a deployment with no terminal tool writes the bytes it always
      // has, and a replay reads the branch back instead of re-deciding it.
      const terminal = deps.registry.spec(call.name)?.terminal === true;
      return {
        kind,
        ...(proposalId !== undefined ? { proposalId } : {}),
        ...(preflight !== undefined ? { preflight } : {}),
        ...(approval !== undefined ? { approval } : {}),
        ...(terminal ? { terminal: true as const } : {}),
        ...(preflight?.status === 'completed' && deps.registry.hasPresentation(call.name)
          ? { presentCompletedPreflight: true as const }
          : {}),
      };
    },
  )) as PersistedToolCall | undefined;
  // A checkpoint written before the kind was journaled carries no output. Such a run is already
  // committed to whatever its first process resolved, so the local registry is the only thing left
  // to consult — reached by those runs alone.
  const toolType: ToolKind = persisted?.kind ?? declaredKind(deps, call.name);
  return {
    call,
    toolType,
    ...(persisted?.preflight !== undefined ? { preflight: persisted.preflight } : {}),
    ...(persisted?.terminal === true ? { terminal: true } : {}),
    ...(persisted?.presentCompletedPreflight === true ? { presentCompletedPreflight: true } : {}),
    ...(persisted?.proposalId !== undefined ? { proposalId: persisted.proposalId } : {}),
    ...(persisted?.delegation !== undefined ? { delegation: persisted.delegation } : {}),
    ...(toolType === 'action' && persisted?.approval !== undefined
      ? { approval: persisted.approval }
      : {}),
    ctx,
  };
}

/**
 * Execute one claimed call. Asks for its checkpoint SYNCHRONOUSLY — nothing is awaited before
 * `hooks.step` — which is what lets a batch of these be launched together and still occupy
 * positions in call order (see {@link AgentLoopHooks.parallel}).
 *
 * A tool's own failure is an OUTCOME, not a throw: the model is handed it as a result and adapts.
 * Only the runner's control flow (a suspend / continue-as-new) and a replay-integrity refusal
 * escape — answering either of those with a `persist:toolfail` checkpoint would ask for a position
 * a diverged history has no room for, so the operator reads that second refusal instead of the
 * disagreement that caused it.
 *
 * The retry loop runs INSIDE the `tool:<call.id>` step so it stays replay-safe: a durable step
 * memoizes only its successful result, so on replay the whole step returns cached and the retries
 * never re-run (side effects happen exactly once). The span sits inside the step body for the same
 * reason, and covers all in-place attempts; the tool's output never rides it.
 */
/**
 * How an `action` call gets approved: ask the turn's policy, then — when it wants a person — check
 * whether someone in this thread already approved this tool for good. Runs INSIDE the call's
 * `persist:toolcall` checkpoint; see {@link claimToolCall}.
 */
async function claimApproval(
  turn: ToolTurnContext,
  call: ToolCallRequest,
): Promise<ClaimedApproval> {
  const { deps, input, hooks } = turn;
  const policy = deps.approvalPolicy ?? new DefaultApprovalPolicy();
  const spec = deps.registry.spec(call.name);
  const requirement = await policy.requirementFor(
    { name: call.name, kind: 'action', ...(spec !== undefined ? { spec } : {}) },
    input.actor,
    {
      threadId: input.threadId,
      runId: hooks.runId,
      ...(input.agentName !== undefined ? { agentName: input.agentName } : {}),
    },
  );
  if (!requirement.required) {
    return { mode: 'auto' };
  }
  const remembered = (await deps.store.rememberedApprovals?.(input.threadId)) ?? [];
  if (remembered.includes(call.name)) {
    return { mode: 'remembered', approver: requirement.approver };
  }
  // The tool's own lifetime (a sign-in link's) over the policy's.
  const wanted = spec?.approvalTtlMs ?? requirement.ttlMs;
  const ttlMs =
    wanted !== undefined && Number.isFinite(wanted) && wanted > 0 ? Math.floor(wanted) : undefined;
  return {
    mode: 'ask',
    approver: requirement.approver,
    ...(ttlMs !== undefined
      ? { ttlMs, expiresAt: new Date(Date.now() + ttlMs).toISOString() }
      : {}),
  };
}

/**
 * The span's narrower tool vocabulary. An `ask` is settled against a human and a `skill` is read out
 * of the journal, so neither reaches a registry invocation; each maps to the kind whose control flow
 * it shares, for a reader of a trace who only ever sees the three.
 */
function spanToolType(kind: ToolKind): 'read' | 'action' | 'agent' {
  if (kind === 'ask') {
    return 'action';
  }
  return kind === 'skill' || kind === 'memory' ? 'read' : kind;
}

async function invokeClaimedTool(
  turn: ToolTurnContext,
  claimed: ClaimedToolCall,
  presentationOnly?: { output: unknown },
): Promise<ToolOutcome> {
  const { deps, hooks } = turn;
  const { call, ctx, toolType } = claimed;
  // Execution retains every narrowing the offer and preparation had, including an agent-only list.
  const allowedTools = intersectAllow(personaOf(turn.input)?.allowedTools, deps.toolAllowList);
  const invokeOptions = allowedTools === undefined ? {} : { allowedTools };
  // Set only when the step's body runs here: a checkpoint read back from the journal has no timing.
  let ranAt: number | undefined;
  const timing = (): ToolTiming =>
    ranAt === undefined ? { replayed: true } : { durationMs: Date.now() - ranAt, startedAt: ranAt };
  try {
    const raw = await hooks.step(`tool:${call.id}`, async () => {
      ranAt = Date.now();
      // Pushed components stream as they happen and ride this step's RESULT into the journal (see
      // `wrapToolStepOutput`), so a replay neither re-streams nor re-persists them.
      const ui = createNegotiatedUiCollector(
        call.id,
        {
          actor: ctx.actor,
          threadId: ctx.threadId,
          ...(ctx.agentName !== undefined ? { agentName: ctx.agentName } : {}),
          ...(ctx.uiCapabilities !== undefined ? { uiCapabilities: ctx.uiCapabilities } : {}),
          channel: ctx.channel ?? turnChannel(ctx.pageContext),
        },
        deps.resolveUiCatalog,
        turn.writer,
      );
      const toolCtx: AiToolCtx = {
        ...ctx,
        // The same for every execution of THIS call (a replay after a crash, a transient retry).
        toolCallId: call.id,
        idempotencyKey: `${hooks.runId}:${call.id}`,
        emitUi: ui.emit,
        // The older push, kept: it now goes through the same collector, so it is persisted too.
        emitComponent: async (name: string, data: unknown) => {
          await ui.emit(
            name,
            typeof data === 'object' && data !== null && !Array.isArray(data)
              ? (data as Record<string, unknown>)
              : { value: data },
          );
        },
      };
      let output: unknown;
      try {
        if (presentationOnly !== undefined) {
          output = presentationOnly.output;
          await deps.registry.presentResult(call.name, output, toolCtx);
        } else {
          output = await spannedAgent(
            'tool.execution',
            hooks.runId,
            {
              runId: hooks.runId,
              toolCallId: call.id,
              toolName: call.name,
              toolType: spanToolType(toolType),
            },
            () =>
              invokeWithTransientRetry(
                () => {
                  ui.restart();
                  return deps.registry.invoke(
                    call.name,
                    call.input,
                    toolCtx,
                    deps.rolesPolicy,
                    invokeOptions,
                  );
                },
                deps.toolTransientRetry ?? {},
                {
                  ...(hooks.isControlFlowError !== undefined
                    ? { isControlFlowError: hooks.isControlFlowError }
                    : {}),
                  onRetry: (attempt, retryError) => {
                    publishAgentToolRetry({
                      runId: hooks.runId,
                      toolName: call.name,
                      toolCallId: call.id,
                      attempt,
                      message:
                        retryError instanceof Error ? retryError.message : String(retryError),
                    });
                  },
                },
              ),
            () => ({}),
          );
        }
      } catch (error) {
        // A domain refusal is a settled result, so a durable replay must not re-run the check.
        if (!(error instanceof ToolPreflightDeniedError)) throw error;
        return { '@@adonis-agent/tool-preflight-denied': 1, reason: error.reason };
      }
      // On a channel the server draws for, the model reads what the user actually got there (a
      // pick-list, an image, text) — not the web view the tool's description talks about. Inside
      // the step: a replay reads back the same words.
      const pushed = ui.components();
      if (deps.uiChannelGuide !== undefined && pushed.length > 0) {
        const delivered = await deps.uiChannelGuide
          .delivered(
            {
              actor: ctx.actor,
              threadId: ctx.threadId,
              ...(ctx.agentName !== undefined ? { agentName: ctx.agentName } : {}),
              ...(ctx.uiCapabilities !== undefined ? { uiCapabilities: ctx.uiCapabilities } : {}),
              channel: ctx.channel ?? turnChannel(ctx.pageContext),
            },
            pushed,
            channelChoiceLimits(ctx.pageContext),
          )
          .catch(() => undefined);
        if (delivered !== undefined) output = withDelivered(output, delivered);
      }
      return wrapToolStepOutput(output, pushed, ui.text());
    });
    if (
      typeof raw === 'object' &&
      raw !== null &&
      '@@adonis-agent/tool-preflight-denied' in raw &&
      raw['@@adonis-agent/tool-preflight-denied'] === 1 &&
      'reason' in raw &&
      typeof raw.reason === 'string'
    ) {
      return { status: 'failed', error: raw.reason, denied: true, ...timing() };
    }
    const { output, ui, text } = unwrapToolStepOutput(raw);
    if (text) turn.toolText.set(call.id, text);
    if (ui.length > 0) {
      turn.toolUi.set(call.id, ui);
    }
    if (claimed.terminal === true) {
      turn.halt.terminal = true;
    }
    return { status: 'executed', output, ...timing() };
  } catch (error) {
    if (isReplayIntegrityError(error) || hooks.isControlFlowError?.(error) === true) {
      throw error;
    }
    return {
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
      ...(error instanceof ToolPreflightDeniedError ? { denied: true as const } : {}),
      ...timing(),
    };
  }
}

/** The timing a settled invocation carries onto its `tool-call` diagnostic. */
function toolTiming(outcome: ToolOutcome): ToolTiming {
  return {
    ...(outcome.durationMs !== undefined ? { durationMs: outcome.durationMs } : {}),
    ...(outcome.replayed === true ? { replayed: true as const } : {}),
  };
}

/**
 * The row's `execution_ms`: measured inside the `tool:<id>` checkpoint, so it is how long the tool ran
 * rather than how long a replay took to read it back. A replayed checkpoint has none and writes none.
 */
function executionMs(outcome: ToolOutcome): { executionMs?: number } {
  return outcome.durationMs !== undefined ? { executionMs: outcome.durationMs } : {};
}

/** Persist one settled invocation and shape the result the model is fed. */
async function recordToolOutcome(
  turn: ToolTurnContext,
  claimed: ClaimedToolCall,
  outcome: ToolOutcome,
  deciderRef: string = turn.input.actor.id,
  meta?: ApprovalMeta,
): Promise<ToolResult> {
  const { deps, hooks } = turn;
  const { call } = claimed;
  // An `agent` call branches to delegation before reaching here, so anything that isn't an `action`
  // is a read — the same posture the kind fallback itself takes.
  const toolType = claimed.toolType === 'action' ? 'action' : 'read';
  // What a decided call adds to its row: how it was decided. Written with the outcome rather than
  // at a checkpoint of its own, so an approval adds no position to the turn.
  const decided =
    meta === undefined
      ? {}
      : {
          executedByRef: meta.decidedBy,
          ...(meta.decidedVia !== undefined ? { decidedVia: meta.decidedVia } : {}),
          ...(meta.remember === true ? { remember: true } : {}),
        };
  const settle = async () => {
    if (meta === undefined || !meta.streamed) {
      return;
    }
    await turn.writer.write({
      t: 'event',
      event: {
        kind: 'approval-settled',
        id: call.id,
        status: 'approved',
        ...(meta.approver !== undefined ? { approver: meta.approver } : {}),
        decidedBy: meta.decidedBy,
        ...(meta.decidedVia !== undefined ? { decidedVia: meta.decidedVia } : {}),
        ...(meta.remember === true ? { remember: true } : {}),
      },
    });
  };
  if (outcome.status === 'failed') {
    const journaled: JournaledToolTiming = await hooks.step(
      `persist:toolfail:${call.id}`,
      async () => {
        await deps.store.updateToolCall({
          toolCallId: call.id,
          runId: hooks.runId,
          status: 'failed',
          error: outcome.error,
          ...executionMs(outcome),
          ...decided,
        });
        await settle();
        // Journaled with the checkpoint that records it, so a replay counts the call's time once.
        return journalTiming(outcome);
      },
    );
    noteToolTiming(turn, call, journaled);
    publishAgentToolCall({
      runId: hooks.runId,
      toolCallId: call.id,
      toolName: call.name,
      toolType,
      status: 'failed',
      ...toolTiming(outcome),
    });
    return {
      id: call.id,
      name: call.name,
      output: outcome.denied ? { reason: outcome.error } : null,
      error: outcome.error,
      ...(outcome.denied ? { denied: true } : {}),
    };
  }
  const journaled: JournaledToolTiming = await hooks.step(
    `persist:toolexec:${call.id}`,
    async () => {
      await deps.store.updateToolCall({
        toolCallId: call.id,
        runId: hooks.runId,
        status: 'executed',
        output: outcome.output,
        ...(toolType === 'action' ? { executedByRef: deciderRef } : {}),
        ...executionMs(outcome),
        ...decided,
      });
      await settle();
      // Journaled with the checkpoint that records it, so a replay counts the call's time once.
      return journalTiming(outcome);
    },
  );
  noteToolTiming(turn, call, journaled);
  publishAgentToolCall({
    runId: hooks.runId,
    toolCallId: call.id,
    toolName: call.name,
    toolType,
    status: 'executed',
    ...toolTiming(outcome),
  });
  return { id: call.id, name: call.name, output: outcome.output };
}

/**
 * Delegate to another agent (an `agent`-kind call). Dispatched at the LOOP level (not in a step)
 * because the durable runner maps it to `ctx.child`, a ctx-level suspend point.
 */
async function delegateToolCall(
  turn: ToolTurnContext,
  claimed: ClaimedToolCall,
): Promise<ToolResult> {
  const { deps, input, hooks } = turn;
  const { call } = claimed;
  const delegation =
    claimed.delegation ??
    (await resolveDelegation(deps, input, call, deps.registry.spec(call.name)));
  if (delegation.error !== undefined) {
    return { id: call.id, name: call.name, output: null, error: delegation.error };
  }
  const { targetAgent, task, model } = delegation;
  // The journal decides (see `resolveDelegation`); the runner only says whether it CAN detach.
  const start = delegation.detached === true ? hooks.startAgent : undefined;
  publishAgentDelegated({
    runId: hooks.runId,
    toAgent: targetAgent,
    ...(input.agentName !== undefined ? { fromAgent: input.agentName } : {}),
    ...(start !== undefined ? { detached: true } : {}),
  });
  // Both branches write the same checkpoint, under the same name, at the same position — what differs
  // is the RUNNER's own position before it (`spawn:` for a started child, `signal:child:` for an
  // awaited one). Called from the loop body, never inside a step, so the start's position is the
  // workflow's own and a replay asks for it in the same place.
  let sub: { text: string } | DetachedDelegationReceipt;
  if (start !== undefined) {
    const started = await start({
      agentName: targetAgent,
      task,
      toolCallId: call.id,
      ...(model !== undefined ? { model } : {}),
    });
    sub = detachedStarted({ agent: targetAgent, runId: started.runId });
  } else if (hooks.runAgent) {
    sub =
      model !== undefined
        ? await hooks.runAgent(targetAgent, task, { model })
        : await hooks.runAgent(targetAgent, task);
  } else {
    sub = { text: `(no multi-agent support wired; cannot reach "${targetAgent}")` };
  }
  await hooks.step(`persist:toolexec:${call.id}`, () =>
    deps.store.updateToolCall({
      toolCallId: call.id,
      runId: hooks.runId,
      status: 'executed',
      output: sub,
    }),
  );
  return { id: call.id, name: call.name, output: sub };
}

/**
 * Stamp each of a model turn's calls with the kind declared WHERE THE TOOL WAS OFFERED.
 *
 * A call exists only because some process put that tool's definition in front of the model, so that
 * process is the one that certainly knows the tool. Another process might not: a deployment that
 * splits its pods by role has one that serves HTTP and replays run bodies without registering the
 * tool classes, and its registry answers `undefined`. Stamping here, INSIDE the llm checkpoint, is
 * what puts the kind in the journal — so the branch a call takes is a fact about the turn rather
 * than about whichever process happened to replay it (see {@link claimToolCall}).
 *
 * Provider-supplied preparation is discarded. The trusted result rides this same model checkpoint
 * so a process that first claims the call without its handler still follows the offering process's verdict.
 */
async function stampToolKinds<T extends { toolCalls: ToolCallRequest[] }>(
  result: T,
  deps: AgentLoopDeps,
  input: AgentRunInput,
  hooks: AgentLoopHooks,
): Promise<T> {
  const persona = personaOf(input);
  const allowedTools = intersectAllow(persona?.allowedTools, deps.toolAllowList);
  const toolCalls: ToolCallRequest[] = [];
  for (const incoming of result.toolCalls) {
    // The provider cannot supply trusted preparation. Resolve it only where the tool was offered.
    const {
      preflight: _untrusted,
      prepared: _untrustedPrepared,
      actionApproval: _untrustedApproval,
      ...call
    } = incoming;
    const kind = declaredKind(deps, call.name);
    let preflight: ToolCallRequest['preflight'];
    let prepared: ToolCallRequest['prepared'];
    let actionApproval: ToolCallRequest['actionApproval'];
    if (kind === 'action') {
      try {
        if (deps.actionApprovalMode === 'independent')
          actionApproval = await resolveActionProposalApproval({
            actor: input.actor,
            thread: {
              threadId: input.threadId,
              runId: hooks.runId,
              ...(input.agentName !== undefined ? { agentName: input.agentName } : {}),
            },
            tool: {
              name: call.name,
              kind: 'action',
              ...(deps.registry.spec(call.name) !== undefined
                ? { spec: deps.registry.spec(call.name)! }
                : {}),
            },
            store: deps.store,
            ...(deps.approvalPolicy !== undefined ? { policy: deps.approvalPolicy } : {}),
          });
        if (deps.actionApprovalMode === 'independent' && actionApproval?.mode === 'ask') {
          prepared = await prepareActionProposal(
            deps.registry,
            call.name,
            call.input,
            {
              actor: input.actor,
              threadId: input.threadId,
              runId: hooks.runId,
              requestId: hooks.runId,
              toolCallId: call.id,
              idempotencyKey: `${hooks.runId}:${call.id}`,
              emitUi: createNoopEmitUi(call.id),
              ...(input.agentName !== undefined ? { agentName: input.agentName } : {}),
              ...(persona !== undefined ? { persona } : {}),
              ...(input.pageContext !== undefined ? { pageContext: input.pageContext } : {}),
              ...(input.uiCapabilities !== undefined
                ? { uiCapabilities: input.uiCapabilities }
                : {}),
              channel: turnChannel(input.pageContext),
              ...(deps.host !== undefined ? { host: deps.host } : {}),
            },
            deps.rolesPolicy,
            allowedTools === undefined ? {} : { allowedTools },
          );
          preflight = prepared.preflight;
        } else
          preflight = await deps.registry.prepare(
            call.name,
            call.input,
            {
              actor: input.actor,
              threadId: input.threadId,
              runId: hooks.runId,
              requestId: hooks.runId,
              toolCallId: call.id,
              idempotencyKey: `${hooks.runId}:${call.id}`,
              emitUi: createNoopEmitUi(call.id),
              ...(input.agentName !== undefined ? { agentName: input.agentName } : {}),
              ...(persona !== undefined ? { persona } : {}),
              ...(input.pageContext !== undefined ? { pageContext: input.pageContext } : {}),
              ...(input.uiCapabilities !== undefined
                ? { uiCapabilities: input.uiCapabilities }
                : {}),
              channel: turnChannel(input.pageContext),
              ...(deps.host !== undefined ? { host: deps.host } : {}),
            },
            deps.rolesPolicy,
            allowedTools === undefined ? {} : { allowedTools },
          );
      } catch (error) {
        if (isReplayIntegrityError(error) || hooks.isControlFlowError?.(error) === true)
          throw error;
        preflight = {
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    toolCalls.push({
      ...call,
      ...(actionApproval !== undefined ? { actionApproval } : {}),
      kind,
      ...(prepared !== undefined ? { prepared } : {}),
      ...(preflight !== undefined ? { preflight } : {}),
    });
  }
  return { ...result, toolCalls };
}

/**
 * A call's declared kind, resolved from this process's own configuration and registry.
 *
 * Read by {@link stampToolKinds} where the tools were offered, which is the answer that then rides
 * the journal; a claim falls back to it only for a call that arrives unstamped.
 *
 * The reserved `ask` name resolves from module CONFIG, never from the registry: `ask` has no handler
 * to register, and grounding its branch in config is what keeps a process with a partial registry
 * from disagreeing about it. Every other name is the registry's `ToolSpec`, as before.
 */
function declaredKind(deps: AgentLoopDeps, name: string): ToolKind {
  if (deps.ask === true && name === ASK_TOOL_NAME) {
    return 'ask';
  }
  if (deps.skills !== undefined && name === SKILL_TOOL_NAME) {
    return 'skill';
  }
  if (memoryIsWritable(deps) && name === REMEMBER_TOOL_NAME) {
    return 'memory';
  }
  return deps.registry.spec(name)?.kind ?? 'read';
}

/**
 * Settle an `ask` call against a human. The model authored the questions, so unlike the configured
 * intake there is nothing to persist first — `persist:toolcall` already wrote the row, under the same
 * name and at the same position any other kind would have used.
 *
 * Costs nothing beyond the step that produced it: the question set arrived as the ARGUMENTS of a tool
 * call the model was already making, in a step already billed as `chat`. There is no second model
 * call and therefore no usage row of its own — the opposite of the structured-output pass.
 *
 * The two new positions here (`stream:elicitation:<id>`, and the wait) are reachable only when this
 * call's journaled kind is `ask`, which no run recorded before the kind existed. Every replay reads
 * that kind back rather than re-deciding it, so no run can disagree about whether they are there.
 */
async function elicitToolCall(
  turn: ToolTurnContext,
  claimed: ClaimedToolCall,
): Promise<ToolResult> {
  const { deps, hooks } = turn;
  const { call, ctx } = claimed;
  // Validated HERE rather than by the registry, which never sees this tool. Deterministic on the
  // same footing as `validateStructured`: a module-constant schema over an input the `llm:<i>`
  // checkpoint already holds, so every replay reaches the same verdict — and the same branch.
  const parsed = await askInputSchema['~standard'].validate(call.input);
  if (parsed.issues !== undefined) {
    const error = `invalid ask input: ${parsed.issues
      .map((each) => `${(each.path ?? []).join('.') || '(root)'}: ${each.message}`)
      .join('; ')}`;
    await hooks.step(`persist:toolfail:${call.id}`, () =>
      deps.store.updateToolCall({
        toolCallId: call.id,
        runId: hooks.runId,
        status: 'failed',
        error,
      }),
    );
    // A malformed question set is the model's mistake to fix, so it comes back as a tool failure —
    // the vocabulary the model already knows how to answer — rather than failing the run.
    return { id: call.id, name: call.name, output: null, error };
  }
  const request: ElicitationRequest = {
    id: call.id,
    source: 'ask',
    questions: parsed.value.questions,
    ...(parsed.value.preamble !== undefined ? { preamble: parsed.value.preamble } : {}),
  };
  await hooks.step(`stream:elicitation:${call.id}`, () =>
    Promise.resolve(
      turn.writer.write({ t: 'elicitation', runId: hooks.runId, id: call.id, request }),
    ),
  );
  const reply = await awaitElicitation({ hooks, request, ctx });
  const result = settleElicitation({ request, reply });
  await hooks.step(
    result.skipped ? `persist:toolreject:${call.id}` : `persist:toolexec:${call.id}`,
    () =>
      deps.store.updateToolCall({
        toolCallId: call.id,
        runId: hooks.runId,
        status: result.skipped ? 'rejected' : 'executed',
        output: result,
        ...(result.skipped ? { error: 'skipped by the user' } : {}),
        ...(reply.answeredByRef !== undefined ? { executedByRef: reply.answeredByRef } : {}),
      }),
  );
  publishAgentToolCall({
    runId: hooks.runId,
    toolCallId: call.id,
    toolName: call.name,
    toolType: 'action',
    status: result.skipped ? 'rejected' : 'executed',
  });
  return { id: call.id, name: call.name, output: result };
}

/** The turn's identity as the skills seam sees it — the same inputs the prompt is resolved from. */
function skillContext(input: AgentRunInput): SkillContext {
  return {
    actor: input.actor,
    threadId: input.threadId,
    ...(input.agentName !== undefined ? { agentName: input.agentName } : {}),
    ...(input.pageContext !== undefined ? { pageContext: input.pageContext } : {}),
    ...(input.uiCapabilities !== undefined ? { uiCapabilities: input.uiCapabilities } : {}),
  };
}

/** What a served `skill` call hands back to the model — the procedure, and where it came from. */
interface LoadedSkillOutput {
  name: string;
  scope: string;
  body: string;
  /** Scopes of same-named skills this one overrode. Present only when it overrode something. */
  shadows?: string[];
}

/**
 * Serve one `skill` call: read the body and hand it to the model as an ordinary tool result.
 *
 * WHY THE BODY IS RETURNED FROM THE CHECKPOINT. Which instructions entered a turn's prompt is a
 * decision about the turn, and a decision about a turn has to be readable from its journal — the
 * same property `persist:toolcall` gives the read/action branch. A replay that re-read the provider
 * would compose a DIFFERENT prompt from a skill edited in between, at a transcript position the
 * history already holds: the model would then be answering something nobody can reconstruct from the
 * record. Inside `tool:<callId>` the first attempt's text is the only text there ever was.
 *
 * The positions are a read tool's, exactly (`persist:toolcall` before, `tool:<id>` here,
 * `persist:toolexec:<id>` / `persist:toolfail:<id>` after), so nothing about the shape of a turn
 * depends on whether a call was a skill — only on the kind the journal recorded.
 */
async function loadSkillIntoTurn(
  turn: ToolTurnContext,
  claimed: ClaimedToolCall,
): Promise<ToolOutcome> {
  const { deps, input, hooks } = turn;
  const { call } = claimed;
  const config = deps.skills;
  const offer = turn.skills;
  const outcome = await hooks.step(
    `tool:${call.id}`,
    async (): Promise<{ ok: true; output: LoadedSkillOutput } | { ok: false; error: string }> => {
      if (config === undefined || offer === undefined) {
        // Reachable where a call's journaled kind is `skill` but this process has no skills
        // configured. A tool failure, because it is the one vocabulary the model can act on, and
        // because failing the run would strand a turn over a lookup.
        return { ok: false, error: 'Skills are not available in this deployment.' };
      }
      const parsed = await skillInputSchema['~standard'].validate(call.input);
      if (parsed.issues !== undefined) {
        return {
          ok: false,
          error: `invalid skill input: ${parsed.issues
            .map((each) => `${(each.path ?? []).join('.') || '(root)'}: ${each.message}`)
            .join('; ')}`,
        };
      }
      const loaded = await loadSkill({
        config,
        offer,
        name: parsed.value.name,
        ctx: skillContext(input),
      });
      if (!loaded.ok) {
        return { ok: false, error: loaded.error };
      }
      return {
        ok: true,
        output: {
          name: loaded.skill.name,
          scope: loaded.skill.scope,
          body: loaded.skill.body,
          ...(loaded.shadows !== undefined ? { shadows: loaded.shadows } : {}),
        },
      };
    },
  );
  return outcome.ok
    ? { status: 'executed', output: outcome.output }
    : { status: 'failed', error: outcome.error };
}

/**
 * Serve one `remember` call: write the fact and hand the stored record back as an ordinary tool
 * result.
 *
 * WHY THE WRITE HAPPENS INSIDE THE CHECKPOINT. Two reasons, and the second is the one that is easy
 * to miss. It makes the write idempotent under replay — a resumed run reads the record back from
 * `tool:<callId>` instead of storing a second copy of a fact the model only decided once. And it
 * makes what the model was TOLD about the write part of the journal, so the transcript a later step
 * reads is the one the first attempt built rather than whatever a second write would have returned.
 *
 * The positions are a read tool's, exactly, so nothing about the shape of a turn depends on whether
 * a call wrote a memory — only on the kind the journal recorded.
 */
async function rememberIntoTurn(
  turn: ToolTurnContext,
  claimed: ClaimedToolCall,
): Promise<ToolOutcome> {
  const { deps, input, hooks } = turn;
  const { call } = claimed;
  const config = deps.memory;
  const digest = turn.memory;
  const outcome = await hooks.step(
    `tool:${call.id}`,
    async (): Promise<{ ok: true; record: MemoryRecord } | { ok: false; error: string }> => {
      if (config === undefined || digest === undefined) {
        // Reachable where a call's journaled kind is `memory` but this process has none configured.
        // A tool failure, because it is the one vocabulary the model can act on, and because failing
        // the run would strand a turn over a lookup.
        return { ok: false, error: 'Memory is not available in this deployment.' };
      }
      const parsed = await rememberInputSchema['~standard'].validate(call.input);
      if (parsed.issues !== undefined) {
        return {
          ok: false,
          error: `invalid remember input: ${parsed.issues
            .map((each) => `${(each.path ?? []).join('.') || '(root)'}: ${each.message}`)
            .join('; ')}`,
        };
      }
      return writeMemory({
        config,
        digest,
        call: parsed.value,
        ctx: skillContext(input),
        runId: hooks.runId,
      });
    },
  );
  return outcome.ok
    ? { status: 'executed', output: outcome.record }
    : { status: 'failed', error: outcome.error };
}

/**
 * Run one claimed call's INVOCATION, whatever kind it is. A `skill` reads the catalog the journal
 * holds instead of the registry; everything that reaches here spends the same `tool:<id>` position
 * either way, which is what lets the two be batched together.
 */
function invokeClaimed(turn: ToolTurnContext, claimed: ClaimedToolCall): Promise<ToolOutcome> {
  if (claimed.toolType === 'skill') {
    return loadSkillIntoTurn(turn, claimed);
  }
  return claimed.toolType === 'memory'
    ? rememberIntoTurn(turn, claimed)
    : invokeClaimedTool(turn, claimed);
}

/** Everything a claimed call still needs, on its own: delegation or approval, then execute. */
async function runClaimedToolCall(
  turn: ToolTurnContext,
  claimed: ClaimedToolCall,
): Promise<ToolResult> {
  const { deps, hooks } = turn;
  const { call, toolType, ctx } = claimed;
  if (claimed.proposalId !== undefined) {
    turn.halt.independentProposal = true;
    return { id: call.id, name: call.name, output: actionProposalReceipt(claimed.proposalId) };
  }
  if (claimed.preflight !== undefined && claimed.preflight.status !== 'ready') {
    const result = claimed.preflight;
    if (result.status === 'completed') {
      // The claim freezes this branch: adding/removing a hook in a rolling deployment must
      // not change existing checkpoint positions. Old claims have no opt-in and skip UI.
      if (claimed.presentCompletedPreflight === true) {
        await invokeClaimedTool(turn, claimed, { output: result.output });
      }
      if (claimed.terminal === true) turn.halt.terminal = true;
      return { id: call.id, name: call.name, output: result.output };
    }
    const reason = result.status === 'denied' ? result.reason : result.error;
    return {
      id: call.id,
      name: call.name,
      output: result.status === 'denied' ? { reason } : null,
      error: reason,
      ...(result.status === 'denied' ? { denied: true } : {}),
    };
  }
  if (toolType === 'agent') {
    return delegateToolCall(turn, claimed);
  }
  if (toolType === 'ask') {
    return elicitToolCall(turn, claimed);
  }

  // WHO settled an action tool: the Decision's ref when it carries one (the route stamps the
  // caller), else the run's own actor. Stamped on both the executed and rejected persists.
  let deciderRef = turn.input.actor.id;
  let meta: ApprovalMeta | undefined;
  if (toolType === 'action' && claimed.approval?.mode === 'remembered') {
    meta = {
      approver: claimed.approval.approver,
      decidedBy: turn.input.actor.id,
      decidedVia: 'remembered',
      remember: true,
      streamed: true,
    };
  } else if (toolType === 'action' && claimed.approval?.mode !== 'auto') {
    const ttlMs = claimed.approval?.mode === 'ask' ? claimed.approval.ttlMs : undefined;
    const decision = await awaitDecision({
      hooks,
      call,
      ctx,
      ...(ttlMs !== undefined ? { timeoutMs: ttlMs } : {}),
    });
    deciderRef = decision.executedByRef ?? turn.input.actor.id;
    // Only a call claimed under a policy streams how it settled — a run from before that keeps
    // writing exactly the frames it always wrote.
    const streamsSettlement = claimed.approval !== undefined;
    if (decision.expired === true) {
      return expireToolCall(turn, claimed);
    }
    if (!decision.approved) {
      await hooks.step(`persist:toolreject:${call.id}`, async () => {
        await deps.store.updateToolCall({
          toolCallId: call.id,
          runId: hooks.runId,
          status: 'rejected',
          executedByRef: deciderRef,
          ...(decision.reason !== undefined ? { error: decision.reason } : {}),
          ...(decision.decidedVia !== undefined ? { decidedVia: decision.decidedVia } : {}),
        });
        if (streamsSettlement) {
          await turn.writer.write({
            t: 'event',
            event: {
              kind: 'approval-settled',
              id: call.id,
              status: 'rejected',
              decidedBy: deciderRef,
              ...(decision.decidedVia !== undefined ? { decidedVia: decision.decidedVia } : {}),
              ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
            },
          });
        }
      });
      publishAgentToolCall({
        runId: hooks.runId,
        toolCallId: call.id,
        toolName: call.name,
        toolType,
        status: 'rejected',
      });
      return {
        id: call.id,
        name: call.name,
        output: { rejected: true, reason: decision.reason ?? DEFAULT_REFUSAL_REASON },
        denied: true,
        // What the MODEL is told. The bare word `rejected` names no actor and reads exactly like a
        // tool that blew up, so the answer that follows speculates about causes ("the key may not
        // exist", "there may be permission restrictions") and offers to run it again. A person's
        // decision is not a fault to diagnose, so this says who decided, that nothing ran, and what
        // not to do next.
        error: refusalNarrative(decision.reason),
      };
    }
    meta = {
      decidedBy: deciderRef,
      ...(decision.decidedVia !== undefined ? { decidedVia: decision.decidedVia } : {}),
      ...(decision.remember === true ? { remember: true } : {}),
      streamed: streamsSettlement,
    };
  }
  return recordToolOutcome(turn, claimed, await invokeClaimed(turn, claimed), deciderRef, meta);
}

/**
 * The approval request lapsed with nobody deciding. Settled on the rejection's own checkpoint name
 * — an expiry is a refusal as far as the sequence is concerned, and one fewer name to keep stable —
 * but persisted as `expired`, streamed as `approval-settled { status: 'expired' }`, and put to the
 * model as "nobody approved this in time" rather than as someone's "no".
 */
async function expireToolCall(
  turn: ToolTurnContext,
  claimed: ClaimedToolCall,
): Promise<ToolResult> {
  const { deps, hooks } = turn;
  const { call } = claimed;
  await hooks.step(`persist:toolreject:${call.id}`, async () => {
    await deps.store.updateToolCall({
      toolCallId: call.id,
      runId: hooks.runId,
      status: 'expired',
      error: APPROVAL_EXPIRED_REASON,
    });
    await turn.writer.write({
      t: 'event',
      event: { kind: 'approval-settled', id: call.id, status: 'expired' },
    });
  });
  publishAgentToolCall({
    runId: hooks.runId,
    toolCallId: call.id,
    toolName: call.name,
    toolType: 'action',
    status: 'rejected',
  });
  return {
    id: call.id,
    name: call.name,
    output: { rejected: true, expired: true, reason: APPROVAL_EXPIRED_REASON },
    denied: true,
    expired: true,
    error: expiryNarrative(),
  };
}

/** The reason an expired call is denied with — on the row, the stream frame and the result. */
export const APPROVAL_EXPIRED_REASON = 'approval expired';

/**
 * How an expiry is put to the model. Nobody said no, so it must not read like a refusal — but it
 * must stop the model from simply trying again, which would park the turn on the same unanswered
 * request.
 */
function expiryNarrative(): string {
  return (
    'This action needed approval, and the approval request expired before anyone decided. ' +
    'Nothing ran and nothing changed. Do not run it again on your own; tell the person it was not ' +
    'approved in time and ask whether they still want it.'
  );
}

/**
 * How a refusal is put to the model. Written as instructions rather than as a status because the
 * model's next move is the whole problem: told only that something was "rejected", it treats the
 * refusal as a fault, lists possible causes it cannot check, and offers to retry the same action —
 * which asks the person to say no twice.
 */
function refusalNarrative(reason: string | undefined): string {
  const base =
    'The person was asked to approve this action and declined it. Nothing ran and nothing changed. ' +
    'This is their decision, not an error, a missing record or a permissions problem — do not ' +
    'explain it as one, do not guess at causes, and do not run this action again or reach for ' +
    'another way to do the same thing. Acknowledge the decision and ask what they would like instead.';
  return reason === undefined ? base : `${base} They said: ${reason}`;
}

/**
 * Overlap the INVOCATIONS of a batch of claimed calls, and only those. The persist checkpoints on
 * either side stay strictly sequential, in call order — they are asked for after their neighbours'
 * positions are already spent, so nothing about them depends on which tool finished first.
 *
 * A rejection here is the runner unwinding the turn, never a tool's own failure
 * ({@link invokeClaimedTool} reports those). Rethrow the first one in call order and persist
 * NOTHING: the resume replays this whole block, and a `persist:toolexec` written now would sit at
 * the position the replay computes for an earlier call's.
 */
async function invokeClaimedToolsTogether(
  turn: ToolTurnContext,
  parallel: NonNullable<AgentLoopHooks['parallel']>,
  claimed: ClaimedToolCall[],
): Promise<ToolResult[]> {
  const settled = await parallel(claimed.map((entry) => () => invokeClaimed(turn, entry)));
  for (const outcome of settled) {
    if (!outcome.ok) {
      throw outcome.error;
    }
  }
  const results: ToolResult[] = [];
  for (const [index, entry] of claimed.entries()) {
    const outcome = settled[index];
    if (outcome?.ok === true) {
      results.push(await recordToolOutcome(turn, entry, outcome.value));
    }
  }
  return results;
}

/**
 * What the formatting pass is shown. By default the QUESTION and the ANSWER — the pass is a
 * translation of the answer, and its own instruction tells the model to use only what the
 * conversation already contains, so handing it the whole transcript again would roughly double what
 * a turn with an `outputSchema` costs for nothing. See {@link AgentLoopDeps.outputFromTranscript}
 * for the agent that genuinely needs more, and why it is off by default.
 *
 * The question comes off the PROCESSED prompt rather than `AgentRunInput.userText`: this pass is a
 * second route out of the model and has to stand behind the same input chain the streamed turn did,
 * so a question a processor masked cannot reappear in the clear here.
 */
function restatementPrompt(args: {
  messages: ModelMessage[];
  answer: string;
  fromTranscript: boolean;
}): ModelMessage[] {
  const restated: ModelMessage = { role: 'assistant', content: args.answer };
  if (args.fromTranscript) {
    return [...args.messages, restated];
  }
  // The last user message that actually SAYS something. The loop feeds a step's tool results back
  // as an empty `user` message carrying `toolResults`, so scanning for the last `user` role alone
  // would hand the pass a blank question on every turn that called a tool.
  for (let index = args.messages.length - 1; index >= 0; index -= 1) {
    const message = args.messages[index];
    if (message?.role === 'user' && message.content.length > 0) {
      return [message, restated];
    }
  }
  return [restated];
}

/** One attempt of the formatting pass: what the model replied, and what it cost. */
interface StructuredAttempt {
  text: string;
  object?: unknown;
  usage: MessageUsage;
  modelId?: string;
}

/**
 * Restate a finished answer as `deps.outputSchema`, repairing a rejected reply up to
 * `outputRepairAttempts` times. Every model call is its own checkpoint (`structured:<step>:<n>`)
 * with its own usage row, so a suspend between two attempts resumes on the reply the first one got
 * rather than paying for a third.
 *
 * Validation itself sits OUTSIDE the checkpoints, on the same footing as `HistoryWindow.select`: its
 * inputs are the schema (module config, identical on every process of a deployment) and a reply a
 * checkpoint already holds, so every replay reaches the same verdict — and therefore the same number
 * of attempts — without a checkpoint of its own.
 *
 * THE OUTPUT CHAIN RULES ON EACH ATTEMPT, before the schema does. This pass is a second route out of
 * the model, so anything the chain held back from the prose must not be able to leave through here.
 * It is gated on the WHOLE reply regardless of what the chain declared, because nothing here is
 * streamed — there is no prefix for an `incremental` processor to release.
 */
async function structureAnswer<TOutput>(args: {
  schema: StandardSchemaV1<unknown, TOutput>;
  deps: AgentLoopDeps<TOutput>;
  input: AgentRunInput;
  hooks: AgentLoopHooks;
  messages: ModelMessage[];
  step: number;
  ctx: ProcessorContext;
  /** The run's price list, so the restatement's usage row carries its estimate. */
  priceByModel?: ReadonlyMap<string, CurrentModelPrice>;
}): Promise<TOutput> {
  const { schema, deps, input, hooks, messages, step, ctx } = args;
  const priceByModel = args.priceByModel ?? new Map<string, CurrentModelPrice>();
  const instruction = deps.outputInstruction ?? DEFAULT_STRUCTURED_OUTPUT_INSTRUCTION;
  const maxAttempts = 1 + (deps.outputRepairAttempts ?? 1);
  const outputProcessors = deps.outputProcessors ?? [];
  let issues: readonly StandardSchemaV1.Issue[] = [];
  let text = '';
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const system = attempt === 0 ? instruction : repairInstruction({ instruction, issues });
    const reply = await hooks.step(
      `structured:${step}:${attempt}`,
      async (): Promise<StructuredAttempt> => {
        // A sink that drops every frame: this call is not the turn's answer, so its tokens must never
        // reach the reader's stream alongside the prose they are restating.
        const discard: SinkWriter = { write: () => {}, end: () => {} };
        const turn = await abortableModelCall(hooks, (signal) =>
          deps.model.runTurn({
            system,
            messages,
            tools: [],
            sink: discard,
            outputSchema: schema,
            ...signal,
          }),
        );
        return {
          text: turn.text,
          usage: turn.usage,
          ...(turn.object !== undefined ? { object: turn.object } : {}),
          ...(turn.modelId !== undefined ? { modelId: turn.modelId } : {}),
        };
      },
    );
    await hooks.step(`persist:usage:structured:${step}:${attempt}`, () =>
      recordUsageRow(deps.store, {
        threadId: input.threadId,
        ...usageAttribution(input),
        actorRef: input.actor.id,
        runId: hooks.runId,
        modelId: reply.modelId ?? deps.modelId ?? 'unknown',
        purpose: 'structured_output',
        usage: reply.usage,
        ...usageCost(
          reply.usage,
          undefined,
          resolveModelPrice(priceByModel, reply.modelId ?? deps.modelId ?? 'unknown'),
        ),
      }),
    );
    text = reply.text;
    if (outputProcessors.length > 0) {
      // Its own checkpoint, after the usage row: the tokens were spent either way, and a refusal
      // that also hid its own cost would let a mis-tuned gate burn a budget invisibly — the same
      // ordering the streamed answer's gate takes.
      const gate = await hooks.step(`process:output:structured:${step}:${attempt}`, () =>
        runOutputProcessors({
          processors: outputProcessors,
          answer: { text: reply.text, toolCalls: [] },
          ctx,
        }),
      );
      if (gate.rejection !== undefined) {
        throw new OutputRejectedError(gate.rejection.processor, gate.rejection.reason);
      }
      text = gate.text;
    }
    // A provider that constrained its own generation reports a parsed `object`, but that object
    // describes the reply the chain has just rewritten. Once the two disagree, the gated text is the
    // only version anything downstream may see, so it is re-parsed rather than trusted.
    const reported = text === reply.text ? reply.object : undefined;
    const outcome = await validateStructured({ schema, text, reported });
    if (outcome.ok) {
      return outcome.value;
    }
    issues = outcome.issues;
  }
  throw new StructuredOutputError(issues, text, maxAttempts);
}

/** What a turn answered with: the assistant text, plus the validated `outputSchema` value if any. */
/**
 * The frame a settled call is streamed on. A refusal is its own kind, ahead of the error branch:
 * `denied` and `error` are both set on a declined call — the first for every consumer, the second
 * because `error` is the channel a model reads an outcome on — and a client that saw the error frame
 * would draw a person's "no" as a malfunction.
 */
export function outcomeFrame(result: ToolResult): AgentStreamEvent {
  if (result.denied === true) {
    const { output } = result;
    const reason =
      output !== null && typeof output === 'object' && 'reason' in output
        ? (output as { reason: unknown }).reason
        : undefined;
    return {
      kind: 'tool-output-denied',
      id: result.id,
      ...(typeof reason === 'string' && reason !== DEFAULT_REFUSAL_REASON ? { reason } : {}),
    };
  }
  return result.error !== undefined
    ? { kind: 'tool-output-error', id: result.id, error: result.error }
    : { kind: 'tool-output', id: result.id, output: result.output };
}

/**
 * Wrap the writer a model turn streams into, noting which tool calls it announced
 * (`tool-input-start` / `tool-input-available`), so the loop can announce the rest itself. A
 * provider that streams only text — a custom one, a test double — would otherwise leave every call
 * unannounced, and the React transport drops a message whose call settles before it exists.
 */
function announcedToolCalls(inner: SinkWriter): {
  writer: SinkWriter;
  announceRest(calls: readonly ToolCallRequest[], tools: readonly ToolDefinition[]): Promise<void>;
} {
  const seen = new Set<string>();
  return {
    writer: {
      write: (frame) => {
        if (
          frame.t === 'event' &&
          (frame.event.kind === 'tool-input-start' || frame.event.kind === 'tool-input-available')
        ) {
          seen.add(frame.event.id);
        }
        return inner.write(frame);
      },
      end: () => inner.end(),
    },
    async announceRest(calls, tools) {
      for (const call of calls) {
        if (seen.has(call.id)) continue;
        const kind = tools.find((definition) => definition.name === call.name)?.kind;
        await inner.write({
          t: 'event',
          event: {
            kind: 'tool-input-available',
            id: call.id,
            name: call.name,
            input: call.input,
            toolKind: kind === 'action' ? 'action' : 'read',
          },
        });
      }
    },
  };
}

/**
 * What a person is told when a run fails for a reason that is ours rather than theirs. The error's
 * own text is for whoever operates the deployment: it names run ids, checkpoint positions and
 * provider internals ("non-determinism at <uuid>#41 …", "No output generated. Check the stream for
 * errors."), which mean nothing to the person reading the chat and are not theirs to see.
 */
export const RUN_FAILED_MESSAGE = 'The assistant could not finish this answer. Please try again.';

let streamErrorDetails: boolean | undefined;

/**
 * Whether an error frame carries the error's own message. Unset → only outside production
 * (`NODE_ENV !== 'production'`), where the person reading the stream is the one debugging it.
 * `true`/`false` decides it outright; `undefined` returns to the default.
 */
export function exposeStreamErrorDetails(expose: boolean | undefined): void {
  streamErrorDetails = expose;
}

function detailsExposed(): boolean {
  return streamErrorDetails ?? process.env.NODE_ENV !== 'production';
}

/**
 * The stable `code` of a failed run — what a client branches on, and translates. `quota_exceeded`,
 * `output_rejected` and `structured_output_invalid` are outcomes the library words itself;
 * `replay_diverged` is the durable runtime refusing a checkpoint position, `model_no_output` a model
 * call that produced nothing, and `run_failed` everything else.
 */
export function streamErrorCode(error: unknown): AgentStreamErrorCode {
  if (error instanceof QuotaExceededError) {
    return 'quota_exceeded';
  }
  if (error instanceof OutputRejectedError) {
    return 'output_rejected';
  }
  if (error instanceof StructuredOutputError) {
    return 'structured_output_invalid';
  }
  if (isReplayIntegrityError(error)) {
    return 'replay_diverged';
  }
  const name = error instanceof Error ? error.name : '';
  return name === 'AI_NoOutputGeneratedError' || name === 'NoOutputGeneratedError'
    ? 'model_no_output'
    : 'run_failed';
}

/** The codes whose message the library wrote for the person, and is therefore safe to show. */
const WORDED_CODES = new Set<AgentStreamErrorCode>([
  'quota_exceeded',
  'output_rejected',
  'structured_output_invalid',
]);

/**
 * The `event: error` frame a runner closes a failed run's stream with, coded the way the NestJS
 * library codes it so a shared client can tell a spent budget from a crash.
 *
 * The frame is what the PERSON sees. For a crash it carries a stable `code` and
 * {@link RUN_FAILED_MESSAGE}; the error itself goes to the log with the run it belongs to. Outside
 * production the raw message rides the frame as it always did (see
 * {@link exposeStreamErrorDetails}).
 */
export function streamErrorFrame(error: unknown, runId?: string): StreamFrame {
  const detail = error instanceof Error ? error.message : String(error);
  const code = streamErrorCode(error);
  if (WORDED_CODES.has(code)) {
    return { t: 'error', code, message: detail };
  }
  console.error(
    `[@adonis-agora/agent] run ${runId ?? '(unknown)'} failed (${code}): ${
      error instanceof Error ? (error.stack ?? detail) : detail
    }`,
  );
  return { t: 'error', code, message: detailsExposed() ? detail : RUN_FAILED_MESSAGE };
}

export interface AgentLoopResult<TOutput = unknown> {
  text: string;
  /** Present only when {@link AgentLoopDeps.outputSchema} was set — the validated structured answer. */
  object?: TOutput;
}

/**
 * The provider-agnostic agent turn, reused by both the inline and durable runners.
 * It drives the model→tools→model iteration; the runner supplies the `step`/`awaitApproval`
 * hooks that make the same loop body either in-process or a replay-safe durable workflow.
 */
export async function runAgentLoop<TOutput = unknown>(
  boundDeps: AgentLoopDeps<TOutput>,
  requested: AgentRunInput,
  hooks: AgentLoopHooks,
): Promise<AgentLoopResult<TOutput>> {
  const startedAt = Date.now();
  const clock: RunClock = {};
  try {
    return await runAgentTurn(boundDeps, requested, hooks, clock);
  } catch (error) {
    publishRunEnded(error, requested, hooks, startedAt, clock);
    throw error;
  }
}

/** What the turn learned about its own timing that its terminal diagnostics need. */
interface RunClock {
  /** From the journaled `persist:run:start`. */
  queueMs?: number;
  /** The steps measured so far — what a failure reports of them. */
  steps?: RunStepTiming[];
}

/** The queue time the runner reports, rounded; `undefined` when it has none (or it fails). */
async function readQueueMs(hooks: AgentLoopHooks): Promise<number | undefined> {
  if (hooks.queueMs === undefined) return undefined;
  try {
    const value = await hooks.queueMs();
    return typeof value === 'number' && Number.isFinite(value)
      ? Math.max(0, Math.round(value))
      : undefined;
  } catch {
    return undefined;
  }
}

/** Who and what the run is, for its terminal diagnostics. */
function runContext(input: AgentRunInput): AgentRunContext {
  return {
    ...(input.agentName !== undefined ? { agentName: input.agentName } : {}),
    actorId: input.actor.id,
    ...(input.actor.tenantRef !== undefined && input.actor.tenantRef !== null
      ? { tenantRef: input.actor.tenantRef }
      : {}),
    ...(input.parentRunId !== undefined ? { parentRunId: input.parentRunId } : {}),
  };
}

/**
 * `run.failed` / `run.cancelled` for a loop that threw. A durable control-flow signal (suspend on an
 * approval or a question, continue-as-new) is not an ending — the run goes on — so it publishes
 * nothing; a run whose abort signal fired was stopped; anything else failed, under the same code the
 * stream's `error` frame carries.
 */
function publishRunEnded(
  error: unknown,
  input: AgentRunInput,
  hooks: AgentLoopHooks,
  startedAt: number,
  clock: RunClock,
): void {
  if (!isReplayIntegrityError(error) && hooks.isControlFlowError?.(error) === true) return;
  const base = {
    runId: hooks.runId,
    threadId: input.threadId,
    durationMs: Date.now() - startedAt,
    ...(clock.queueMs !== undefined ? { queueMs: clock.queueMs } : {}),
    ...runContext(input),
  };
  if (hooks.abortSignal?.aborted === true) {
    publishAgentRunCancelled(base);
    return;
  }
  const timings = clock.steps !== undefined ? rollupRunTimings(clock.steps) : undefined;
  publishAgentRunFailed({
    ...base,
    code: streamErrorCode(error),
    ...(timings !== undefined
      ? {
          modelMs: timings.modelMs,
          toolsMs: timings.toolsMs,
          modelCalls: timings.modelCalls,
          toolCalls: timings.toolCalls,
          stepTimings: timings.steps,
        }
      : {}),
  });
}

async function runAgentTurn<TOutput = unknown>(
  boundDeps: AgentLoopDeps<TOutput>,
  requested: AgentRunInput,
  hooks: AgentLoopHooks,
  clock: RunClock,
): Promise<AgentLoopResult<TOutput>> {
  // The persona, FIRST and only when the run names one by id: its definition is read from config
  // once and frozen in this checkpoint, so a run resumed after the persona was edited or removed
  // keeps the prompt and allow-list it started with. A run that names none spends no position here
  // — nor does one that carries the whole persona in its input (a direct caller, or a run recorded
  // by a release before this checkpoint existed), so those replay on the sequence they recorded.
  const turnPersona: TurnPersona | undefined =
    typeof requested.persona === 'string'
      ? ((await hooks.step('persona:resolve', () =>
          resolveTurnPersona(boundDeps, requested, requested.persona as string),
        )) ?? undefined)
      : requested.persona !== undefined
        ? await inlineTurnPersona(boundDeps, requested, requested.persona)
        : undefined;
  // From here on the input carries the persona the turn actually runs under, whole and frozen — none,
  // when the one it named is no longer declared — so provenance and tool context never claim one
  // that did not apply.
  const { persona: _requestedPersona, ...withoutPersona } = requested;
  const input: AgentRunInput =
    turnPersona === undefined
      ? withoutPersona
      : { ...withoutPersona, persona: personaFromTurn(turnPersona) };
  // A turn with a selected model runs EVERY call it makes on it — the answer and a structured-output
  // pass — and labels its usage with it when the provider reports no model id. The pick rides the
  // run's input, so a durable replay makes the same choice.
  const deps: AgentLoopDeps<TOutput> =
    input.model === undefined
      ? boundDeps
      : {
          ...boundDeps,
          model: withSelectedModel(boundDeps.model, input.model),
          modelId: input.model,
        };
  const maxSteps = deps.maxSteps ?? 8;
  const persona = turnPersona;
  let system = await resolveSystemPrompt(deps, input, turnPersona);
  // A turn on WhatsApp, Telegram or email: how each component reaches the user there. Derived from
  // the config and the catalog like the base prompt, so it needs no checkpoint of its own.
  if (deps.uiChannelGuide !== undefined) {
    const channelBlock = await deps.uiChannelGuide
      .prompt({
        actor: input.actor,
        threadId: input.threadId,
        ...(input.agentName !== undefined ? { agentName: input.agentName } : {}),
        ...(input.uiCapabilities !== undefined ? { uiCapabilities: input.uiCapabilities } : {}),
        channel: turnChannel(input.pageContext),
      })
      .catch(() => undefined);
    if (channelBlock !== undefined && channelBlock !== '') system = `${system}\n\n${channelBlock}`;
  }
  const inputProcessors = deps.inputProcessors ?? [];
  const outputProcessors = deps.outputProcessors ?? [];
  const gateMode = resolveOutputGateMode(outputProcessors);
  const gateLookback = resolveGateLookback(outputProcessors);
  const processorContext = (step: number): ProcessorContext => ({
    threadId: input.threadId,
    actor: input.actor,
    step,
    ...(input.agentName !== undefined ? { agentName: input.agentName } : {}),
    ...(persona !== undefined ? { persona: persona.id } : {}),
  });

  // Open the run (turn) row FIRST — before the quota gate — so even a quota-rejected run is tracked
  // (the runner settles it `failed`). A checkpointed step so a durable replay reuses the ONE row (no
  // duplicate on resume); `run_id` is then stamped onto every message / tool call / usage row below.
  //
  // The run's queue time is read INSIDE this checkpoint and journaled with it: the body runs once per
  // slice of a durable run, and only the first execution of this step is the moment it left the queue.
  const opened: { queueMs?: number } | undefined = await hooks.step(
    'persist:run:start',
    async () => {
      const queueMs = await readQueueMs(hooks);
      await deps.store.recordRunStart({
        runId: hooks.runId,
        threadId: input.threadId,
        actor: input.actor,
        durable: hooks.durable ?? false,
        ...(input.agentName !== undefined ? { agentName: input.agentName } : {}),
        ...(input.parentRunId !== undefined ? { parentRunId: input.parentRunId } : {}),
        ...(queueMs !== undefined ? { queueMs } : {}),
      });
      return queueMs !== undefined ? { queueMs } : {};
    },
  );
  if (typeof opened === 'object' && opened !== null && typeof opened.queueMs === 'number') {
    clock.queueMs = opened.queueMs;
  }
  // Where each step's time went, filled as the steps run (or replay from their checkpoints).
  const stepTimings: RunStepTiming[] = [];
  clock.steps = stepTimings;

  if (deps.quota !== undefined) {
    const quota = deps.quota;
    const state = await hooks.step('quota:check', () => quota.check(input.actor.id, deps.day));
    if (!state.withinLimit) {
      throw new QuotaExceededError();
    }
  }

  // Attachments arrive already staged (the upload route + AttachmentStagingStore turned bytes into a
  // model-fetchable url), so persisting them here is a plain field write — no IO to wrap in a step.
  // The multimodal content parts are built by the model adapter at turn time from the url.
  if (input.regenerate === true) {
    // Answer the last exchange again: drop every message after the thread's last user message
    // (keeping it), then answer it. No user message is appended. Its own step name, so a run that
    // is not a regenerate journals exactly what it always did.
    await hooks.step('regenerate:truncate', async () => {
      const existing = await deps.store.getThread(input.threadId);
      const messages = existing?.messages ?? [];
      let lastUserIndex = -1;
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (messages[index]?.role === 'user') {
          lastUserIndex = index;
          break;
        }
      }
      const firstDropped = messages[lastUserIndex + 1];
      if (firstDropped !== undefined) {
        await deps.store.truncateFrom(input.threadId, firstDropped.id);
      }
    });
  } else {
    await hooks.step('persist:user', () =>
      deps.store.appendMessage({
        threadId: input.threadId,
        role: 'user',
        content: input.userText,
        runId: hooks.runId,
        ...(persona !== undefined ? { persona: persona.id } : {}),
        ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
        ...(input.sentAt !== undefined ? { sentAt: input.sentAt } : {}),
      }),
    );
  }

  const thread = threadForTurn(
    await hooks.step<RecordedThreadLoad | null>('load:thread', () =>
      readThreadForTurn(deps, input, turnMessageLimit(deps.historyWindow)).then((loaded) =>
        loaded === null
          ? { messages: [], actionApprovalMode: deps.actionApprovalMode ?? 'blocking' }
          : { ...loaded, actionApprovalMode: deps.actionApprovalMode ?? 'blocking' },
      ),
    ),
  );
  // With no window configured this whole block is skipped, so an existing deployment sends the
  // messages `load:thread` returned and records byte-identical checkpoints.
  let modelMessages: ModelMessage[] = thread.messages;
  // The folded summary of what the window left out, appended to the system prompt just before the
  // first model call — see {@link liftLeadingSystem}.
  let historyBlocks: string[] = [];
  if (deps.historyWindow !== undefined) {
    const window = deps.historyWindow;
    modelMessages = (await (hooks.patched?.(HISTORY_SELECT_PATCH) ?? Promise.resolve(true)))
      ? await applyHistoryWindow(window, deps, input, hooks, thread.messages, hooks.step)
      : // A run whose history holds the single `history:window` checkpoint replays against it: a
        // completed one returns its recorded messages without re-running anything, and one that has
        // yet to reach it runs the whole fold INSIDE that one checkpoint — nested checkpoints would
        // take positions the recorded shape never had, and go missing the moment the outer one
        // replays from cache.
        await hooks.step('history:window', () =>
          applyHistoryWindow(window, deps, input, hooks, thread.messages, (_name, fn) => fn()),
        );
    const lifted = liftLeadingSystem(modelMessages);
    modelMessages = lifted.messages;
    historyBlocks = lifted.system;
  }

  // Generative-UI telemetry: when each UI call's frames reach the stream (only watched when the
  // registry has a UI tool and the store records it). The turn's start is this process's clock: a
  // run resumed elsewhere measures from its resume.
  const turnStartedAt = Date.now();
  const genuiOn =
    deps.store.recordGenuiCalls !== undefined &&
    deps.registry
      .allSpecs()
      .some((spec) => spec.genui !== undefined && spec.genui.telemetry !== false);
  const genuiFrames = genuiOn ? observeGenuiFrames(await hooks.openSink()) : undefined;
  const firstText = observeFirstText(genuiFrames?.writer ?? (await hooks.openSink()));
  const writer = firstText.writer;
  const genuiTurn = new GenuiTurnTelemetry();
  let lastText = '';
  let steps = 0;
  let totalInput = 0;
  let totalOutput = 0;
  // Run-level cost rollup: sum only the steps whose cost we actually know (provider-reported or
  // priced). If NO step had a cost, the run's `cost_usd` stays `null` — never a fabricated `0`.
  let totalCost = 0;
  let hasCost = false;
  let lastModelId: string | undefined;
  let structured: TOutput | undefined;

  publishAgentRunStarted({
    runId: hooks.runId,
    threadId: input.threadId,
    actorId: input.actor.id,
    ...(persona !== undefined ? { persona: persona.id } : {}),
  });

  // What the assistant already believes about this person, folded in ABOVE the retrieved passages
  // and the skills catalog — most durable first, so a reader meets the standing facts before the
  // passages this one question pulled.
  //
  // One checkpoint, holding the WHOLE digest: the scopes the resolver returned and the entries that
  // survived selection, precedence and the ceiling. That payload is what the block is rendered from
  // AND what a later `remember` call is authorized against — so which memories entered this prompt,
  // and which scopes this turn could write, are facts the journal holds rather than answers a
  // replaying process's provider would give afresh. Where the host runs an index, the SEARCH happens
  // in here too: a ranking is the most re-derivable decision in this library, so a replay has to
  // read its result back rather than ask an index that has since moved.
  //
  // THE QUERY IS THE USER'S OWN MESSAGE, and nothing else. It is the only thing available before the
  // first model call — which is where memory has to be, since a memory is worthless unless it is in
  // front of the model on the turn nobody thought to look — and it is already a journaled input to
  // this run, so it needs no determinism machinery of its own. What it fails at is a turn with no
  // topic ("and the other thing?"): `pinned` is the answer to those, not a cleverer query.
  let memoryDigest: MemoryDigest | undefined;
  if (deps.memory !== undefined) {
    const config = deps.memory;
    memoryDigest = await hooks.step('memory:digest', () =>
      offerMemories({ config, ctx: skillContext(input), query: input.userText }),
    );
    // No entries, no block: an actor the assistant has concluded nothing about pays nothing, rather
    // than reading a heading over an empty list and inferring something from its presence.
    const digest = memoryDigest;
    if (digest.entries.length > 0) {
      system = `${system}\n\n${buildMemoryBlock({
        entries: digest.entries,
        writable: memoryIsWritable(deps),
        partial: digest.omitted > 0 || digest.recalled === true,
      })}`;
    }
  }

  // Hindsight-style structured memory auto-recall (opt-in per agent via `structuredMemory`).
  let structuredMemoryScope: import('./types.js').StructuredMemoryScope | null | undefined;
  if (deps.structuredMemory !== undefined) {
    const sm = deps.structuredMemory;
    structuredMemoryScope = await hooks.step('structured_memory:scope', async () =>
      sm.config.resolveBank({
        actor: input.actor,
        threadId: input.threadId,
        ...(input.agentName !== undefined ? { agentName: input.agentName } : {}),
        ...(input.pageContext !== undefined ? { pageContext: input.pageContext } : {}),
      }),
    );
    if (
      structuredMemoryScope?.bankId.trim() &&
      sm.config.autoRecall !== false &&
      input.userText.trim()
    ) {
      const scope = structuredMemoryScope;
      const scopeFilter =
        scope.scopeFilter ??
        (scope.scopeTags && scope.scopeTags.length > 0
          ? { allowedTags: scope.scopeTags }
          : undefined);
      // Best-effort, like auto-retain: memory that cannot be read (an embedding API down, a
      // database hiccup) must not take the turn down with it — the agent answers without it.
      const recallBlock = await hooks.step('structured_memory:recall', async () => {
        try {
          const setting =
            typeof sm.config.autoRecall === 'function'
              ? await sm.config.autoRecall({
                  actor: input.actor,
                  threadId: input.threadId,
                  ...(input.agentName !== undefined ? { agentName: input.agentName } : {}),
                  ...(input.pageContext !== undefined ? { pageContext: input.pageContext } : {}),
                })
              : (sm.config.autoRecall ?? true);
          if (!setting) return '';
          return formatRecallBlock(await recallForTurn(setting === true ? {} : setting));
        } catch (error) {
          console.warn(
            `[@adonis-agora/agent] structured_memory auto-recall skipped for thread ${input.threadId}:`,
            error instanceof Error ? error.message : String(error),
          );
          return '';
        }
      });
      async function recallForTurn(recallOpts: import('./types.js').StructuredMemoryAutoRecall) {
        return sm.service.recall({
          bankId: scope.bankId,
          tenantId: scope.tenantId ?? input.actor.tenantRef ?? null,
          query: input.userText,
          budget: recallOpts.budget ?? 'low',
          limit: recallOpts.limit ?? 8,
          ...(recallOpts.maxTokens !== undefined ? { maxTokens: recallOpts.maxTokens } : {}),
          ...(recallOpts.kinds !== undefined ? { kinds: recallOpts.kinds } : {}),
          ...(recallOpts.rerank !== undefined ? { rerank: recallOpts.rerank } : {}),
          ...(recallOpts.timeoutMs !== undefined ? { timeoutMs: recallOpts.timeoutMs } : {}),
          ...(scopeFilter !== undefined ? { scopeFilter } : {}),
          actorRef: input.actor.id,
        });
      }
      if (recallBlock) {
        system = `${system}\n\n${recallBlock}`;
      }
    }
  }

  // Inject-mode RAG: retrieve once for the user message and fold the passages into the system prompt.
  // Wrapped in `hooks.step` so a durable replay reuses the SAME passages (no re-query, deterministic
  // prompt). Recorded below as a synthetic auto-executed `retrieve` tool call on the first assistant
  // message, so citations surface through the same machinery as an agentic search would.
  let injectedPassages: Passage[] | undefined;
  if (deps.retriever !== undefined) {
    const retriever = deps.retriever;
    const topK = deps.retrievalTopK ?? 5;
    // Span the retrieval INSIDE the step body so durable replay (which returns the cached passages)
    // never re-emits it. traceId = runId correlates it into the turn's waterfall.
    //
    // The filter is derived HERE, inside the step body, not before `hooks.step` is called: durable
    // replay must reuse the cached passages rather than recomputing a filter that might have
    // changed since. `retrievalFilter` is called synchronously — if it throws, that throw
    // propagates out of the step (the `async` wrapper below turns a synchronous throw into a
    // rejection) and fails the turn. It must NEVER be caught here and treated as "no filter": a
    // filter that fails open is worse than no filter, because the operator believes it is on.
    // With no hook configured, `filter` is omitted from `options` entirely (not set to
    // `undefined`) so existing single-tenant deployments send byte-identical options.
    const retrieved = await hooks.step('retrieve', async () => {
      const options: RetrieveOptions = {
        topK,
        ...(deps.retrievalFilter !== undefined
          ? { filter: deps.retrievalFilter(input.actor) }
          : {}),
      };
      return spannedAgent(
        'retrieval',
        hooks.runId,
        { runId: hooks.runId, queryLength: input.userText.length, topK },
        // `retrieveWithUsage` quando o retriever sabe contar; senão o `retrieve` de sempre,
        // embrulhado no mesmo formato. É assim que um retriever de terceiro, escrito antes desta
        // capacidade, continua funcionando sem mudar uma linha.
        async (): Promise<RetrievalResult> =>
          typeof retriever.retrieveWithUsage === 'function'
            ? retriever.retrieveWithUsage(input.userText, options)
            : { passages: await retriever.retrieve(input.userText, options) },
        (result) => ({ count: result.passages.length }),
      );
    });
    const passages = retrieved.passages;

    // O embedding da consulta é gasto, e vai para o ledger como qualquer outro. Dentro de um
    // `hooks.step` porque uma retomada durable NÃO pode cobrar duas vezes pelo mesmo embedding.
    //
    // O `modelId` vem do que o provider REPORTOU; sem ele não há como precificar, e gravar um
    // placeholder faria a linha parecer precificável e sair como $0.00 — pior do que a ausência.
    if (retrieved.usage !== undefined && retrieved.usage.inputTokens > 0) {
      const embeddingUsage = retrieved.usage;
      await hooks.step('persist:usage:embedding', () =>
        recordUsageRow(deps.store, {
          threadId: input.threadId,
          ...usageAttribution(input),
          actorRef: input.actor.id,
          runId: hooks.runId,
          modelId: embeddingUsage.modelId ?? 'unknown',
          purpose: 'embedding',
          // Embedding só tem lado de entrada. `outputTokens: 0` é o fato, não um placeholder.
          usage: { inputTokens: embeddingUsage.inputTokens, outputTokens: 0 },
        }),
      );
    }

    if (passages.length > 0) {
      injectedPassages = passages;
      system = `${system}\n\n${buildContextBlock(passages)}`;
    }
    publishAgentRetrieved({
      runId: hooks.runId,
      queryLength: input.userText.length,
      count: passages.length,
    });
  }

  // The skills catalog, LAST of the agent's own blocks in the system prompt (base prompt, persona,
  // retrieved context, this) — so a reader of the assembled prompt meets the agent's own
  // instructions before the menu of ones it could go and fetch.
  //
  // One checkpoint, holding the WHOLE offer: the scopes the resolver returned and the entries that
  // survived precedence. That payload is what the block is rendered from and what a later `skill`
  // call is served against, so the two things a turn's prompt depends on — which scopes applied, and
  // which skills they yielded — are facts the journal holds rather than answers a replaying
  // process's provider would give afresh.
  let skillOffer: SkillOffer | undefined;
  if (deps.skills !== undefined) {
    const config = deps.skills;
    skillOffer = await hooks.step('skills:catalog', () => offerSkills(config, skillContext(input)));
    // No entries, no block: an actor whose scopes yield nothing pays nothing, rather than reading a
    // heading over an empty list and wondering what it was for.
    if (skillOffer.entries.length > 0) {
      system = `${system}\n\n${buildSkillsBlock(skillOffer.entries)}`;
    }
  }

  // Fetched ONCE per run (not per step) and reused for every step's cost estimate below. Returned as
  // a plain array (not the Map built from it) so a durable runner can JSON-cache the step's result.
  let prices: CurrentModelPrice[] = [];
  if (deps.pricingStore !== undefined) {
    const pricingStore = deps.pricingStore;
    prices = await hooks.step('pricing:list', () => pricingStore.listCurrentPrices());
  }
  const priceByModel = new Map(prices.map((price) => [price.modelId, price]));

  // The configured intake, LAST before the first model call: everything the run records about itself
  // (the run row, retrieval, prices) is settled before the turn parks on a person, who may take a
  // day. The whole block is reachable only through `deps.intake`.
  if (deps.intake !== undefined) {
    const asked = await runIntake({
      intake: deps.intake,
      deps,
      input,
      hooks,
      writer,
      // Whether this thread had already been answered when the turn began — taken off
      // `load:thread`'s CACHED result so a replay decides the intake the way the first attempt did.
      threadHasAssistant: thread.hasAssistantMessage,
    });
    if (asked !== null) {
      modelMessages.push(asked);
    }
  }

  // The history summary, LAST in the system block: it stands in for the oldest part of the
  // conversation, so it reads right before the messages that continue it — and, being the part that
  // changes as the thread grows, it sits after every stable block a provider's prompt cache keys on.
  for (const block of historyBlocks) {
    if (block !== '') system = `${system}\n\n${block}`;
  }

  // NOTE: no try/finally around this loop. A durable runner suspends by THROWING through the stack
  // at `awaitApproval` (ctx.waitForSignal); a finally would then call writer.end() on every suspend
  // and prematurely close the live stream. We only end on normal completion — the throw propagates
  // to the engine, and the resumed replay reaches the writer.end() below.
  for (let i = 0; i < maxSteps; i += 1) {
    // Between steps, and therefore before the next model call: the cheapest point to stop at.
    await haltIfCancelled(hooks);
    const tools = withBuiltInTools({
      tools: await deps.registry.definitionsFor(
        input.actor,
        deps.rolesPolicy,
        intersectAllow(persona?.allowedTools, deps.toolAllowList),
        {
          threadId: input.threadId,
          ...(input.uiCapabilities !== undefined ? { uiCapabilities: input.uiCapabilities } : {}),
          channel: turnChannel(input.pageContext),
          ...(input.agentName !== undefined ? { agentName: input.agentName } : {}),
        },
      ),
      ask: deps.ask,
      // Nothing to load (no skill for this actor — e.g. a personal agent), nothing to offer.
      skills: skillOffer !== undefined && skillOffer.entries.length > 0,
      // Not to an actor with no memory scope (a personal agent: `personalAgentScopes`) — it could
      // write nowhere, and offering it makes the model promise to remember.
      memory:
        memoryDigest !== undefined && memoryDigest.scopes.length > 0 && memoryIsWritable(deps),
    });

    // Every step, not once per run: the transcript grows between steps, so a processor that only saw
    // the opening prompt would wave through whatever a tool result carried back. The result is a
    // per-step DERIVED prompt — `modelMessages` stays the loop's canonical transcript, so a redaction
    // never becomes the thread's own memory of what was said.
    let prompt: ProcessedPrompt = { system, messages: modelMessages };
    if (inputProcessors.length > 0) {
      prompt = await hooks.step(`process:input:${i}`, () =>
        runInputProcessors({ processors: inputProcessors, prompt, ctx: processorContext(i) }),
      );
    }

    // Span the model call INSIDE the step body (replay-safe). The turn's raw text/output never rides
    // the span — only token counts + name/length metadata (the point events' redaction posture).
    // Stamped from THIS process's registry, which is the one that built `tools` for the call above —
    // and stamped INSIDE the checkpoint, so the kinds are journaled with the calls they describe
    // rather than re-derived by whatever process replays this turn.
    let turn: BufferedModelTurnResult = await hooks.step(`llm:${i}`, async () => {
      const timed = await timedSpan(
        'llm.turn',
        hooks.runId,
        { runId: hooks.runId, step: i },
        async (): Promise<BufferedModelTurnResult> => {
          const incremental =
            gateMode === 'incremental'
              ? createIncrementalGate({
                  processors: outputProcessors,
                  ctx: processorContext(i),
                  lookbackChars: gateLookback,
                  writer,
                })
              : undefined;
          const buffer = gateMode === 'whole' ? createFrameBuffer() : undefined;
          // Written from inside this checkpoint, like every frame the model streams, so a replay
          // that returns the journaled turn never opens the step twice.
          await writer.write({ t: 'event', event: { kind: 'step-start' } });
          const announced = announcedToolCalls(incremental?.writer ?? buffer?.writer ?? writer);
          // A tool that previews its input (genui's streaming tree) gets partial `ui` frames
          // while the model writes its arguments. Added BELOW the observer: a preview is shown,
          // never part of what the turn persists.
          const previews = previewToolInputs(announced.writer, async (name, toolCallId) =>
            tools.some((definition) => definition.name === name)
              ? deps.registry.previewInput(name, {
                  actor: input.actor,
                  threadId: input.threadId,
                  toolCallId,
                  ...(input.agentName !== undefined ? { agentName: input.agentName } : {}),
                  ...(input.uiCapabilities !== undefined
                    ? { uiCapabilities: input.uiCapabilities }
                    : {}),
                  channel: turnChannel(input.pageContext),
                })
              : undefined,
          );
          // Reasoning and pushed UI are read off the frames INSIDE this checkpoint, so they are
          // journaled with the turn and a replay persists the same thinking instead of none.
          const frames = observeTurnFrames(previews.writer);
          const result = withTurnFrames(
            await abortableModelCall(hooks, (signal) =>
              deps.model.runTurn({
                system: prompt.system,
                messages: prompt.messages,
                tools,
                sink: frames.writer,
                ...signal,
              }),
            ),
            frames.summary(),
          );
          // A provider that streams no tool frames still gets its calls announced — an outcome
          // for a call the client never saw announced drops the whole message there.
          await announced.announceRest(result.toolCalls, tools);
          // Journaled with the turn, so whichever process settles the calls withdraws the same
          // previews the stream showed.
          const shownPreviews = previews.shown();
          const previewed = shownPreviews.length > 0 ? { previews: shownPreviews } : {};
          if (incremental !== undefined) {
            await incremental.settled();
            const refusal = incremental.rejection();
            return {
              ...result,
              ...previewed,
              releasedText: incremental.released(),
              ...(refusal !== undefined ? { gateRejection: refusal } : {}),
            };
          }
          return buffer === undefined
            ? { ...result, ...previewed }
            : { ...result, ...previewed, bufferedFrames: buffer.frames() };
        },
        (result) => ({
          ...(result.modelId !== undefined ? { modelId: result.modelId } : {}),
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
          textLength: result.text.length,
          toolCalls: result.toolCalls.length,
        }),
      );
      // The span's own duration rides the journaled turn, so a replay counts the call once.
      return {
        ...(await stampToolKinds(
          timed.value,
          { ...deps, actionApprovalMode: thread.actionApprovalMode ?? 'blocking' },
          input,
          hooks,
        )),
        modelMs: Math.round(timed.durationMs),
      };
    });
    const stepTiming: RunStepTiming = {
      step: i,
      ...(typeof turn.modelMs === 'number' ? { modelMs: turn.modelMs } : {}),
      tools: [],
      toolsMs: 0,
    };
    stepTimings.push(stepTiming);

    // The gate runs before ANYTHING downstream: before the held frames reach the subscriber, before
    // the assistant message is persisted, before this text becomes the next step's context.
    let rejection: GateRejection | undefined;
    if (gateMode !== 'off') {
      const gate = await hooks.step(`process:output:${i}`, async () => {
        // Which release this turn still owes is read from the JOURNALED model result, never from the
        // chain configured on whichever process is running now: `releasedText` is the record that a
        // prefix already reached the reader, so a run that resumes under a re-declared chain cannot
        // flush the same answer a second time.
        const released = turn.releasedText;
        // A refusal an incremental gate already reached. Re-running the chain would bill the same
        // verdict twice.
        if (turn.gateRejection !== undefined) {
          return { text: turn.text, rejection: turn.gateRejection };
        }
        const settled = await runOutputProcessors({
          processors: outputProcessors,
          answer: { text: turn.text, toolCalls: turn.toolCalls },
          ctx: processorContext(i),
        });
        // Releasing inside the same checkpoint as the verdict is what makes "refused" and "nothing
        // was streamed" one fact rather than two that a suspend could separate. For an incremental
        // turn the second half of that is weaker by construction — a prefix is already out — and the
        // whole-answer pass stays authoritative for both the stream and the store.
        if (settled.rejection === undefined) {
          if (released === undefined) {
            for (const frame of releaseGatedFrames({
              frames: turn.bufferedFrames ?? [],
              text: settled.text,
            })) {
              await writer.write(frame);
            }
          } else {
            const tail = gateTail({ processors: outputProcessors, released, text: settled.text });
            if (tail.length > 0) {
              await writer.write({ t: 'text', v: tail });
            }
          }
        }
        return settled;
      });
      rejection = gate.rejection;
      turn = { ...turn, text: gate.text };
    }

    // provider-reported model wins over the configured fallback, so cost can't misattribute
    const resolvedModelId = turn.modelId ?? deps.modelId ?? 'unknown';
    lastModelId = resolvedModelId;
    // Provider-reported spend wins; else an estimate from the (once-per-run cached) price list; else
    // `null` — stamped onto the persisted assistant message's `usage.costUsd` below.
    // `resolveModelPrice` e não `priceByModel.get`: o provider responde com o snapshot datado
    // (`gpt-4o-mini-2024-07-18`) e o operador precifica o alias (`gpt-4o-mini`). Ver o helper.
    const costUsd = resolveCostUsd(
      turn.usage,
      turn.costUsd,
      resolveModelPrice(priceByModel, resolvedModelId),
    );

    await hooks.step(`persist:usage:${i}`, () =>
      recordUsageRow(deps.store, {
        threadId: input.threadId,
        ...usageAttribution(input),
        actorRef: input.actor.id,
        runId: hooks.runId,
        modelId: resolvedModelId,
        purpose: 'chat',
        usage: turn.usage,
        // The provider's cost when reported, else the estimate (marked `costSource: 'estimate'`), so
        // the ledger, the quota's USD windows, the run and the message all carry the same figure.
        ...usageCost(turn.usage, turn.costUsd, resolveModelPrice(priceByModel, resolvedModelId)),
      }),
    );
    if (costUsd !== null) {
      totalCost += costUsd;
      hasCost = true;
    }
    if (deps.quota !== undefined) {
      const quota = deps.quota;
      await hooks.step(`quota:bump:${i}`, () =>
        quota.bump(input.actor.id, deps.day, turn.usage.inputTokens + turn.usage.outputTokens),
      );
    }

    // Thrown only AFTER the two accounting checkpoints above: those tokens were genuinely spent, and
    // a refusal that also hid its own cost would let a mis-tuned gate burn a budget invisibly.
    if (rejection !== undefined) {
      throw new OutputRejectedError(rejection.processor, rejection.reason);
    }

    steps += 1;
    totalInput += turn.usage.inputTokens;
    totalOutput += turn.usage.outputTokens;
    lastText = turn.text;

    // Restating the GATED text, never the model's raw reply: the formatting pass is a translation of
    // the answer that survived the output chain, not a second route out of the model.
    if (turn.toolCalls.length === 0 && deps.outputSchema !== undefined) {
      structured = await structureAnswer({
        schema: deps.outputSchema,
        deps,
        input,
        hooks,
        messages: restatementPrompt({
          messages: prompt.messages,
          answer: turn.text,
          fromTranscript: deps.outputFromTranscript === true,
        }),
        step: i,
        priceByModel,
        ctx: processorContext(i),
      });
    }

    publishAgentMessage({
      runId: hooks.runId,
      threadId: input.threadId,
      role: 'assistant',
      textLength: turn.text.length,
    });
    // Inject-mode retrieval and the structured answer both reach a reader as ordinary tool calls.
    // Their ids come off the RUN rather than the message they hang from, because the message does
    // not exist yet and both have to be on the append below: a reader pairs a call with its result
    // off the message, so a call added afterwards renders as a tool still running. Every value here
    // is already settled by a checkpoint this turn ran (`retrieve`, `structured:<step>:<n>`), so a
    // replay rebuilds the same pair rather than minting one.
    const synthetic: SyntheticToolCall[] = [];
    if (i === 0 && injectedPassages !== undefined) {
      const call: ToolCallRequest = {
        id: `retrieve-${hooks.runId}`,
        name: 'retrieve',
        input: { query: input.userText },
      };
      const output = { passages: injectedPassages };
      synthetic.push({
        step: 'persist:retrieval',
        call,
        result: { id: call.id, name: call.name, output },
      });
    }
    if (structured !== undefined) {
      const call: ToolCallRequest = {
        id: `structured-${hooks.runId}`,
        name: 'structured_output',
        input: {},
      };
      synthetic.push({
        step: 'persist:structured',
        call,
        result: { id: call.id, name: call.name, output: structured },
      });
    }
    const messageCalls = [...turn.toolCalls, ...synthetic.map((entry) => entry.call)];
    const syntheticResults = synthetic.map((entry) => entry.result);

    // A Stop that landed while the model was answering: nothing of this step is persisted, so the
    // thread does not gain an answer after whatever the stop made room for.
    await haltIfCancelled(hooks);
    const finishFrame: StreamFrame = {
      t: 'event',
      event: {
        kind: 'step-finish',
        usage: turn.usage,
        costUsd,
        ...(turn.reasoningMs !== undefined ? { reasoningMs: turn.reasoningMs } : {}),
        ...(turn.modelId !== undefined ? { model: turn.modelId } : {}),
      },
    };
    // A step that ended with no text and nothing else on it (no call, no pushed UI, no reasoning)
    // is not written: the row would say nothing to a reader, and replayed on the next turn its empty
    // content gets the WHOLE request refused by Anthropic and Bedrock. Such a step has no tool calls,
    // so it is the final one. The checkpoint still runs (holding `null`) and still ends the step.
    const blankStep =
      turn.text.trim().length === 0 &&
      messageCalls.length === 0 &&
      (turn.ui === undefined || turn.ui.length === 0) &&
      turn.reasoning === undefined;
    const assistant = await hooks.step(`persist:assistant:${i}`, async () => {
      if (blankStep) {
        await writer.write(finishFrame);
        return null;
      }
      const appended = await deps.store.appendMessage({
        threadId: input.threadId,
        role: 'assistant',
        content: turn.text,
        runId: hooks.runId,
        usage: { ...turn.usage, costUsd },
        ...(persona !== undefined ? { persona: persona.id } : {}),
        ...(turn.reasoning !== undefined ? { reasoning: turn.reasoning } : {}),
        ...(turn.reasoningMs !== undefined ? { reasoningMs: turn.reasoningMs } : {}),
        ...(turn.ui !== undefined && turn.ui.length > 0 ? { ui: turn.ui } : {}),
        ...(messageCalls.length > 0 ? { toolCalls: messageCalls } : {}),
        ...(syntheticResults.length > 0 ? { toolResults: syntheticResults } : {}),
      });
      // The synthetic calls go out as the same pair of frames an executed read writes, so a live
      // reader draws them with the tool-call machinery it already has. Streamed from inside this
      // checkpoint — which spends no new position — so a replay never re-sends them.
      for (const entry of synthetic) {
        await writer.write({
          t: 'event',
          event: {
            kind: 'tool-input-available',
            id: entry.call.id,
            name: entry.call.name,
            input: entry.call.input,
            toolKind: 'read',
          },
        });
        await writer.write({
          t: 'event',
          event: { kind: 'tool-output', id: entry.call.id, output: entry.result.output },
        });
      }
      // A turn that called no tools ends its step here; one that did ends it once the tools
      // settle (`persist:toolresults`), so the outputs land inside the step that asked for them.
      if (turn.toolCalls.length === 0) {
        await writer.write(finishFrame);
      }
      return appended;
    });
    if (assistant === null) {
      break;
    }
    modelMessages.push({
      role: 'assistant',
      content: turn.text,
      ...(messageCalls.length > 0 ? { toolCalls: messageCalls } : {}),
      ...(syntheticResults.length > 0 ? { toolResults: syntheticResults } : {}),
    });

    for (const entry of synthetic) {
      const { call, result } = entry;
      await hooks.step(`${entry.step}:${assistant.id}`, async () => {
        await deps.store.recordToolCall({
          toolCallId: call.id,
          messageId: assistant.id,
          toolName: call.name,
          toolType: 'read',
          input: call.input,
          status: 'auto_executed',
          runId: hooks.runId,
        });
        await deps.store.updateToolCall({
          toolCallId: call.id,
          runId: hooks.runId,
          status: 'executed',
          output: result.output,
        });
      });
    }

    if (turn.toolCalls.length === 0) {
      break;
    }

    const results: ToolResult[] = [];
    const turnCalls: ToolTurnContext = {
      deps,
      input,
      hooks,
      messageId: assistant.id,
      writer,
      toolUi: new Map(),
      toolText: new Map(),
      halt: { terminal: false },
      actionApprovalMode: thread.actionApprovalMode ?? 'blocking',
      ...(skillOffer !== undefined ? { skills: skillOffer } : {}),
      ...(memoryDigest !== undefined ? { memory: memoryDigest } : {}),
      toolTimings: [],
    };
    // A model routinely asks for several tools at once, and running them back to back makes the
    // turn cost their sum. Overlapping them is safe here because a checkpoint position is handed
    // out on the CALL, not when the work settles: launching every invocation in one tick — what
    // `hooks.parallel` promises — pins the `tool:` block in call order however the tools then
    // finish. The claim and persist checkpoints stay sequential around it.
    //
    // Only a turn whose every call is a plain `read` qualifies:
    //   - an `action` suspends on an approval signal, which is human time rather than I/O, so
    //     overlapping what follows it buys nothing — and reserving an invocation position for a
    //     call that may yet be REJECTED spends a position the rejected branch never fills.
    //   - an `agent` delegation is `ctx.child`, whose parallel form is the runtime's own `ctx.all`:
    //     one workflow ref over a reserved block, carrying the `parallelGroup` bookkeeping that
    //     makes a fan render as a fan. That is not N independent task closures, so it cannot ride
    //     this hook.
    // The kinds come from the `persist:toolcall` checkpoints, never from a local registry lookup,
    // so every process replaying this turn reaches the same verdict.
    const parallel = hooks.parallel;
    if (
      parallel !== undefined &&
      turn.toolCalls.length > 1 &&
      (await (hooks.patched?.(PARALLEL_TOOLS_PATCH) ?? Promise.resolve(true)))
    ) {
      // Claiming the whole turn first is what makes the kinds knowable before the first execution —
      // and it is also what moves the checkpoints, hence the `patched` gate above.
      const claimed: ClaimedToolCall[] = [];
      for (const call of turn.toolCalls) {
        claimed.push(await claimToolCall(turnCalls, call));
      }
      // A `skill` load and a `remember` write qualify alongside a `read`: each takes its position on
      // the call exactly as a read does, and each spends a read's `tool:`/`persist:` names. What
      // disqualifies the other kinds is not that they have effects — it is that an `action` suspends
      // on human time and an `agent` delegation is the runtime's own child-workflow fan.
      if (
        claimed.every(
          (entry) =>
            entry.toolType === 'read' || entry.toolType === 'skill' || entry.toolType === 'memory',
        )
      ) {
        results.push(...(await invokeClaimedToolsTogether(turnCalls, parallel, claimed)));
      } else {
        for (const entry of claimed) {
          results.push(await runClaimedToolCall(turnCalls, entry));
        }
      }
    } else {
      for (const call of turn.toolCalls) {
        results.push(await runClaimedToolCall(turnCalls, await claimToolCall(turnCalls, call)));
      }
    }
    // Settled, in call order: the step's tool time, parallel calls counted once.
    const ranTools = turnCalls.toolTimings ?? [];
    const order = new Map(turn.toolCalls.map((call, index) => [call.id, index]));
    ranTools.sort(
      (left, right) => (order.get(left.toolCallId) ?? 0) - (order.get(right.toolCallId) ?? 0),
    );
    stepTiming.tools = ranTools.map((entry) => ({
      toolCallId: entry.toolCallId,
      toolName: entry.toolName,
      ms: entry.ms,
    }));
    stepTiming.toolsMs = toolsWallClockMs(ranTools);
    // The outputs land on the assistant message that made the calls. A reader reopening the thread
    // pairs a call with its result off THAT message, so results that only reached the tool-call
    // table leave every tool in the turn rendering as one still running.
    //
    // A position of its own, hence the marker: a run that suspended mid-turn under the shape
    // without it has no room for a checkpoint between the last tool's persist and the next `llm:`.
    // Every value written here comes from a checkpoint above, so a replay writes the same list.
    // Worked out OUTSIDE the checkpoint below (the attempt count carries across steps, and a replay
    // must count the same), recorded inside it (a replay does not record twice).
    const genuiRows =
      genuiFrames === undefined
        ? []
        : genuiTurn.rows({
            runId: hooks.runId,
            threadId: input.threadId,
            actorRef: input.actor.id,
            ...(input.agentName !== undefined ? { agentName: input.agentName } : {}),
            step: i,
            channel: turnChannel(input.pageContext),
            modelId: resolvedModelId,
            startedAt: turnStartedAt,
            usage: turn.usage,
            costUsd,
            ...(costUsd !== null
              ? {
                  costSource: usageCost(
                    turn.usage,
                    turn.costUsd,
                    resolveModelPrice(priceByModel, resolvedModelId),
                  ).costSource,
                }
              : {}),
            text: turn.text,
            calls: turn.toolCalls,
            results,
            markerOf: (name) => deps.registry.spec(name)?.genui,
            frames: genuiFrames.times,
            now: Date.now(),
          });
    if (await (hooks.patched?.(MESSAGE_TOOL_RESULTS_PATCH) ?? Promise.resolve(true))) {
      await hooks.step(`persist:toolresults:${i}`, async () => {
        await deps.store.setMessageToolResults(assistant.id, [...results, ...syntheticResults]);
        // What the tools pushed joins what the model turn streamed, on the same message, in call
        // order. Every list here was read off a checkpoint above, so a replay writes the same value.
        const fallbackText = escapeUnsafeToolUiText(
          turn.toolCalls
            .map((call) => turnCalls.toolText.get(call.id))
            .filter(Boolean)
            .join('\n'),
        );
        if (fallbackText)
          await deps.store.appendMessage({
            threadId: input.threadId,
            role: 'assistant',
            content: fallbackText,
          });
        const toolUi = turn.toolCalls.flatMap((call) => turnCalls.toolUi.get(call.id) ?? []);
        if (toolUi.length > 0) {
          await deps.store.setMessageUi?.(assistant.id, mergeUi(turn.ui, toolUi));
        }
        // A preview of a call's input that the call's own push did not replace (it failed, was
        // refused, or degraded to text) is withdrawn before its outcome: a live client never keeps
        // a half-written layout the message will not have.
        for (const preview of turn.previews ?? []) {
          const pushed = turnCalls.toolUi.get(preview.toolCallId) ?? [];
          if (!pushed.some((component) => component.id === preview.id)) {
            await writer.write(withdrawPreviewFrame(preview));
          }
        }
        // Every value here comes from a checkpoint above, so a replay would write the same frames —
        // and, being inside this one, it never writes them at all.
        for (const result of results) {
          await writer.write({ t: 'event', event: outcomeFrame(result) });
        }
        await writer.write(finishFrame);
        if (genuiRows.length > 0) {
          try {
            await deps.store.recordGenuiCalls?.(genuiRows);
          } catch {
            // Telemetry is best-effort: it never fails the turn.
          }
        }
      });
    }
    modelMessages.push({ role: 'user', content: '', toolResults: results });
    const toolText = escapeUnsafeToolUiText(
      turn.toolCalls
        .map((call) => turnCalls.toolText.get(call.id))
        .filter(Boolean)
        .join('\n'),
    );
    if (toolText) {
      modelMessages.push({ role: 'assistant', content: toolText });
      lastText += `\n${toolText}`;
    }
    // A `terminal` tool succeeded: its effect is the answer, so no model call narrates it. Read off
    // the calls' `persist:toolcall` checkpoints and their outcomes, so a replay ends here too.
    if (turnCalls.halt.terminal || turnCalls.halt.independentProposal) {
      break;
    }
  }

  if (thread.title === '' || thread.title === 'New chat') {
    await hooks.step('persist:title', async () => {
      const title = deriveTitle(input.userText);
      await deps.store.setTitle(input.threadId, title);
      await writer.write({ t: 'event', event: { kind: 'title', title } });
    });
  }

  const delivery = input.deliverTo;
  if (delivery !== undefined) {
    // A detached run's answer has nowhere to go but a message of its own: the turn that delegated it
    // ended without it, so there is no tool result left to fill and no live stream to write into.
    // Stamped with THIS run and agent, which is how a reader tells "the research agent finished" from
    // the assistant's next reply.
    //
    // The position exists only for a run carrying a delivery address, and only a detached
    // delegation's own child run carries one — so every other run's sequence is untouched, and no
    // run journaled before detached delegation existed can reach it.
    await hooks.step('deliver:detached', async () => {
      if ((await deps.store.getThread(delivery.threadId)) === null) {
        // The conversation was deleted while this ran. Delivering into it would resurrect nothing a
        // reader kept, and the tool-call row it would settle went with it.
        return;
      }
      const agent = input.agentName ?? 'default';
      // A run that ended on a blank step has no answer to deliver, and an empty assistant message
      // would poison the delegating thread's next turn. The tool call is still settled below.
      if (lastText.trim().length > 0) {
        await deps.store.appendMessage({
          threadId: delivery.threadId,
          role: 'assistant',
          content: lastText,
          agentName: agent,
          runId: hooks.runId,
        });
      }
      await deps.store.updateToolCall({
        toolCallId: delivery.toolCallId,
        // The call is a row of the run that delegated, not of this one.
        ...(input.parentRunId !== undefined ? { runId: input.parentRunId } : {}),
        status: 'executed',
        output: detachedDelivered({ agent, runId: hooks.runId, text: lastText }),
      });
    });
  }

  // Every text frame of the turn has gone out by now, so its time to first token is known.
  const firstTextAt = firstText.firstTextAt();
  const timings = rollupRunTimings(stepTimings);

  // Settle the run `completed` with its rollup. Normal completion only — the loop never records a
  // failure (it doesn't catch its own crash; that's the runner's job). A checkpointed step so a
  // resumed durable replay settles the ONE row exactly once, and `recordRunEnd` is first-terminal so
  // this can never overwrite a `failed`/`cancelled` a concurrent cancel already wrote.
  await hooks.step('persist:run:end', () =>
    deps.store.recordRunEnd({
      runId: hooks.runId,
      status: 'completed',
      finishedAt: Date.now(),
      stepCount: steps,
      inputTokens: totalInput,
      outputTokens: totalOutput,
      ...(hasCost ? { costUsd: totalCost } : {}),
      ...(firstTextAt !== undefined ? { ttftMs: firstTextAt - turnStartedAt } : {}),
      ...(lastModelId !== undefined ? { modelId: lastModelId } : {}),
      timings,
    }),
  );

  // Hindsight-style post-turn auto-retain by `documentId = "thread:<threadId>"`, a
  // new part every {@link RETAIN_PART_MESSAGES} messages (best-effort).
  if (
    deps.structuredMemory !== undefined &&
    structuredMemoryScope?.bankId.trim() &&
    lastText.trim()
  ) {
    const sm = deps.structuredMemory;
    const mode = sm.config.autoRetain ?? sm.service.defaultAutoRetain;
    if (mode !== 'manual') {
      const scope = structuredMemoryScope;
      await hooks.step('structured_memory:retain', async () => {
        try {
          // A bounded history window loads only the thread's tail; the parts below are counted from
          // its beginning, so read it whole.
          const messages =
            turnMessageLimit(deps.historyWindow) === undefined
              ? thread.messages
              : ((await deps.store.getThread(input.threadId))?.messages ?? thread.messages);
          const lines: string[] = [];
          let turnStart = 0;
          for (const msg of messages) {
            if (msg.role !== 'user' && msg.role !== 'assistant') continue;
            const text = typeof msg.content === 'string' ? msg.content.trim() : '';
            if (!text) continue;
            if (msg.role === 'user') turnStart = lines.length;
            lines.push(`${msg.role === 'user' ? 'User' : 'Assistant'}: ${text}`);
          }
          // What this turn already stored of its answer is in `lastText`.
          if (lines.length > 0) lines.length = turnStart + 1;
          lines.push(`Assistant: ${lastText.trim()}`);
          const debounceMs =
            mode === 'debounced' ? (sm.config.debounceMs ?? sm.service.defaultDebounceMs) : 0;
          // Each stretch of the conversation is its own document, so only the one(s) this turn
          // wrote to are extracted again and what the earlier ones taught stays.
          const firstPart = Math.floor(turnStart / RETAIN_PART_MESSAGES);
          const lastPart = Math.floor((lines.length - 1) / RETAIN_PART_MESSAGES);
          for (let part = firstPart; part <= lastPart; part++) {
            const start = part * RETAIN_PART_MESSAGES;
            const review = async (text: string): Promise<string | null> =>
              sm.config.beforeRetain
                ? sm.config.beforeRetain({
                    content: text,
                    actor: input.actor,
                    threadId: input.threadId,
                    ...(input.agentName !== undefined ? { agentName: input.agentName } : {}),
                    ...(input.pageContext !== undefined ? { pageContext: input.pageContext } : {}),
                    scope,
                  })
                : text;
            const content = await review(
              lines.slice(start, start + RETAIN_PART_MESSAGES).join('\n\n'),
            );
            if (content === null || !content.trim()) continue;
            // The model reads these too, so they pass the same review.
            const preceding =
              start > 0
                ? await review(
                    tailOf(
                      lines.slice(Math.max(0, start - RETAIN_CONTEXT_MESSAGES), start).join('\n\n'),
                    ),
                  )
                : null;
            await sm.service.retain({
              bankId: scope.bankId,
              tenantId: scope.tenantId ?? input.actor.tenantRef ?? null,
              content,
              ...(preceding?.trim() ? { precedingText: preceding } : {}),
              documentId: documentPartId(`thread:${input.threadId}`, part + 1),
              ...(scope.bank !== undefined ? { bank: scope.bank } : {}),
              source: { type: 'thread', id: input.threadId },
              ...(scope.scopeTags !== undefined ? { scopeTags: scope.scopeTags } : {}),
              actorRef: input.actor.id,
              debounceMs,
              async: sm.service.hasDurableDispatcher,
              consolidate: true,
            });
          }
        } catch (error) {
          console.warn(
            `[@adonis-agora/agent] structured_memory auto-retain skipped for thread ${input.threadId}:`,
            error instanceof Error ? error.message : String(error),
          );
        }
        return true;
      });
    }
  }

  await writer.end();
  publishAgentRunFinished({
    runId: hooks.runId,
    threadId: input.threadId,
    steps,
    inputTokens: totalInput,
    outputTokens: totalOutput,
    durationMs: Date.now() - turnStartedAt,
    ...(firstTextAt !== undefined ? { ttftMs: firstTextAt - turnStartedAt } : {}),
    ...(hasCost ? { costUsd: totalCost } : {}),
    ...(lastModelId !== undefined ? { modelId: lastModelId } : {}),
    ...(clock.queueMs !== undefined ? { queueMs: clock.queueMs } : {}),
    modelMs: timings.modelMs,
    toolsMs: timings.toolsMs,
    modelCalls: timings.modelCalls,
    toolCalls: timings.toolCalls,
    stepTimings: timings.steps,
    ...runContext(input),
  });
  return { text: lastText, ...(structured !== undefined ? { object: structured } : {}) };
}
