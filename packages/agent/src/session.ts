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
import type { SkillSource } from "./skills.js";
import { buildInvokeSkillTool, frameInjection } from "./skills.js";
import type { FrozenPrompt } from "./systemPrompt.js";
import type { ToolRegistry } from "./toolRegistry.js";
import type {
  AgentMessage,
  LlmClient,
  LlmUsage,
  ProjectStateAccess,
  ToolCall,
  ToolContext,
  UserQuestion,
} from "./types.js";

export interface SessionOptions {
  sessionId: string;
  projectId: string;
  prompt: FrozenPrompt;
  llm: LlmClient;
  tools: ToolRegistry;
  skills: SkillSource;
  state: ProjectStateAccess;
  model?: string;
  /** estimated-token threshold that triggers compression */
  compressionThreshold?: number;
  /** number of recent messages kept verbatim through compression */
  keepRecent?: number;
  /** archive a compressed chunk; returns its path */
  archiveChunk?: (markdown: string) => Promise<string>;
  maxToolRounds?: number;
  onEvent?: (event: SessionEvent) => void;
}

export type SessionEvent =
  | { type: "assistant_text"; text: string }
  | { type: "assistant_delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  | { type: "tool_call"; call: ToolCall }
  | { type: "tool_result"; callId: string; result: unknown }
  | { type: "user_question"; question: UserQuestion }
  | { type: "usage"; usage: LlmUsage }
  | { type: "compressed"; chunkPath?: string; topics?: string | null }
  | { type: "prewarmed" };

interface PendingInjection {
  instructions: string;
  task: string;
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
  private readonly model?: string;
  private readonly compressionThreshold: number;
  private readonly keepRecent: number;
  private readonly archiveChunk?: (markdown: string) => Promise<string>;
  private readonly maxToolRounds: number;
  /**
   * Event sink. Mutable on purpose: the host attaches a per-request handler
   * to stream one turn (deltas, tool steps, usage) and detaches afterwards.
   */
  onEvent?: (event: SessionEvent) => void;

  private messages: AgentMessage[] = [];
  private chunks: ChunkRef[] = [];
  private pendingInjections: PendingInjection[] = [];
  private turnContext: AgentMessage | null = null;

  constructor(opts: SessionOptions) {
    this.sessionId = opts.sessionId;
    this.projectId = opts.projectId;
    this.prompt = opts.prompt;
    this.llm = opts.llm;
    this.tools = opts.tools;
    this.skills = opts.skills;
    this.state = opts.state;
    this.model = opts.model;
    this.compressionThreshold = opts.compressionThreshold ?? 80_000;
    this.keepRecent = opts.keepRecent ?? 8;
    this.archiveChunk = opts.archiveChunk;
    this.maxToolRounds = opts.maxToolRounds ?? 24;
    this.onEvent = opts.onEvent;

    this.tools.register(buildInvokeSkillTool(this.skills));
    this.messages = [{ role: "system", content: this.prompt.text }];
  }

  get history(): readonly AgentMessage[] {
    return this.messages;
  }

  get archivedChunks(): readonly ChunkRef[] {
    return this.chunks;
  }

  /** Restore a previously serialized session. */
  restore(messages: AgentMessage[], chunks: ChunkRef[]): void {
    if (messages[0]?.role !== "system" || messages[0].content !== this.prompt.text) {
      throw new Error("Restored history must start with this session's frozen system prompt");
    }
    this.messages = messages;
    this.chunks = chunks;
  }

  serialize(): { messages: AgentMessage[]; chunks: ChunkRef[]; systemPrompt: string } {
    return { messages: this.messages, chunks: this.chunks, systemPrompt: this.prompt.text };
  }

  visibleHistory(): { id: string; role: "user" | "assistant"; content: string }[] {
    const out: { id: string; role: "user" | "assistant"; content: string }[] = [];
    for (const message of this.messages) {
      if (message.role === "system" || message.systemInjected) continue;
      if ((message.role === "user" || message.role === "assistant") && message.content) {
        out.push({ id: `history-${out.length + 1}`, role: message.role, content: message.content });
      } else if (message.role === "tool") {
        const question = pendingQuestionFromResult(message.content, message.toolCallId ?? "");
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
  async send(userText: string, opts: { signal?: AbortSignal; context?: string } = {}): Promise<string> {
    await this.maybeCompress();
    const snapshot = this.messages.slice();
    this.turnContext = opts.context?.trim()
      ? { role: "user", content: opts.context.trim(), systemInjected: true }
      : null;
    this.messages.push({ role: "user", content: userText });

    try {
      let finalText = "";
      for (let round = 0; round < this.maxToolRounds; round++) {
        throwIfAborted(opts.signal);
        const response = await this.callLlm(true, opts.signal);

        if (response.toolCalls.length === 0) {
          finalText = response.text;
          this.messages.push({ role: "assistant", content: response.text });
          this.onEvent?.({ type: "assistant_text", text: response.text });
          await this.captureAssistantText(response.text);
          break;
        }

        this.messages.push({
          role: "assistant",
          content: response.text,
          toolCalls: response.toolCalls,
        });
        await this.captureAssistantText(response.text);

        for (const call of response.toolCalls) {
          this.onEvent?.({ type: "tool_call", call });
          const result = normalizeToolResult(
            await this.tools.execute(call.name, call.arguments, this.toolContext()),
          );
          this.onEvent?.({ type: "tool_result", callId: call.id, result });
          this.messages.push({
            role: "tool",
            content: typeof result === "string" ? result : JSON.stringify(result),
            toolCallId: call.id,
            toolName: call.name,
          });

          const question = pendingQuestionFromResult(result, call.id);
          if (question) {
            this.onEvent?.({ type: "user_question", question });
            return "";
          }
        }

        // Deferred skill injections flush AFTER tool results, so the message
        // ordering stays assistant(toolCalls) → tool(results) → assistant(text).
        this.flushPendingInjections();
      }
      return finalText;
    } catch (err) {
      this.messages = snapshot;
      this.pendingInjections = [];
      throw err;
    } finally {
      this.turnContext = null;
    }
  }

  /**
   * Insert-then-Compress. Triggered when estimated history tokens exceed the
   * threshold, and explicitly by the idle manager.
   */
  async compress(): Promise<void> {
    const nonSystem = this.messages.filter((m) => m.role !== "system");
    const recent = recentTail(this.messages, this.keepRecent);
    if (nonSystem.length <= recent.length) return;

    // Insert the compression instruction into the LIVE conversation so this
    // call rides the existing prefix cache.
    this.messages.push(buildCompressionMessage());
    const response = await this.callLlm();
    this.messages.pop();

    const summary = parseSummary(response.text);
    if (!summary) throw new Error("Compression failed: model returned no usable summary");
    const topics = parseTopics(response.text);

    let chunkPath: string | undefined;
    if (this.archiveChunk) {
      const archive = nonSystem.map((m) => `### ${m.role}\n${m.content}`).join("\n\n");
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
    this.onEvent?.({ type: "compressed", chunkPath, topics });
  }

  /**
   * Idle hook: compress if worthwhile, then fire a minimal request so the
   * provider rebuilds/refreshes the cache window. The user's next message
   * then starts from a warm cache.
   */
  async idleMaintain(): Promise<void> {
    if (estimateTokens(this.messages) > this.compressionThreshold / 2) {
      await this.compress();
    }
    await this.prewarm();
  }

  async prewarm(): Promise<void> {
    this.messages.push({
      role: "user",
      content: "[SYSTEM] Cache pre-warm ping. Reply with the single word: ok",
      systemInjected: true,
    });
    try {
      const response = await this.callLlm();
      this.messages.push({
        role: "assistant",
        content: response.text || "ok",
        systemInjected: true,
      });
      this.onEvent?.({ type: "prewarmed" });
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
      await this.state.captureStructured(text);
    } catch {
      // non-fatal by design
    }
  }

  private async maybeCompress(): Promise<void> {
    if (estimateTokens(this.messages) > this.compressionThreshold) {
      await this.compress();
    }
  }

  /**
   * One LLM round. With `emitDeltas` and a streaming-capable client, text and
   * reasoning deltas are forwarded as session events (used for live chat
   * turns; compression and pre-warm calls stay silent).
   */
  private async callLlm(emitDeltas = false, signal?: AbortSignal) {
    const nonSystem = this.messages.filter((m) => m.role !== "system");
    const messages = this.turnContext ? [this.turnContext, ...nonSystem] : nonSystem;
    const input = {
      system: this.prompt.text,
      messages: applyCacheMarkers(messages),
      tools: this.tools.serialize(),
      model: this.model,
      abortSignal: signal,
    };
    const response =
      emitDeltas && this.llm.stream
        ? await this.llm.stream(input, {
            onTextDelta: (text) => this.onEvent?.({ type: "assistant_delta", text }),
            onReasoningDelta: (text) => this.onEvent?.({ type: "reasoning_delta", text }),
          })
        : await this.llm.call(input);
    this.onEvent?.({ type: "usage", usage: response.usage });
    return response;
  }

  private flushPendingInjections(): void {
    for (const inj of this.pendingInjections) {
      this.messages.push({
        role: "user",
        content: frameInjection(inj.instructions, inj.task),
        systemInjected: true,
      });
    }
    this.pendingInjections = [];
  }

  private toolContext(): ToolContext {
    return {
      projectId: this.projectId,
      sessionId: this.sessionId,
      state: this.state,
      enqueueInjection: (instructions, task) => {
        this.pendingInjections.push({ instructions, task });
      },
      runSubagent: async (systemPrompt, task) => {
        // Isolated sub-session: fresh history, no core tools beyond state
        // reads, nothing leaks back into the main conversation.
        const response = await this.llm.call({
          system: systemPrompt,
          messages: [{ role: "user", content: task }],
          tools: [],
          model: this.model,
        });
        // Subagent output returns as a tool result, never as assistant text,
        // so tagged workspace outputs are captured here.
        await this.captureAssistantText(response.text);
        return response.text;
      },
    };
  }
}

function normalizeToolResult(result: unknown): unknown {
  return result === undefined ? null : result;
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
