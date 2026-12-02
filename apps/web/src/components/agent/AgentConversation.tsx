"use client";

import { useConfirm } from "@/components/ConfirmDialog";
/**
 * 共享的 Agent 对话界面：读历史 → 用 AI SDK 数据流协议跑一轮，含推理块、工具步骤、审批卡、
 * 提案 diff、用量条与输入框。停靠面板与全页控制台渲染的是同一个组件。
 *
 * 数据通道：`/api/projects/<id>/agent` 读历史与轮次状态，`/api/projects/<id>/agent/stream`
 * 提交新一轮、重连与取消，走 `useChat` 的 `DefaultChatTransport`。
 * 事实来源：数据库里的转写是事实，SSE 缓冲只是尽力而为的实时反馈——重连时 `resumeStream()`
 * 回到 GET `?chatId=<会话 id>`，把已生成的推理/工具/文本补上再接着收；何时用服务端快照覆盖
 * 本地拼装的消息由 `historyReconciliation` 判定，不能一有快照就覆盖。
 * 事件顺序：`started → delta/item → done | error`；`started` 在轮次开始时发出，不等首个 token。
 * 不变量：
 *   1. `ChatSession` 的 key 只用项目与会话 id，不得掺时间戳——历史上用时间戳做 key 导致历史轮询
 *      每秒重挂一次，流式增量叠在刚拉取的快照上，消息翻倍；
 *   2. 未发送草稿按 `agentDraft:<项目 id>:<宿主会话标识>` 存；宿主标识不是服务端每次重发的 id；
 *   3. 停止一轮必须先把 DELETE 发出去再停本地流（`agentStreamLifecycle.test.ts` 锁这条顺序）；
 *   4. 被 `AgentConversationLayout.test.tsx`、`progressiveLoading.test.ts`、`resultVisualSystem.test.ts`、
 *      `AgentSurface.tokens.test.tsx`、`AgentMemory.integration.test.tsx` 等按源码文本扫描：注释里
 *      不得出现被否定断言的模型栏属性名与旧加载文案，`ChatInput` 段内不得出现结果层语义类名，
 *      全文不得出现 Tailwind 调色板类、不带尺寸后缀的圆角写法与方括号字号写法；
 *   5. 审批卡按 requestId 去重渲染（terminal 卡盖过 requested 卡）：服务端按 requestId 原位更新
 *      part 的方案已登记债务（`docs/designs/_map.md` 债务台账「审批 part 服务端按 requestId 原位
 *      更新」），本轮以前端兜底，见 `hiddenApprovalPartIndexes`。
 */
import { MarkdownView } from "@/components/MarkdownView";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { AgentProposalDiffCard } from "@/components/agent/AgentProposalDiffCard";
import type { GenerationContextView } from "@/components/generationContextPanel";
import { GenerationContextPanel } from "@/components/generationContextPanelUI";
import { DictationButton } from "@/components/speech/DictationButton";
import {
  AGENT_APPROVAL_DATA_PART_TYPE,
  AGENT_PHASE_DATA_PART_TYPE,
  AGENT_QUEUE_DATA_PART_TYPE,
  AGENT_STEER_DATA_PART_TYPE,
  type AgentApprovalDataPart,
  type AgentApprovalUiData,
  type AgentSteerUiData,
  approvalActionValue,
  normalizeAgentApprovalDataPart,
  toAgentApprovalDataPart,
} from "@/lib/agentUiMessage";
import { api } from "@/lib/api";
import { beginActivity } from "@/lib/client/activity";
import { insertTextAtCursor } from "@/lib/client/dictation";
import { taskSubmissionErrorMessage } from "@/lib/client/taskSubmission";
import { useFeedback } from "@/lib/feedback/useFeedback";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { useChat } from "@ai-sdk/react";
import {
  type AssetMentionCatalogItem,
  MAX_AGENT_ATTACHMENTS,
  MAX_AGENT_ATTACHMENT_BYTES,
  type ProjectChange,
  canonicalizeAssetMentionTokens,
} from "@muvka/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DefaultChatTransport, type UIMessage } from "ai";
import {
  AtSign,
  BookOpen,
  Bot,
  Clapperboard,
  ListTree,
  ScanLine,
  CornerDownLeft,
  GitBranch,
  Loader2,
  Paperclip,
  Pencil,
  RotateCcw,
  Square,
  Wrench,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ModelPicker } from "../settings/ModelPicker";
import { type PickerCatalogRow, catalogRowsToProviders } from "../settings/modelPickerState";
import {
  pickerValueToStoredTextModel,
  storedTextModelToPickerValue,
} from "../settings/modelPickerState";
import { AgentQueueList } from "./AgentQueueList";
import { ScrollToBottomButton } from "./ScrollToBottomButton";
import { SlashCommandMenu } from "./SlashCommandMenu";
import {
  SLASH_COMMAND_WHITELIST,
  extractSuggestedFollowups,
  isTextProposalInvocation,
  matchSlashCommand,
} from "./agentComposerAssist";
import { draftSync } from "./draftSync";
import { chatErrorMessage, coerceChatError } from "./error";
import { nextTurnReconnect, shouldApplyHistorySnapshot } from "./historyReconciliation";
import { invalidateProjectChanges } from "./projectChangeInvalidation";
import { isUserInitiatedScrollPause, shouldStickToBottom } from "./scrollStick";
import { CHAT_STREAM_THROTTLE_MS, shouldShowThinkingStatus } from "./streamRendering";
import { agentConversationSelectionKey } from "./useAgentConversations";
import {
  type AgentQueueSubmitMode,
  type AgentTurnPhase,
  agentQueueSubmitMode,
  isTurnBusyError,
  mergeRetrievedText,
  normalizeTransportError,
  useAgentQueue,
} from "./useAgentQueue";

/** 暴露给宿主的命令式句柄（例如控制台的快捷动作据此发消息）。 */
export interface AgentConversationApi {
  /** 以用户输入并提交的形式发一条消息；空串也会发出去，调用方自行校验。 */
  ask: (text: string) => void;
  isStreaming: boolean;
}

/** 一段文本提案；由工具输出解析得到，交给宿主决定是否落库。 */
export interface AgentTextProposal {
  before: string;
  after: string;
}

/** 一轮结束时随消息带的用量标注；token 数是计数，`costUsd` 为 null 表示没拿到计价。 */
interface UsageAnnotation {
  type: "usage";
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  cacheHit: boolean;
  /** 本轮估算费用，单位美元；null 表示 provider 没回计价信息。 */
  costUsd: number | null;
  /** 各项耗时，单位 ms；`timeToFirstOutputMs` 为 null 表示这轮没测到首字时间。 */
  performance?: {
    stepDurationMs: number;
    toolDurationMs: number;
    timeToFirstOutputMs: number | null;
  };
}

/** 用户消息里的附件（持久化形状，v4 叫 `experimental_attachments`）。 */
interface HistoryAttachment {
  name?: string;
  contentType?: string;
  url: string;
  /** 文档类附件抽出的字数；服务端写入，旧转写行没有。 */
  extractedChars?: number;
  /** 抽出的文本是否因预算被截断。 */
  truncated?: boolean;
}

/** 持久化转写里的一条消息——服务端保留 v4 的存储形状。 */
interface HistoryMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  parts?: UIPartLike[];
  experimental_attachments?: HistoryAttachment[];
  annotations?: UsageAnnotation[];
  /** 用户消息的来源：回合内注入的引导，或停止后退回的「未发送」原话。 */
  origin?: "steer" | "not_sent";
  /** 编辑重发 / 分支的可用性：`true` 或不可用原因；只有用户首条与每轮最后一条助手消息带。 */
  actions?: MessageActions;
}

/** 消息动作的可用性：`true` 可用，字符串是服务端给出的不可用原因。 */
interface MessageActions {
  edit?: true | string;
  branch?: true | string;
}

/** 随 `UIMessage.metadata` 带的转写附加信息。 */
interface MessageMeta {
  origin?: "steer" | "not_sent";
  actions?: MessageActions;
}

/**
 * 把持久化转写（v4 形状：`content` + text/reasoning/tool-invocation 段 + 标注与附件）转成
 * v5 的 `UIMessage`。
 *
 * 转换放在这个读取边界上，数据库里的转写就不用做数据迁移。注意三种段的映射差异：
 * 工具调用按 `state === "result"` 决定是 `output-available` 还是 `input-available`；
 * `approval` 段经 `toAgentApprovalDataPart` 变成审批数据块；没有 `parts` 但 `content` 非空时
 * 按单个文本段处理（兼容更早的转写）。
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
        ...(att.extractedChars !== undefined
          ? {
              providerMetadata: {
                muvka: { extractedChars: att.extractedChars, truncated: att.truncated === true },
              },
            }
          : {}),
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
      ...(m.annotations?.length || m.origin || m.actions
        ? {
            metadata: {
              ...(m.annotations?.length ? { usages: m.annotations } : {}),
              ...(m.origin ? { origin: m.origin } : {}),
              ...(m.actions ? { actions: m.actions } : {}),
            },
          }
        : {}),
    };
  });
}

/** 服务端记录的一轮；历史接口返回最近一轮，界面上据此显示终态提示。 */
interface AgentTurn {
  id: string;
  state: "running" | "waiting_input" | "completed" | "failed" | "cancelled" | "interrupted";
  /** 轮次开始时间，Unix 毫秒。 */
  startedAt: number;
  finishedAt?: number;
  error?: string;
  /** `normalizeSdkErrorCode` 给出的稳定错误码，区分取消/超时/未知工具/provider 错误/未知。 */
  errorCode?: string;
}

/** 持久化转写里的段形状（v4）；与 v5 `UIMessage` 的段一一对应。 */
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

/** 服务端推来的待答问题（`data-user_question` 数据块）；没有 choices 时由用户自由作答。 */
interface UserQuestionData {
  type: "user_question";
  question: {
    id: string;
    question: string;
    choices: { label: string; value: string }[];
  };
}

/** 一次 `data-sync` 事件：哪个工具改了什么，用于在步骤块上贴「已更新」标记。 */
interface RecentSyncEntry {
  toolName: string;
  /** 只保留前几条变更，提示上够用；完整列表由页面各自的 query 重取。 */
  changes: ProjectChange[];
  /** 事件到达时间，Unix 毫秒；超过 TTL 的条目不展示。 */
  ts: number;
}

/**
 * 随每轮请求发给服务端的页面上下文。
 *
 * 由 `AgentSurfaceProvider` 组装（路由解析 + 页面覆盖），服务端据此决定可用工具与上下文；
 * `generationContext` 是本页正在看的生成上下文视图。
 */
export interface AgentSurfaceContext {
  stage: string;
  route?: string;
  activeTab?: string;
  scriptEpisodeId?: string;
  generationContext?: GenerationContextView;
}

/**
 * 共享的 Agent 对话组件，填满父级 flex 容器；停靠面板与全页控制台都用它。
 *
 * 自身不做布局、不建连接之外的东西：会话 id 由宿主决定（null 表示「项目当前活跃会话」），
 * `onReady` 交出命令式句柄，`onProposal` 接收文本提案。
 */
