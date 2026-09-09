import {
  type ProjectChange,
  type ScenarioWorkflowModel,
  collectProjectChanges,
} from "@markartland/shared";
import { applyCacheMarkers } from "./cacheMarkers.js";
import {
  type ChunkRef,
  buildCompressionMessage,
  estimateTokens,
  parseSummary,
  parseTopics,
  rebuildWithCompression,
  recentTail,
} from "./compressor.js";
import { CONTINUATION_NUDGE, REQUIRED_TOOL_NUDGE, isStalledAnnouncement } from "./continuation.js";
import { FlowGuardError } from "./flowGuard.js";
import {
  DEFAULT_LLM_POLICIES,
  type LlmExecutionBudget,
  LlmExecutionError,
  type LlmExecutionPolicy,
  assertBudget,
  errorCodeForFinishReason,
} from "./llmExecution.js";
import type { Skill, SkillSource } from "./skills.js";
import {
  assertSkillToolContract,
  buildInvokeSkillTool,
  buildReadSkillResourceTool,
  frameInjection,
  renderSkillPackageInstructionsAsync,
  skillActivationOptions,
} from "./skills.js";
import type { FrozenPrompt } from "./systemPrompt.js";
import { runToolLoop } from "./toolLoop.js";
import type { ToolRegistry } from "./toolRegistry.js";
import { isToolResultError } from "./toolResult.js";
import { agentMessageText } from "./types.js";
import type {
  AgentMessage,
  ApprovalSessionEvent,
  FlowGuardHook,
  LlmCallInput,
  LlmClient,
  LlmPurpose,
  LlmResponse,
  LlmUsage,
  ProjectStateAccess,
  SkillActivationOptions,
  ToolCall,
  ToolContext,
  UserQuestion,
} from "./types.js";
import {
  type WorkflowRoute,
  type WorkflowSurface,
  assertSkillInvocable,
  renderWorkflowRouteInstructions,
  resolveWorkflowIntent,
  visibleSkillsForRoute,
} from "./workflowPolicy.js";

export interface SessionOptions {
  sessionId: string;
  projectId: string;
  prompt: FrozenPrompt;
  llm: LlmClient;
  tools: ToolRegistry;
  skills: SkillSource;
  state: ProjectStateAccess;
  model?: string;
  /** Resolve the current default model at the start of every user turn. */
  resolveModel?: () => string | undefined;
  subagentModel?: string;
  /** estimated-token threshold that triggers compression */
  compressionThreshold?: number;
  /** number of recent messages kept verbatim through compression */
  keepRecent?: number;
  /** archive a compressed chunk; returns its path */
  archiveChunk?: (markdown: string) => Promise<string>;
  maxToolRounds?: number;
  /** Upper bound for one provider request so a hung local model cannot hold the session forever. */
  llmTimeoutMs?: number;
  /** Idle window for a streaming provider request before it is considered stuck. */
  llmIdleTimeoutMs?: number;
  /** Optional configurable pre-send guard that can rewrite or block malformed task routing. */
  flowGuard?: FlowGuardHook;
  onEvent?: (event: SessionEvent) => void;
  approval?: ToolContext["approval"];
  /**
   * Scenario workflow model for scenario-aware Agent routing (Phase 1.5).
   * When provided, the Agent uses the scenario's stageGraph and
   * capabilityBindings to determine stages and allowed tasks.
   */
  scenarioModel?: ScenarioWorkflowModel | null;
}

