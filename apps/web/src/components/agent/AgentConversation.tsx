"use client";

import { MarkdownView } from "@/components/MarkdownView";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { AgentProposalDiffCard } from "@/components/agent/AgentProposalDiffCard";
import {
  ContextRecallControls,
  type ContextRecallControlsLabels,
  type RecallCounts,
} from "@/components/agent/ContextRecallControls";
import { DecisionLog, type DecisionLogLabels } from "@/components/agent/DecisionLog";
import type { GenerationContextView } from "@/components/generationContextPanel";
import { GenerationContextPanel } from "@/components/generationContextPanelUI";
import {
  AGENT_APPROVAL_DATA_PART_TYPE,
  type AgentApprovalDataPart,
  type AgentApprovalUiData,
  approvalActionValue,
  normalizeAgentApprovalDataPart,
  toAgentApprovalDataPart,
} from "@/lib/agentUiMessage";
import { api } from "@/lib/api";
import { beginActivity } from "@/lib/client/activity";
import { useI18n } from "@/lib/i18n/provider";
import { useChat } from "@ai-sdk/react";
import type { ProjectChange } from "@markartland/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DefaultChatTransport, type UIMessage } from "ai";
import {
  AtSign,
  ChevronDown,
  ChevronRight,
  Loader2,
  Paperclip,
  Square,
  Wrench,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ModelPicker } from "../settings/ModelPicker";
import {
  pickerValueToStoredTextModel,
  storedTextModelToPickerValue,
} from "../settings/modelPickerState";
import { ScrollToBottomButton } from "./ScrollToBottomButton";
import { SlashCommandMenu } from "./SlashCommandMenu";
import {
  SLASH_COMMAND_WHITELIST,
  extractSuggestedFollowups,
  isTextProposalInvocation,
  matchSlashCommand,
} from "./agentComposerAssist";
import { draftSync } from "./draftSync";
import { coerceChatError } from "./error";
import { shouldApplyHistorySnapshot } from "./historyReconciliation";
import { invalidateProjectChanges } from "./projectChangeInvalidation";
import { isUserInitiatedScrollPause, shouldStickToBottom } from "./scrollStick";
import {
  CHAT_STREAM_THROTTLE_MS,
  shouldRenderMarkdownForTextPart,
  shouldShowThinkingStatus,
} from "./streamRendering";

/**
 * The shared agent conversation: history load → streaming session turn in the
 * AI SDK data-stream protocol (reasoning deltas fold into an auto-collapsing
 * block, tool rounds fold into a steps block, `sync` data items trigger live
 * refreshes of the page content the agent changed).
 *
 * It is layout-agnostic — it fills its flex parent. Both the docked
 * AgentChatPanel and the full-page agent console render it.
 */

/** Imperative handle exposed to a host (e.g. the console's quick actions). */
export interface AgentConversationApi {
  /** Send a message as if the user typed and submitted it. */
  ask: (text: string) => void;
  isStreaming: boolean;
}

export interface AgentTextProposal {
  before: string;
  after: string;
}

interface UsageAnnotation {
  type: "usage";
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  cacheHit: boolean;
  costUsd: number | null;
  performance?: {
    stepDurationMs: number;
    toolDurationMs: number;
    timeToFirstOutputMs: number | null;
  };
}

interface HistoryAttachment {
  name?: string;
  contentType?: string;
  url: string;
}

/** Persisted transcript message — the server keeps the v4 storage shape. */
interface HistoryMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  parts?: UIPartLike[];
  experimental_attachments?: HistoryAttachment[];
  annotations?: UsageAnnotation[];
}

/**
 * Convert persisted transcript messages (v4 storage shape: content +
 * text/reasoning/tool-invocation parts + annotations/attachments) into v5
 * UIMessages. Conversion happens at this read boundary so the durable DB
 * transcript needs no data migration.
 */
export function toUIMessages(messages: HistoryMessage[]): UIMessage[] {
  return messages.map((m) => {
    const parts: AgentMessagePart[] = [];
    for (const att of m.experimental_attachments ?? []) {
      parts.push({
        type: "file",
        url: att.url,
        mediaType: att.contentType ?? "application/octet-stream",
        ...(att.name ? { filename: att.name } : {}),
      });
    }
    const sourceParts: UIPartLike[] =
      m.parts && m.parts.length > 0
        ? m.parts
        : m.content
          ? [{ type: "text", text: m.content }]
          : [];
    for (const part of sourceParts) {
      if (part.type === "text") {
        parts.push({ type: "text", text: part.text, state: "done" });
      } else if (part.type === "reasoning") {
        parts.push({ type: "reasoning", text: part.reasoning, state: "done" });
      } else if (part.type === "tool-invocation") {
        const inv = part.toolInvocation;
        parts.push(
          inv.state === "result"
            ? {
                type: "dynamic-tool",
                toolName: inv.toolName,
                toolCallId: inv.toolCallId,
                state: "output-available",
                input: inv.args,
                output: inv.result,
              }
            : {
                type: "dynamic-tool",
                toolName: inv.toolName,
                toolCallId: inv.toolCallId,
                state: "input-available",
                input: inv.args,
              },
        );
      } else if (part.type === "approval") {
        parts.push(toAgentApprovalDataPart(part.approval));
      }
    }
    return {
      id: m.id,
      role: m.role,
      parts: parts as UIMessage["parts"],
      ...(m.annotations?.length ? { metadata: { usages: m.annotations } } : {}),
    };
  });
}

interface AgentTurn {
  id: string;
  state: "running" | "waiting_input" | "completed" | "failed" | "cancelled" | "interrupted";
  startedAt: number;
  finishedAt?: number;
  error?: string;
  /** Stable error code from `normalizeSdkErrorCode` — distinguishes cancelled/timeout/unknown_tool/provider_error/unknown. */
  errorCode?: string;
}

type UIPartLike =
  | { type: "text"; text: string }
  | { type: "reasoning"; reasoning: string }
  | { type: "approval"; approval: AgentApprovalUiData }
  | {
      type: "tool-invocation";
      toolInvocation: {
        toolCallId: string;
        toolName: string;
        args: unknown;
        state: "call" | "result";
        result?: unknown;
      };
    };

interface UserQuestionData {
  type: "user_question";
  question: {
    id: string;
    question: string;
    choices: { label: string; value: string }[];
  };
}

interface RecentSyncEntry {
  toolName: string;
  changes: ProjectChange[];
  ts: number;
}

export interface AgentSurfaceContext {
  stage: string;
  route?: string;
  activeTab?: string;
  scriptEpisodeId?: string;
  generationContext?: GenerationContextView;
}

export function AgentConversation({
  projectId,
  context,
  sessionId,
  onReady,
  onProposal,
}: {
  projectId: string;
  context?: AgentSurfaceContext;
  sessionId?: string | null;
  onReady?: (api: AgentConversationApi) => void;
  onProposal?: (proposal: AgentTextProposal) => void;
}) {
  const { t } = useI18n();
  // `localStreaming` is lifted up here so the outer query doesn't poll
  // unnecessarily while the browser already has an open stream.
  const [localStreaming, setLocalStreaming] = useState(false);

  const history = useQuery({
    queryKey: ["agent-history", projectId, sessionId ?? "active"],
    queryFn: () =>
      api<{
        sessionId: string;
        activeTurn: { sessionId: string; startedAt: number } | null;
        messages: HistoryMessage[];
        pendingQuestion: UserQuestionData["question"] | null;
        turn: AgentTurn | null;
        revision: number;
      }>(`/api/projects/${projectId}/agent${sessionId ? `?sessionId=${sessionId}` : ""}`),
    // Only poll when the server reports an active turn AND the browser is not
    // already connected via its own stream (recovery / reconnect path).
    refetchInterval: (query) => (query.state.data?.activeTurn && !localStreaming ? 5000 : false),
  });

  if (history.isLoading) {
    return <LoadingPanel label={t.loading} className="min-h-full flex-1 border-0" />;
  }

  const resolvedSessionId = history.data?.sessionId ?? sessionId ?? null;

  return (
    <ChatSession
      projectId={projectId}
      // Key on the stable sessionId only — never on dataUpdatedAt.
      // Keying on a timestamp caused ChatSession to remount every second
      // while history polled, resetting useChat and duplicating stream
      // content because deltas arrived on top of a fresh history snapshot.
      key={`${projectId}:${resolvedSessionId ?? "active"}`}
      sessionId={resolvedSessionId}
      // Draft storage scope: the HOST's session identity, which is stable across
      // refetches. resolvedSessionId is not — the server mints a throwaway id on
      // each fetch until the first turn persists, so keying the draft on it would
      // lose the draft (different key) the moment the panel re-reads history.
      draftScope={sessionId ?? "active"}
      initialMessages={history.data?.messages ?? []}
      initialPendingQuestion={history.data?.pendingQuestion ?? null}
      initialTurn={history.data?.turn ?? null}
      historyRevision={history.data?.revision ?? 0}
      remoteActive={!!history.data?.activeTurn}
      onLocalStreamingChange={setLocalStreaming}
      context={context}
      onReady={onReady}
      onProposal={onProposal}
    />
  );
}