export function AgentConversation({
  projectId,
  context,
  sessionId,
  onReady,
  onProposal,
  onSessionBranched,
}: {
  projectId: string;
  context?: AgentSurfaceContext;
  sessionId?: string | null;
  onReady?: (api: AgentConversationApi) => void;
  onProposal?: (proposal: AgentTextProposal) => void;
  /** 从某一轮分支出新对话成功后调用，宿主据此切到新会话；缺省时服务端已把新会话设为活跃。 */
  onSessionBranched?: (sessionId: string) => void;
}) {
  const { t } = useI18n();
  // 本地流状态提到这一层，是为了让外层历史查询在浏览器已经开着流时不再轮询。
  const [localStreaming, setLocalStreaming] = useState(false);

  const history = useQuery({
    queryKey: ["agent-history", projectId, sessionId ?? "active"],
    queryFn: () =>
      api<{
        sessionId: string;
        activeTurn: { sessionId: string; startedAt: number; phase?: AgentTurnPhase } | null;
        messages: HistoryMessage[];
        pendingQuestion: UserQuestionData["question"] | null;
        turn: AgentTurn | null;
        revision: number;
      }>(`/api/projects/${projectId}/agent${sessionId ? `?sessionId=${sessionId}` : ""}`),
    // 只在服务端说这轮还在跑、且浏览器自己没开着流时才轮询（兜底/恢复路径）；
    // 有本地流时关掉轮询，免得两路数据打架。5000 ms 是轮询间隔。
    refetchInterval: (query) => (query.state.data?.activeTurn && !localStreaming ? 5000 : false),
  });

  // 历史返回 404（`not_found` / `request_failed_404`）＝选中的会话已不存在（被删或不属于本项目）。
  // 选中态 owner 是 `useAgentConversations`（本组件拿不到它的 `selectSession`），这里复用它的键函数
  // 清掉持久化的失效选中记录：下一次挂载选中态回落 null，由服务端活跃会话指针接手——与该 hook
  // 删除会话时的清偿语义一致；内存里的选中态要等宿主重挂，这里不做实时切换。
  useEffect(() => {
    if (!history.isError || !sessionId) return;
    const message = history.error instanceof Error ? history.error.message : "";
    if (message === "not_found" || message === "request_failed_404") {
      localStorage.removeItem(agentConversationSelectionKey(projectId));
    }
  }, [history.isError, history.error, sessionId, projectId]);

  if (history.isLoading) {
    return <LoadingPanel label={t.loading} className="min-h-full flex-1 border-0" />;
  }

  // 历史加载失败不允许静默渲染成空会话（错误被当成「还没有消息」就是欢迎屏假象）：
  // 就地给出错误与重试；与实时失败共用摘要，历史接口的原始异常也不直接展示。
  if (history.isError) {
    return (
      <div role="alert" className="flex-1 p-4">
        <div className="space-y-2 rounded-lg border border-status-danger-border bg-status-danger-soft p-3">
          <p className="text-14 text-status-danger-fg">{chatErrorMessage(history.error, t)}</p>
          <button type="button" className="btn-ghost btn-xs" onClick={() => void history.refetch()}>
            {t.retry}
          </button>
        </div>
      </div>
    );
  }

  const resolvedSessionId = history.data?.sessionId ?? sessionId ?? null;

  return (
    <ChatSession
      projectId={projectId}
      // key 只用稳定的会话 id，绝不用 `dataUpdatedAt`。用时间戳做 key 时，历史轮询期间
      // `ChatSession` 每秒重挂一次，`useChat` 被重置，增量叠在刚拉取的快照上，同一段内容出现两遍。
      key={`${projectId}:${resolvedSessionId ?? "active"}`}
      sessionId={resolvedSessionId}
      // 草稿按宿主给的会话标识存：它在重取之间稳定。`resolvedSessionId` 不行——第一轮落库前服务端
      // 每次取历史都会新发一个 id，用它做键，面板一重读历史草稿就丢了。
      draftScope={sessionId ?? "active"}
      initialMessages={history.data?.messages ?? []}
      initialPendingQuestion={history.data?.pendingQuestion ?? null}
      initialTurn={history.data?.turn ?? null}
      historyRevision={history.data?.revision ?? 0}
      remoteTurn={history.data?.activeTurn ?? null}
      onLocalStreamingChange={setLocalStreaming}
      context={context}
      onReady={onReady}
      onProposal={onProposal}
      onSessionBranched={onSessionBranched}
    />
  );
}

/**
 * 会话主体：持有 `useChat` 会话、草稿、滚动与各类按 toolCallId 索引的瞬时状态。
 *
 * 只在会话身份变化时重挂（父组件用 `key` 控制），所以这里的初始值等同于「本次会话的第一份快照」；
 * 之后服务端快照能否覆盖本地，由 `historyReconciliation` 判定。
 */
