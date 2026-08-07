import type { z } from "zod";
import type { Skill } from "./skills.js";
import type { WorkflowRoute } from "./workflowPolicy.js";

/**
 * Canonical internal message format. Internal flags (systemInjected,
 * compressedSummary, cacheMarker …) are stripped before any API payload is
 * built, so providers only ever see plain role/content/tool messages.
 */
export interface AgentMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | AgentMessageContentPart[];
  /**
   * Optional provider-facing file parts. User-visible transcript remains
   * separate; these are compiled only when building ModelMessages.
   */
  files?: AgentMessageFile[];
  /** provider-generated reasoning that must be passed back with assistant history */
  reasoning?: string;
  reasoningDetails?: AgentReasoningDetail[];
  /** tool call request emitted by the assistant */
  toolCalls?: ToolCall[];
  /** id of the tool call this tool-result message answers */
  toolCallId?: string;
  toolName?: string;
  /** Explicit tool execution outcome for AI SDK provider-history replay. */
  toolError?: boolean;
  /** injected by the runtime, hidden from the chat UI */
  systemInjected?: boolean;
  /** this message is a compressed-history summary */
  compressedSummary?: boolean;
  /** archive file of the compressed chunk this summary replaces */
  chunkPath?: string;
  topics?: string;
  /** cache breakpoint marker — applied at payload-build time */
  cacheMarker?: boolean;
}

/** Provider-neutral content blocks accepted by visual-capable text models. */
export type AgentMessageContentPart = AgentMessageTextPart | AgentMessageImagePart;

export interface AgentMessageTextPart {
  type: "text";
  text: string;
}

export interface AgentMessageImagePart {
  type: "image_url";
  image_url: { url: string };
}

/** Extract visible text for UI, routing, compression, and legacy tool checks. */
export function agentMessageText(content: AgentMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .filter((part): part is AgentMessageTextPart => part.type === "text")
    .map((part) => part.text)
    .join("");
}

export interface AgentMessageFile {
  mediaType: string;
  filename?: string;
  data?: Uint8Array | string;
  url?: string;
  providerReference?: Record<string, string>;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface UserQuestionChoice {
  label: string;
  value: string;
}

export interface UserQuestion {
  id: string;
  question: string;
  choices: UserQuestionChoice[];
}

/** Fields stripped from messages before building the API payload. */
export const INTERNAL_FIELDS = [
  "systemInjected",
  "compressedSummary",
  "chunkPath",
  "topics",
  "cacheMarker",
  "toolError",
] as const;

export interface ToolDef<P extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string;
  description: string;
  parameters: P;
  approval?: ToolApprovalRequirement;
  /**
   * Optional AI SDK 7-style context schema. When declared, the runtime
   * validates `ToolContext` against this schema and passes only the declared
   * top-level fields to `execute`. Tools that omit it receive the full
   * `ToolContext` (legacy compatibility).
   */
  contextSchema?: z.ZodTypeAny;
  execute: (args: z.infer<P>, ctx: ToolContext) => Promise<unknown>;
}

export interface InvalidToolContextViolation {
  path: string;
  message: string;
}

export interface InvalidToolContextResult {
  error: {
    code: "invalid_tool_context";
    tool: string;
    violations: InvalidToolContextViolation[];
  };
}

export type ApprovalEventStatus = "requested" | "approved" | "denied" | "expired" | "invalidated";

export type ToolApprovalCredentialStatus = Exclude<ApprovalEventStatus, "requested">;

export interface ApprovalSessionEvent {
  requestId: string;
  status: ApprovalEventStatus;
  projectId: string;
  sessionId: string;
  turnId: string;
  toolCallId: string;
  toolName: string;
  expiresAt?: string;
  reason?: string;
}

export interface ToolApprovalRequirement {
  required: true | ((args: unknown) => boolean);
  policyVersion: string;
}

export interface ToolApprovalCredential {
  requestId: string;
  status: ToolApprovalCredentialStatus;
  projectId: string;
  sessionId: string;
  turnId: string;
  toolCallId: string;
  toolName: string;
  toolArgsHash: string;
  expiresAt: string;
  policyVersion: string;
  signature: string;
}