function ChatSession({
  projectId,
  sessionId,
  draftScope,
  initialMessages,
  initialPendingQuestion,
  initialTurn,
  historyRevision,
  remoteActive,
  onLocalStreamingChange,
  context,
  onReady,
  onProposal,
}: {
  projectId: string;
  sessionId: string | null;
  /** Stable per-conversation key for draft persistence (host identity). */
  draftScope: string;
  initialMessages: HistoryMessage[];
  initialPendingQuestion: UserQuestionData["question"] | null;
  initialTurn: AgentTurn | null;
  historyRevision: number;
  remoteActive: boolean;
  /** Notifies the parent whether a local stream is currently open. */
  onLocalStreamingChange?: (streaming: boolean) => void;
  context?: AgentSurfaceContext;
  onReady?: (api: AgentConversationApi) => void;
  onProposal?: (proposal: AgentTextProposal) => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const scrollRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<FileList | undefined>(undefined);
  const [pendingQuestion, setPendingQuestion] = useState<UserQuestionData["question"] | null>(
    initialPendingQuestion,
  );
  const [turn, setTurn] = useState<AgentTurn | null>(initialTurn);
  const localTurnStartedRevisionRef = useRef<number | null>(null);
  const [submissionError, setSubmissionError] = useState<Error | null>(null);
  const [recall, setRecall] = useState<RecallCounts | undefined>(undefined);
  // A3: recent data-sync events with tool name, so StepsBlock can show "Updated:
  // X" chips next to the tool that triggered the change. Transient — cleared
  // after a short TTL so historical tool rounds don't accumulate stale chips.
  const [recentSyncs, setRecentSyncs] = useState<RecentSyncEntry[]>([]);
  // B2: per-toolCallId error code extracted from `data-tool_error` data parts,
  // so StepsBlock can color-code failures (invalid_tool_context vs unknown_tool
  // vs provider_error) without parsing the possibly-truncated tool output.
  const [toolErrorCodes, setToolErrorCodes] = useState<Record<string, string>>({});
  // A2: per-toolCallId duration from `data-tool_timing` data parts, so StepsBlock
  // can show how long each tool took without relying on a wall clock.
  const [toolTimings, setToolTimings] = useState<Record<string, number>>({});
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const programmaticScrollRef = useRef(false);
  // E1: distinguish "resuming an in-flight turn" from "freshly submitted" so the
  // status line can say "Resuming conversation…" instead of the generic
  // "Thinking…". Cleared once the first chunk arrives.
  const [resuming, setResuming] = useState(false);
  // Per-chat text-model override, persisted per project. Empty = the project's
  // default text model (resolved server-side). Changing it mid-chat applies to
  // every subsequent turn.
  const modelStorageKey = `agentModel:${projectId}`;
  const [model, setModel] = useState("");
  useEffect(() => {
    setModel(localStorage.getItem(modelStorageKey) ?? "");
  }, [modelStorageKey]);
  const modelRef = useRef(model);
  modelRef.current = model;
  const changeModel = useCallback(
    (next: string) => {
      setModel(next);
      if (next) localStorage.setItem(modelStorageKey, next);
      else localStorage.removeItem(modelStorageKey);
    },
    [modelStorageKey],
  );

  // B3: per-chat reasoning-effort override, persisted per project. Empty =
  // provider default. Only sent when the user explicitly picks a level.
  const effortStorageKey = `agentEffort:${projectId}`;
  const [effort, setEffort] = useState("");
  useEffect(() => {
    setEffort(localStorage.getItem(effortStorageKey) ?? "");
  }, [effortStorageKey]);
  const effortRef = useRef(effort);
  effortRef.current = effort;
  const changeEffort = useCallback(
    (next: string) => {
      setEffort(next);
      if (next) localStorage.setItem(effortStorageKey, next);
      else localStorage.removeItem(effortStorageKey);
    },
    [effortStorageKey],
  );

  const invalidatePageData = useCallback(
    (changes?: ProjectChange[]) => {
      invalidateProjectChanges(queryClient, projectId, changes);
    },
    [queryClient, projectId],
  );

  // Unsent draft survives navigation: the conversation panel unmounts when you
  // browse to another stage, so the in-memory input would otherwise be lost.
  // Persist it per conversation and restore on mount; clear once it's sent.
  const draftKey = `agentDraft:${projectId}:${draftScope}`;
  const draftKeyRef = useRef<string | null>(null);

  // v5 useChat no longer manages the input — it lives here (draft persistence
  // below keeps it durable across navigation).
  const [input, setInput] = useState("");
  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        api: `/api/projects/${projectId}/agent/stream`,
        // Keep the resume contract: GET the same endpoint with ?chatId=<id>.
        prepareReconnectToStreamRequest: ({ id }) => ({
          api: `/api/projects/${projectId}/agent/stream?chatId=${encodeURIComponent(id ?? "")}`,
        }),
      }),
    [projectId],
  );
  const { messages, sendMessage, status, stop, error, setMessages, resumeStream } = useChat({
    // The chat id is the conversation id, so resumeStream() reconnects
    // to the right in-flight turn via GET ?chatId=<sessionId>.
    id: sessionId ?? undefined,
    messages: toUIMessages(initialMessages),
    transport,
    experimental_throttle: CHAT_STREAM_THROTTLE_MS,
    // Structured outputs land via transient `data-*` parts — refresh the page
    // live, mid-stream, not only when the turn completes.
    onData: (dataPart) => {
      if (dataPart.type === "data-sync") {
        const changes = syncChangesFromData(dataPart.data);
        invalidatePageData(changes && changes.length > 0 ? changes : undefined);
        // A3: record the tool→changes mapping so StepsBlock can visualize
        // "agent changed X" next to the responsible tool call.
        const toolName = syncToolNameFromData(dataPart.data);
        if (toolName && changes && changes.length > 0) {
          const entry: RecentSyncEntry = {
            toolName,
            changes: changes.slice(0, 3),
            ts: Date.now(),
          };
          setRecentSyncs((prev) => [...prev.slice(-7), entry]);
        }
      } else if (dataPart.type === "data-user_question") {
        const question = questionFromData(dataPart.data);
        if (question) setPendingQuestion(question);
      } else if (dataPart.type === "data-tool_error") {
        // B2: map toolCallId → stable error code for color-coded rendering.
        const payload = dataPart.data as { toolCallId?: unknown; code?: unknown };
        if (typeof payload.toolCallId === "string" && typeof payload.code === "string") {
          setToolErrorCodes((prev) => ({
            ...prev,
            [payload.toolCallId as string]: payload.code as string,
          }));
        }
      } else if (dataPart.type === "data-tool_timing") {
        // A2: map toolCallId → durationMs for per-tool timing display.
        const payload = dataPart.data as { toolCallId?: unknown; durationMs?: unknown };
        if (
          typeof payload.toolCallId === "string" &&
          typeof payload.durationMs === "number" &&
          Number.isFinite(payload.durationMs)
        ) {
          setToolTimings((prev) => ({
            ...prev,
            [payload.toolCallId as string]: payload.durationMs as number,
          }));
        }
      } else if (dataPart.type === "data-agent_recall") {
        const payload = dataPart.data as {
          status?: unknown;
          truncatedCount?: unknown;
          unavailableCount?: unknown;
        };
        if (payload.status === "failed") {
          // Recall observations belong to one turn only. A failed recall must
          // not leave the previous turn's counts visible as current context.
          setRecall(undefined);
          return;
        }
        if (
          payload.status === "ready" &&
          typeof payload.truncatedCount === "number" &&
          Number.isInteger(payload.truncatedCount) &&
          payload.truncatedCount >= 0 &&
          typeof payload.unavailableCount === "number" &&
          Number.isInteger(payload.unavailableCount) &&
          payload.unavailableCount >= 0
        ) {
          setRecall({
            truncatedCount: payload.truncatedCount,
            unavailableCount: payload.unavailableCount,
          });
        }
      }
    },
    onFinish: () => {
      setSubmissionError(null);
      invalidatePageData([
        { domain: "agent_history", projectId, ...(sessionId ? { objectId: sessionId } : {}) },
      ]);
      queryClient.invalidateQueries({ queryKey: ["agent-conversations", projectId] });
    },
    onError: (err) => {
      setSubmissionError(coerceChatError(err));
      invalidatePageData([
        { domain: "agent_history", projectId, ...(sessionId ? { objectId: sessionId } : {}) },
      ]);
      queryClient.invalidateQueries({ queryKey: ["agent-conversations", projectId] });
    },
  });

  const localStreaming = status === "submitted" || status === "streaming";

  // A stream completion changes useChat status before the invalidated history
  // request necessarily returns. Only a newer durable transcript may replace
  // the locally assembled reasoning/tool/text parts.
  useEffect(() => {
    if (
      !shouldApplyHistorySnapshot({
        localStreaming,
        incomingRevision: historyRevision,
        localTurnStartedRevision: localTurnStartedRevisionRef.current,
      })
    ) {
      return;
    }
    setMessages(toUIMessages(initialMessages));
    setPendingQuestion(initialPendingQuestion);
    setTurn(initialTurn);
    localTurnStartedRevisionRef.current = null;
  }, [
    historyRevision,
    initialMessages,
    initialPendingQuestion,
    initialTurn,
    localStreaming,
    setMessages,
  ]);

  // Keep the unsent draft in sync per conversation. On a key change (switching
  // conversations / new chat) we restore the NEW conversation's own draft and
  // never carry the previous input across keys; while the key is stable we
  // persist the current input (and clear it once sent). See draftSync for the
  // pure decision + its regression tests.
  useEffect(() => {
    const keyChanged = draftKeyRef.current !== draftKey;
    const action = draftSync({
      keyChanged,
      saved: localStorage.getItem(draftKey),
      input,
    });
    draftKeyRef.current = draftKey;
    if (action.type === "restore") setInput(action.value);
    else if (action.type === "save") localStorage.setItem(draftKey, action.value);
    else if (action.type === "clear") localStorage.removeItem(draftKey);
  }, [draftKey, input]);

  // Expose an imperative `ask` to hosts (the console's quick actions / roadmap).
  // `sendMessage` isn't guaranteed stable, so read it through a ref and keep
  // `ask` itself stable — otherwise onReady would re-fire on every render.
  const sendMessageRef = useRef(sendMessage);
  sendMessageRef.current = sendMessage;
  const contextRef = useRef(context);
  contextRef.current = context;
  const ask = useCallback(
    (text: string) => {
      setSubmissionError(null);
      localTurnStartedRevisionRef.current = historyRevision;
      setPendingQuestion(null);
      setInput("");
      sendMessageRef
        .current(
          { text },
          {
            body: {
              model: modelRef.current || undefined,
              effort: effortRef.current || undefined,
              context: contextRef.current,
              sessionId,
            },
          },
        )
        .catch((err: unknown) => {
          setSubmissionError(coerceChatError(err));
        });
    },
    [historyRevision, sessionId],
  );
  const streaming = localStreaming || remoteActive;
  useEffect(() => {
    onReady?.({ ask, isStreaming: streaming });
  }, [onReady, ask, streaming]);

  // Re-attach to a turn that is still running server-side (we navigated away
  // and back, or another tab started it). The committed history is already
  // loaded; resuming replays the in-flight reasoning/tool/text from where it is
  // and tails the rest live — no lost thinking, no stale polled snapshot.
  const resumedRef = useRef(false);
  useEffect(() => {
    if (resumedRef.current || !remoteActive || localStreaming) return;
    resumedRef.current = true;
    setResuming(true);
    resumeStream();
  }, [remoteActive, localStreaming, resumeStream]);

  // E1: clear resuming once chunks start arriving (status flips to streaming) or
  // the turn ends. The "Thinking…" vs "Resuming…" distinction is only meaningful
  // in the brief window before the first chunk.
  useEffect(() => {
    if (!resuming) return;
    if (status === "streaming" || status === "error" || !streaming) {
      setResuming(false);
    }
  }, [resuming, status, streaming]);

  // Notify the parent so the history query can skip its polling interval
  // while we already have a live stream open.
  useEffect(() => {
    onLocalStreamingChange?.(localStreaming);
  }, [localStreaming, onLocalStreamingChange]);
  const thinking = shouldShowThinkingStatus({
    streaming,
    lastRole: messages.at(-1)?.role,
  });
  // Optimistic stop: the durable turn's activeTurn flag only clears on the next
  // history poll (≤5s), so without this the Stop button stays "armed" and the
  // user clicks it several times. Reflect "stopping" immediately and force the
  // history to refetch so the button flips back to Send as soon as the turn ends.
  const [stopping, setStopping] = useState(false);
  const cancelAgentTurn = useCallback(() => {
    setStopping(true);
    if (sessionId) {
      api(`/api/projects/${projectId}/agent/stream?sessionId=${encodeURIComponent(sessionId)}`, {
        method: "DELETE",
      }).catch(() => {});
    }
    stop();
    invalidatePageData([
      { domain: "agent_history", projectId, ...(sessionId ? { objectId: sessionId } : {}) },
    ]);
  }, [projectId, sessionId, stop, invalidatePageData]);

  // Clear the optimistic flag once the turn actually ends; a safety timeout
  // makes sure a wedged server can never disable the button permanently.
  useEffect(() => {
    if (!stopping) return;
    if (!streaming) {
      setStopping(false);
      return;
    }
    const timer = setTimeout(() => setStopping(false), 8000);
    return () => clearTimeout(timer);
  }, [stopping, streaming]);

  // Drive the global "text" activity light (bottom-left dot) off the actual turn
  // state for its WHOLE lifetime — fresh send, resumed re-attach, or a turn still
  // running server-side — not just around a local submit. Manual begin/end calls
  // missed the resume/recovery paths and stopped on unmount mid-turn.
  useEffect(() => {
    if (!streaming) return;
    return beginActivity("text");
  }, [streaming]);

  // Jump to the bottom on first render (returning to a conversation must show
  // its latest message, not the oldest), then auto-scroll only when the user is
  // already near the bottom — never hijack their position if they scrolled up.
  // See shouldStickToBottom for the pure decision + its regression tests.
  const didInitialScrollRef = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-scroll whenever the transcript grows
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const firstRender = !didInitialScrollRef.current;
    didInitialScrollRef.current = true;
    if (
      shouldStickToBottom({
        firstRender,
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        clientHeight: el.clientHeight,
      })
    ) {
      programmaticScrollRef.current = true;
      el.scrollTo({ top: el.scrollHeight });
      window.requestAnimationFrame(() => {
        programmaticScrollRef.current = false;
      });
    }
  }, [messages]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      setShowScrollToBottom(
        isUserInitiatedScrollPause({
          distanceFromBottom,
          sourceIsProgrammatic: programmaticScrollRef.current,
        }),
      );
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    programmaticScrollRef.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setShowScrollToBottom(false);
    window.setTimeout(() => {
      programmaticScrollRef.current = false;
    }, 250);
  }, []);

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (streaming || (!input.trim() && !files?.length)) return;
    setSubmissionError(null);
    localTurnStartedRevisionRef.current = historyRevision;
    setPendingQuestion(null);
    // Clear attachments immediately — regardless of success/failure the file
    // input is consumed and the agent turn will include them in its body.
    const pendingFiles = files;
    setFiles(undefined);
    if (fileRef.current) fileRef.current.value = "";
    // sendMessage is fire-and-forget from our perspective: errors land in
    // useChat's onError callback, which calls setSubmissionError(). We must not
    // duplicate that handling here. The "text" activity light is driven by the
    // streaming-state effect, not by this handler.
    sendMessage(
      { text: input, ...(pendingFiles?.length ? { files: pendingFiles } : {}) },
      { body: { model: model || undefined, effort: effort || undefined, context, sessionId } },
    ).catch(() => {
      /* surfaced via onError */
    });
    setInput("");
  }

  const visibleError = error ? coerceChatError(error) : submissionError;
  const pinsKey = ["agent-memory-pins", projectId, sessionId] as const;
  const pins = useQuery({
    queryKey: pinsKey,
    enabled: sessionId !== null,
    queryFn: () =>
      api<{ pins: { items: { messageId: string; enabled: boolean }[] } }>(
        `/api/projects/${projectId}/agent-memory?resource=pins&sessionId=${encodeURIComponent(sessionId ?? "")}&limit=100`,
      ),
  });
  const pinMessage = useMutation({
    mutationFn: (input: { action: "pin_create" | "pin_unpin"; messageId: string }) =>
      api(`/api/projects/${projectId}/agent-memory`, {
        method: input.action === "pin_create" ? "POST" : "PATCH",
        json: { action: input.action, sessionId, messageId: input.messageId },
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: pinsKey }),
  });
  // Disabled pins remain durable and are shown by ContextRecallControls, but
  // only enabled pins represent transcript messages currently in recall.
  const pinnedMessageIds = new Set(
    pins.data?.pins.items.filter((pin) => pin.enabled).map((pin) => pin.messageId) ?? [],
  );
  const contextRecallLabels: ContextRecallControlsLabels = {
    projectMemory: t.agentMemoryProjectMemory,
    archivedConversation: t.agentMemoryArchivedConversation,
    searchArchive: t.agentMemorySearchArchive,
    searchArchivePlaceholder: t.agentMemorySearchArchivePlaceholder,
    archiveResults: t.agentMemoryArchiveResults,
    readArchive: t.agentMemoryReadArchive,
    archiveUnavailable: t.agentMemoryArchiveUnavailable,
    archiveMetadataUnavailable: t.agentMemoryArchiveMetadataUnavailable,
    archiveFileUnavailable: t.agentMemoryArchiveFileUnavailable,
    archiveLegacyUnavailable: t.agentMemoryArchiveLegacyUnavailable,
    archiveSessionUnavailable: t.agentMemoryArchiveSessionUnavailable,
    pinnedMessages: t.agentMemoryPinnedMessages,
    unpinMessage: t.agentMemoryUnpinMessage,
    pinUnavailable: t.agentMemoryPinUnavailable,
    deletePin: t.agentMemoryDeletePin,
    deletePinConfirm: t.agentMemoryDeletePinConfirm,
    recallContext: t.agentMemoryRecallContext,
    recallTruncated: t.agentMemoryRecallTruncated,
    recallUnavailable: t.agentMemoryRecallUnavailable,
    recallTruncatedCount: t.agentMemoryRecallTruncatedCount,
    recallUnavailableCount: t.agentMemoryRecallUnavailableCount,
    loading: t.loading,
    empty: t.empty,
    error: t.toolError,
    permissionDenied: t.agentMemoryDecisionPermissionDenied,
    previousPage: t.agentMemoryPreviousPage,
    nextPage: t.agentMemoryNextPage,
    updatePin: t.agentMemoryPinMessage,
  };
  const decisionLogLabels: DecisionLogLabels = {
    title: t.agentMemoryDecisionLog,
    provisional: t.agentMemoryDecisionProvisional,
    confirmed: t.agentMemoryDecisionConfirmed,
    rejected: t.agentMemoryDecisionRejected,
    source: t.agentMemoryDecisionSource,
    decisionKey: t.agentMemoryDecisionKey,
    fingerprint: t.agentMemoryDecisionFingerprint,
    edit: t.agentMemoryDecisionEdit,
    save: t.agentMemoryDecisionSave,
    confirm: t.agentMemoryDecisionConfirm,
    reject: t.agentMemoryDecisionReject,
    merge: t.agentMemoryDecisionMerge,
    keepBoth: t.agentMemoryDecisionKeepBoth,
    conflict: t.agentMemoryDecisionConflict,
    empty: t.agentMemoryDecisionEmpty,
    error: t.agentMemoryDecisionError,
    permissionDenied: t.agentMemoryDecisionPermissionDenied,
    sourceSession: t.agentMemoryDecisionSourceSession,
    sourceTurn: t.agentMemoryDecisionSourceTurn,
    loading: t.loading,
    cancel: t.cancel,
  };

  return (
    <>
      <div className="relative min-h-0 flex-1">
        <div ref={scrollRef} className="h-full space-y-3 overflow-y-auto p-3">
          {context?.generationContext && (
            <GenerationContextPanel view={context.generationContext} />
          )}
          {messages.length === 0 && <p className="text-sm text-zinc-500">{t.empty}</p>}
          {messages.map((message, i) => (
            <MessageView
              key={message.id}
              message={message}
              isLast={i === messages.length - 1}
              streaming={streaming}
              recentSyncs={recentSyncs}
              toolErrorCodes={toolErrorCodes}
              toolTimings={toolTimings}
              projectId={projectId}
              onProposal={onProposal}
              pin={
                sessionId
                  ? {
                      isPinned: pinnedMessageIds.has(message.id),
                      pending: pinMessage.isPending,
                      disabled: i === messages.length - 1 && streaming,
                      onToggle: () =>
                        pinMessage.mutate({
                          action: pinnedMessageIds.has(message.id) ? "pin_unpin" : "pin_create",
                          messageId: message.id,
                        }),
                      label: pinnedMessageIds.has(message.id)
                        ? t.agentMemoryUnpinMessage
                        : t.agentMemoryPinMessage,
                    }
                  : undefined
              }
            />
          ))}
          {thinking && (
            <div
              className="flex items-center gap-2 text-xs text-zinc-500"
              data-agent-status={resuming ? "resuming" : "thinking"}
            >
              <Loader2 size={14} className="animate-spin text-accent" />
              {resuming ? t.resumingConversation : t.thinking}
            </div>
          )}
          {!streaming && turn && turn.state !== "running" && <TurnStatus turn={turn} />}
          {visibleError && (
            <div className="rounded-md bg-red-950 px-3 py-2 text-xs text-red-300">
              {visibleError.message}
            </div>
          )}
          {pendingQuestion && !streaming && (
            <UserQuestionCard
              question={pendingQuestion}
              onAnswer={(answer) => {
                setInput(answer);
                setPendingQuestion(null);
                window.setTimeout(() => {
                  const form = document.querySelector<HTMLFormElement>("[data-agent-chat-form]");
                  form?.requestSubmit();
                }, 0);
              }}
              onDismiss={() => setPendingQuestion(null)}
            />
          )}
          <div className="space-y-5 pt-3">
            <DecisionLog projectId={projectId} labels={decisionLogLabels} />
            {sessionId ? (
              <ContextRecallControls
                projectId={projectId}
                sessionId={sessionId}
                labels={contextRecallLabels}
                recall={recall}
              />
            ) : (
              <div className="panel p-3 text-sm text-amber-200">
                {t.agentMemoryArchiveSessionUnavailable}
              </div>
            )}
          </div>
        </div>
        {showScrollToBottom && (
          <div className="absolute bottom-2 left-1/2 -translate-x-1/2">
            <ScrollToBottomButton onClick={scrollToBottom} />
          </div>
        )}
      </div>

      <ChatInput
        projectId={projectId}
        input={input}
        setInput={setInput}
        onSubmit={submit}
        streaming={streaming}
        files={files}
        setFiles={setFiles}
        fileRef={fileRef}
        usageStrip={<UsageStrip projectId={projectId} messages={messages} />}
        onStop={cancelAgentTurn}
        stopping={stopping}
        modelPicker={
          <>
            <ModelPicker
              compact
              kind="text"
              value={storedTextModelToPickerValue(model)}
              onChange={(next) => changeModel(pickerValueToStoredTextModel(next) ?? "")}
            />
            <EffortPicker value={effort} onChange={changeEffort} />
          </>
        }
      />
    </>
  );
}