function ChatSession({
  projectId,
  sessionId,
  draftScope,
  initialMessages,
  initialPendingQuestion,
  initialTurn,
  historyRevision,
  remoteTurn,
  onLocalStreamingChange,
  context,
  onReady,
  onProposal,
  onSessionBranched,
}: {
  projectId: string;
  sessionId: string | null;
  /** 草稿持久化用的稳定键（宿主身份），不是服务端解析出的会话 id。 */
  draftScope: string;
  initialMessages: HistoryMessage[];
  initialPendingQuestion: UserQuestionData["question"] | null;
  initialTurn: AgentTurn | null;
  /** 服务端历史修订号；用来判断快照是否比本地这一轮新。 */
  historyRevision: number;
  /** 服务端的活动轮次（别的标签页发起的，或队列续跑开的新一轮）；按 startedAt 判断是否换了一轮。 */
  remoteTurn: { startedAt: number; phase?: AgentTurnPhase } | null;
  /** 告诉父级本地是否开着流，父级据此决定要不要轮询历史。 */
  onLocalStreamingChange?: (streaming: boolean) => void;
  context?: AgentSurfaceContext;
  onReady?: (api: AgentConversationApi) => void;
  onProposal?: (proposal: AgentTextProposal) => void;
  onSessionBranched?: (sessionId: string) => void;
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
  // 回合阶段（`data-agent_phase`）：压缩期间禁止新增排队；回合结束后清掉，以排队查询 / 历史为准。
  const [livePhase, setLivePhase] = useState<AgentTurnPhase | null>(null);
  // 直接发送撞上别处刚开的轮次（409）后的提示：文本已放回输入框，回车即入队。
  const [busyHint, setBusyHint] = useState(false);
  // 最近一次直接发送的原文；409 时据此撤回乐观消息，处理一次即清空。
  const lastSentTextRef = useRef("");
  const queueInvalidateRef = useRef<() => void>(() => {});
  const sendFailureRef = useRef<(err: unknown) => boolean>(() => false);
  const [branching, setBranching] = useState(false);
  const { confirm, dialog: confirmDialog } = useConfirm();
  const feedback = useFeedback();
  // A3：最近的 data-sync 事件（含工具名），步骤块据此在对应工具旁贴「已更新 X」标记。
  // 只短期保留，过 TTL 就不展示，免得翻旧轮次时到处都是过期标记。
  const [recentSyncs, setRecentSyncs] = useState<RecentSyncEntry[]>([]);
  // B2：从 `data-tool_error` 数据块里取出的 per-toolCallId 错误码，步骤块据此给失败上色
  // （invalid_tool_context / unknown_tool / provider_error 三色不同），不必去解析可能被截断的
  // 工具输出。
  const [toolErrorCodes, setToolErrorCodes] = useState<Record<string, string>>({});
  // A2：从 `data-tool_timing` 数据块取出的 per-toolCallId 耗时，单位 ms；步骤块用它显示工具耗时，
  // 不依赖本地墙钟（本地计时会把排队等待也算进去）。
  const [toolTimings, setToolTimings] = useState<Record<string, number>>({});
  // 本轮的召回失败说明（`data-agent_recall` failed）：新会话首轮召回不到记忆时降级继续，必须让用户看到。
  const [recallNotice, setRecallNotice] = useState<RecallNotice | null>(null);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const programmaticScrollRef = useRef(false);
  // E1：把「重连上一轮」与「刚提交」分开，状态行才能显示「正在恢复会话」而不是笼统的「思考中」。
  // 首个数据块到达后清掉。
  const [resuming, setResuming] = useState(false);
  // 本项目内的文本模型覆盖＝服务端的项目显式覆盖（`/api/projects/<id>/model-override`），
  // localStorage 只做即时回显缓存。空串＝跟随全局默认链；选定后**本项目所有后台任务**（章节
  // 事件提取、写作等）入队时都默认用它（2026-10-07「任务跟随面板选择」），不只是对话轮。
  // 会话中途改，只影响之后的请求（已发出的请求体已冻结）。
  const modelStorageKey = `agentModel:${projectId}`;
  const [storedModel, setStoredModel] = useState("");
  useEffect(() => {
    let cancelled = false;
    api<{ override: { providerId: string; modelName: string } | null }>(
      `/api/projects/${projectId}/model-override`,
    )
      .then((data) => {
        if (cancelled) return;
        const ref = pickerValueToStoredTextModel(data.override);
        if (ref) {
          // 服务端有显式覆盖（任务侧正跟着它）：面板以它为准回显。
          setStoredModel(ref);
          localStorage.setItem(modelStorageKey, ref);
          return;
        }
        // 服务端还没有覆盖：把旧会话留在本地的选择迁移上去（一次），任务侧从此跟上面板；
        // 遗留的裸模型名（没有 providerId）服务端表示不了，保持只影响对话的旧行为。
        const local = localStorage.getItem(modelStorageKey);
        const parsed = storedTextModelToPickerValue(local);
        if (local && parsed?.providerId) {
          setStoredModel(local);
          api(`/api/projects/${projectId}/model-override`, { method: "PUT", json: parsed }).catch(
            () => {},
          );
        }
      })
      .catch(() => {
        // 服务端读不到时退回本地值，面板照常用；任务侧仍按服务端解析链。
        if (!cancelled) setStoredModel(localStorage.getItem(modelStorageKey) ?? "");
      });
    return () => {
      cancelled = true;
    };
  }, [modelStorageKey, projectId]);
  // 项目没有覆盖时按用户默认与生效目录回显；目录与个人模型选择器共用，包含系统兜底。
  const modelDefaults = useQuery({
    queryKey: ["model-defaults"],
    queryFn: () =>
      api<{ defaults: { text?: { providerId: string; modelName: string } | null } }>(
        "/api/me/model-defaults",
      ),
    retry: false,
  });
  const providerCatalog = useQuery({
    queryKey: ["me-catalog", "text", 0],
    queryFn: () => api<{ models: PickerCatalogRow[] }>("/api/me/catalog?kind=text"),
  });
  const availableProviders = catalogRowsToProviders(providerCatalog.data?.models ?? []);
  const model = resolveAgentTextModel({
    stored: storedModel,
    explicitDefault: modelDefaults.data?.defaults.text ?? null,
    providers: availableProviders,
    configs: availableProviders.map((provider) => ({ providerId: provider.id, enabled: true })),
  });
  // 两条查询都落定（成功或失败）仍解析不出模型，才提示「请先选择模型」；加载中不闪提示。
  const modelMissing = !model && !providerCatalog.isPending && !modelDefaults.isPending;
  const modelRef = useRef(model);
  modelRef.current = model;
  const changeModel = useCallback(
    (next: string) => {
      setStoredModel(next);
      if (next) localStorage.setItem(modelStorageKey, next);
      else localStorage.removeItem(modelStorageKey);
      // 双写服务端的项目显式覆盖：写失败不拦 UI（面板仍是会话级覆盖），但任务侧会跟不上面板，
      // 所以操作消息之外不额外静默——覆盖读回显以服务端为准，下次挂载会对齐。
      const parsed = storedTextModelToPickerValue(next);
      if (parsed?.providerId) {
        api(`/api/projects/${projectId}/model-override`, { method: "PUT", json: parsed }).catch(
          () => {},
        );
      } else {
        api(`/api/projects/${projectId}/model-override`, { method: "DELETE" }).catch(() => {});
      }
    },
    [modelStorageKey, projectId],
  );

  // B3：本项目内的推理强度（effort）覆盖，按项目持久化。空串＝provider 默认值；
  // 只有用户明确选过档位才随请求发出去。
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

  // 审批决策成功后的失效：批准/拒绝会往转写追加终态 part，批准还会续写助手消息与工具结果；
  // 历史查询关掉了窗口聚焦重取，不显式失效这些内容就不回显。历史键第三段必须用 `draftScope`——
  // 它与父级历史查询键的 `sessionId ?? "active"` 是同一个宿主作用域表达式（两个键同源），不能换成
  // 解析后的会话 id：宿主「跟随活跃会话」时历史键第三段是字面 "active"（见 useAgentConversations
  // 的会话列表键与本项目历史键的真实形状）。
  const invalidateApprovalDecision = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ["agent-history", projectId, draftScope] });
    queryClient.invalidateQueries({ queryKey: ["agent-conversations", projectId] });
  }, [queryClient, projectId, draftScope]);

  // 未发送的草稿要扛住导航：切到别的阶段时对话面板会卸载，只放内存里的输入就丢了。
  // 按会话持久化、挂载时恢复，发出后立刻清掉。
  const draftKey = `agentDraft:${projectId}:${draftScope}`;
  const draftKeyRef = useRef<string | null>(null);

  // v5 的 `useChat` 不再管输入框，输入状态放在这里（下面的草稿持久化让它跨导航留存）。
  const [input, setInput] = useState("");
  // 提交前把输入框里的资产名规范化为 id（D-609）：目录与输入区同一个查询键，共用缓存；
  // `pinnedMentions` 记下用户从候选里点选的 名称→id，同名资产才不会认错。
  const mentionAssets = useQuery({
    queryKey: ["assets", projectId],
    queryFn: () => api<{ assets: AgentMentionAsset[] }>(`/api/projects/${projectId}/assets`),
  });
  const pinnedMentions = useRef(new Map<string, string>());
  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        api: `/api/projects/${projectId}/agent/stream`,
        // 保住重连契约：对同一个端点发 GET，带上 `?chatId=<会话 id>`。
        prepareReconnectToStreamRequest: ({ id }) => ({
          api: `/api/projects/${projectId}/agent/stream?chatId=${encodeURIComponent(id ?? "")}`,
        }),
      }),
    [projectId],
  );
  const { messages, sendMessage, status, stop, error, setMessages, resumeStream } = useChat({
    // 聊天 id 就是会话 id，`resumeStream()` 才会接到这一轮上（GET `?chatId=<会话 id>`）。
    id: sessionId ?? undefined,
    messages: toUIMessages(initialMessages),
    transport,
    experimental_throttle: CHAT_STREAM_THROTTLE_MS,
    // 结构化输出走瞬态 `data-*` 数据块：页面在流中途就刷新，不必等这一轮结束。
    onData: (dataPart) => {
      if (dataPart.type === "data-sync") {
        const changes = syncChangesFromData(dataPart.data);
        // 变更列表解析不出具体项时也要刷新（传 undefined 会做全项目失效）。
        invalidatePageData(changes && changes.length > 0 ? changes : undefined);
        // A3：记下「工具 → 变更」的对应关系，步骤块才能在责任工具旁标出「改了哪些东西」。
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
      } else if (
        dataPart.type === AGENT_QUEUE_DATA_PART_TYPE ||
        dataPart.type === AGENT_STEER_DATA_PART_TYPE
      ) {
        // 引导被注入或排队被续跑取走：队列以服务端为准，重取即可。
        queueInvalidateRef.current();
      } else if (dataPart.type === AGENT_PHASE_DATA_PART_TYPE) {
        const phase = (dataPart.data as { phase?: unknown } | null)?.phase;
        if (phase === "running" || phase === "compressing") setLivePhase(phase);
      } else if (dataPart.type === "data-agent_recall") {
        setRecallNotice(recallNoticeFromData(dataPart.data));
      } else if (dataPart.type === "data-tool_error") {
        // B2：记下 toolCallId → 稳定错误码，供按错误类型上色。
        const payload = dataPart.data as { toolCallId?: unknown; code?: unknown };
        if (typeof payload.toolCallId === "string" && typeof payload.code === "string") {
          setToolErrorCodes((prev) => ({
            ...prev,
            [payload.toolCallId as string]: payload.code as string,
          }));
        }
      } else if (dataPart.type === "data-tool_timing") {
        // A2：记下 toolCallId → 耗时（ms），供步骤块显示每条工具的用时。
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
      }
    },
    onFinish: () => {
      // 一轮结束：清掉本地错误，并让历史与会话列表重取（标题、用量、活跃指针都可能变了）。
      setSubmissionError(null);
      // 续跑会在本流结束后立刻开新一轮：历史与队列一并重取，新的 activeTurn.startedAt 触发重连。
      queueInvalidateRef.current();
      invalidatePageData([
        { domain: "agent_history", projectId, ...(sessionId ? { objectId: sessionId } : {}) },
      ]);
      queryClient.invalidateQueries({ queryKey: ["agent-conversations", projectId] });
    },
    onError: (err) => {
      // 撞上别处刚开的轮次：不算失败，撤回乐观消息并提示入队。
      if (sendFailureRef.current(err)) return;
      // 失败也走同一个刷新：服务端可能已经把这一轮记成 failed 并写了转写。
      setSubmissionError(coerceChatError(normalizeTransportError(err)));
      invalidatePageData([
        { domain: "agent_history", projectId, ...(sessionId ? { objectId: sessionId } : {}) },
      ]);
      queryClient.invalidateQueries({ queryKey: ["agent-conversations", projectId] });
    },
  });

  const localStreaming = status === "submitted" || status === "streaming";
  const remoteActive = remoteTurn !== null;
  const queue = useAgentQueue(projectId, sessionId, { remoteActive, localStreaming });
  queueInvalidateRef.current = queue.invalidate;

  /**
   * 直接发送撞上别处刚开的轮次（409 `agent_turn_busy`）：撤回乐观插入的用户消息、把文本放回输入框、
   * 立刻重取历史（界面随之进入流式 / 排队态）。不自动入队，避免把附件 / 提及悄悄丢掉。
   * 返回是否已按「忙」处理；同一次发送只处理一次（传输层既可能 reject 也可能走 onError）。
   */
  sendFailureRef.current = (err: unknown) => {
    if (!isTurnBusyError(err)) return false;
    const text = lastSentTextRef.current;
    if (!text) return true;
    lastSentTextRef.current = "";
    setMessages((prev) => (prev.at(-1)?.role === "user" ? prev.slice(0, -1) : prev));
    setInput((current) => mergeRetrievedText(current, text));
    setBusyHint(true);
    localTurnStartedRevisionRef.current = null;
    invalidatePageData([
      { domain: "agent_history", projectId, ...(sessionId ? { objectId: sessionId } : {}) },
    ]);
    return true;
  };
  /** 发送失败的统一出口：忙则按排队提示处理，其余落到提交错误。 */
  const reportSendFailure = (err: unknown) => {
    if (sendFailureRef.current(err)) return;
    setSubmissionError(coerceChatError(normalizeTransportError(err)));
  };

  // 一轮结束会先改 `useChat` 的状态，被失效的历史请求未必已经回来。只有服务端修订号比本地这轮
  // 更新（说明它已落库）时，才允许覆盖本地拼装的推理/工具/文本段。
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

  // 让未发送的草稿跟着会话走。键变了（切会话、开新会话）要显示新会话自己的草稿，绝不把上一个
  // 会话的输入带过去；键没变就把当前输入存起来（发出去后为空即删除）。判定逻辑见 `draftSync`。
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

  // 把 `ask` 交给宿主（控制台的快捷动作等）。`sendMessage` 的引用不保证稳定，所以经 ref 读，
  // 让 `ask` 本身稳定——否则 `onReady` 每次渲染都会重发一遍。
  const sendMessageRef = useRef(sendMessage);
  sendMessageRef.current = sendMessage;
  const contextRef = useRef(context);
  contextRef.current = context;
  const ask = useCallback(
    (text: string) => {
      setSubmissionError(null);
      setRecallNotice(null);
      // 记下这轮开始时的修订号：服务端修订号超过它才说明这轮已落库，可以覆盖本地消息。
      localTurnStartedRevisionRef.current = historyRevision;
      lastSentTextRef.current = text;
      setPendingQuestion(null);
      setInput("");
      sendMessageRef
        .current(
          { text },
          {
            body: {
              // 空串不发送，交给服务端用项目默认模型/强度。
              model: modelRef.current || undefined,
              effort: effortRef.current || undefined,
              context: contextRef.current,
              sessionId,
            },
          },
        )
        .catch((err: unknown) => {
          // 这里必须自己兜：`ask` 是命令式入口，没有 onError 那条回调链。
          sendFailureRef.current(err) ||
            setSubmissionError(coerceChatError(normalizeTransportError(err)));
        });
    },
    [historyRevision, sessionId],
  );
  const streaming = localStreaming || remoteActive;
  // 回合结束后阶段不再有意义：清掉本地推送的值，以排队查询 / 历史为准。
  useEffect(() => {
    if (!streaming) setLivePhase(null);
  }, [streaming]);
  const phase = livePhase ?? queue.phase ?? remoteTurn?.phase ?? null;
  const submitMode = agentQueueSubmitMode({
    streaming,
    phase,
    hasFiles: !!files?.length,
    text: input,
  });
  useEffect(() => {
    onReady?.({ ask, isStreaming: streaming });
  }, [onReady, ask, streaming]);

  // 接回一轮仍在服务端跑的任务（离开又回来，或别的标签页发起）。已落库的历史已经加载过，
  // 重连会从当前位置回放进行中的推理/工具/文本再接着收，既不丢已生成内容，也不用等下一次轮询快照。
  // 按轮次标识（startedAt）判重：续跑会在同一会话连开新一轮，布尔标记认不出换了一轮。
  const handledTurnRef = useRef<number | null>(null);
  const remoteStartedAt = remoteTurn?.startedAt ?? null;
  useEffect(() => {
    const decision = nextTurnReconnect({
      remoteStartedAt,
      localStreaming,
      handledStartedAt: handledTurnRef.current,
    });
    handledTurnRef.current = decision.handledStartedAt;
    // 每个 startedAt 只尝试一次：重连失败不自动重试，交给用户或下一次历史轮询。
    if (!decision.reconnect) return;
    setResuming(true);
    resumeStream();
  }, [remoteStartedAt, localStreaming, resumeStream]);

  // E1：一旦有数据块到达（状态转为 streaming）或这一轮结束，就撤掉「正在恢复」标记——
  // 「思考中」与「正在恢复会话」的区别只在首个数据块之前那段时间里有意义。
  useEffect(() => {
    if (!resuming) return;
    if (status === "streaming" || status === "error" || !streaming) {
      setResuming(false);
    }
  }, [resuming, status, streaming]);

  // 告诉父级本地是否开着流，父级的历史查询据此跳过一次轮询间隔。
  useEffect(() => {
    onLocalStreamingChange?.(localStreaming);
  }, [localStreaming, onLocalStreamingChange]);
  const thinking = shouldShowThinkingStatus({
    streaming,
    lastRole: messages.at(-1)?.role,
  });
  // 乐观停止：服务端把 `activeTurn` 清掉要等下一次历史轮询（≤5s），不这么做的话停止按钮会一直
  // 处于「已待命」状态，用户会连点好几次。这里立刻反映「正在停止」，并强制历史重取，
  // 让按钮在这一轮真正结束时马上变回发送。
  const [stopping, setStopping] = useState(false);
  const cancelAgentTurn = useCallback(() => {
    setStopping(true);
    // 先发 DELETE 再停本地流：只断浏览器连接不会中止服务端那一轮（`agentStreamLifecycle.test.ts`）。
    if (sessionId) {
      api(`/api/projects/${projectId}/agent/stream?sessionId=${encodeURIComponent(sessionId)}`, {
        method: "DELETE",
      }).catch((err) => {
        // 取消失败不阻塞界面：本地流照停，历史重取会把服务端的真实状态带回来。
        console.error("Failed to cancel agent turn:", err);
      });
    }
    stop();
    invalidatePageData([
      { domain: "agent_history", projectId, ...(sessionId ? { objectId: sessionId } : {}) },
    ]);
  }, [projectId, sessionId, stop, invalidatePageData]);

  // 这一轮真的结束后清掉乐观标记；再加一道 8 秒超时兜底，避免服务端卡住时按钮永久禁用。
  useEffect(() => {
    if (!stopping) return;
    if (!streaming) {
      setStopping(false);
      return;
    }
    const timer = setTimeout(() => setStopping(false), 8000);
    return () => clearTimeout(timer);
  }, [stopping, streaming]);

  // 全局「文本活动」指示灯（左下角小点）按整轮生命周期点亮：新提交、重连接管、服务端仍在跑都算，
  // 不只在本地提交那一刻。早先手工在提交/卸载时开关灯，漏掉了恢复路径，还会在轮次中途卸载时提前熄灯。
  useEffect(() => {
    if (!streaming) return;
    return beginActivity("text");
  }, [streaming]);

  // 首次渲染一律跳到底部（回到会话要先看到最新一条，而不是最早一条），之后只在用户本来就贴着底部
  // 时才跟随——绝不抢用户已经滚上去的位置。判定见 `shouldStickToBottom`。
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
      // 只认这一帧内产生的滚动事件（下面用它区分自己滚的和用户滚的）。
      window.requestAnimationFrame(() => {
        programmaticScrollRef.current = false;
      });
    }
  }, [messages]);

  // 监听滚动，决定要不要露出「回到底部」浮标；被动监听，不影响滚动性能。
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

  /** 平滑滚到底并收起浮标；250 ms 是平滑动画的保守时长，用来界定「程序化滚动」窗口。 */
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

  /**
   * 提交输入框（表单 submit，回车由输入框转发过来）。
   *
   * 流开着或输入为空且没有附件时直接返回。附件立刻从输入区清掉：无论这轮成功还是失败，文件都已被
   * 消费、会随请求体发出去。`sendMessage` 在这里是发后不管——错误统一由 `useChat` 的 `onError`
   * 落到 `submissionError`，这里不重复处理。
   */
  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (streaming) {
      // 流式期间只有纯文字能入队；附件 / 提及 / 压缩阶段按钮已禁用，回车同样不处理。
      if (submitMode === "queue") void enqueueCurrent();
      return;
    }
    if (modelMissing || (!input.trim() && !files?.length)) return;
    sendCurrent();
  }

  /** 直接发送当前输入（含附件）；`sendMessage` 发后不管，失败统一走 `reportSendFailure`。 */
  function sendCurrent() {
    setSubmissionError(null);
    setRecallNotice(null);
    setBusyHint(false);
    localTurnStartedRevisionRef.current = historyRevision;
    setPendingQuestion(null);
    const pendingFiles = files;
    setFiles(undefined);
    if (fileRef.current) fileRef.current.value = "";
    const text = canonicalizeAgentMentions(
      input,
      mentionAssets.data?.assets ?? [],
      pinnedMentions.current,
    );
    lastSentTextRef.current = text;
    // 「文本活动」指示灯由 streaming 状态那个 effect 驱动，不在这里开关。
    sendMessage(
      { text, ...(pendingFiles?.length ? { files: pendingFiles } : {}) },
      { body: { model: model || undefined, effort: effort || undefined, context, sessionId } },
    ).catch(reportSendFailure);
    setInput("");
    pinnedMentions.current = new Map();
  }

  /** 入队当前输入；服务端说已无活动轮次时（竞态）改为直接发送同一文本。 */
  async function enqueueCurrent() {
    setSubmissionError(null);
    try {
      const outcome = await queue.enqueue(
        canonicalizeAgentMentions(input, mentionAssets.data?.assets ?? [], pinnedMentions.current),
        { model: model || null, effort: effort || undefined, context },
      );
      if (outcome === "idle") {
        sendCurrent();
        return;
      }
      setBusyHint(false);
      setInput("");
      pinnedMentions.current = new Map();
    } catch (err) {
      setSubmissionError(coerceChatError(err));
    }
  }

  /** 取回编辑：删掉队列条目并把原文放回输入框；条目已被取走时提示「已送达」。 */
  async function editQueued(itemId: string) {
    try {
      const text = await queue.retrieve(itemId);
      setInput((current) => mergeRetrievedText(current, text));
    } catch (err) {
      setSubmissionError(coerceChatError(err));
    }
  }

  async function runQueueAction(action: () => Promise<unknown>) {
    try {
      await action();
    } catch (err) {
      setSubmissionError(coerceChatError(err));
    }
  }

  /**
   * 编辑重发：本地先截到该消息之前，再带 `editOf` 发送；该消息之后还有轮次时先确认
   *（想保留后续对话请改用分支）。截断只作用于会话，项目状态不回退。
   */
  async function resendEdited(messageId: string, text: string): Promise<boolean> {
    const index = messages.findIndex((message) => message.id === messageId);
    if (index < 0 || !text.trim()) return false;
    const laterTurn = messages.slice(index + 1).some((message) => {
      const meta = message.metadata as MessageMeta | undefined;
      return message.role === "user" && !meta?.origin && meta?.actions?.edit !== undefined;
    });
    if (
      laterTurn &&
      !(await confirm({
        title: t.agentEditConfirmTitle,
        message: t.agentEditConfirmBody,
        confirmLabel: t.agentEditConfirmAction,
      }))
    ) {
      return false;
    }
    setSubmissionError(null);
    setRecallNotice(null);
    setPendingQuestion(null);
    localTurnStartedRevisionRef.current = historyRevision;
    const sent = canonicalizeAgentMentions(
      text,
      mentionAssets.data?.assets ?? [],
      new Map<string, string>(),
    );
    lastSentTextRef.current = sent;
    setMessages(messages.slice(0, index));
    sendMessage(
      { text: sent },
      {
        body: {
          model: model || undefined,
          effort: effort || undefined,
          context,
          sessionId,
          editOf: { messageId },
        },
      },
    ).catch((err: unknown) => {
      // 编辑点失效等失败：本地已截断，放行下一份服务端快照把会话还原。
      localTurnStartedRevisionRef.current = null;
      reportSendFailure(err);
    });
    return true;
  }

  /** 从某一轮的最后一条助手消息分支出新对话，成功后交给宿主切会话。 */
  async function branchFrom(messageId: string) {
    if (!sessionId || branching) return;
    setBranching(true);
    try {
      const cached = queryClient.getQueryData<{ conversations: { id: string; title: string }[] }>([
        "agent-conversations",
        projectId,
      ]);
      const sourceTitle = cached?.conversations.find((c) => c.id === sessionId)?.title;
      const title = sourceTitle
        ? interpolateMessage(t.agentBranchTitle, { title: sourceTitle }).slice(0, 80)
        : undefined;
      const created = await api<{ sessionId: string }>(
        `/api/projects/${projectId}/agent/conversations/${encodeURIComponent(sessionId)}/branch`,
        { method: "POST", json: { throughMessageId: messageId, ...(title ? { title } : {}) } },
      );
      queryClient.invalidateQueries({ queryKey: ["agent-conversations", projectId] });
      queryClient.invalidateQueries({ queryKey: ["agent-history", projectId] });
      try {
        feedback.notify({
          tone: "success",
          message: t.agentBranchCreated,
          mergeKey: "agent-branch",
        });
      } catch {
        /* 反馈栈未挂载时不打断分支流程 */
      }
      onSessionBranched?.(created.sessionId);
    } catch (err) {
      setSubmissionError(coerceChatError(err));
    } finally {
      setBranching(false);
    }
  }

  const visibleError = error ? coerceChatError(error) : submissionError;
  const visibleErrorText = visibleError ? chatErrorMessage(visibleError, t) : "";
  // 钉按会话查；sessionId 为 null（项目还没有会话）时不发请求，也就没有可钉的消息。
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
        // 钉上走 POST，取消走 PATCH（服务端两条独立动作）。
        method: input.action === "pin_create" ? "POST" : "PATCH",
        json: { action: input.action, sessionId, messageId: input.messageId },
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: pinsKey }),
    onError: (err) => {
      // 只记日志：钉失败不影响对话，下一次失效会带回真实状态。
      console.error("Failed to pin/unpin message:", err);
    },
  });
  // 停用的钉仍然留在台账里，只有启用中的钉才代表当前进入召回的消息
  // （在「设置 → 记忆」里管理）。
  const pinnedMessageIds = new Set(
    pins.data?.pins.items.filter((pin) => pin.enabled).map((pin) => pin.messageId) ?? [],
  );

  return (
    <>
      <div className="relative min-h-0 flex-1">
        <div ref={scrollRef} className="h-full space-y-3 overflow-y-auto p-3">
          {context?.generationContext && (
            <GenerationContextPanel view={context.generationContext} />
          )}
          {messages.length === 0 && (
            <div className="agent-welcome rounded-lg border border-line bg-surface/40 p-4 text-left">
              <p className="agent-welcome-title text-14 font-medium text-fg-heading">
                <span className="agent-welcome-mark" aria-hidden="true">
                  <Bot size={23} />
                </span>
                {t.uiAgentWelcomeHeading}
              </p>
              <p className="mt-1 text-12 text-fg-muted">{t.uiAgentWelcomeDescription}</p>
              <div className="agent-starters mt-3 flex flex-wrap gap-1.5">
                {[
                  { starter: t.uiStarterStoryBible, Icon: BookOpen },
                  { starter: t.uiStarterChapterOutline, Icon: ListTree },
                  { starter: t.uiStarterReviewContinuity, Icon: ScanLine },
                  { starter: t.uiStarterShootingPlan, Icon: Clapperboard },
                ].map(({ starter, Icon }) => (
                  <button
                    key={starter}
                    type="button"
                    className="chip hover:border-accent hover:text-fg-heading transition-colors text-12 py-1"
                    onClick={() => setInput(starter)}
                  >
                    <span className="agent-starter-icon" aria-hidden="true">
                      <Icon size={18} />
                    </span>
                    <span>{starter}</span>
                    <CornerDownLeft className="agent-starter-arrow" size={14} aria-hidden="true" />
                  </button>
                ))}
              </div>
            </div>
          )}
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
              onApprovalDecided={invalidateApprovalDecision}
              messageActions={{
                streaming,
                branching,
                onEditResend: resendEdited,
                onBranch: (messageId) => void branchFrom(messageId),
                onResendNotSent: (text) => setInput((current) => mergeRetrievedText(current, text)),
              }}
              pin={
                sessionId
                  ? {
                      isPinned: pinnedMessageIds.has(message.id),
                      pending: pinMessage.isPending,
                      // 最后一条正在流式输出时禁止钉：这条消息的 id 与内容都还会变。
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
              className="flex items-center gap-2 text-12 text-fg-subtle"
              data-agent-status={resuming ? "resuming" : "thinking"}
            >
              <Loader2 size={14} className="animate-spin text-accent" />
              {resuming ? t.resumingConversation : t.thinking}
            </div>
          )}
          {/* 终态提示只在这一轮真的结束后显示：`turn.state === "running"` 由上面的进度行代表。 */}
          {!streaming && turn && turn.state !== "running" && <TurnStatus turn={turn} />}
          {visibleError && (
            <div className="rounded-xl bg-status-danger-soft px-3 py-2 text-12 text-status-danger-fg">
              {visibleErrorText}
            </div>
          )}
          {recallNotice && !visibleError && (
            <div
              className="rounded-xl bg-status-warning-soft px-3 py-2 text-12 text-status-warning-fg"
              data-agent-recall-notice={recallNotice.code}
            >
              {t.agentRecallFailedNotice}
            </div>
          )}
          {pendingQuestion && (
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
        onPinMention={(name, id) => pinnedMentions.current.set(name, id)}
        usageStrip={<UsageStrip projectId={projectId} messages={messages} />}
        modelMissing={modelMissing}
        onStop={cancelAgentTurn}
        stopping={stopping}
        submitMode={submitMode}
        busyHint={busyHint}
        queueList={
          <AgentQueueList
            items={queue.items}
            turnActive={streaming}
            onSteer={(id) => void runQueueAction(() => queue.steer(id))}
            onEdit={(id) => void editQueued(id)}
            onRemove={(id) => void runQueueAction(() => queue.retrieve(id))}
            onSendNow={() => void runQueueAction(() => queue.dispatch())}
          />
        }
        modelPicker={
          <>
            <ModelPicker
              compact
              kind="text"
              scope="owner"
              value={storedTextModelToPickerValue(model)}
              onChange={(next) => changeModel(pickerValueToStoredTextModel(next) ?? "")}
            />
            {/* 选了模型后出现：一键清除项目显式覆盖，本项目任务回到全局默认链。 */}
            {storedModel && (
              <button
                type="button"
                title={t.agentModelFollowDefault}
                aria-label={t.agentModelFollowDefault}
                className="btn-ghost p-1.5"
                onClick={() => changeModel("")}
              >
                <RotateCcw size={12} />
              </button>
            )}
            <EffortPicker value={effort} onChange={changeEffort} />
          </>
        }
      />
      {confirmDialog}
    </>
  );
}

/** `data-sync` 数据块的载荷：本次要刷新的项目变更列表。 */
function syncChangesFromData(value: unknown): ProjectChange[] | null {
  // 返回 null（载荷不可用）与返回空数组（有载荷但没解析出合法项）含义不同：
  // 前者调用方按「整项目失效」兜底，两者都会被调用方当成「照常刷新」处理。
  if (!value || typeof value !== "object") return null;
  const item = value as { changes?: unknown };
  return Array.isArray(item.changes)
    ? item.changes.filter((change): change is ProjectChange => isProjectChange(change))
    : [];
}

/** 取出触发 `data-sync` 的工具名；没有就是 null（没有工具名只是不贴标记，照常刷新）。 */
function syncToolNameFromData(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const item = value as { tool?: unknown };
  return typeof item.tool === "string" ? item.tool : null;
}

/** 结构校验：只要求 `domain` 与 `projectId` 是字符串，够失效逻辑用即可。 */
function isProjectChange(value: unknown): value is ProjectChange {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<ProjectChange>;
  return typeof item.domain === "string" && typeof item.projectId === "string";
}

/**
 * 从工具输出里取文本提案（`before` / `after`）。
 *
 * 兼容两种形状：输出本身就是 `{before, after}`，或包一层 `{proposal: {before, after}}`。
 * 缺任一段就返回 null（调用方据此不渲染 diff 卡）。
 */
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

/** `data-user_question` 数据块的载荷；结构不完整（缺 id 或问题正文）时返回 null，调用方忽略这条块。 */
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

// ── 消息渲染 ───────────────────────────────────────────────────────────────────

/**
 * 一轮的终态提示条：等待输入/完成/失败/取消/中断，失败与中断用危险色。
 *
 * `running` 返回 null（进度由上面的状态行表示）；字典里查不到对应文案时同样返回 null，
 * 保证新增状态不会渲染出空标签。`errorCode` 另外chip 化，便于定位 provider 侧原因。
 */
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
      className={`rounded-xl border px-2 py-1.5 text-12 ${
        turn.state === "failed" || turn.state === "interrupted"
          ? "border-status-danger-border bg-status-danger-soft text-status-danger-fg"
          : "border-line bg-surface/40 text-fg-subtle"
      }`}
      data-turn-state={turn.state}
      data-turn-error-code={turn.errorCode ?? undefined}
    >
      {label}
      {errorCodeLabel && (
        <span
          className="ml-1.5 inline-flex items-center gap-0.5 rounded-lg border border-line px-1 py-0.5 font-mono text-10"
          data-error-code-chip
        >
          {errorCodeLabel}
        </span>
      )}
      {turn.error ? `: ${chatErrorMessage(turn.error, t)}` : ""}
    </div>
  );
}