export interface ToolApprovalContext {
  hmacSecret?: string;
  credential?: ToolApprovalCredential;
  now?: () => Date;
  request?: (input: {
    projectId: string;
    sessionId: string;
    turnId: string;
    toolCallId: string;
    toolName: string;
    toolArgs: Record<string, unknown>;
    toolArgsHash: string;
    policyVersion: string;
  }) => Promise<ApprovalSessionEvent>;
}

export interface ToolExecutionOptions {
  toolCallId?: string;
  turnId?: string;
  approvalCredential?: ToolApprovalCredential;
}

/** Execution context injected into every tool call. */
export interface ToolContext {
  projectId: string;
  sessionId: string;
  approval?: ToolApprovalContext;
  /** structured project state access — implemented by the host app */
  state: ProjectStateAccess;
  /** enqueue a deferred skill injection (flushed after the tool result) */
  enqueueInjection: (
    instructions: string,
    task: string,
    options?: SkillActivationOptions,
    skill?: Skill,
  ) => void;
  /** true while an inject-mode skill activation is queued but not yet flushed */
  hasPendingInjection?: () => boolean;
  /** notify the host after a skill is validated and immediately before it executes */
  onSkillStarted?: (skillName: string) => void;
  /** run a task in an isolated subagent and return its final text */
  runSubagent: (
    systemPrompt: string,
    task: string,
    options?: SkillActivationOptions,
    skillName?: string,
  ) => Promise<string>;
  /** isolated skill names currently executing, outermost first */
  invocationStack?: string[];
  /** current turn's workflow route, used by runtime skill/task policy */
  workflowRoute?: WorkflowRoute;
  /** optional host-provided executor for skill dynamic context placeholders */
  runSkillShellCommand?: (
    command: string,
    context: { skill: string; shell: "bash" | "powershell"; rootDir?: string },
  ) => Promise<string>;
}

export interface ToolVisibilityPolicy {
  allowed?: string[];
  disallowed?: string[];
  always?: string[];
}

export interface SkillActivationOptions {
  tools?: ToolVisibilityPolicy;
  model?: string;
  effort?: string;
  requiredTools?: string[];
  completion?: "model_response" | "tool_commit";
}

export interface FlowGuardHook {
  evaluateLlmCall(
    input: LlmCallInput,
    context: {
      userText?: string | null;
      invokedSkills?: Iterable<string>;
      appliedRewriteRuleIds?: ReadonlySet<string>;
    },
  ):
    | { action: "pass"; matchedRules: string[] }
    | {
        action: "rewrite";
        matchedRules: string[];
        injectedMessage: AgentMessage;
        reasons: string[];
      }
    | { action: "block"; matchedRules: string[]; code: string; reasons: string[] };
}

/**
 * The agent reads/writes large creative content through this interface
 * instead of carrying it in the conversation — the heart of the
 * "state out of conversation" cache strategy.
 */
export interface ProjectStateAccess {
  read(kind: string, query?: Record<string, unknown>): Promise<unknown>;
  write(kind: string, data: Record<string, unknown>, action?: string): Promise<unknown>;
  searchMemory(query: string): Promise<unknown>;
  createTask(input: Record<string, unknown>): Promise<unknown>;
  generateObjectPrompt?(input: Record<string, unknown>): Promise<unknown>;
  cancelTask(taskId: string): Promise<unknown>;
  cancelAllTasks(): Promise<unknown>;
  /**
   * Optional: parse XML-tagged workspace outputs (<storySkeleton>,
   * <adaptationStrategy>, <scriptItem name="…">, …) out of assistant text
   * and persist them as durable structured state. The session calls this for
   * every assistant message, so saving never depends on the model
   * remembering to call write_project_state.
   *
   * `context.scriptEpisodeId` is the episode the user currently has selected on
   * the surface; capture uses it to target episode-scoped documents when the
   * tag itself carries no episode hint, so a plan never lands on the wrong EP.
   */
  captureStructured?(
    text: string,
    context?: { userText?: string; scriptEpisodeId?: string },
  ): Promise<unknown>;
}