/** Payload of a transient `data-sync` part: the project changes to refresh. */
function syncChangesFromData(value: unknown): ProjectChange[] | null {
  if (!value || typeof value !== "object") return null;
  const item = value as { changes?: unknown };
  return Array.isArray(item.changes)
    ? item.changes.filter((change): change is ProjectChange => isProjectChange(change))
    : [];
}

/** Extract the tool name that triggered a `data-sync` event, if present. */
function syncToolNameFromData(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const item = value as { tool?: unknown };
  return typeof item.tool === "string" ? item.tool : null;
}

function isProjectChange(value: unknown): value is ProjectChange {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<ProjectChange>;
  return typeof item.domain === "string" && typeof item.projectId === "string";
}

function textProposalFromOutput(value: unknown): AgentTextProposal | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as { before?: unknown; after?: unknown; proposal?: unknown };
  const nested =
    candidate.proposal && typeof candidate.proposal === "object"
      ? (candidate.proposal as { before?: unknown; after?: unknown })
      : candidate;
  return typeof nested.before === "string" && typeof nested.after === "string"
    ? { before: nested.before, after: nested.after }
    : null;
}

/** Payload of a transient `data-user_question` part. */
function questionFromData(value: unknown): UserQuestionData["question"] | null {
  if (!value || typeof value !== "object") return null;
  const item = value as { question?: unknown };
  if (!item.question || typeof item.question !== "object") {
    return null;
  }
  const question = item.question as {
    id?: unknown;
    question?: unknown;
    choices?: unknown;
  };
  if (typeof question.id !== "string" || typeof question.question !== "string") return null;
  const choices = Array.isArray(question.choices)
    ? question.choices
        .filter(
          (choice): choice is { label: string; value: string } =>
            !!choice &&
            typeof choice === "object" &&
            typeof (choice as { label?: unknown }).label === "string" &&
            typeof (choice as { value?: unknown }).value === "string",
        )
        .map((choice) => ({ label: choice.label, value: choice.value }))
    : [];
  return { id: question.id, question: question.question, choices };
}