/**
 * 错误码的短标签。
 *
 * 只做展示压缩：`invalid_tool_context` 缩成 `invalid_context` 才放得进 chip；未知码原样返回，
 * 不会因为服务端新增码而显示空白。
 */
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

/**
 * 审批卡按 requestId 去重：返回这批 parts 里不应渲染的审批 part 下标集合。
 *
 * 服务端目前把审批终态（approved/denied/expired/invalidated）以「追加新 part」落库，原 requested
 * part 不按 requestId 原位更新——该方案已登记债务（`docs/designs/_map.md` 债务台账「审批 part
 * 服务端按 requestId 原位更新」），本轮以前端兜底：同一 requestId 存在任一 terminal part 时只渲染
 * terminal 卡（requested 全部不渲染）；仅剩 requested 时只渲染最新一条，旧的 requested parts 不再
 * 渲染。不做的话重载后同一 requestId 出现双卡，旧卡仍可点、点按必 409。归一化失败的块照旧跳过，
 * 不参与分组。
 */
function hiddenApprovalPartIndexes(parts: AgentMessagePart[]): Set<number> {
  const byRequestId = new Map<string, { index: number; terminal: boolean }[]>();
  parts.forEach((part, index) => {
    if (part.type !== AGENT_APPROVAL_DATA_PART_TYPE) return;
    const approval = normalizeAgentApprovalDataPart(part);
    if (!approval) return;
    const group = byRequestId.get(approval.data.requestId) ?? [];
    group.push({ index, terminal: approval.data.status !== "requested" });
    byRequestId.set(approval.data.requestId, group);
  });
  const hidden = new Set<number>();
  for (const group of byRequestId.values()) {
    if (group.some((entry) => entry.terminal)) {
      for (const entry of group) {
        if (!entry.terminal) hidden.add(entry.index);
      }
    } else {
      // 只有 requested：保留组内最新一条，其余旧的折叠不渲染。
      for (const entry of group.slice(0, -1)) hidden.add(entry.index);
    }
  }
  return hidden;
}