export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface LlmResponsePerformance {
  stepDurationMs?: number | null;
  toolDurationMs?: number | null;
  timeToFirstOutputMs?: number | null;
}

export interface LlmResponse {
  text: string;
  reasoning?: string;
  reasoningDetails?: AgentReasoningDetail[];
  toolCalls: ToolCall[];
  usage: LlmUsage;
  /** Normalized provider/host termination reason for audit and retry decisions. */
  /** Optional during persisted/test-fixture migration; production clients always set it. */
  finishReason?: LlmFinishReason;
  /** Aggregate lifecycle timings for this call, when the host collects them. */
  performance?: LlmResponsePerformance;
}

export type LlmFinishReason =
  | "stop"
  | "tool_call"
  | "length"
  | "content_filter"
  | "error"
  | "unknown";

export type LlmPurpose =
  | "agent_turn"
  | "isolated_skill"
  | "compression"
  | "prewarm"
  | "structured_generation"
  | "structured_repair"
  | "asset_extract"
  | "asset_prompt"
  | "worker_text";

export type AgentReasoningDetail =
  | { type: "text"; text: string; signature?: string }
  | { type: "redacted"; data: string };

export type LlmLifecycleKind =
  | "call_start"
  | "call_end"
  | "step_start"
  | "step_end"
  | "tool_start"
  | "tool_end"
  | "error";

export type LlmLifecycleStatus = "started" | "completed" | "failed" | "cancelled";

export interface LlmLifecycleEvent {
  kind: LlmLifecycleKind;
  status: LlmLifecycleStatus;
  callId: string;
  idSource: "sdk" | "generated";
  timestampMs: number;
  model?: string;
  purpose?: LlmPurpose;
  inputToolNames?: string[];
  stepId?: string;
  toolCallId?: string;
  toolName?: string;
  startedAtMs?: number;
  endedAtMs?: number;
  durationMs?: number | null;
  finishReason?: LlmFinishReason | null;
  errorCode?: string | null;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
  performance?: {
    stepDurationMs?: number | null;
    toolDurationMs?: number | null;
    timeToFirstOutputMs?: number | null;
  };
  normalized?: boolean;
}

/** Incremental delta callbacks for streaming-capable clients. */
export interface LlmStreamHandlers {
  onTextDelta?: (delta: string) => void;
  onReasoningDelta?: (delta: string) => void;
}

export interface LlmCallInput {
  system: string;
  messages: AgentMessage[];
  tools: SerializedTool[];
  model?: string;
  effort?: string;
  /** Host-enforced output ceiling. Provider capability may clamp it further. */
  maxOutputTokens?: number;
  /** Audit classification; never changes provider semantics by itself. */
  purpose?: LlmPurpose;
  /** Provider-specific options such as hosted container skill references. */
  providerOptions?: AgentProviderOptions;
  /** Host-only active skill metadata; never serialized into provider messages. */
  activeSkill?: Skill;
  /** cancels the underlying provider request when aborted */
  abortSignal?: AbortSignal;
  /** Host-side observer for SDK lifecycle summaries; never serialized to providers. */
  onLifecycleEvent?: (event: LlmLifecycleEvent) => void;
}

export type AgentJsonValue =
  | null
  | string
  | number
  | boolean
  | AgentJsonValue[]
  | { [key: string]: AgentJsonValue | undefined };

export type AgentProviderOptions = Record<string, { [key: string]: AgentJsonValue | undefined }>;

/**
 * Minimal LLM client interface. The production implementation bridges to the
 * Vercel AI SDK; tests use a scripted fake. `stream` is optional — sessions
 * fall back to `call` when the client (or the caller) doesn't stream.
 */
export interface LlmClient {
  call(input: LlmCallInput): Promise<LlmResponse>;
  stream?(input: LlmCallInput, handlers: LlmStreamHandlers): Promise<LlmResponse>;
}

export interface SerializedTool {
  name: string;
  description: string;
  /** JSON schema generated from the zod parameters */
  parameters: Record<string, unknown>;
}

export interface ToolCatalogEntry extends SerializedTool {
  executable: boolean;
}

export interface ToolPolicyValidation {
  valid: boolean;
  unknown: string[];
  conflicts: string[];
}