/* ── messages ──────────────────────────────────────────────────────────── */

function TurnStatus({ turn }: { turn: AgentTurn }) {
  const { t } = useI18n();
  if (turn.state === "running") return null;
  const label = {
    waiting_input: t.agentTurnWaitingInput,
    completed: t.agentTurnCompleted,
    failed: t.agentTurnFailed,
    cancelled: t.agentTurnCancelled,
    interrupted: t.agentTurnInterrupted,
  }[turn.state];
  if (!label) return null;
  const errorCodeLabel = turn.errorCode ? errorCodeChipLabel(turn.errorCode) : null;
  return (
    <div
      className={`rounded-md border px-2 py-1.5 text-xs ${
        turn.state === "failed" || turn.state === "interrupted"
          ? "border-red-900/60 bg-red-950/30 text-red-300"
          : "border-edge bg-surface/40 text-zinc-500"
      }`}
      data-turn-state={turn.state}
      data-turn-error-code={turn.errorCode ?? undefined}
    >
      {label}
      {errorCodeLabel && (
        <span
          className="ml-1.5 inline-flex items-center gap-0.5 rounded border border-edge px-1 py-0.5 font-mono text-[10px]"
          data-error-code-chip
        >
          {errorCodeLabel}
        </span>
      )}
      {turn.error ? `: ${turn.error}` : ""}
    </div>
  );
}