/**
 * 渲染一条消息：用户消息是右侧气泡加附件名；助手消息按段拆成步骤块、推理块、审批卡与文本块。
 *
 * `isLast && streaming` 才算「live」，只有最后一组会显示在跑动画与流式 Markdown 标记——否则
 * 历史里每一段都会闪成进行中。
 * 审批段先按 requestId 去重（`hiddenApprovalPartIndexes`）再分组，服务端追加终态 part 的旧
 * requested 卡不会重复出现。
 * `pin` 只在宿主给了会话 id 时才有值（没有会话就无处挂钉）。
 * `recentSyncs` / `toolErrorCodes` / `toolTimings` 三个映射按 toolCallId 或 toolName 查，
 * 由 `ChatSession` 从数据块里累积。
 */
function MessageView({
  message,
  isLast,
  streaming,
  recentSyncs,
  toolErrorCodes,
  toolTimings,
  projectId,
  onProposal,
  onApprovalDecided,
  pin,
  messageActions,
}: {
  message: UIMessage;
  isLast: boolean;
  streaming: boolean;
  recentSyncs: RecentSyncEntry[];
  toolErrorCodes: Record<string, string>;
  toolTimings: Record<string, number>;
  projectId: string;
  onProposal?: (proposal: AgentTextProposal) => void;
  /** 审批决策成功后的宿主回调：失效历史与会话列表，让续写内容回显。 */
  onApprovalDecided?: () => void;
  pin?: {
    isPinned: boolean;
    pending: boolean;
    disabled: boolean;
    onToggle: () => void;
    label: string;
  };
  messageActions?: MessageActionHandlers;
}) {
  const meta = message.metadata as MessageMeta | undefined;
  if (message.role === "user") {
    return (
      <UserMessageView message={message} meta={meta} pin={pin} messageActions={messageActions} />
    );
  }

  // 连续的工具调用合成一个步骤块，推理块与文本块保持流里的先后顺序。
  // 审批段先按 requestId 去重：被判定重复的 part 直接不进组（见 `hiddenApprovalPartIndexes`）。
  const parts = message.parts as AgentMessagePart[];
  const hiddenApprovalParts = hiddenApprovalPartIndexes(parts);
  const groups: (
    | { kind: "steps"; parts: AgentMessagePart[] }
    | { kind: "part"; part: AgentMessagePart }
  )[] = [];
  parts.forEach((part, index) => {
    if (hiddenApprovalParts.has(index)) return;
    if (part.type === "dynamic-tool") {
      const tail = groups[groups.length - 1];
      if (tail?.kind === "steps") tail.parts.push(part);
      else groups.push({ kind: "steps", parts: [part] });
    } else if (
      part.type === "reasoning" ||
      part.type === "text" ||
      part.type === AGENT_APPROVAL_DATA_PART_TYPE ||
      part.type === AGENT_STEER_DATA_PART_TYPE
    ) {
      groups.push({ kind: "part", part });
    }
  });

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
        if (group.part.type === AGENT_STEER_DATA_PART_TYPE) {
          const items = (group.part as { data?: Partial<AgentSteerUiData> }).data?.items ?? [];
          return items.map((item) => (
            <UserBubble key={`steer-${message.id}-${item.id}`} text={item.text} chip="steer" />
          ));
        }
        if (group.part.type === AGENT_APPROVAL_DATA_PART_TYPE) {
          const approval = normalizeAgentApprovalDataPart(group.part);
          return approval ? (
            <ApprovalCard
              key={`approval-${message.id}-${i}`}
              data={approval.data}
              projectId={projectId}
              onDecided={onApprovalDecided}
            />
          ) : null;
        }
        return (
          <div
            key={`text-${message.id}-${i}`}
            className="result-surface rounded-lg px-3 py-2 text-14"
          >
            {group.part.type === "text" && (
              <MarkdownView
                content={group.part.text}
                // 只有正在流式输出的那一组带上流式标记（Markdown 组件据此调整块级渲染节奏）。
                data-streaming={live && lastGroup ? true : undefined}
              />
            )}
          </div>
        );
      })}
      <TranscriptPinButton pin={pin} />
      {messageActions && meta?.actions?.branch !== undefined && !live && (
        <BranchAction
          availability={meta.actions.branch}
          pending={messageActions.branching}
          onBranch={() => messageActions.onBranch(message.id)}
        />
      )}
    </div>
  );
}

/** 消息动作的宿主回调与状态。 */
interface MessageActionHandlers {
  /** 本地或远端有活动轮次；期间隐藏编辑重发。 */
  streaming: boolean;
  branching: boolean;
  onEditResend: (messageId: string, text: string) => Promise<boolean>;
  onBranch: (messageId: string) => void;
  /** 「未发送」原话放回输入框。 */
  onResendNotSent: (text: string) => void;
}

/** 不可用原因 → 提示文案；未知原因按「不支持」处理。 */
function actionReasonText(reason: string, t: Dict): string {
  if (reason === "compacted") return t.agentActionCompacted;
  if (reason === "active_turn") return t.agentActionActiveTurn;
  return t.agentActionUnanchored;
}

/** 用户气泡：普通消息、引导与未发送共用，标记 chip 区分来源。 */
function UserBubble({
  text,
  chip,
}: {
  text: string;
  chip?: "steer" | "not_sent";
}) {
  const { t } = useI18n();
  return (
    <div className="ml-auto max-w-[85%] space-y-1">
      <div className="whitespace-pre-wrap rounded-lg bg-accent/30 px-3 py-2 text-14 text-fg-heading">
        {text}
      </div>
      {chip && (
        <div className="flex justify-end">
          <span className="chip bg-chip text-fg-subtle">
            {chip === "steer" ? t.agentSteerTag : t.agentNotSentTag}
          </span>
        </div>
      )}
    </div>
  );
}

/** 「从这里分支」：每轮最后一条助手消息的动作；不可用时禁用并在提示里写原因。 */
function BranchAction({
  availability,
  pending,
  onBranch,
}: {
  availability: true | string;
  pending: boolean;
  onBranch: () => void;
}) {
  const { t } = useI18n();
  const reason = availability === true ? null : actionReasonText(availability, t);
  return (
    <button
      type="button"
      className="btn-ghost btn-xs inline-flex items-center gap-1 text-fg-subtle"
      title={reason ?? t.agentBranchFromHere}
      aria-label={t.agentBranchFromHere}
      disabled={reason !== null || pending}
      onClick={onBranch}
    >
      <GitBranch size={12} />
    </button>
  );
}

/**
 * 用户消息：正文、附件、钉，以及编辑重发（仅轮次首条、非流式）与「未发送」的重新编辑。
 * 编辑态原位变成文本框，保存 = 调用宿主的发送；宿主返回 false（取消确认等）时留在编辑态。
 */