export type SessionEvent =
  | { type: "turn_started" }
  | { type: "workflow_route"; route: WorkflowRoute }
  | { type: "skill_started"; skillName: string }
  | {
      type: "flow_guard";
      action: "pass" | "rewrite" | "block";
      matchedRules: string[];
      code?: string;
      reasons?: string[];
    }
  | { type: "assistant_text"; text: string }
  | { type: "assistant_delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  | { type: "tool_call"; call: ToolCall; startedAtMs?: number }
  | { type: "tool_result"; callId: string; result: unknown; durationMs?: number }
  | { type: "approval"; approval: ApprovalSessionEvent }
  | { type: "user_question"; question: UserQuestion }
  | { type: "state_changed"; changes: ProjectChange[] }
  | {
      type: "usage";
      usage: LlmUsage;
      performance?: {
        stepDurationMs?: number | null;
        toolDurationMs?: number | null;
        timeToFirstOutputMs?: number | null;
      };
    }
  | { type: "compressed"; chunkPath?: string; topics?: string | null }
  | { type: "prewarmed" };

interface PendingInjection {
  instructions: string;
  task: string;
  options?: SkillActivationOptions;
  skill?: Skill;
}

interface PendingApprovalTurn {
  turnId: string;
  toolCallId: string;
  userText: string;
  context?: string;
  scriptEpisodeId?: string;
  surface?: WorkflowSurface;
  target?: { kind: string; id?: string } | null;
  workflowRoute: WorkflowRoute;
  model?: string;
  effort?: string;
  activeSkillOptions?: SkillActivationOptions;
  activeSkill?: Skill;
}

/** Maximum number of times the required-tool nudge may be injected per turn. */
const MAX_REQUIRED_TOOL_NUDGES = 2;

/**
 * Merge multiple skill activation options into a single composite scope.
 *
 * When several injections are flushed in the same tool round (e.g. the model
 * calls invoke_skill twice), their constraints must be combined rather than
 * the last one silently overriding the earlier ones — that override was the
 * primary cause of skill-injection drift and "unavailable tool" errors.
 */
function compositeScope(
  options: (SkillActivationOptions | undefined)[],
): SkillActivationOptions | undefined {
  const defined = options.filter((o): o is SkillActivationOptions => o != null);
  if (defined.length === 0) return undefined;

  const requiredTools = new Set<string>();
  const alwaysTools = new Set<string>();
  const allowedTools = new Set<string>();
  const disallowedTools = new Set<string>();
  let hasUnrestricted = false;
  let completion: "model_response" | "tool_commit" | undefined;
  let model: string | undefined;
  let effort: string | undefined;

  for (const opt of defined) {
    if (opt.requiredTools) for (const t of opt.requiredTools) requiredTools.add(t);
    if (opt.model) model = opt.model;
    if (opt.effort) effort = opt.effort;
    if (opt.completion === "tool_commit") completion = "tool_commit";
    if (!opt.tools) {
      hasUnrestricted = true;
    } else {
      if (opt.tools.always) for (const t of opt.tools.always) alwaysTools.add(t);
      if (opt.tools.allowed) for (const t of opt.tools.allowed) allowedTools.add(t);
      if (opt.tools.disallowed) for (const t of opt.tools.disallowed) disallowedTools.add(t);
    }
  }

  const tools = hasUnrestricted
    ? undefined
    : {
        allowed: allowedTools.size > 0 ? [...allowedTools] : undefined,
        disallowed: disallowedTools.size > 0 ? [...disallowedTools] : undefined,
        always: alwaysTools.size > 0 ? [...alwaysTools] : undefined,
      };

  return {
    tools,
    model,
    effort,
    requiredTools: requiredTools.size > 0 ? [...requiredTools] : undefined,
    completion,
  };
}

/**
 * The single main agent session. One instance lives as long as the project
 * session does; the system prompt is frozen at construction and the message
 * history only ever grows at the tail (or is rebuilt by compression), which
 * is exactly what keeps the provider prefix cache hot.
 */
export class AgentSession {
  readonly sessionId: string;
  readonly projectId: string;
  private readonly prompt: FrozenPrompt;
  private readonly llm: LlmClient;
  private readonly tools: ToolRegistry;
  private readonly skills: SkillSource;
  private readonly state: ProjectStateAccess;
  private model?: string;
  /** Per-turn reasoning effort override; cleared at the start of each send. */
  private turnEffort?: string;
  private readonly resolveModel?: () => string | undefined;
  /**
   * The session's resolved default model, captured at construction. A per-turn
   * model override applies to that turn only; when a later turn supplies no
   * override the model returns to this default instead of lingering on whatever
   * the previous turn picked.
   */
  private readonly defaultModel?: string;
  private readonly subagentModel?: string;
  private readonly compressionThreshold: number;
  private readonly keepRecent: number;
  private readonly archiveChunk?: (markdown: string) => Promise<string>;
  private readonly maxToolRounds: number;
  private readonly llmTimeoutMs: number;
  private readonly llmIdleTimeoutMs: number;
  private readonly approval?: ToolContext["approval"];
  private currentTurnId: string | null = null;
  private readonly flowGuard?: FlowGuardHook;
  /**
   * Scenario workflow model for scenario-aware routing (Phase 1.5).
   */
  private readonly scenarioModel?: ScenarioWorkflowModel | null;
  /**
   * Event sink. Mutable on purpose: the host attaches a per-request handler
   * to stream one turn (deltas, tool steps, usage) and detaches afterwards.
   */
  onEvent?: (event: SessionEvent) => void;
  private readonly eventSubscribers = new Set<(event: SessionEvent) => void>();

  private messages: AgentMessage[] = [];
  private chunks: ChunkRef[] = [];
  private pendingInjections: PendingInjection[] = [];
  private currentTurnScope?: SkillActivationOptions;
  private requiredToolNudgeCount = 0;
  private activeSkill?: Skill;
  private turnContext: AgentMessage | null = null;
  private turnUserText: string | null = null;
  private turnScriptEpisodeId: string | null = null;
  private turnWorkflowRoute: WorkflowRoute | null = null;
  private turnSignal?: AbortSignal;
  private turnBudget?: LlmExecutionBudget;
  private turnInvokedSkills = new Set<string>();
  private turnFlowGuardRewrites = new Set<string>();
  private stateReadCache = new Map<string, { fingerprint: string }>();
  private maintenance: { controller: AbortController; settled: Promise<void> } | null = null;
  private pendingApproval: PendingApprovalTurn | null = null;

  constructor(opts: SessionOptions) {
    this.sessionId = opts.sessionId;
    this.projectId = opts.projectId;
    this.prompt = opts.prompt;
    this.llm = opts.llm;
    this.tools = opts.tools;
    this.skills = opts.skills;
    this.state = opts.state;
    this.model = opts.model;
    this.defaultModel = opts.model;
    this.resolveModel = opts.resolveModel;
    this.subagentModel = opts.subagentModel;
    this.compressionThreshold = opts.compressionThreshold ?? 80_000;
    this.keepRecent = opts.keepRecent ?? 8;
    this.archiveChunk = opts.archiveChunk;
    this.maxToolRounds = opts.maxToolRounds ?? 24;
    // A hard ceiling, not the primary guard — see createTurnTimeout's idle
    // window for the timeout that actually fires under normal slow-provider
    // conditions. Kept generous so it only catches truly pathological calls
    // (e.g. a stream stuck emitting deltas forever).
    this.llmTimeoutMs = opts.llmTimeoutMs ?? 1_800_000;
    this.llmIdleTimeoutMs = opts.llmIdleTimeoutMs ?? DEFAULT_LLM_IDLE_TIMEOUT_MS;
    this.flowGuard = opts.flowGuard;
    this.scenarioModel = opts.scenarioModel;
    this.onEvent = opts.onEvent;
    this.approval = opts.approval;

    if (this.skills.index().length > 0 && !this.tools.get("invoke_skill")) {
      this.tools.register(buildInvokeSkillTool(this.skills, this.tools));
    }
    if (this.skills.index().length > 0 && !this.tools.get("read_skill_resource")) {
      this.tools.register(buildReadSkillResourceTool(this.skills));
    }
    this.messages = [{ role: "system", content: this.prompt.text }];
  }

  get history(): readonly AgentMessage[] {
    return this.messages;
  }

  get archivedChunks(): readonly ChunkRef[] {
    return this.chunks;
  }

  subscribe(listener: (event: SessionEvent) => void): () => void {
    this.eventSubscribers.add(listener);
    return () => {
      this.eventSubscribers.delete(listener);
    };
  }

  /** Restore a previously serialized session. */
  restore(messages: AgentMessage[], chunks: ChunkRef[]): void {
    if (messages[0]?.role !== "system" || messages[0].content !== this.prompt.text) {
      throw new Error("Restored history must start with this session's frozen system prompt");
    }
    this.messages = messages;
    this.chunks = chunks;
  }

  /**
   * Restore user-visible history after the frozen prompt changes. Prompt text can
   * legitimately change when skills or base rules are upgraded; that must not
   * turn a project-level conversation into a new one-message chat.
   */
  restoreReplacingSystemPrompt(messages: AgentMessage[], chunks: ChunkRef[]): void {
    if (messages[0]?.role !== "system") {
      throw new Error("Restored history must start with a system prompt");
    }
    this.messages = [{ role: "system", content: this.prompt.text }, ...messages.slice(1)];
    this.chunks = chunks;
  }

  /**
   * Restore a session scoped to a production run by runId. Unlike
   * `restore()` and `restoreReplacingSystemPrompt()` which assume the
   * persisted conversation survived the restart, this method allows
   * recreating a session from run-scoped history even when the original
   * session has been garbage collected.
   *
   * The `runId` is stored as metadata so the agent's production tools
   * (create_run, submit_action, resolve_decision) can target the correct
   * run without the caller re-supplying it on every turn.
   */
  restoreWithRunId(runId: string, messages: AgentMessage[], chunks: ChunkRef[]): void {
    if (messages[0]?.role !== "system") {
      throw new Error("Restored history must start with a system prompt");
    }
    // If the system prompt matches, preserve it; otherwise replace with
    // the current prompt (same semantics as restoreReplacingSystemPrompt).
    if (messages[0].content === this.prompt.text) {
      this.messages = messages;
    } else {
      this.messages = [{ role: "system", content: this.prompt.text }, ...messages.slice(1)];
    }
    this.chunks = chunks;
    // Store the runId in the first system-injected message after the
    // system prompt so downstream tools can read it.
    (this as unknown as Record<string, unknown>).__productionRunId = runId;
  }

  serialize(): { messages: AgentMessage[]; chunks: ChunkRef[]; systemPrompt: string } {
    return { messages: this.messages, chunks: this.chunks, systemPrompt: this.prompt.text };
  }

  visibleHistory(): { id: string; role: "user" | "assistant"; content: string }[] {
    const out: { id: string; role: "user" | "assistant"; content: string }[] = [];
    for (const message of this.messages) {
      if (message.role === "system" || message.systemInjected) continue;
      const text = agentMessageText(message.content);
      if ((message.role === "user" || message.role === "assistant") && text) {
        out.push({ id: `history-${out.length + 1}`, role: message.role, content: text });
      } else if (message.role === "tool") {
        const question = pendingQuestionFromResult(text, message.toolCallId ?? "");
        if (question) {
          out.push({
            id: `history-${out.length + 1}`,
            role: "assistant",
            content: question.question,
          });
        }
      }
    }
    return out;
  }

  /**
   * Run one user turn through the agent loop. Returns the final assistant text.
   *
   * The turn is transactional: if any round fails or is aborted mid-loop, the
   * history is rolled back to the pre-turn snapshot. Otherwise an interrupted
   * tool round would leave assistant(toolCalls) with no tool results — an
   * ordering providers reject on every subsequent call, bricking the session.
   */
  async send(
    userText: string,
    opts: {
      signal?: AbortSignal;
      context?: string;
      files?: AgentMessage["files"];
      model?: string;
      effort?: string;
      scriptEpisodeId?: string;
      surface?: WorkflowSurface;
      target?: { kind: string; id?: string } | null;
      turnId?: string;
      /** Continue the paused turn after its exact approved tool call completed. */
      resumeAfterApproval?: boolean;
      /** Allow the host task runner to activate a host-routed skill. */
      hostRoutedSkill?: boolean;
    } = {},
  ): Promise<string> {
    const resumeAfterApproval = opts.resumeAfterApproval === true;
    const pendingApproval = resumeAfterApproval ? this.pendingApproval : null;
    if (resumeAfterApproval && !pendingApproval) {
      throw new Error("approval_continuation_unavailable");
    }
    await this.stopMaintenance();
    // The per-turn model is authoritative for THIS turn: an explicit override
    // applies first, otherwise the live resolver sees settings changes made
    // after this long-lived session was created.
    this.model = opts.model ?? pendingApproval?.model ?? this.resolveModel?.() ?? this.defaultModel;
    this.turnEffort = opts.effort ?? pendingApproval?.effort;
    if (!resumeAfterApproval) await this.maybeCompress(opts.signal);
    this.stateReadCache.clear();
    this.turnBudget = { calls: 0, repairCalls: 0, outputTokens: 0 };
    this.turnContext = resumeAfterApproval
      ? pendingApproval?.context
        ? { role: "user", content: pendingApproval.context, systemInjected: true }
        : null
      : opts.context?.trim()
        ? { role: "user", content: opts.context.trim(), systemInjected: true }
        : null;
    this.turnUserText = resumeAfterApproval ? (pendingApproval?.userText ?? userText) : userText;
    this.turnScriptEpisodeId = resumeAfterApproval
      ? (pendingApproval?.scriptEpisodeId ?? null)
      : opts.scriptEpisodeId?.trim() || null;
    this.turnWorkflowRoute = resumeAfterApproval
      ? (pendingApproval?.workflowRoute ?? null)
      : this.resolveTurnWorkflowRoute(userText, opts);
    this.turnSignal = opts.signal;
    this.currentTurnId =
      opts.turnId ?? pendingApproval?.turnId ?? `${this.sessionId}:${Date.now()}`;
    this.turnInvokedSkills.clear();
    this.turnFlowGuardRewrites.clear();
    this.currentTurnScope = pendingApproval?.activeSkillOptions;
    this.activeSkill = pendingApproval?.activeSkill;
    this.requiredToolNudgeCount = 0;
    if (!resumeAfterApproval) {
      this.messages.push({
        role: "user",
        content: userText,
        ...(opts.files?.length ? { files: opts.files } : {}),
      });
      this.messages.push({
        role: "user",
        content: this.renderTurnWorkflowInstructions(),
        systemInjected: true,
      });
      if (this.turnWorkflowRoute) {
        this.emit({ type: "workflow_route", route: this.turnWorkflowRoute });
      }
    }
    this.emit({ type: "turn_started" });

    let lastValidLength = this.messages.length;
    let activeAssistantText = "";
    let pausedForApproval = false;
    try {
      if (!resumeAfterApproval) {
        await this.activateUserInvokedSkill(userText, opts.hostRoutedSkill === true);
      }
      lastValidLength = this.messages.length;

      let finalText = "";
      let completed = false;
      let toolCallsThisTurn = 0;
      let continuationUsed = false;
      let lastToolRoundFingerprint = "";
      let prevToolRoundFingerprint = "";
      const successfulToolsThisTurn = new Set<string>();
      for (let round = 0; round < this.maxToolRounds; round++) {
        throwIfAborted(opts.signal);
        activeAssistantText = "";
        const response = await this.callLlm(true, opts.signal, (text) => {
          activeAssistantText += text;
        });
        activeAssistantText = "";

        if (response.toolCalls.length === 0) {
          this.messages.push({
            role: "assistant",
            content: response.text,
            reasoning: response.reasoning,
            reasoningDetails: response.reasoningDetails,
          });
          this.emit({ type: "assistant_text", text: response.text });
          await this.captureAssistantText(response.text);
          lastValidLength = this.messages.length;

          const missingRequiredTools = requiredCompletionTools(this.currentTurnScope).filter(
            (toolName) => !successfulToolsThisTurn.has(toolName),
          );
          if (missingRequiredTools.length > 0) {
            if (this.requiredToolNudgeCount < MAX_REQUIRED_TOOL_NUDGES) {
              this.requiredToolNudgeCount++;
              this.messages.push({
                role: "user",
                content: `${REQUIRED_TOOL_NUDGE}\nMissing required tool(s): ${missingRequiredTools.join(", ")}`,
                systemInjected: true,
              });
              lastValidLength = this.messages.length;
              continue;
            }
            // Nudge budget exhausted — fall through to normal completion.
          }

          // Truncation guard: the model announced a next action mid-workflow but
          // made no tool call. Nudge it ONCE to actually perform it; if it stalls
          // again the turn completes normally (no infinite loop / runaway cost).
          if (!continuationUsed && isStalledAnnouncement(response.text, toolCallsThisTurn)) {
            continuationUsed = true;
            this.messages.push({
              role: "user",
              content: CONTINUATION_NUDGE,
              systemInjected: true,
            });
            lastValidLength = this.messages.length;
            continue;
          }

          finalText = response.text;
          completed = true;
          break;
        }
        toolCallsThisTurn += response.toolCalls.length;

        this.messages.push({
          role: "assistant",
          content: response.text,
          reasoning: response.reasoning,
          reasoningDetails: response.reasoningDetails,
          toolCalls: response.toolCalls,
        });
        await this.captureAssistantText(response.text);

        const roundResults: Array<{ call: ToolCall; result: unknown }> = [];
        for (const call of response.toolCalls) {
          const toolStartedAtMs = Date.now();
          this.emit({ type: "tool_call", call, startedAtMs: toolStartedAtMs });
          const result = normalizeToolResult(
            await this.tools.execute(call.name, call.arguments, this.toolContext(), {
              toolCallId: call.id,
              turnId: this.currentTurnId ?? undefined,
            }),
          );
          if (!isToolResultError(result)) successfulToolsThisTurn.add(call.name);
          roundResults.push({ call, result });
          this.emit({
            type: "tool_result",
            callId: call.id,
            result,
            durationMs: Math.max(0, Date.now() - toolStartedAtMs),
          });
          this.messages.push({
            role: "tool",
            content: typeof result === "string" ? result : JSON.stringify(result),
            toolCallId: call.id,
            toolName: call.name,
            toolError: isToolResultError(result),
          });

          const approval = pendingApprovalFromResult(result);
          if (approval) {
            this.pendingApproval = {
              turnId: this.currentTurnId ?? `${this.sessionId}:${Date.now()}`,
              toolCallId: call.id,
              userText: this.turnUserText ?? userText,
              ...(typeof this.turnContext?.content === "string"
                ? { context: this.turnContext.content }
                : {}),
              ...(this.turnScriptEpisodeId ? { scriptEpisodeId: this.turnScriptEpisodeId } : {}),
              workflowRoute: this.turnWorkflowRoute ?? this.resolveTurnWorkflowRoute(userText, {}),
              model: this.model,
              effort: this.turnEffort,
              activeSkillOptions: this.currentTurnScope,
              activeSkill: this.activeSkill,
            };
            pausedForApproval = true;
            this.flushPendingInjections();
            this.emit({ type: "approval", approval });
            return "";
          }

          const question = pendingQuestionFromResult(result, call.id);
          if (question) {
            // The same round may already have queued a skill injection
            // (invoke_skill returned "instructions expanded" before this
            // question tool ran). Flush it NOW so the transcript the user
            // answers into actually contains those instructions — otherwise
            // they would leak into an unrelated later turn's first tool round.
            this.flushPendingInjections();
            this.emit({ type: "user_question", question });
            return "";
          }
        }

        // All tool calls in this round succeeded. Checkpoint this state!
        lastValidLength = this.messages.length;
        const toolRoundFingerprint = stableStringify(
          roundResults.map(({ call, result }) => ({
            name: call.name,
            arguments: call.arguments,
            result,
          })),
        );
        if (
          toolRoundFingerprint === lastToolRoundFingerprint ||
          toolRoundFingerprint === prevToolRoundFingerprint
        ) {
          // A genuine loop: identical calls, arguments AND results two rounds
          // running (a weak local model re-reading the same state forever). If a
          // hard completion contract is still unmet, this is a real failure —
          // surface it. Otherwise DON'T roll the whole turn back: break to the
          // final no-tools call below so the user keeps the work produced so far
          // and gets a closing answer instead of "执行失败".
          const stalledMissingRequired = requiredCompletionTools(this.currentTurnScope).filter(
            (toolName) => !successfulToolsThisTurn.has(toolName),
          );
          if (stalledMissingRequired.length > 0) {
            throw new LlmExecutionError(
              "stalled",
              "Agent repeated the same tool calls with unchanged results and made no progress.",
            );
          }
          break;
        }
        prevToolRoundFingerprint = lastToolRoundFingerprint;
        lastToolRoundFingerprint = toolRoundFingerprint;

        // Deferred skill injections flush AFTER tool results, so the message
        // ordering stays assistant(toolCalls) → tool(results) → assistant(text).
        this.flushPendingInjections();
        lastValidLength = this.messages.length;

        // When multiple skills are active, remind the model which ones have
        // already been invoked so it doesn't re-invoke them or lose track
        // after many rounds of tool calls.
        if (this.turnInvokedSkills.size > 1 && round >= 3) {
          const skillsSummary = [...this.turnInvokedSkills].join(", ");
          this.messages.push({
            role: "user",
            content: `[SYSTEM] Skills already invoked this turn: ${skillsSummary}. Do not re-invoke them unless explicitly needed.`,
            systemInjected: true,
          });
          lastValidLength = this.messages.length;
        }

        const requiredTools = requiredCompletionTools(this.currentTurnScope);
        // Snapshot into a local to defeat a TS 5.9 over-narrowing bug on this.* fields
        // inside for-loop bodies after method calls that mutate the field.
        const snap: SkillActivationOptions | undefined = this.currentTurnScope as
          | SkillActivationOptions
          | undefined;
        if (
          snap?.completion === "tool_commit" &&
          requiredTools.length > 0 &&
          requiredTools.every((toolName) => successfulToolsThisTurn.has(toolName))
        ) {
          const confirmation = "已完成并保存。";
          this.messages.push({ role: "assistant", content: confirmation });
          this.emit({ type: "assistant_text", text: confirmation });
          lastValidLength = this.messages.length;
          return confirmation;
        }
      }
      if (completed) return finalText;
      // A skill with a hard completion contract (e.g. it MUST write to the DB)
      // that never satisfied it is a real failure, not an arbitrary length cap —
      // surface it instead of fabricating a closing answer.
      const stillMissingRequired = requiredCompletionTools(this.currentTurnScope).filter(
        (toolName) => !successfulToolsThisTurn.has(toolName),
      );
      if (stillMissingRequired.length > 0) {
        throw new Error(`tool_round_limit:main-agent:${this.maxToolRounds}`);
      }
      // Otherwise the round budget is just a generic guardrail. It must never
      // fail the whole turn and roll back everything the agent did. Make one
      // final call WITHOUT tools so the model produces a closing answer from the
      // work so far.
      throwIfAborted(opts.signal);
      activeAssistantText = "";
      const finalResponse = await this.callLlm(
        true,
        opts.signal,
        (text) => {
          activeAssistantText += text;
        },
        true,
      );
      activeAssistantText = "";
      this.messages.push({
        role: "assistant",
        content: finalResponse.text,
        reasoning: finalResponse.reasoning,
        reasoningDetails: finalResponse.reasoningDetails,
      });
      this.emit({ type: "assistant_text", text: finalResponse.text });
      await this.captureAssistantText(finalResponse.text);
      lastValidLength = this.messages.length;
      return finalResponse.text;
    } catch (err) {
      const validHistory = this.messages.slice(0, lastValidLength);
      // Roll back to the last consistent checkpoint, keeping ONLY the text the
      // model was actively streaming when it failed/aborted. We deliberately
      // discard `failedAssistantTexts` — the preamble of a tool round whose
      // calls never completed. That preamble routinely announces work the tool
      // round was about to do (e.g. "I'll write the storyboard table now"), and
      // since the tool call was rolled back, retaining it leaves a transcript
      // that *claims* a write that never committed.
      const assistantText = activeAssistantText.trim();
      this.messages = [
        ...validHistory,
        ...(assistantText ? [{ role: "assistant" as const, content: assistantText }] : []),
      ];
      this.pendingInjections = [];
      this.stateReadCache.clear();
      throw err;
    } finally {
      this.turnContext = null;
      this.turnUserText = null;
      this.turnScriptEpisodeId = null;
      this.turnSignal = undefined;
      this.currentTurnId = null;
      this.turnBudget = undefined;
      this.turnInvokedSkills.clear();
      this.turnFlowGuardRewrites.clear();
      this.stateReadCache.clear();
      if (!pausedForApproval) {
        this.pendingApproval = null;
        this.currentTurnScope = undefined;
        this.activeSkill = undefined;
      }
      // Injections are strictly turn-scoped. Any leftover (stall break, round
      // limit, question pause) must not surface mid-way through a later turn.
      this.pendingInjections = [];
    }
  }

  /**
   * Insert-then-Compress. Triggered when estimated history tokens exceed the
   * threshold, and explicitly by the idle manager.
   */
  async compress(): Promise<void> {
    return this.compressWithSignal();
  }

  private async compressWithSignal(signal?: AbortSignal): Promise<void> {
    const nonSystem = this.messages.filter((m) => m.role !== "system");
    const recent = recentTail(this.messages, this.keepRecent);
    if (nonSystem.length <= recent.length) return;

    // Insert the compression instruction into the LIVE conversation so this
    // call rides the existing prefix cache.
    this.messages.push(buildCompressionMessage());
    let response: LlmResponse;
    try {
      response = await this.callLlm(false, signal, undefined, false, "compression");
    } finally {
      this.messages.pop();
    }

    const summary = parseSummary(response.text);
    if (!summary) throw new Error("Compression failed: model returned no usable summary");
    const topics = parseTopics(response.text);

    let chunkPath: string | undefined;
    if (this.archiveChunk) {
      const archive = nonSystem
        .map((m) => `### ${m.role}\n${agentMessageText(m.content)}`)
        .join("\n\n");
      chunkPath = await this.archiveChunk(archive);
      this.chunks.push({ path: chunkPath, topics: topics ?? "", createdAt: Date.now() });
    }

    this.messages = rebuildWithCompression({
      original: this.messages,
      summaryText: summary,
      recent,
      chunkPath,
      topics,
      previousChunks: this.chunks.slice(0, -1),
    });
    this.emit({ type: "compressed", chunkPath, topics });
  }

  /**
   * Idle hook: compress if worthwhile, then fire a minimal request so the
   * provider rebuilds/refreshes the cache window. The user's next message
   * then starts from a warm cache.
   */
  async idleMaintain(): Promise<void> {
    if (this.maintenance) return this.maintenance.settled;
    const controller = new AbortController();
    const settled = this.runMaintenance(controller.signal).finally(() => {
      if (this.maintenance?.controller === controller) this.maintenance = null;
    });
    this.maintenance = { controller, settled };
    return settled;
  }

  private async runMaintenance(signal: AbortSignal): Promise<void> {
    if (estimateTokens(this.messages) > this.compressionThreshold / 2) {
      await this.compressWithSignal(signal);
    }
    await this.prewarm(signal);
  }

  async prewarm(signal?: AbortSignal): Promise<void> {
    this.messages.push({
      role: "user",
      content: "[SYSTEM] Cache pre-warm ping. Reply with the single word: ok",
      systemInjected: true,
    });
    try {
      const response = await this.callLlm(false, signal, undefined, false, "prewarm");
      this.messages.push({
        role: "assistant",
        content: response.text || "ok",
        systemInjected: true,
      });
      this.emit({ type: "prewarmed" });
    } catch {
      this.messages.pop();
    }
  }

  /**
   * Persist XML-tagged workspace outputs found in assistant text as durable
   * structured state. Capture failures never break the turn — the text is
   * still in the conversation, so the user/agent can re-save explicitly.
   */
  private async captureAssistantText(text: string): Promise<void> {
    if (!text || !this.state.captureStructured) return;
    try {
      const result = await this.state.captureStructured(
        text,
        this.turnUserText || this.turnScriptEpisodeId
          ? {
              ...(this.turnUserText ? { userText: this.turnUserText } : {}),
              ...(this.turnScriptEpisodeId ? { scriptEpisodeId: this.turnScriptEpisodeId } : {}),
            }
          : undefined,
      );
      const changes = collectProjectChanges(result);
      if (changes.length > 0) this.emit({ type: "state_changed", changes });
    } catch {
      // non-fatal by design
    }
  }

  private async maybeCompress(signal?: AbortSignal): Promise<void> {
    if (estimateTokens(this.messages) > this.compressionThreshold) {
      this.stateReadCache.clear();
      await this.compressWithSignal(signal);
    }
  }

  private async stopMaintenance(): Promise<void> {
    const maintenance = this.maintenance;
    if (!maintenance) return;
    maintenance.controller.abort();
    await maintenance.settled.catch(() => {});
  }

  /**
   * One LLM round. With `emitDeltas` and a streaming-capable client, text and
   * reasoning deltas are forwarded as session events (used for live chat
   * turns; compression and pre-warm calls stay silent).
   */
  private async callLlm(
    emitDeltas = false,
    signal?: AbortSignal,
    onTextDelta?: (text: string) => void,
    forceNoTools = false,
    purpose: LlmPurpose = "agent_turn",
  ) {
    const nonSystem = this.messages.filter((m) => m.role !== "system");
    const messages = this.turnContext ? [this.turnContext, ...nonSystem] : nonSystem;
    const timeout = createTurnTimeout(this.llmTimeoutMs, signal, this.llmIdleTimeoutMs);
    const policy = DEFAULT_LLM_POLICIES[purpose];
    if (purpose === "agent_turn" && this.turnBudget) {
      // The call-count budget must never undercut the round cap — each round is
      // one call, so a maxCalls smaller than maxToolRounds makes the turn
      // hard-fail with budget_exhausted ("临时预算限制") long before the graceful
      // round-limit finalize can run. Keep the round cap (+ headroom for the
      // final no-tools call) the binding guard; output tokens and wall-clock
      // time remain the real runaway protections.
      assertBudget(
        { ...policy, maxCalls: Math.max(policy.maxCalls, this.maxToolRounds + 2) },
        this.turnBudget,
      );
    }
    let input: LlmCallInput = {
      system: this.prompt.text,
      messages: applyCacheMarkers(messages),
      tools: forceNoTools ? [] : this.tools.serialize(this.currentTurnScope?.tools),
      model: this.currentTurnScope?.model ?? this.model,
      effort: this.currentTurnScope?.effort ?? this.turnEffort,
      activeSkill: this.activeSkill,
      abortSignal: timeout.signal,
      purpose,
    };
    input = this.applyFlowGuard(input);
    let active = true;
    try {
      const providerCall =
        emitDeltas && this.llm.stream
          ? this.llm.stream(input, {
              onTextDelta: (text) => {
                timeout.kick();
                if (active) {
                  onTextDelta?.(text);
                  this.emit({ type: "assistant_delta", text });
                }
              },
              onReasoningDelta: (text) => {
                timeout.kick();
                if (active) this.emit({ type: "reasoning_delta", text });
              },
            })
          : this.llm.call(input);
      const response = await Promise.race([providerCall, timeout.promise]);
      this.emit({
        type: "usage",
        usage: response.usage,
        ...(response.performance ? { performance: response.performance } : {}),
      });
      if (purpose === "agent_turn" && this.turnBudget) {
        this.turnBudget.calls += 1;
        this.turnBudget.outputTokens += response.usage.completionTokens;
        if (this.turnBudget.outputTokens > policy.maxTotalOutputTokens) {
          throw new LlmExecutionError(
            "budget_exhausted",
            `Agent turn output budget exceeded: ${this.turnBudget.outputTokens}/${policy.maxTotalOutputTokens} tokens.`,
          );
        }
      }
      const finishError = response.finishReason
        ? errorCodeForFinishReason(response.finishReason)
        : null;
      if (finishError) {
        throw new LlmExecutionError(
          finishError,
          finishError === "output_limit"
            ? `Model output reached the ${input.purpose} limit before completing the response.`
            : `Model call ended with finish reason: ${response.finishReason}.`,
        );
      }
      return response;
    } finally {
      active = false;
      timeout.dispose();
    }
  }

  private flushPendingInjections(): void {
    for (const inj of this.pendingInjections) {
      this.messages.push({
        role: "user",
        content: frameInjection(inj.instructions, inj.task),
        systemInjected: true,
      });
      this.activeSkill = inj.skill;
    }
    this.currentTurnScope = compositeScope([
      this.currentTurnScope,
      ...this.pendingInjections.map((inj) => inj.options),
    ]);
    this.pendingInjections = [];
  }

  private async activateUserInvokedSkill(userText: string, hostRoutedSkill = false): Promise<void> {
    const request = parseUserSkillInvocation(userText);
    if (!request) return;

    const skill = this.skills.find(request.name);
    if (!skill?.enabled || skill.userInvocable === false) return;

    if (this.turnWorkflowRoute) {
      const policy = assertSkillInvocable(this.turnWorkflowRoute, skill);
      if (!policy.ok && !(hostRoutedSkill && policy.error.code === "model_invocation_disabled")) {
        this.messages.push({
          role: "user",
          content: `Explicit skill invocation rejected by workflow policy: ${JSON.stringify(policy.error)}`,
          systemInjected: true,
        });
        return;
      }
    }

    assertSkillToolContract(skill, this.tools);
    const instructions = await renderSkillPackageInstructionsAsync(
      skill,
      request.argumentsText,
      undefined,
      this.tools.catalog(),
    );
    const options = skillActivationOptions(skill);
    const task = request.task || userText;
    this.turnInvokedSkills.add(skill.name);
    this.emit({ type: "skill_started", skillName: skill.name });

    if (skill.execution === "subagent") {
      const result = await this.runSkillSubagent(instructions, task, options, [skill.name], skill);
      this.messages.push({
        role: "user",
        content: `Skill '${skill.name}' subagent result:\n${result}`,
        systemInjected: true,
      });
      return;
    }

    this.pendingInjections.push({ instructions, task, options, skill });
    this.flushPendingInjections();
  }

  private async runSkillSubagent(
    instructions: string,
    task: string,
    options?: SkillActivationOptions,
    invocationStack: string[] = [],
    activeSkill?: Skill,
  ): Promise<string> {
    const timeout = createTurnTimeout(this.llmTimeoutMs, this.turnSignal, this.llmIdleTimeoutMs);
    const budget: LlmExecutionBudget = { calls: 0, repairCalls: 0, outputTokens: 0 };
    // Align the call-count ceiling with the round cap (+ headroom for the final
    // no-tools call). A static maxCalls (8) smaller than maxToolRounds (24) made
    // multi-step skills hard-fail with budget_exhausted before the graceful
    // round-limit finalize — surfaced to the user as "技能调用遇到临时预算限制".
    const policy: LlmExecutionPolicy = {
      ...DEFAULT_LLM_POLICIES.isolated_skill,
      maxCalls: Math.max(DEFAULT_LLM_POLICIES.isolated_skill.maxCalls, this.maxToolRounds + 2),
    };
    let result: { text: string; messages: AgentMessage[] };
    try {
      result = await runToolLoop({
        system: instructions,
        messages: [
          ...(this.turnContext ? [this.turnContext] : []),
          { role: "user", content: task },
        ],
        registry: this.tools,
        context: this.toolContext(invocationStack),
        policy: options?.tools,
        model: options?.model ?? this.subagentModel ?? this.model,
        effort: options?.effort,
        requiredTools: options?.requiredTools,
        completion: options?.completion,
        maxRounds: this.maxToolRounds,
        scope: "isolated-skill",
        call: async (input) => {
          assertBudget(policy, budget);
          const callInput = {
            ...input,
            activeSkill,
            abortSignal: timeout.signal,
            purpose: "isolated_skill" as const,
          };
          // Isolated skills don't surface deltas to the visible transcript,
          // but streaming still proves the request is alive — without it, a
          // slow-but-healthy generation only has the hard ceiling to rely on.
          const providerCall = this.llm.stream
            ? this.llm.stream(callInput, {
                onTextDelta: () => timeout.kick(),
                onReasoningDelta: () => timeout.kick(),
              })
            : this.llm.call(callInput);
          const response = await Promise.race([providerCall, timeout.promise]);
          budget.calls += 1;
          budget.outputTokens += response.usage.completionTokens;
          if (budget.outputTokens > policy.maxTotalOutputTokens) {
            throw new LlmExecutionError(
              "budget_exhausted",
              `Isolated skill output budget exceeded: ${budget.outputTokens}/${policy.maxTotalOutputTokens} tokens.`,
            );
          }
          return response;
        },
      });
    } finally {
      timeout.dispose();
    }
    await this.captureAssistantText(result.text);
    return result.text;
  }

  private resolveTurnWorkflowRoute(
    userText: string,
    opts: {
      surface?: WorkflowSurface;
      target?: { kind: string; id?: string } | null;
      scriptEpisodeId?: string;
    },
  ): WorkflowRoute {
    const target =
      opts.target ??
      (opts.scriptEpisodeId?.trim()
        ? { kind: "script_episode", id: opts.scriptEpisodeId.trim() }
        : null);
    return resolveWorkflowIntent({
      text: userText,
      surface: opts.surface,
      target,
      capabilities: { textModelAvailable: Boolean(this.model) },
      scenarioModel: this.scenarioModel,
    });
  }

  private renderTurnWorkflowInstructions(): string {
    if (!this.turnWorkflowRoute) return "";
    const visibleSkills = visibleSkillsForRoute(this.turnWorkflowRoute, this.skills.all?.() ?? []);
    return renderWorkflowRouteInstructions(this.turnWorkflowRoute, visibleSkills);
  }

  private toolContext(invocationStack: string[] = []): ToolContext {
    const state = this.stateForTurn();
    return {
      projectId: this.projectId,
      sessionId: this.sessionId,
      approval: this.approval,
      state,
      enqueueInjection: (instructions, task, options, skill) => {
        this.pendingInjections.push({ instructions, task, options, skill });
      },
      hasPendingInjection: () => this.pendingInjections.length > 0,
      onSkillStarted: (skillName) => {
        this.turnInvokedSkills.add(skillName);
        this.emit({ type: "skill_started", skillName });
      },
      invocationStack,
      workflowRoute: this.turnWorkflowRoute ?? undefined,
      runSubagent: async (systemPrompt, task, options, skillName) => {
        // Isolated sub-session: fresh history, no core tools beyond state
        // reads, nothing leaks back into the main conversation.
        const activeSkill = skillName ? this.skills.find(skillName) : undefined;
        return this.runSkillSubagent(
          systemPrompt,
          task,
          options,
          skillName ? [...invocationStack, skillName] : invocationStack,
          activeSkill,
        );
      },
    };
  }

  /** Execute the exact persisted tool call after the Web host validates approval. */
  async executeApprovedTool(
    toolCallId: string,
    turnId: string,
    credential: import("./types.js").ToolApprovalCredential,
  ): Promise<unknown> {
    const call = [...this.messages]
      .reverse()
      .flatMap((message) => message.toolCalls ?? [])
      .find((candidate) => candidate.id === toolCallId);
    if (!call) return { error: { code: "approval_tool_call_missing", toolCallId } };
    const existingResultIndex = [...this.messages]
      .map((message, index) => ({ message, index }))
      .reverse()
      .find(({ message }) => message.role === "tool" && message.toolCallId === toolCallId)?.index;
    if (existingResultIndex === undefined) {
      return { error: { code: "approval_tool_result_missing", toolCallId } };
    }
    const existingResult = this.messages[existingResultIndex];
    const requestedApproval = existingResult
      ? pendingApprovalFromResult(existingResult.content)
      : null;
    if (
      !requestedApproval ||
      requestedApproval.projectId !== this.projectId ||
      requestedApproval.sessionId !== this.sessionId ||
      requestedApproval.toolCallId !== toolCallId ||
      requestedApproval.toolName !== call.name
    ) {
      return { error: { code: "approval_request_missing", toolCallId } };
    }

    if (!this.pendingApproval || this.pendingApproval.toolCallId !== toolCallId) {
      const userMessage = [...this.messages]
        .reverse()
        .find((message) => message.role === "user" && !message.systemInjected);
      const userText = userMessage ? agentMessageText(userMessage.content) : "";
      this.pendingApproval = {
        turnId,
        toolCallId,
        userText,
        workflowRoute: this.resolveTurnWorkflowRoute(userText, {}),
        model: this.model,
      };
    }
    if (this.pendingApproval.turnId !== turnId) {
      return { error: { code: "approval_turn_mismatch", toolCallId } };
    }
    const pending = this.pendingApproval;
    this.turnUserText = pending.userText;
    this.turnScriptEpisodeId = pending.scriptEpisodeId ?? null;
    this.turnWorkflowRoute = pending.workflowRoute;
    this.currentTurnId = turnId;
    this.currentTurnScope = pending.activeSkillOptions;
    this.activeSkill = pending.activeSkill;
    const startedAtMs = Date.now();
    const result = normalizeToolResult(
      await this.tools.execute(call.name, call.arguments, this.toolContext(), {
        toolCallId,
        turnId,
        approvalCredential: credential,
      }),
    );
    if (!existingResult) {
      return { error: { code: "approval_tool_result_missing", toolCallId } };
    }
    this.messages[existingResultIndex] = {
      ...existingResult,
      content: typeof result === "string" ? result : JSON.stringify(result),
      toolError: isToolResultError(result),
    };
    this.emit({
      type: "tool_result",
      callId: toolCallId,
      result,
      durationMs: Math.max(0, Date.now() - startedAtMs),
    });
    return result;
  }

  /** Clear a denied or expired approval without leaving stale continuation state. */
  clearPendingApproval(toolCallId: string, turnId: string): void {
    if (this.pendingApproval?.toolCallId === toolCallId && this.pendingApproval.turnId === turnId) {
      this.pendingApproval = null;
    }
  }

  private emit(event: SessionEvent): void {
    try {
      this.onEvent?.(event);
    } catch (error) {
      console.error("[session] agent session event handler failed:", error);
    }
    for (const listener of this.eventSubscribers) {
      try {
        listener(event);
      } catch (error) {
        console.error("[session] agent session event subscriber failed:", error);
      }
    }
  }

  /**
   * Invalidate only state-read cache entries whose key starts with the given
   * kind, so a write to "storyboard_rows" does not evict cached reads of
   * unrelated kinds like "script_episodes".
   */
  private invalidateStateReadCache(kind: string): void {
    // Include the trailing comma so "storyboard_rows" does NOT match
    // "storyboard_rows_extended" or any other kind that shares a prefix.
    const prefix = `{"kind":${JSON.stringify(kind)},`;
    for (const key of this.stateReadCache.keys()) {
      if (key.startsWith(prefix)) this.stateReadCache.delete(key);
    }
  }

  private applyFlowGuard(input: LlmCallInput): LlmCallInput {
    const decision = this.flowGuard?.evaluateLlmCall(input, {
      userText: this.turnUserText,
      invokedSkills: this.turnInvokedSkills,
      appliedRewriteRuleIds: this.turnFlowGuardRewrites,
    });
    if (!decision) return input;
    if (decision.action === "pass") {
      if (decision.matchedRules.length > 0) {
        this.emit({ type: "flow_guard", action: "pass", matchedRules: decision.matchedRules });
      }
      return input;
    }
    if (decision.action === "block") {
      this.emit({
        type: "flow_guard",
        action: "block",
        matchedRules: decision.matchedRules,
        code: decision.code,
        reasons: decision.reasons,
      });
      throw new FlowGuardError(decision.code, decision.reasons, decision.matchedRules);
    }
    for (const ruleId of decision.matchedRules) this.turnFlowGuardRewrites.add(ruleId);
    this.emit({
      type: "flow_guard",
      action: "rewrite",
      matchedRules: decision.matchedRules,
      reasons: decision.reasons,
    });
    return {
      ...input,
      messages: applyCacheMarkers([decision.injectedMessage, ...input.messages]),
    };
  }

  private stateForTurn(): ProjectStateAccess {
    return {
      ...this.state,
      read: async (kind, query) => {
        const result = await this.state.read(kind, query);
        const fingerprint = fingerprintProjectState(result);
        const key = stableStringify({ kind, query: query ?? {} });
        const previous = this.stateReadCache.get(key);
        if (previous?.fingerprint === fingerprint) {
          return {
            ok: true,
            cached: true,
            kind,
            query: query ?? {},
            fingerprint,
            message:
              "State unchanged since the previous identical read in this session; use the earlier tool result already in the conversation instead of re-reading the full content.",
          };
        }
        this.stateReadCache.set(key, { fingerprint });
        return result;
      },
      write: async (kind, data, action) => {
        const result = await this.state.write(kind, data, action);
        if (!isToolResultError(result)) this.invalidateStateReadCache(kind);
        return result;
      },
      createTask: async (input) => {
        const result = await this.state.createTask(input);
        if (!isToolResultError(result)) this.stateReadCache.clear();
        return result;
      },
      cancelTask: async (taskId) => {
        const result = await this.state.cancelTask(taskId);
        if (!isToolResultError(result)) this.stateReadCache.clear();
        return result;
      },
      cancelAllTasks: async () => {
        const result = await this.state.cancelAllTasks();
        if (!isToolResultError(result)) this.stateReadCache.clear();
        return result;
      },
    };
  }
}

function parseUserSkillInvocation(
  text: string,
): { name: string; task: string; argumentsText?: string } | null {
  const match = text.trim().match(/^\/([a-z0-9]+(?:-[a-z0-9]+)*)(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const name = match[1] ?? "";
  const task = (match[2] ?? "").trim();
  return { name, task, argumentsText: task || undefined };
}

function normalizeToolResult(result: unknown): unknown {
  return result === undefined ? null : result;
}

function requiredCompletionTools(options: SkillActivationOptions | undefined): string[] {
  return [...new Set(options?.requiredTools ?? [])];
}

function fingerprintProjectState(value: unknown): string {
  return String(hashString(stableStringify(value)));
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}

function hashString(value: string): number {
  let hash = 5381;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash * 33) ^ value.charCodeAt(i);
  }
  return hash >>> 0;
}

function pendingQuestionFromResult(result: unknown, callId: string): UserQuestion | null {
  const parsed = typeof result === "string" ? safeJson(result) : result;
  if (!parsed || typeof parsed !== "object") return null;
  const question = (parsed as { pendingUserQuestion?: unknown }).pendingUserQuestion;
  if (!question || typeof question !== "object") return null;
  const rawChoices = (question as { choices?: unknown }).choices;
  const choices = Array.isArray(rawChoices)
    ? rawChoices
        .filter(
          (choice): choice is { label: string; value: string } =>
            !!choice &&
            typeof choice === "object" &&
            typeof (choice as { label?: unknown }).label === "string" &&
            typeof (choice as { value?: unknown }).value === "string",
        )
        .map((choice) => ({ label: choice.label, value: choice.value }))
    : [];
  const text = (question as { question?: unknown }).question;
  if (typeof text !== "string" || !text.trim()) return null;
  return { id: callId, question: text, choices };
}

function pendingApprovalFromResult(result: unknown): ApprovalSessionEvent | null {
  const parsed = typeof result === "string" ? safeJson(result) : result;
  if (!parsed || typeof parsed !== "object") return null;
  const approval = (parsed as { approval?: unknown }).approval;
  if (!approval || typeof approval !== "object") return null;
  const candidate = approval as Partial<ApprovalSessionEvent>;
  if (
    typeof candidate.requestId !== "string" ||
    candidate.status !== "requested" ||
    typeof candidate.projectId !== "string" ||
    typeof candidate.sessionId !== "string" ||
    typeof candidate.turnId !== "string" ||
    typeof candidate.toolCallId !== "string" ||
    typeof candidate.toolName !== "string"
  ) {
    return null;
  }
  return candidate as ApprovalSessionEvent;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("The agent turn was aborted", "AbortError");
  }
}