function errorCodeChipLabel(code: string): string {
  switch (code) {
    case "cancelled":
      return "cancelled";
    case "timeout":
      return "timeout";
    case "unknown_tool":
      return "unknown_tool";
    case "invalid_tool_context":
      return "invalid_context";
    case "provider_error":
      return "provider_error";
    case "unknown":
      return "unknown";
    default:
      return code;
  }
}

type UIPart = UIMessage["parts"][number];
type AgentMessagePart = UIPart | AgentApprovalDataPart;

function MessageView({
  message,
  isLast,
  streaming,
  recentSyncs,
  toolErrorCodes,
  toolTimings,
  projectId,
  onProposal,
  pin,
}: {
  message: UIMessage;
  isLast: boolean;
  streaming: boolean;
  recentSyncs: RecentSyncEntry[];
  toolErrorCodes: Record<string, string>;
  toolTimings: Record<string, number>;
  projectId: string;
  onProposal?: (proposal: AgentTextProposal) => void;
  pin?: {
    isPinned: boolean;
    pending: boolean;
    disabled: boolean;
    onToggle: () => void;
    label: string;
  };
}) {
  if (message.role === "user") {
    const text = message.parts
      .filter((part): part is Extract<UIPart, { type: "text" }> => part.type === "text")
      .map((part) => part.text)
      .join("");
    const files = message.parts.filter(
      (part): part is Extract<UIPart, { type: "file" }> => part.type === "file",
    );
    return (
      <div className="ml-auto max-w-[85%] space-y-1">
        <div className="whitespace-pre-wrap rounded-lg bg-accent/30 px-3 py-2 text-sm text-white">
          {text}
        </div>
        {files.map((att) => (
          <div key={att.url.slice(0, 64)} className="truncate text-right text-[11px] text-zinc-500">
            📎 {att.filename ?? att.mediaType}
          </div>
        ))}
        <TranscriptPinButton pin={pin} />
      </div>
    );
  }

  // Fold consecutive tool invocations into one steps block; keep reasoning and
  // text blocks in stream order.
  const groups: (
    | { kind: "steps"; parts: AgentMessagePart[] }
    | { kind: "part"; part: AgentMessagePart }
  )[] = [];
  for (const part of message.parts as AgentMessagePart[]) {
    if (part.type === "dynamic-tool") {
      const tail = groups[groups.length - 1];
      if (tail?.kind === "steps") tail.parts.push(part);
      else groups.push({ kind: "steps", parts: [part] });
    } else if (
      part.type === "reasoning" ||
      part.type === "text" ||
      part.type === AGENT_APPROVAL_DATA_PART_TYPE
    ) {
      groups.push({ kind: "part", part });
    }
  }

  const live = isLast && streaming;
  return (
    <div className="max-w-[95%] space-y-1.5">
      {groups.map((group, i) => {
        const lastGroup = i === groups.length - 1;
        if (group.kind === "steps") {
          return (
            <StepsBlock
              key={`steps-${message.id}-${i}`}
              parts={group.parts}
              live={live && lastGroup}
              recentSyncs={recentSyncs}
              toolErrorCodes={toolErrorCodes}
              toolTimings={toolTimings}
              onProposal={onProposal}
            />
          );
        }
        if (group.part.type === "reasoning") {
          return (
            <ReasoningBlock
              key={`reasoning-${message.id}-${i}`}
              text={group.part.text}
              live={live && lastGroup}
            />
          );
        }
        if (group.part.type === AGENT_APPROVAL_DATA_PART_TYPE) {
          const approval = normalizeAgentApprovalDataPart(group.part);
          return approval ? (
            <ApprovalCard
              key={`approval-${message.id}-${i}`}
              data={approval.data}
              projectId={projectId}
            />
          ) : null;
        }
        return (
          <div
            key={`text-${message.id}-${i}`}
            className="result-surface rounded-lg px-3 py-2 text-sm"
          >
            {group.part.type === "text" &&
              (shouldRenderMarkdownForTextPart({ live, lastGroup }) ? (
                <MarkdownView content={group.part.text} />
              ) : (
                <pre className="result-content whitespace-pre-wrap leading-relaxed">
                  {group.part.text}
                </pre>
              ))}
          </div>
        );
      })}
      <TranscriptPinButton pin={pin} />
    </div>
  );
}

function TranscriptPinButton({
  pin,
}: {
  pin?: { pending: boolean; disabled: boolean; onToggle: () => void; label: string };
}) {
  if (!pin) return null;
  return (
    <button
      type="button"
      className="btn-ghost text-xs"
      disabled={pin.pending || pin.disabled}
      onClick={pin.onToggle}
    >
      {pin.label}
    </button>
  );
}

/**
 * Expandable reasoning. Open while the model is still thinking (live), then
 * auto-collapses into a one-line summary once the section completes.
 */
function ReasoningBlock({ text, live }: { text: string; live: boolean }) {
  const { t } = useI18n();
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? live;
  return (
    <div className="rounded-md border border-edge bg-surface/40">
      <button
        type="button"
        className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-xs text-zinc-400 hover:text-zinc-200"
        onClick={() => setUserOpen((prev) => !(prev ?? live))}
      >
        {live ? (
          <Loader2 size={12} className="animate-spin text-accent" />
        ) : open ? (
          <ChevronDown size={12} />
        ) : (
          <ChevronRight size={12} />
        )}
        {t.reasoning}
      </button>
      {open && (
        <div className="max-h-48 overflow-y-auto whitespace-pre-wrap border-t border-edge px-2 py-1.5 text-xs italic text-zinc-500">
          {text}
        </div>
      )}
    </div>
  );
}