function UserMessageView({
  message,
  meta,
  pin,
  messageActions,
}: {
  message: UIMessage;
  meta: MessageMeta | undefined;
  pin?: { pending: boolean; disabled: boolean; onToggle: () => void; label: string };
  messageActions?: MessageActionHandlers;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  // 用户消息把所有文本段拼成一段展示；附件只用 url 前 64 字符当 key（url 很长且必须唯一）。
  const text = message.parts
    .filter((part): part is Extract<UIPart, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("");
  const files = message.parts.filter(
    (part): part is Extract<UIPart, { type: "file" }> => part.type === "file",
  );
  const edit = meta?.actions?.edit;
  const canEdit =
    !!messageActions && !messageActions.streaming && edit !== undefined && !meta?.origin;
  const editReason = edit === undefined || edit === true ? null : actionReasonText(edit, t);

  if (editing) {
    return (
      <div className="ml-auto w-full max-w-[85%] space-y-1">
        <textarea
          className="input w-full resize-none text-14"
          rows={3}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <div className="flex justify-end gap-1">
          <button type="button" className="btn-ghost btn-xs" onClick={() => setEditing(false)}>
            {t.cancel}
          </button>
          <button
            type="button"
            className="btn btn-xs"
            disabled={!draft.trim()}
            onClick={() => {
              void messageActions?.onEditResend(message.id, draft).then((sent) => {
                if (sent) setEditing(false);
              });
            }}
          >
            {t.save}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="ml-auto max-w-[85%] space-y-1">
      <div className="whitespace-pre-wrap rounded-lg bg-accent/30 px-3 py-2 text-14 text-fg-heading">
        {text}
      </div>
      {meta?.origin && (
        <div className="flex items-center justify-end gap-1">
          <span className="chip bg-chip text-fg-subtle">
            {meta.origin === "steer" ? t.agentSteerTag : t.agentNotSentTag}
          </span>
          {meta.origin === "not_sent" && messageActions && (
            <button
              type="button"
              className="btn-ghost btn-xs"
              onClick={() => messageActions.onResendNotSent(text)}
            >
              {t.agentNotSentResend}
            </button>
          )}
        </div>
      )}
      {files.map((att) => (
        <div key={att.url.slice(0, 64)} className="truncate text-right text-11 text-fg-subtle">
          📎 {att.filename ?? att.mediaType}
          <AttachmentExtractionChips part={att} />
        </div>
      ))}
      <TranscriptPinButton pin={pin} />
      {canEdit && (
        <button
          type="button"
          className="btn-ghost btn-xs inline-flex items-center gap-1 text-fg-subtle"
          title={editReason ?? t.agentEditMessage}
          aria-label={t.agentEditMessage}
          disabled={editReason !== null}
          onClick={() => {
            setDraft(text);
            setEditing(true);
          }}
        >
          <Pencil size={12} />
        </button>
      )}
    </div>
  );
}

/** 转写里的钉按钮；宿主没给 `pin`（无会话）时整体不渲染，不占位。 */
function TranscriptPinButton({
  pin,
}: {
  pin?: { pending: boolean; disabled: boolean; onToggle: () => void; label: string };
}) {
  if (!pin) return null;
  return (
    <button
      type="button"
      className="btn-ghost text-12"
      disabled={pin.pending || pin.disabled}
      onClick={pin.onToggle}
    >
      {pin.label}
    </button>
  );
}

/**
 * 推理流，就地展开。消息一律不做「展开/收起」折叠；高度上限只给一个可滚动的视口
 * （不点也能看见内容），免得一段长推理把整段对话淹了。
 */
function ReasoningBlock({ text, live }: { text: string; live: boolean }) {
  const { t } = useI18n();
  return (
    <div className="rounded-xl border border-line bg-surface/40">
      <div className="flex items-center gap-1.5 px-2 py-1.5 text-12 text-fg-muted">
        {live && <Loader2 size={12} className="animate-spin text-accent" />}
        {t.reasoning}
      </div>
      <div className="max-h-48 overflow-y-auto whitespace-pre-wrap border-t border-line px-2 py-1.5 text-12 italic text-fg-subtle">
        {text}
      </div>
    </div>
  );
}

/**
 * 一组连续的工具调用，就地展开（同样不做折叠）；标题上给出调用条数与「改动」计数。
 *
 * `running` 只在有调用还没到终态时为真，配合 `live` 才显示在跑动画。
 * 提案 diff 只在工具是文本提案且输出里能解出前后内容、宿主要了 `onProposal` 时才渲染。
 */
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
  const invocations = parts.filter(
    (p): p is Extract<UIPart, { type: "dynamic-tool" }> => p.type === "dynamic-tool",
  );
  const running = invocations.some(
    (p) => p.state !== "output-available" && p.state !== "output-error",
  );
  // A3：用工具名把已完成的调用对上最近的 data-sync 事件。同一轮里同名的调用都会带上标记——
  // 精确到 toolCallId 要等后端在 data-sync 里带上 call id（现在只有工具名）。
  const completedToolNames = new Set(
    invocations.filter((inv) => inv.state === "output-available").map((inv) => inv.toolName),
  );
  // 60 秒之外的同步事件不再展示，避免翻旧消息时到处是过期的「已更新」标记。
  const relevantSyncs = recentSyncs.filter(
    (sync) => completedToolNames.has(sync.toolName) && Date.now() - sync.ts < 60_000,
  );
  return (
    <div className="rounded-xl border border-line bg-surface/40">
      <div className="flex items-center gap-1.5 px-2 py-1.5 text-12 text-fg-muted">
        {running && live ? (
          <Loader2 size={12} className="animate-spin text-accent" />
        ) : (
          <Wrench size={11} />
        )}
        {t.steps} ({invocations.length})
        {relevantSyncs.length > 0 && (
          <span
            className="ml-1 inline-flex items-center gap-0.5 rounded-lg bg-status-success-soft px-1.5 py-0.5 text-10 text-status-success-fg"
            data-sync-chip
            data-sync-count={relevantSyncs.length}
          >
            {t.updatedByTool}: {relevantSyncs.length}
          </span>
        )}
      </div>
      <div className="space-y-1 border-t border-line px-2 py-1.5">
        {invocations.map((inv) => {
          const syncForTool = relevantSyncs.find((sync) => sync.toolName === inv.toolName);
          const errorCode = toolErrorCodes[inv.toolCallId];
          const durationMs = toolTimings[inv.toolCallId];
          // 错误色三色分工：未知工具＝警告色，工具上下文非法＝危险色，其余（provider 等）＝进行中色；
          // 拿不到错误码时按危险色处理（这一格只在有错误时才会显示）。
          const errorColorClass = errorCode
            ? errorCode === "unknown_tool"
              ? "border-status-warning-border text-status-warning-fg"
              : errorCode === "invalid_tool_context"
                ? "border-status-danger-border text-status-danger-fg"
                : "border-status-running-border text-status-running-fg"
            : "border-status-danger-border text-status-danger-fg";
          const errorMarkerClass = errorCode
            ? errorCode === "unknown_tool"
              ? "text-status-warning-fg"
              : errorCode === "invalid_tool_context"
                ? "text-status-danger-fg"
                : "text-status-running-fg"
            : "text-status-danger-fg";
          const proposal = isTextProposalInvocation(inv.toolName, inv.input)
            ? textProposalFromOutput(inv.output)
            : null;
          return (
            <div key={inv.toolCallId} className="text-12" data-tool-call-id={inv.toolCallId}>
              <div className="flex items-center gap-1.5 text-fg">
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
                <span className="text-10 text-fg-subtle">{inv.state}</span>
                {typeof durationMs === "number" && (
                  <span
                    className="inline-flex items-center gap-0.5 rounded-lg bg-chip px-1 py-0.5 text-10 text-fg-muted"
                    data-tool-duration={durationMs}
                    data-tool-timing-chip
                  >
                    {formatDurationMs(durationMs)}
                  </span>
                )}
                {errorCode && (
                  <span
                    className={`inline-flex items-center gap-0.5 rounded-lg border px-1 py-0.5 text-10 ${errorColorClass}`}
                    data-tool-error-code={errorCode}
                    data-tool-error-code-chip
                    title={errorCode}
                  >
                    {errorCodeChipLabel(errorCode)}
                  </span>
                )}
                {syncForTool && (
                  <span
                    className="inline-flex items-center gap-0.5 rounded-lg bg-status-success-soft px-1 py-0.5 text-10 text-status-success-fg"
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
              <div className="truncate font-mono text-10 text-fg-subtle">
                {JSON.stringify(inv.input)}
              </div>
              {inv.state === "output-available" && inv.output != null && (
                <div className="mt-0.5 border-l border-line pl-1.5 font-mono text-10 text-fg-muted">
                  <span className="text-fg-subtle">{t.toolOutput}: </span>
                  {truncateForUi(inv.output)}
                </div>
              )}
              {inv.state === "output-error" && (
                <div
                  className={`mt-0.5 border-l pl-1.5 font-mono text-10 ${errorColorClass}`}
                  data-tool-error
                  data-tool-error-code={errorCode ?? "unknown"}
                >
                  <span className={errorMarkerClass}>{t.toolError}: </span>
                  {chatErrorMessage((inv as { errorText?: unknown }).errorText, t)}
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
    </div>
  );
}

/** 界面上的截断：对象先 `JSON.stringify`，超过 500 字符就截断并加省略号（只为省 DOM，不改数据）。 */
function truncateForUi(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text.length > 500) return `${text.slice(0, 500)}…`;
  return text;
}

/**
 * 把毫秒折成 `ms` / `s` / `m s` 三种粒度。
 *
 * 非法值与负数返回 `—`（服务端偶尔给不出耗时）；1 秒以下取整到毫秒，10 秒以下保留一位小数，
 * 再长就只显示到秒——工具耗时不需要更细的刻度。
 */
function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.round(seconds % 60);
  return `${minutes}m${remainder}s`;
}

/** `/api/providers` 里 provider 定义中本组件用到的部分。 */
interface AgentProviderDef {
  id: string;
  models: { kind: string; modelName: string }[];
}

/**
 * 解析这一轮对话实际使用的文本模型引用（`providerId::modelName`）。
 *
 * 顺序：本地已选 → 用户显式设置的默认文本模型 → 第一个已启用且声明了文本模型的 provider
 * （与服务端「全局默认 → 首个启用 provider」同向，让选择器显示的不是空值）。三者都没有返回空串，
 * 由调用方禁用发送并提示「请先选择模型」。服务端最终仍会按自己的解析链裁决。
 */
export function resolveAgentTextModel(input: {
  stored: string;
  explicitDefault: { providerId: string; modelName: string } | null;
  providers: AgentProviderDef[];
  configs: { providerId: string; enabled: boolean }[];
}): string {
  if (input.stored) return input.stored;
  if (input.explicitDefault) {
    return pickerValueToStoredTextModel(input.explicitDefault) ?? "";
  }
  const enabled = new Set(input.configs.filter((c) => c.enabled).map((c) => c.providerId));
  for (const provider of input.providers) {
    if (!enabled.has(provider.id)) continue;
    const textModel = provider.models.find((m) => m.kind === "text");
    if (textModel) {
      return (
        pickerValueToStoredTextModel({
          providerId: provider.id,
          modelName: textModel.modelName,
        }) ?? ""
      );
    }
  }
  return "";
}

/** 服务端召回致命失败时 error part 文本的前缀，后面跟域错误码。 */

/** 一次召回失败的可展示信息；`degraded` 表示服务端已降级继续本轮（助手仍会回复）。 */
interface RecallNotice {
  code: string;
  degraded: boolean;
}

/** 从 `data-agent_recall` 载荷取出失败说明；`ready` 或形状不对返回 null。 */
export function recallNoticeFromData(data: unknown): RecallNotice | null {
  if (typeof data !== "object" || data === null) return null;
  const payload = data as { status?: unknown; code?: unknown; degraded?: unknown };
  if (payload.status !== "failed") return null;
  const code = typeof payload.code === "string" ? payload.code : "unknown";
  const degraded = payload.degraded === true;
  // 新会话首轮的会话行在召回之后才建，降级的 not_found 是预期情形，不是失败。
  if (degraded && code === "not_found") return null;
  return { code, degraded };
}

/** 推理强度档位的取值与字典键；空串是「用 provider 默认」，其余与 provider 的档位名一一对应。 */
const EFFORT_LEVELS = [
  { value: "", labelKey: "agentEffortProviderDefault" as const },
  { value: "none", labelKey: "effortNone" as const },
  { value: "minimal", labelKey: "effortMinimal" as const },
  { value: "low", labelKey: "effortLow" as const },
  { value: "medium", labelKey: "effortMedium" as const },
  { value: "high", labelKey: "effortHigh" as const },
  { value: "xhigh", labelKey: "effortXhigh" as const },
];

/** 推理强度选择器；空值在 DOM 上写成 `provider-default`，好让自动化断言区分「没选」与选了某档。 */
function EffortPicker({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const { t } = useI18n();
  return (
    <select
      className="input h-7 w-auto shrink-0 rounded-full text-11 text-fg"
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

/**
 * 工具审批卡：待批时给出倒计时与批准/拒绝；出终态后就地显示结果状态与理由。
 *
 * 决策请求打 `/agent/approvals/<requestId>`，成功记本地状态并失效项目数据（审批通过会真的改内容），
 * 不做整页刷新；历史与会话列表的失效由宿主回调 `onDecided` 完成，批准续写产生的助手消息与工具
 * 结果才回显。失败必须在卡内可见（409 `approval_expiry` 等）：吞掉会让用户以为决策成功。
 * `expiresAt` 只在待批时参与倒计时，归零后批准/拒绝按钮禁用——expired 终态要等下一次历史轮询
 * 才回来，归零后点按也只会撞 409，没有任何可行动的结果。
 */
function ApprovalCard({
  data,
  projectId,
  onDecided,
}: {
  data: AgentApprovalUiData;
  projectId: string;
  /** 决策成功后的宿主回调：失效历史与会话列表（键形状归宿主管）。 */
  onDecided?: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  // 本地决策结果盖过服务端状态：请求成功后卡片立刻变成终态，等下一次取历史再对齐。
  const [localStatus, setLocalStatus] = useState<"approved" | "denied" | null>(null);
  const status = localStatus ?? data.status;
  const isTerminal = status !== "requested";
  const statusLabel = approvalStatusLabel(t, status);
  const isRequestedStatus = status === "requested";
  const remaining = useApprovalCountdown(isRequestedStatus ? data.expiresAt : undefined);
  // 倒计时归零＝本地已过期：expired 终态要等下一次历史轮询才落库，这里先折进 `requested`
  // 把批准/拒绝按钮禁掉（按钮的判定式保持既有形状，被 messageParts 测试按源码锁定）。
  const expiredLocally = isRequestedStatus && remaining !== null && remaining <= 0;
  const requested = isRequestedStatus && !expiredLocally;
  const [submitting, setSubmitting] = useState(false);
  // 决策失败的就地错误态（per-requestId）：成功清空，失败写入翻译后的文案。
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const decide = async (decision: "approved" | "denied") => {
    // 终态卡片或已有请求在途时直接忽略，防止重复决策。
    if (!requested || submitting) return;
    setSubmitting(true);
    setDecisionError(null);
    try {
      await api(`/api/projects/${projectId}/agent/approvals/${data.requestId}`, {
        json: { decision },
      });
      setLocalStatus(decision);
      // 刷新项目数据，不整页重载；历史与会话列表由 onDecided 失效。
      queryClient.invalidateQueries({ queryKey: ["projects", projectId] });
      onDecided?.();
    } catch (error) {
      // 决策失败必须可见：把稳定 code 翻译成文案就地呈现，不吞——静默吞掉的 409 会让用户
      // 误以为决策成功，审批就此悬死。
      setDecisionError(taskSubmissionErrorMessage(error, t));
    } finally {
      setSubmitting(false);
    }
  };

  // 终态卡片就地显示状态，不折叠——消息一律不做展开/收起。
  const terminalChip = isTerminal ? (
    <span
      className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface/60 px-1.5 py-0.5 text-11 text-fg"
      data-approval-status-chip
    >
      {status === "approved" && <span className="text-status-success-fg">✓</span>}
      {status === "denied" && <span className="text-status-danger-fg">✗</span>}
      {(status === "expired" || status === "invalidated") && (
        <span className="text-fg-subtle">⌛</span>
      )}
      <span className="font-mono">{data.toolName}</span>
    </span>
  ) : null;

  return (
    <div
      className="rounded-xl border border-status-awaiting-border bg-status-awaiting-soft px-3 py-2 text-14"
      data-approval-request-id={data.requestId}
      data-approval-status={status}
    >
      {isTerminal ? (
        <div className="flex items-center gap-2">
          <span className="text-10 uppercase tracking-wide text-fg-subtle">
            {t.approvalTerminalLabel}
          </span>
          {terminalChip}
        </div>
      ) : (
        <>
          <div className="mb-1 flex flex-wrap items-center gap-2">
            <span className="text-12 font-medium uppercase text-status-awaiting-fg">
              {t.approvalRequested}
            </span>
            <span className="rounded-lg border border-status-awaiting-border px-1.5 py-0.5 font-mono text-11 text-status-awaiting-fg">
              {data.toolName}
            </span>
          </div>
          <p className="text-12 text-fg">
            {t.approvalToolLabel}: <span className="font-mono">{data.toolCallId}</span>
          </p>
          <p className="mt-1 text-12 text-fg-muted">{statusLabel}</p>
          {/* 只剩不到 30 秒时倒计时转成危险色并脉冲提示，催用户尽快决策。 */}
          {data.expiresAt && requested && (
            <p
              className={`mt-1 text-11 ${
                remaining && remaining < 30
                  ? "animate-pulse text-status-danger-fg"
                  : "text-fg-subtle"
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
              className="btn btn-sm"
            >
              {t.approvalApprove}
            </button>
            <button
              type="button"
              data-approval-action="deny"
              data-approval-value={approvalActionValue(data, "deny")}
              disabled={!requested || submitting || localStatus !== null}
              onClick={() => void decide("denied")}
              className="btn btn-secondary btn-sm"
            >
              {t.approvalDeny}
            </button>
          </div>
          {decisionError && (
            <div
              className="mt-1.5 rounded-xl bg-status-danger-soft px-3 py-2 text-12 text-status-danger-fg"
              data-approval-decision-error
            >
              {decisionError}
            </div>
          )}
        </>
      )}
      {isTerminal && (
        <div className="mt-1.5 space-y-1 border-t border-line pt-1.5 text-12 text-fg-muted">
          <p>
            {t.approvalToolLabel}: <span className="font-mono">{data.toolCallId}</span>
          </p>
          <p>{statusLabel}</p>
          {data.reason && (
            <p className="text-fg-subtle" data-approval-reason>
              {t.approvalReason}: <span className="text-fg">{data.reason}</span>
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 每秒刷新一次的审批倒计时，单位秒。
 *
 * `expiresAt` 缺省时不做任何事（返回 null）；到 0 就清掉定时器，不留空转的 interval。
 */
function useApprovalCountdown(expiresAt?: number): number | null {
  const [remaining, setRemaining] = useState<number | null>(() => computeRemaining(expiresAt));
  useEffect(() => {
    if (expiresAt == null) return;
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

/** 审批剩余秒数；`expiresAt` 缺省或已过期返回 null/0，由展示层决定说什么。 */
function computeRemaining(expiresAt?: number): number | null {
  if (expiresAt == null) return null;
  return Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
}

/** 秒数转 `Xm Ys` / `Ys`；null 返回空串（没有倒计时就什么都不显示）。 */
function formatCountdown(seconds: number | null): string {
  if (seconds == null) return "";
  if (seconds <= 0) return "0s";
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

/** 审批状态对应的字典文案；未知状态返回 undefined，调用方据此兜底。 */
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

/**
 * 待答问题卡：有预设选项时给出最多三个 chip，没有时给一个「自己输入」入口。
 *
 * `onAnswer` 把选项回传给宿主；`onDismiss` 是用户选择自己打字，由宿主移除这张卡。
 */
function UserQuestionCard({
  question,
  onAnswer,
  onDismiss,
}: {
  question: UserQuestionData["question"];
  onAnswer: (answer: string) => void;
  /** 用户想自己写回复而不是选选项时调用。 */
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  const suggestedFollowups = extractSuggestedFollowups(question);
  // E2：点选项后先短暂显示「已选：X」再提交，让点击有可见反馈（提交并不延迟，250ms 后才回传）；
  // 高亮纯粹是反馈，不参与提交内容。
  const [selected, setSelected] = useState<string | null>(null);
  return (
    <div className="rounded-xl border border-accent/40 bg-accent/10 px-3 py-2">
      <p className="mb-2 text-14 text-fg">{question.question}</p>
      <div className="flex flex-wrap gap-1.5">
        {/* 有预设选项时最多列三个：与服务端建议追问的上限一致，再多输入框上方放不下。 */}
        {question.choices.length > 0 ? (
          question.choices.slice(0, 3).map((choice) => {
            const isSelected = selected === choice.value;
            return (
              <button
                key={`${question.id}:${choice.value}`}
                type="button"
                className={`rounded-full border px-2 py-1 text-12 transition-colors ${
                  isSelected
                    ? "border-accent bg-accent-soft text-accent-fg"
                    : "border-line bg-chip text-fg hover:bg-hover-panel"
                }`}
                data-choice-selected={isSelected ? "true" : undefined}
                data-choice-value={choice.value}
                data-suggested-followup={
                  suggestedFollowups.includes(choice.label) ? "true" : undefined
                }
                onClick={() => {
                  if (isSelected) return;
                  setSelected(choice.value);
                  // 先给一小段视觉确认（250 ms）再把选项回传；提交本身不延迟。
                  window.setTimeout(() => onAnswer(choice.value), 250);
                }}
              >
                {isSelected ? `${t.selectedChoice}: ` : ""}
                {choice.label}
              </button>
            );
          })
        ) : (
          // 没有预设选项：给一个入口让用户自己写回复。点击只是让宿主移除这张卡，
          // 不会自动聚焦输入框。
          <button
            type="button"
            className="rounded-full border border-line bg-chip px-2 py-1 text-12 text-fg transition-colors hover:bg-hover-panel"
            onClick={onDismiss}
          >
            Type a reply…
          </button>
        )}
      </div>
    </div>
  );
}

// ── 用量条 ────────────────────────────────────────────────────────────────────

/**
 * 底部的用量条：项目累计（30 秒轮询的 `/api/usage`）与会话累计（消息元数据）叠在一起看。
 *
 * 项目总数与会话数可能不一致——消息元数据只覆盖当前已加载的转写，所以能用会话数时优先用它，
 * 缺了才退回项目总数。每轮用量取最后一条 assistant 消息里最后一条用量标注。
 */
function UsageStrip({ projectId, messages }: { projectId: string; messages: UIMessage[] }) {
  const { t } = useI18n();
  const [usageOpen, setUsageOpen] = useState(false);
  const summary = useQuery({
    queryKey: ["usage", projectId],
    queryFn: () =>
      api<{ summary: { totals: { cacheHits: number; totalTokens: number; costUsd: number } } }>(
        `/api/usage?projectId=${projectId}`,
      ),
    refetchInterval: 30000,
  });

  // 会话累计：把消息元数据里的用量标注全加起来，盖在项目总数之上。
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

  // 每轮用量：从后往前找最后一条带用量标注的 assistant 消息；找不到返回 null（不显示这一段）。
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
  // 缓存命中率＝命中轮数 / 总轮数，按轮计而不是按 token 计；没有轮次时为 0。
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
    <div className="flex min-w-0 items-center gap-3 overflow-hidden whitespace-nowrap text-11 leading-8 text-fg-subtle">
      {/* 缓存命中、命中率、Token、估算费用对创作者是噪音，默认收起，点「详情」才展开。 */}
      <button
        type="button"
        className="shrink-0 text-fg-subtle hover:text-fg"
        aria-expanded={usageOpen}
        data-usage-details-toggle
        onClick={() => setUsageOpen((open) => !open)}
      >
        {usageOpen ? "▾" : "▸"} {t.agentUsageDetails}
      </button>
      {usageOpen && (
        <>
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
        </>
      )}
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

/** token 数的紧凑写法：百万级两位小数加 `M`，千级一位小数加 `K`，更少就原样输出。 */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

/** 美元金额：1 元以上保留两位小数，小额保留四位，避免小花费全被舍成 0 元。 */
export function formatCost(usd: number): string {
  return usd >= 1 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(4)}`;
}

/**
 * 文档类附件的抽取结果 chip：字数，被截断时再加「已截断」。没有抽取记录（图片 / 音视频 / 旧转写）不渲染。
 */
function AttachmentExtractionChips({
  part,
}: {
  part: { providerMetadata?: Record<string, Record<string, unknown>> };
}) {
  const { t } = useI18n();
  const meta = part.providerMetadata?.muvka;
  const chars = typeof meta?.extractedChars === "number" ? meta.extractedChars : null;
  if (chars === null) return null;
  return (
    <>
      <span className="chip ml-1 bg-chip text-fg-muted">
        {interpolateMessage(t.agentAttachmentChars, { count: chars })}
      </span>
      {meta?.truncated === true && (
        <span className="chip ml-1 bg-status-warning-soft text-status-warning-fg">
          {t.agentAttachmentTruncated}
        </span>
      )}
    </>
  );
}

// ── 输入区：附件与 @ 提及 ───────────────────────────────────────────────────────────

/** 文件选择器接受的类型：图片 / 音视频，加文本与文档（`.docx`、`.epub` 由服务端抽取文本）。 */
export const AGENT_ATTACHMENT_ACCEPT =
  "image/*,video/*,audio/*,.txt,.md,.markdown,.json,.pdf,.docx,.epub";

/** 选择附件的校验结果；`too_large` 带上第一个超限文件名，供提示文案使用。 */
export type AgentAttachmentCheck =
  | { ok: true }
  | { ok: false; reason: "too_large"; name: string }
  | { ok: false; reason: "too_many" };

/**
 * 选择时即时校验附件：数量不得超过 `MAX_AGENT_ATTACHMENTS`，单个不得超过 `MAX_AGENT_ATTACHMENT_BYTES`
 * （恰好等于上限放行）。与服务端同一份共享常量，超限在客户端就拒绝，避免整个请求体白传。
 */
export function checkAgentAttachments(
  files: ArrayLike<{ name: string; size: number }>,
): AgentAttachmentCheck {
  if (files.length > MAX_AGENT_ATTACHMENTS) return { ok: false, reason: "too_many" };
  for (const file of Array.from(files)) {
    if (file.size > MAX_AGENT_ATTACHMENT_BYTES) {
      return { ok: false, reason: "too_large", name: file.name };
    }
  }
  return { ok: true };
}

/** 输入区用的资产目录项：基础资产与衍生资产同形，`id` 是存储用的 id。 */
interface AgentMentionAsset {
  id: string;
  name: string;
  type: string;
}

/**
 * 把输入框里的资产 token 规范化为 id（D-609）：先看本次编辑插入时记下的 名称→id，其次目录里唯一同名；
 * 重名且没点选过的 token 原样保留，不猜。章节 / 工作区 token 不受影响。
 */
export function canonicalizeAgentMentions(
  text: string,
  assets: readonly AgentMentionAsset[],
  pinned: ReadonlyMap<string, string>,
): string {
  const catalog: AssetMentionCatalogItem[] = assets.map((asset) => ({
    assetId: asset.id,
    assetKind: "asset",
    name: asset.name,
    type: asset.type,
  }));
  return canonicalizeAssetMentionTokens(text, catalog, { pinned }).text;
}

/** @ 提及的候选项：内置工作区名 + 本项目的章节标题与资产名；资产候选带 id，插入时记入 pinned。 */
interface MentionItem {
  kind: "chapter" | "workspace" | "asset";
  name: string;
  id?: string;
}

/**
 * 输入区：附件、@ 提及、斜杠命令、模型/强度选择与发送/停止按钮。
 *
 * 输入框的值由父级持有（草稿持久化在父级），这里只负责编辑交互与候选菜单。
 * `files` 是浏览器原生的 `FileList`，提交后父级会清空它；`usageStrip` / `modelPicker` 由父级
 * 作为插槽传入，顺序与内部布局由本组件决定。
 */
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
  onPinMention,
  usageStrip,
  modelPicker,
  modelMissing,
  submitMode,
  busyHint,
  queueList,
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
  /** 资产候选被点选时记下 名称→id，父级提交前据此把名称换成 id。 */
  onPinMention: (name: string, id: string) => void;
  usageStrip?: React.ReactNode;
  modelPicker?: React.ReactNode;
  /** 没有可用的文本模型：发送按钮禁用并给出原因。 */
  modelMissing?: boolean;
  /** 提交按钮形态：流式期间纯文字变「加入排队」，附件 / 提及 / 压缩阶段禁用。 */
  submitMode: AgentQueueSubmitMode;
  /** 直接发送撞上别处刚开的轮次后的入队提示。 */
  busyHint: boolean;
  /** 输入框上方的排队列表。 */
  queueList?: React.ReactNode;
}) {
  const { t } = useI18n();
  const formRef = useRef<HTMLFormElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  /** 语音输入结果插入光标处并把光标放到插入文本之后；textarea 失焦后 selectionStart 仍然保留。 */
  function insertDictation(text: string) {
    const element = textRef.current;
    const at = element
      ? [element.selectionStart, element.selectionEnd]
      : [input.length, input.length];
    const next = insertTextAtCursor(input, at[0] ?? input.length, at[1] ?? input.length, text);
    setInput(next.value);
    requestAnimationFrame(() => {
      element?.focus();
      element?.setSelectionRange(next.caret, next.caret);
    });
  }
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [slashCommands, setSlashCommands] = useState<ReturnType<typeof matchSlashCommand>>(null);
  const [composing, setComposing] = useState(false);
  /** 选择附件时的即时校验提示；null 表示没有问题。 */
  const [attachmentError, setAttachmentError] = useState<string | null>(null);

  const chapters = useQuery({
    queryKey: ["chapters", projectId],
    queryFn: () => api<{ chapters: { title: string }[] }>(`/api/projects/${projectId}/chapters`),
  });
  const assets = useQuery({
    queryKey: ["assets", projectId],
    queryFn: () => api<{ assets: AgentMentionAsset[] }>(`/api/projects/${projectId}/assets`),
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
      ...(assets.data?.assets ?? []).map((a) => ({
        kind: "asset" as const,
        name: a.name,
        id: a.id,
      })),
    ],
    [chapters.data, assets.data],
  );

  // 提及候选的上限是 8 条：再多菜单会盖住输入框。
  const matches = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    return candidates.filter((c) => c.name.toLowerCase().includes(q)).slice(0, 8);
  }, [mentionQuery, candidates]);

  /**
   * 输入变化时同时刷新两个候选菜单。
   *
   * 斜杠命令按光标所在行判定；@ 提及要求 `@` 在行首或前一个字符是空白（不打断邮箱一类 token），
   * 且从 `@` 到光标之间没有 `]`——后者说明光标已经在一段完整提及之外。
   */
  function handleChange(e: React.ChangeEvent<HTMLTextAreaElement>) {
    const value = e.target.value;
    setInput(value);
    const caret = e.target.selectionStart ?? value.length;
    setSlashCommands(matchSlashCommand(value, caret, SLASH_COMMAND_WHITELIST));
    const before = value.slice(0, caret);
    const at = before.lastIndexOf("@");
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

  /**
   * 用 ``@[kind:name] `` 令牌替换光标前的那个 `@` 片段，并补一个空格；插完把焦点还给输入框。
   * 找不到 `@` 时什么都不做（候选菜单理论上不会出现在这种状态）。
   */
  function insertMention(item: MentionItem) {
    const el = textRef.current;
    const caret = el?.selectionStart ?? input.length;
    const before = input.slice(0, caret);
    const at = before.lastIndexOf("@");
    if (at < 0) return;
    // 资产插入名称（可读）并记 pinned，提交前由父级换成 id；名称含 `]` 会截断 token，直接用 id。
    const nameUsable = !item.name.includes("]");
    if (item.kind === "asset" && item.id && nameUsable) onPinMention(item.name, item.id);
    const token = `@[${item.kind}:${item.kind === "asset" && item.id && !nameUsable ? item.id : item.name}] `;
    setInput(before.slice(0, at) + token + input.slice(caret));
    setMentionQuery(null);
    el?.focus();
  }

  /**
   * 选择附件：先按共享上限校验，超限即时提示并清空选择器，不把文件放进附件条（也就不会随请求发出）。
   */
  function selectFiles(selected: FileList | null) {
    if (!selected || selected.length === 0) {
      setFiles(undefined);
      setAttachmentError(null);
      return;
    }
    const check = checkAgentAttachments(selected);
    if (!check.ok) {
      setAttachmentError(
        check.reason === "too_many"
          ? interpolateMessage(t.agentAttachmentTooMany, { max: MAX_AGENT_ATTACHMENTS })
          : interpolateMessage(t.agentAttachmentTooLarge, {
              name: check.name,
              limitMb: MAX_AGENT_ATTACHMENT_BYTES / 1024 / 1024,
            }),
      );
      setFiles(undefined);
      if (fileRef.current) fileRef.current.value = "";
      return;
    }
    setAttachmentError(null);
    setFiles(selected);
  }

  return (
    <form
      data-agent-chat-form
      ref={formRef}
      onSubmit={onSubmit}
      // Bottom padding keeps the controls row clear of the floating workspace
      // support pill (fixed bottom-3 right-3, ~3.25rem tall) that overlaps the
      // panel's bottom-right corner.
      className="relative space-y-1.5 border-t border-line px-2 pt-2 pb-16"
    >
      {queueList}
      {submitMode === "compacting" && (
        <p className="flex items-center gap-1.5 text-12 text-fg-muted" data-agent-queue-compacting>
          <Loader2 size={14} className="animate-spin" />
          {t.agentQueueCompacting}
        </p>
      )}
      {busyHint && <p className="text-12 text-fg-muted">{t.agentTurnBusyQueueHint}</p>}
      {matches.length > 0 && (
        <div className="panel-popover absolute bottom-full left-2 right-2 z-menu mb-1 overflow-hidden p-0">
          <p className="px-2 pt-1 text-10 uppercase tracking-wide text-fg-subtle">
            {t.mentionHint}
          </p>
          {matches.map((item) => (
            <button
              key={`${item.kind}:${item.id ?? item.name}`}
              type="button"
              className="flex w-full items-center gap-2 px-2 py-1 text-left text-12 text-fg hover:bg-hover-panel"
              onClick={() => insertMention(item)}
            >
              <span className="chip bg-chip text-fg-subtle">{item.kind}</span>
              <span className="truncate">{item.name}</span>
            </button>
          ))}
        </div>
      )}

      {attachmentError && (
        <p role="alert" className="text-11 text-status-danger-fg">
          {attachmentError}
        </p>
      )}
      {files && files.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {Array.from(files).map((file) => (
            <span
              key={file.name}
              className="chip inline-flex items-center gap-1 bg-chip text-fg-muted"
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
            // 选中后替换光标所在的整行并收起候选菜单：模板只是插入文本，发送与否仍由用户决定。
            const lineStart = input.lastIndexOf("\n", input.length - 1) + 1;
            const template = command.template
              ? `/${command.id} ${command.template}`
              : `/${command.id} `;
            setInput(`${input.slice(0, lineStart)}${template}`);
            setSlashCommands(null);
          }}
        />
      )}
      {/* 回车提交，但四种情况除外：Shift+Enter 换行、提及菜单开着、以及中文/日文输入法正在选字
          （composition 期间与 keyCode 229 都表示候选框吃掉了这次回车）。 */}
      <textarea
        ref={textRef}
        className="input h-16 w-full resize-none text-13"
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
        {/* 原生文件选择器；接受的类型与后端一致，多个文件一次提交。 */}
        <input
          ref={fileRef}
          type="file"
          multiple
          accept={AGENT_ATTACHMENT_ACCEPT}
          className="hidden"
          onChange={(e) => selectFiles(e.target.files)}
        />
        {/* 回形针按钮只是触发上面那个隐藏的文件输入。 */}
        <button
          type="button"
          title={t.attach}
          aria-label={t.attach}
          className="btn-ghost p-1.5"
          onClick={() => fileRef.current?.click()}
        >
          <Paperclip size={14} />
        </button>
        {/* @ 按钮在末尾追加一个 `@` 并把提及查询置为空串，等于「列出全部候选」。 */}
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
        {/* 语音输入：识别文本插到光标处（选区则替换），不自动发送。 */}
        <DictationButton projectId={projectId} onText={insertDictation} />
        {/* 这一段的顺序（用量条 → 模型/强度 → 发送/停止）被 `AgentConversationLayout.test.tsx`
            按源码顺序锁定，插槽必须在按钮之前，否则窄屏下按钮会被挤掉。 */}
        {usageStrip && <div className="min-w-0 flex-1 overflow-hidden">{usageStrip}</div>}
        {modelPicker && (
          <div className="flex shrink-0 items-center gap-1" data-model-effort-picker>
            {modelPicker}
          </div>
        )}
        {streaming ? (
          <>
            <button
              type="submit"
              className="btn-ghost shrink-0 p-1.5"
              aria-label={t.agentQueueSubmit}
              title={submitMode === "text_only" ? t.agentQueueTextOnly : t.agentQueueSubmit}
              disabled={submitMode !== "queue"}
            >
              <CornerDownLeft size={14} />
            </button>
            <button
              type="button"
              className="btn inline-flex min-w-16 shrink-0 items-center gap-1.5 whitespace-nowrap disabled:opacity-60"
              onClick={onStop}
              disabled={stopping}
            >
              <Square size={12} /> {stopping ? t.stopping : t.stop}
            </button>
          </>
        ) : (
          <button
            type="submit"
            className="btn min-w-16 shrink-0 whitespace-nowrap"
            disabled={modelMissing || (!input.trim() && !files?.length)}
            title={modelMissing ? t.agentModelRequired : undefined}
          >
            {t.send}
          </button>
        )}
      </div>
    </form>
  );
}