/** Idle window before a streaming call with no new output is considered stuck. */
const DEFAULT_LLM_IDLE_TIMEOUT_MS = 30_000;

/**
 * `ms` is a hard ceiling that always applies, regardless of activity — it
 * exists to bound truly pathological calls (a stream stuck emitting deltas
 * forever, or a non-streaming provider that hangs). The real timeout under
 * normal conditions is the idle window: call `kick()` on every streamed
 * delta to prove the request is still making progress, and as long as output
 * keeps arriving within the configured idle window of the last one, only the hard
 * ceiling can still fire. A caller that never streams (never calls `kick`)
 * relies solely on the hard ceiling, matching the previous fixed-timeout
 * behavior.
 */
function createTurnTimeout(
  ms: number,
  upstream?: AbortSignal,
  idleTimeoutMs = DEFAULT_LLM_IDLE_TIMEOUT_MS,
) {
  const controller = new AbortController();

  let hardTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  let settled = false;
  let rejectFn: ((reason?: unknown) => void) | null = null;

  const abort = (reason?: unknown) => {
    if (settled) return;
    settled = true;
    if (hardTimer) clearTimeout(hardTimer);
    if (idleTimer) clearTimeout(idleTimer);
    controller.abort(reason);
    rejectFn?.(
      reason instanceof Error
        ? reason
        : new DOMException("The agent turn was aborted", "AbortError"),
    );
  };

  const promise = new Promise<never>((_, reject) => {
    rejectFn = reject;
  });

  if (upstream?.aborted) {
    abort(upstream.reason);
  } else {
    onAbort = () => abort(upstream?.reason);
    upstream?.addEventListener("abort", onAbort, { once: true });
    hardTimer = setTimeout(() => {
      abort(new Error(`LLM request timed out after ${ms}ms`));
    }, ms);
  }

  return {
    signal: controller.signal,
    promise,
    kick() {
      if (settled) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        abort(new Error(`LLM stream idle for ${idleTimeoutMs}ms with no output activity`));
      }, idleTimeoutMs);
    },
    dispose() {
      if (hardTimer) clearTimeout(hardTimer);
      if (idleTimer) clearTimeout(idleTimer);
      if (onAbort) upstream?.removeEventListener("abort", onAbort);
    },
  };
}