/** Folded intermediate execution steps (tool rounds). */
function StepsBlock({
  parts,
  live,
  recentSyncs,
  toolErrorCodes,
  toolTimings,
  onProposal,
}: {
  parts: AgentMessagePart[];
  live: boolean;
  recentSyncs: RecentSyncEntry[];
  toolErrorCodes: Record<string, string>;
  toolTimings: Record<string, number>;
  onProposal?: (proposal: AgentTextProposal) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const invocations = parts.filter(
    (p): p is Extract<UIPart, { type: "dynamic-tool" }> => p.type === "dynamic-tool",
  );
  const running = invocations.some(
    (p) => p.state !== "output-available" && p.state !== "output-error",
  );
  // A3: match completed tool calls to recent data-sync events by toolName.
  // Same-name tool calls in one turn all get the chip — precise toolCallId
  // matching is a batch-2 backend change (data-sync today carries only the
  // tool name, not the call id).
  const completedToolNames = new Set(
    invocations.filter((inv) => inv.state === "output-available").map((inv) => inv.toolName),
  );
  const relevantSyncs = recentSyncs.filter(
    (sync) => completedToolNames.has(sync.toolName) && Date.now() - sync.ts < 60_000,
  );
  return (
    <div className="rounded-md border border-edge bg-surface/40">
      <button
        type="button"
        className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-xs text-zinc-400 hover:text-zinc-200"
        onClick={() => setOpen(!open)}
      >
        {running && live ? (
          <Loader2 size={12} className="animate-spin text-accent" />
        ) : open ? (
          <ChevronDown size={12} />
        ) : (
          <ChevronRight size={12} />
        )}
        <Wrench size={11} />
        {t.steps} ({invocations.length})
        {relevantSyncs.length > 0 && (
          <span
            className="ml-1 inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-300"
            data-sync-chip
            data-sync-count={relevantSyncs.length}
          >
            {t.updatedByTool}: {relevantSyncs.length}
          </span>
        )}
      </button>
      {open && (
        <div className="space-y-1 border-t border-edge px-2 py-1.5">
          {invocations.map((inv) => {
            const syncForTool = relevantSyncs.find((sync) => sync.toolName === inv.toolName);
            const errorCode = toolErrorCodes[inv.toolCallId];
            const durationMs = toolTimings[inv.toolCallId];
            const errorColorClass = errorCode
              ? errorCode === "unknown_tool"
                ? "border-amber-500/40 text-amber-300"
                : errorCode === "invalid_tool_context"
                  ? "border-red-500/50 text-red-300"
                  : "border-orange-500/40 text-orange-300"
              : "border-red-500/40 text-red-300";
            const errorMarkerClass = errorCode
              ? errorCode === "unknown_tool"
                ? "text-amber-400"
                : errorCode === "invalid_tool_context"
                  ? "text-red-400"
                  : "text-orange-400"
              : "text-red-400";
            const proposal = isTextProposalInvocation(inv.toolName, inv.input)
              ? textProposalFromOutput(inv.output)
              : null;
            return (
              <div key={inv.toolCallId} className="text-xs" data-tool-call-id={inv.toolCallId}>
                <div className="flex items-center gap-1.5 text-zinc-300">
                  {inv.state !== "output-available" && inv.state !== "output-error" && (
                    <Loader2 size={10} className="animate-spin text-accent" />
                  )}
                  {inv.state === "output-error" && (
                    <span
                      className={errorMarkerClass}
                      data-tool-error-marker={errorCode ?? "unknown"}
                    >
                      ✕
                    </span>
                  )}
                  <span className="font-mono">{inv.toolName}</span>
                  <span className="text-[10px] text-zinc-500">{inv.state}</span>
                  {typeof durationMs === "number" && (
                    <span
                      className="inline-flex items-center gap-0.5 rounded bg-zinc-500/15 px-1 py-0.5 text-[9px] text-zinc-400"
                      data-tool-duration={durationMs}
                      data-tool-timing-chip
                    >
                      {formatDurationMs(durationMs)}
                    </span>
                  )}
                  {errorCode && (
                    <span
                      className={`inline-flex items-center gap-0.5 rounded border px-1 py-0.5 text-[9px] ${errorColorClass}`}
                      data-tool-error-code={errorCode}
                      data-tool-error-code-chip
                      title={errorCode}
                    >
                      {errorCodeChipLabel(errorCode)}
                    </span>
                  )}
                  {syncForTool && (
                    <span
                      className="inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1 py-0.5 text-[9px] text-emerald-300"
                      data-sync-chip-tool={inv.toolName}
                      title={syncForTool.changes
                        .map(
                          (change) =>
                            `${change.domain}${change.objectId ? `:${change.objectId}` : ""}`,
                        )
                        .join(", ")}
                    >
                      {t.updatedByTool}
                    </span>
                  )}
                </div>
                <div className="truncate font-mono text-[10px] text-zinc-600">
                  {JSON.stringify(inv.input)}
                </div>
                {inv.state === "output-available" && inv.output != null && (
                  <div className="mt-0.5 border-l border-edge pl-1.5 font-mono text-[10px] text-zinc-400">
                    <span className="text-zinc-500">{t.toolOutput}: </span>
                    {truncateForUi(inv.output)}
                  </div>
                )}
                {inv.state === "output-error" && (
                  <div
                    className={`mt-0.5 border-l pl-1.5 font-mono text-[10px] ${errorColorClass}`}
                    data-tool-error
                    data-tool-error-code={errorCode ?? "unknown"}
                  >
                    <span className={errorMarkerClass}>{t.toolError}: </span>
                    {inv.state === "output-error" &&
                    (inv as { errorText?: unknown }).errorText != null
                      ? truncateForUi((inv as { errorText: unknown }).errorText)
                      : t.invalidToolCall}
                  </div>
                )}
                {proposal && onProposal && (
                  <AgentProposalDiffCard
                    before={proposal.before}
                    after={proposal.after}
                    onAccept={() => onProposal(proposal)}
                    onReject={() => undefined}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function truncateForUi(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text.length > 500) return `${text.slice(0, 500)}…`;
  return text;
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.round(seconds % 60);
  return `${minutes}m${remainder}s`;
}

const EFFORT_LEVELS = [
  { value: "", labelKey: "effortProviderDefault" as const },
  { value: "none", labelKey: "effortNone" as const },
  { value: "minimal", labelKey: "effortMinimal" as const },
  { value: "low", labelKey: "effortLow" as const },
  { value: "medium", labelKey: "effortMedium" as const },
  { value: "high", labelKey: "effortHigh" as const },
  { value: "xhigh", labelKey: "effortXhigh" as const },
];

function EffortPicker({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const { t } = useI18n();
  return (
    <select
      className="h-7 shrink-0 rounded-md border border-edge bg-surface px-1 text-[11px] text-zinc-300"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      data-effort-picker
      data-effort-value={value || "provider-default"}
      title={t.effortPickerTitle}
      aria-label={t.effortPickerTitle}
    >
      {EFFORT_LEVELS.map((level) => (
        <option key={level.value || "default"} value={level.value}>
          {t[level.labelKey]}
        </option>
      ))}
    </select>
  );
}

function ApprovalCard({ data, projectId }: { data: AgentApprovalUiData; projectId: string }) {
  const { t } = useI18n();
  const [localStatus, setLocalStatus] = useState<"approved" | "denied" | null>(null);
  const status = localStatus ?? data.status;
  const requested = status === "requested";
  const isTerminal = status !== "requested";
  const statusLabel = approvalStatusLabel(t, status);
  const [expanded, setExpanded] = useState(!isTerminal);
  const remaining = useApprovalCountdown(requested ? data.expiresAt : undefined);
  const [submitting, setSubmitting] = useState(false);
  const decide = async (decision: "approved" | "denied") => {
    if (!requested || submitting) return;
    setSubmitting(true);
    try {
      await api(`/api/projects/${projectId}/agent/approvals/${data.requestId}`, {
        json: { decision },
      });
      setLocalStatus(decision);
      window.setTimeout(() => window.location.reload(), 0);
    } finally {
      setSubmitting(false);
    }
  };

  const terminalChip = isTerminal ? (
    <button
      type="button"
      onClick={() => setExpanded((prev) => !prev)}
      className="inline-flex items-center gap-1.5 rounded border border-edge bg-surface/60 px-1.5 py-0.5 text-[11px] text-zinc-300 hover:bg-surface"
      data-approval-toggle="expand"
      aria-expanded={expanded}
    >
      {status === "approved" && <span className="text-emerald-400">✓</span>}
      {status === "denied" && <span className="text-red-400">✗</span>}
      {(status === "expired" || status === "invalidated") && (
        <span className="text-zinc-500">⌛</span>
      )}
      <span className="font-mono">{data.toolName}</span>
      <span className="text-zinc-500">
        {expanded ? t.approvalCollapseDetails : t.approvalExpandDetails}
      </span>
    </button>
  ) : null;

  return (
    <div
      className="rounded-md border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-sm"
      data-approval-request-id={data.requestId}
      data-approval-status={status}
    >
      {isTerminal ? (
        <div className="flex items-center gap-2">
          <span className="text-[10px] uppercase tracking-wide text-zinc-500">
            {t.approvalTerminalLabel}
          </span>
          {terminalChip}
        </div>
      ) : (
        <>
          <div className="mb-1 flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium uppercase text-amber-300">
              {t.approvalRequested}
            </span>
            <span className="rounded border border-amber-500/30 px-1.5 py-0.5 font-mono text-[11px] text-amber-100">
              {data.toolName}
            </span>
          </div>
          <p className="text-xs text-zinc-300">
            {t.approvalToolLabel}: <span className="font-mono">{data.toolCallId}</span>
          </p>
          <p className="mt-1 text-xs text-zinc-400">{statusLabel}</p>
          {data.expiresAt && requested && (
            <p
              className={`mt-1 text-[11px] ${
                remaining && remaining < 30 ? "animate-pulse text-red-400" : "text-zinc-500"
              }`}
              data-approval-countdown={remaining ?? null}
            >
              {remaining != null && remaining < 30 ? t.approvalExpiringSoon : t.approvalExpiresIn}{" "}
              {formatCountdown(remaining)}
            </p>
          )}
          <div className="mt-2 flex flex-wrap gap-1.5">
            <button
              type="button"
              data-approval-action="approve"
              data-approval-value={approvalActionValue(data, "approve")}
              disabled={!requested || submitting || localStatus !== null}
              onClick={() => void decide("approved")}
              className="rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2 py-1 text-xs text-emerald-100 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t.approvalApprove}
            </button>
            <button
              type="button"
              data-approval-action="deny"
              data-approval-value={approvalActionValue(data, "deny")}
              disabled={!requested || submitting || localStatus !== null}
              onClick={() => void decide("denied")}
              className="rounded-md border border-red-500/40 bg-red-500/15 px-2 py-1 text-xs text-red-100 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t.approvalDeny}
            </button>
          </div>
        </>
      )}
      {isTerminal && expanded && (
        <div className="mt-1.5 space-y-1 border-t border-edge pt-1.5 text-xs text-zinc-400">
          <p>
            {t.approvalToolLabel}: <span className="font-mono">{data.toolCallId}</span>
          </p>
          <p>{statusLabel}</p>
          {data.reason && (
            <p className="text-zinc-500" data-approval-reason>
              {t.approvalReason}: <span className="text-zinc-300">{data.reason}</span>
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function useApprovalCountdown(expiresAt?: string): number | null {
  const [remaining, setRemaining] = useState<number | null>(() => computeRemaining(expiresAt));
  useEffect(() => {
    if (!expiresAt) return;
    setRemaining(computeRemaining(expiresAt));
    const timer = setInterval(() => {
      const next = computeRemaining(expiresAt);
      setRemaining(next);
      if (next == null || next <= 0) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);
  return remaining;
}

function computeRemaining(expiresAt?: string): number | null {
  if (!expiresAt) return null;
  const target = new Date(expiresAt).getTime();
  if (Number.isNaN(target)) return null;
  return Math.max(0, Math.floor((target - Date.now()) / 1000));
}

function formatCountdown(seconds: number | null): string {
  if (seconds == null) return "";
  if (seconds <= 0) return "0s";
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function approvalStatusLabel(
  t: ReturnType<typeof useI18n>["t"],
  status: AgentApprovalUiData["status"],
) {
  return {
    requested: t.approvalStatusRequested,
    approved: t.approvalStatusApproved,
    denied: t.approvalStatusDenied,
    expired: t.approvalStatusExpired,
    invalidated: t.approvalStatusInvalidated,
  }[status];
}

function UserQuestionCard({
  question,
  onAnswer,
  onDismiss,
}: {
  question: UserQuestionData["question"];
  onAnswer: (answer: string) => void;
  /** Called when the user prefers to type a free-form reply instead. */
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  const suggestedFollowups = extractSuggestedFollowups(question);
  // E2: when the user clicks a choice, briefly show "Selected: X" before the
  // answer is submitted — so the click registers visually even if the turn
  // takes a moment to start. The submit still happens immediately; the highlight
  // is purely feedback.
  const [selected, setSelected] = useState<string | null>(null);
  return (
    <div className="rounded-md border border-accent/40 bg-accent/10 px-3 py-2">
      <p className="mb-2 text-sm text-zinc-100">{question.question}</p>
      <div className="flex flex-wrap gap-1.5">
        {question.choices.length > 0 ? (
          question.choices.slice(0, 3).map((choice) => {
            const isSelected = selected === choice.value;
            return (
              <button
                key={`${question.id}:${choice.value}`}
                type="button"
                className={`rounded-md border px-2 py-1 text-xs text-white transition-colors ${
                  isSelected
                    ? "border-accent bg-accent text-white"
                    : "border-accent/40 bg-accent/20 hover:bg-accent/30"
                }`}
                data-choice-selected={isSelected ? "true" : undefined}
                data-choice-value={choice.value}
                data-suggested-followup={
                  suggestedFollowups.includes(choice.label) ? "true" : undefined
                }
                onClick={() => {
                  if (isSelected) return;
                  setSelected(choice.value);
                  // Brief visual confirmation before the answer flows up.
                  window.setTimeout(() => onAnswer(choice.value), 250);
                }}
              >
                {isSelected ? `${t.selectedChoice}: ` : ""}
                {choice.label}
              </button>
            );
          })
        ) : (
          // No pre-set choices: let the user type their own answer.
          // Dismissing the card focuses the textarea so they can reply freely.
          <button
            type="button"
            className="rounded-md border border-accent/40 bg-accent/20 px-2 py-1 text-xs text-white hover:bg-accent/30"
            onClick={onDismiss}
          >
            Type a reply…
          </button>
        )}
      </div>
    </div>
  );
}

/* ── usage strip ───────────────────────────────────────────────────────── */

function UsageStrip({ projectId, messages }: { projectId: string; messages: UIMessage[] }) {
  const { t } = useI18n();
  const summary = useQuery({
    queryKey: ["usage", projectId],
    queryFn: () =>
      api<{ summary: { totals: { cacheHits: number; totalTokens: number; costUsd: number } } }>(
        `/api/usage?projectId=${projectId}`,
      ),
    refetchInterval: 30000,
  });

  // Per-session totals from message usage metadata, layered over project totals.
  const session = useMemo(() => {
    let tokens = 0;
    let cost = 0;
    let hits = 0;
    let totalTurns = 0;
    let prompt = 0;
    let completion = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    for (const message of messages) {
      const usages = (message.metadata as { usages?: unknown[] } | undefined)?.usages ?? [];
      for (const ann of usages) {
        const u = ann as Partial<UsageAnnotation>;
        if (u?.type !== "usage") continue;
        tokens += u.totalTokens ?? 0;
        cost += u.costUsd ?? 0;
        if (u.cacheHit) hits += 1;
        totalTurns += 1;
        prompt += u.promptTokens ?? 0;
        completion += u.completionTokens ?? 0;
        cacheRead += u.cacheReadTokens ?? 0;
        cacheWrite += u.cacheWriteTokens ?? 0;
      }
    }
    return { tokens, cost, hits, totalTurns, prompt, completion, cacheRead, cacheWrite };
  }, [messages]);

  // Per-turn usage: the last assistant message's usage annotation.
  const perTurn = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (!msg) continue;
      if (msg.role !== "assistant") continue;
      const usages = (msg.metadata as { usages?: unknown[] } | undefined)?.usages ?? [];
      const last = usages[usages.length - 1] as Partial<UsageAnnotation> | undefined;
      if (last?.type === "usage") {
        return {
          tokens: last.totalTokens ?? 0,
          cost: last.costUsd ?? 0,
          cacheHit: !!last.cacheHit,
          prompt: last.promptTokens ?? 0,
          completion: last.completionTokens ?? 0,
          cacheRead: last.cacheReadTokens ?? 0,
          cacheWrite: last.cacheWriteTokens ?? 0,
          performance: last.performance ?? null,
        };
      }
    }
    return null;
  }, [messages]);

  const totals = summary.data?.summary.totals;
  const cacheRatio =
    session.totalTurns > 0 ? Math.round((session.hits / session.totalTurns) * 100) : 0;
  const breakdownTitle = [
    `${t.usageBreakdownPrompt}: ${formatTokens(session.prompt)}`,
    `${t.usageBreakdownCompletion}: ${formatTokens(session.completion)}`,
    `${t.usageBreakdownCacheRead}: ${formatTokens(session.cacheRead)}`,
    `${t.usageBreakdownCacheWrite}: ${formatTokens(session.cacheWrite)}`,
  ].join("\n");
  const perTurnTitle = perTurn
    ? [
        `${t.usageBreakdownPrompt}: ${formatTokens(perTurn.prompt)}`,
        `${t.usageBreakdownCompletion}: ${formatTokens(perTurn.completion)}`,
        `${t.usageBreakdownCacheRead}: ${formatTokens(perTurn.cacheRead)}`,
        `${t.usageBreakdownCacheWrite}: ${formatTokens(perTurn.cacheWrite)}`,
      ].join("\n")
    : "";

  return (
    <div className="flex min-w-0 items-center gap-3 overflow-hidden whitespace-nowrap text-[11px] leading-8 text-zinc-500">
      <span className="shrink-0" title={t.cacheHits}>
        ⚡ {t.cacheHits}: {totals?.cacheHits ?? session.hits}
      </span>
      <span className="shrink-0" title={t.cacheHitRatio} data-cache-hit-ratio={cacheRatio}>
        ◳ {t.cacheHitRatio}: {cacheRatio}%
      </span>
      <span className="shrink-0" title={breakdownTitle} data-usage-breakdown="session">
        ◌ {t.tokens}: {formatTokens(totals?.totalTokens ?? session.tokens)}
      </span>
      <span className="shrink-0" title={t.estCost}>
        $ {t.estCost}: {formatCost(totals?.costUsd ?? session.cost)}
      </span>
      {perTurn && (
        <span className="shrink-0" title={perTurnTitle} data-usage-per-turn>
          ↻ {t.perTurnUsage}: {formatTokens(perTurn.tokens)} · {formatCost(perTurn.cost)}
        </span>
      )}
      {perTurn?.performance && (
        <span
          className="shrink-0"
          title={t.performanceMetrics}
          data-usage-performance
          data-step-duration={perTurn.performance.stepDurationMs}
          data-tool-duration={perTurn.performance.toolDurationMs}
          data-ttfo={perTurn.performance.timeToFirstOutputMs ?? undefined}
        >
          ⏱ {t.performanceMetrics}:{" "}
          {perTurn.performance.timeToFirstOutputMs != null
            ? `TTFT ${formatDurationMs(perTurn.performance.timeToFirstOutputMs)}`
            : "TTFT —"}
          {" · "}
          {t.performanceModel}: {formatDurationMs(perTurn.performance.stepDurationMs)}
          {" · "}
          {t.performanceTools}: {formatDurationMs(perTurn.performance.toolDurationMs)}
        </span>
      )}
    </div>
  );
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function formatCost(usd: number): string {
  return usd >= 1 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(4)}`;
}

/* ── input: attachments + @-mentions ───────────────────────────────────── */

interface MentionItem {
  kind: "chapter" | "workspace" | "asset";
  name: string;
}

function ChatInput({
  projectId,
  input,
  setInput,
  onSubmit,
  streaming,
  onStop,
  stopping,
  files,
  setFiles,
  fileRef,
  usageStrip,
  modelPicker,
}: {
  projectId: string;
  input: string;
  setInput: (v: string) => void;
  onSubmit: (e: React.FormEvent<HTMLFormElement>) => void;
  streaming: boolean;
  onStop: () => void;
  stopping?: boolean;
  files: FileList | undefined;
  setFiles: (f: FileList | undefined) => void;
  fileRef: React.RefObject<HTMLInputElement | null>;
  usageStrip?: React.ReactNode;
  modelPicker?: React.ReactNode;
}) {
  const { t } = useI18n();
  const formRef = useRef<HTMLFormElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [slashCommands, setSlashCommands] = useState<ReturnType<typeof matchSlashCommand>>(null);
  const [composing, setComposing] = useState(false);

  const chapters = useQuery({
    queryKey: ["chapters", projectId],
    queryFn: () => api<{ chapters: { title: string }[] }>(`/api/projects/${projectId}/chapters`),
  });
  const assets = useQuery({
    queryKey: ["assets", projectId],
    queryFn: () => api<{ assets: { name: string }[] }>(`/api/projects/${projectId}/assets`),
  });

  const candidates: MentionItem[] = useMemo(
    () => [
      ...[
        "skeleton",
        "strategy",
        "script",
        "shooting_plan",
        "asset_list",
        "storyboard_table",
        "storyboard_panel",
        "video_tracks",
      ].map((name) => ({ kind: "workspace" as const, name })),
      ...(chapters.data?.chapters ?? []).map((c) => ({ kind: "chapter" as const, name: c.title })),
      ...(assets.data?.assets ?? []).map((a) => ({ kind: "asset" as const, name: a.name })),
    ],
    [chapters.data, assets.data],
  );

  const matches = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    return candidates.filter((c) => c.name.toLowerCase().includes(q)).slice(0, 8);
  }, [mentionQuery, candidates]);

  function handleChange(e: React.ChangeEvent<HTMLTextAreaElement>) {
    const value = e.target.value;
    setInput(value);
    const caret = e.target.selectionStart ?? value.length;
    setSlashCommands(matchSlashCommand(value, caret, SLASH_COMMAND_WHITELIST));
    const before = value.slice(0, caret);
    const at = before.lastIndexOf("@");
    // An active mention: "@partial" right before the caret, not inside a token.
    if (
      at >= 0 &&
      (at === 0 || /\s/.test(before[at - 1] ?? "")) &&
      !before.slice(at).includes("]")
    ) {
      setMentionQuery(before.slice(at + 1));
    } else {
      setMentionQuery(null);
    }
  }

  function insertMention(item: MentionItem) {
    const el = textRef.current;
    const caret = el?.selectionStart ?? input.length;
    const before = input.slice(0, caret);
    const at = before.lastIndexOf("@");
    if (at < 0) return;
    const token = `@[${item.kind}:${item.name}] `;
    setInput(before.slice(0, at) + token + input.slice(caret));
    setMentionQuery(null);
    el?.focus();
  }

  return (
    <form
      data-agent-chat-form
      ref={formRef}
      onSubmit={onSubmit}
      className="relative space-y-1.5 border-t border-edge p-2"
    >
      {matches.length > 0 && (
        <div className="absolute bottom-full left-2 right-2 z-10 mb-1 overflow-hidden rounded-md border border-edge bg-panel shadow-lg">
          <p className="px-2 pt-1 text-[10px] uppercase tracking-wide text-zinc-600">
            {t.mentionHint}
          </p>
          {matches.map((item) => (
            <button
              key={`${item.kind}:${item.name}`}
              type="button"
              className="flex w-full items-center gap-2 px-2 py-1 text-left text-xs text-zinc-300 hover:bg-accent/20"
              onClick={() => insertMention(item)}
            >
              <span className="chip bg-zinc-800 text-zinc-500">{item.kind}</span>
              <span className="truncate">{item.name}</span>
            </button>
          ))}
        </div>
      )}

      {files && files.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {Array.from(files).map((file) => (
            <span
              key={file.name}
              className="chip inline-flex items-center gap-1 bg-zinc-800 text-zinc-400"
            >
              📎 {file.name}
              <button
                type="button"
                aria-label={t.delete}
                onClick={() => {
                  setFiles(undefined);
                  if (fileRef.current) fileRef.current.value = "";
                }}
              >
                <X size={10} />
              </button>
            </span>
          ))}
        </div>
      )}

      {slashCommands && (
        <SlashCommandMenu
          commands={slashCommands}
          onSelect={(command) => {
            const lineStart = input.lastIndexOf("\n", input.length - 1) + 1;
            const template = command.template
              ? `/${command.id} ${command.template}`
              : `/${command.id} `;
            setInput(`${input.slice(0, lineStart)}${template}`);
            setSlashCommands(null);
          }}
        />
      )}
      <textarea
        ref={textRef}
        className="input h-16 w-full resize-none text-sm"
        placeholder={t.askAgent}
        value={input}
        onChange={handleChange}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
        onKeyDown={(e) => {
          const nativeEvent = e.nativeEvent as KeyboardEvent & {
            isComposing?: boolean;
            keyCode?: number;
          };
          if (
            e.key === "Enter" &&
            !e.shiftKey &&
            mentionQuery === null &&
            !composing &&
            !nativeEvent.isComposing &&
            nativeEvent.keyCode !== 229
          ) {
            e.preventDefault();
            formRef.current?.requestSubmit();
          }
        }}
      />
      <div className="flex flex-nowrap items-center gap-2 overflow-hidden">
        <input
          ref={fileRef}
          type="file"
          multiple
          accept="image/*,video/*,audio/*,.txt,.md,.pdf,.json"
          className="hidden"
          onChange={(e) => setFiles(e.target.files ?? undefined)}
        />
        <button
          type="button"
          title={t.attach}
          aria-label={t.attach}
          className="btn-ghost p-1.5"
          onClick={() => fileRef.current?.click()}
        >
          <Paperclip size={14} />
        </button>
        <button
          type="button"
          title={t.mentionHint}
          aria-label={t.mentionHint}
          className="btn-ghost p-1.5"
          onClick={() => {
            setInput(`${input}@`);
            setMentionQuery("");
            textRef.current?.focus();
          }}
        >
          <AtSign size={14} />
        </button>
        {usageStrip && <div className="min-w-0 flex-1 overflow-hidden">{usageStrip}</div>}
        {modelPicker && (
          <div className="flex shrink-0 items-center gap-1" data-model-effort-picker>
            {modelPicker}
          </div>
        )}
        {streaming ? (
          <button
            type="button"
            className="btn inline-flex min-w-16 shrink-0 items-center gap-1.5 whitespace-nowrap disabled:opacity-60"
            onClick={onStop}
            disabled={stopping}
          >
            <Square size={12} /> {stopping ? t.stopping : t.stop}
          </button>
        ) : (
          <button
            type="submit"
            className="btn min-w-16 shrink-0 whitespace-nowrap"
            disabled={!input.trim() && !files?.length}
          >
            {t.send}
          </button>
        )}
      </div>
    </form>
  );
}
