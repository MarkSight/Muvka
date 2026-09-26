/**
 * 组装每轮注入的召回上下文：已确认决策、上下文钉选（pin）与归档片段按固定优先级拼成一段文本。
 *
 * 数据通道：决策 / 钉选 / 归档读取器 → 本模块 → 轮次提示词。
 * 边界：只读、不做 provider 调用、不改写提示词与历史；归档的检索与读取由归档 owner 预取后传进来。
 * 不变量：纯函数式输出，同样的输入得到同样的文本与顺序；预算不够时跳过放不下的条目并计入 `truncated`，
 * 不截断单条内容、也不用元数据顶替不可用来源的正文。
 * 隔离：`operation.projectId` 必须与 `input.projectId` 一致，归档结果也必须属于同一项目（D-024）。
 */

import { type AgentMessage, estimateTokens } from "@markartland/agent";
import type { MarkArtLandDb } from "@markartland/db";
import type { AgentArchiveReadResult, AgentArchiveSearchMatch } from "./agentArchive";
import { type ContextPinView, listContextPins } from "./dataObjects/contextPinCommands";
import {
  type DomainFailure,
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";
import { type ConfirmedDecision, listConfirmedDecisions } from "./dataObjects/decisionCommands";

/** 默认召回预算（token 数）；超出预算的条目被跳过。 */
export const DEFAULT_AGENT_RECALL_TOKEN_BUDGET = 2_048;

/** 召回来源，也决定拼接顺序：已确认决策 → 钉选 → 归档。 */
export type AgentRecallSource = "confirmed_decision" | "context_pin" | "archive";

/** 召回范围；会话内所有来源都按它过滤，钉选额外受可选剧集约束。 */
export interface AgentRecallScope {
  projectId: string;
  sessionId: string;
  /** 不传表示项目/会话范围；传了则把匹配该剧集的钉选也纳入。 */
  episodeId?: string;
}

/** 归档来源条目：读取结果与搜索命中都能用；不可用条目只贡献计数。 */
export type AgentRecallArchiveItem = AgentArchiveReadResult | AgentArchiveSearchMatch;

/** 预取的归档结果。带上 projectId 是为了让授权范围显式可比，而不是靠调用方自律。 */
export interface AgentRecallArchiveInput {
  /** 让预取结果的授权范围显式化；与召回项目不一致时整次调用失败。 */
  projectId: string;
  items: readonly AgentRecallArchiveItem[];
}

/** 构建召回上下文的入参。 */
export interface BuildAgentRecallContextInput extends AgentRecallScope {
  tokenBudget?: number;
  /** 归档检索/读取保持可选，且必须由归档 owner 完成，本模块不查归档。 */
  archive?: AgentRecallArchiveInput;
}

/** 一条进入上下文（或被计数跳过）的召回条目。 */
export interface AgentRecallEntry {
  source: AgentRecallSource;
  sourceId: string;
  /** 渲染进文本的来源标签，如 `confirmed decision:<key>`。 */
  sourceLabel: string;
  scope: {
    projectId: string;
    /** null = 项目级来源（如已确认决策），不是会话内产生的。 */
    sessionId: string | null;
    /** null = 不绑定某一集。 */
    episodeId: string | null;
  };
  content: string;
  /** 该条正文的估算 token 数，与整体预算用同一估算函数。 */
  estimatedTokens: number;
  provenance?: {
    turnId?: string;
    /** 确认时间，epoch 毫秒。 */
    confirmedAt?: number;
    archiveChunkIndex?: number;
  };
}

/** 单一来源的计数：eligible = 候选总数，included + truncated 为落选与入选，unavailable 为内容不可用数。 */
export interface AgentRecallSourceCounts {
  eligible: number;
  included: number;
  unavailable: number;
  truncated: number;
}

/** 召回上下文输出：文本、逐条明细与预算统计。 */
export interface AgentRecallContext {
  scope: AgentRecallScope;
  text: string;
  entries: AgentRecallEntry[];
  tokenBudget: number;
  estimatedTokens: number;
  truncatedCount: number;
  unavailableCount: number;
  counts: Record<AgentRecallSource, AgentRecallSourceCounts>;
  archiveState: "not_requested" | "provided";
}

/** 尚未计量的候选条目；`estimatedTokens` 由入选时补上。 */
type RecallCandidate = Omit<AgentRecallEntry, "estimatedTokens">;

/** 判别 `DomainResult` 是否为失败分支（域失败带 `ok: false`）。 */
function failure(value: unknown): value is DomainFailure {
  return Boolean(value && typeof value === "object" && (value as DomainFailure).ok === false);
}

/** 归一化必填范围 id：空串或纯空白返回 `invalid_input` 失败，否则返回去空白的 id。 */
function requiredScopeId(value: string | undefined, label: string): string | DomainFailure {
  const normalized = value?.trim();
  return normalized || domainFailure("invalid_input", `${label} is required`);
}

/** 预算必须是 ≥ 0 的整数；0 表示只统计不注入。 */
function validTokenBudget(value: number): boolean {
  return Number.isInteger(value) && value >= 0;
}

/** 时间倒序比较，null/undefined 当 0（即排最后）。 */
function compareOptionalNumberDescending(left?: number | null, right?: number | null): number {
  return (right ?? 0) - (left ?? 0);
}

/** 码元序比较；不用 localeCompare，保证跨环境影响下的排序稳定。 */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * 已确认决策 → 候选。只收齐确认时间、确认人、来源会话/轮次与指纹的条目：
 * 缺任何一项都无法说明「谁在什么时候确认的」，不放进提示词。
 * 排序：确认时间 → 创建时间 → id；`unavailable` 是因此被排除的条数。
 */
function confirmedDecisionCandidates(
  projectId: string,
  decisions: readonly ConfirmedDecision[],
): { candidates: RecallCandidate[]; unavailable: number } {
  const candidates = decisions
    .filter(
      (decision) =>
        decision.confirmedAt !== null &&
        Boolean(decision.confirmedBy?.trim()) &&
        Boolean(decision.sourceSessionId?.trim()) &&
        Boolean(decision.sourceTurnId?.trim()) &&
        Boolean(decision.candidateFingerprint?.trim()),
    )
    .sort(
      (left, right) =>
        compareOptionalNumberDescending(left.confirmedAt, right.confirmedAt) ||
        right.createdAt - left.createdAt ||
        compareText(left.id, right.id),
    )
    .map(
      (decision): RecallCandidate => ({
        source: "confirmed_decision",
        sourceId: decision.id,
        sourceLabel: `confirmed decision:${decision.decisionKey ?? decision.id}`,
        scope: { projectId, sessionId: null, episodeId: null },
        content: [decision.title.trim(), decision.content.trim()].filter(Boolean).join("\n"),
        provenance: {
          turnId: decision.sourceTurnId ?? undefined,
          confirmedAt: decision.confirmedAt ?? undefined,
        },
      }),
    )
    .filter((candidate) => candidate.content.length > 0);
  return { candidates, unavailable: decisions.length - candidates.length };
}

/**
 * 钉选 → 候选。只用 `enabled` 且正文可读（`message.state === "available"`）的钉选；
 * 停用的钉选不计入 `unavailable`，它们本来就不该出现。
 * 排序：`order` 升序 → 绑定剧集的排前 → 创建时间 → id。
 */
function pinCandidates(pins: readonly ContextPinView[]): {
  candidates: RecallCandidate[];
  unavailable: number;
} {
  const enabled = pins.filter((pin) => pin.enabled);
  const candidates = enabled
    .filter(
      (pin): pin is ContextPinView & { message: { state: "available"; content: string } } =>
        pin.message.state === "available" && pin.message.content.trim().length > 0,
    )
    .sort(
      (left, right) =>
        left.order - right.order ||
        Number(Boolean(right.episodeId)) - Number(Boolean(left.episodeId)) ||
        left.createdAt - right.createdAt ||
        compareText(left.id, right.id),
    )
    .map(
      (pin): RecallCandidate => ({
        source: "context_pin",
        sourceId: pin.id,
        sourceLabel: `context pin:${pin.messageId}`,
        scope: {
          projectId: pin.projectId,
          sessionId: pin.sessionId,
          episodeId: pin.episodeId || null,
        },
        content: pin.message.content.trim(),
      }),
    );
  return { candidates, unavailable: enabled.length - candidates.length };
}

/** 取归档条目的正文：读取结果用 `content`，搜索命中用 `snippet`；不可用或空文本返回 null。 */
function archiveContent(item: AgentRecallArchiveItem): string | null {
  if (item.availability !== "available") return null;
  if ("content" in item) return item.content.trim() || null;
  return item.snippet.trim() || null;
}

/**
 * 归档条目 → 候选。不可用条目按传入的 projectId 归属，不信任条目自带的会话归属之外的信息。
 * 排序：`createdAt` 倒序（缺省当 0）→ 会话 id → chunk 序号 → 正文，保证同批输入顺序稳定。
 */
function archiveCandidates(
  projectId: string,
  items: readonly AgentRecallArchiveItem[],
): { candidates: RecallCandidate[]; unavailable: number } {
  const candidates = items
    .map((item) => ({ item, content: archiveContent(item) }))
    .filter(
      (entry): entry is { item: AgentRecallArchiveItem; content: string } => entry.content !== null,
    )
    .sort(
      (left, right) =>
        compareOptionalNumberDescending(
          "createdAt" in left.item ? left.item.createdAt : null,
          "createdAt" in right.item ? right.item.createdAt : null,
        ) ||
        compareText(left.item.sessionId, right.item.sessionId) ||
        left.item.chunkIndex - right.item.chunkIndex ||
        compareText(left.content, right.content),
    )
    .map(
      ({ item, content }): RecallCandidate => ({
        source: "archive",
        sourceId: `${item.sessionId}:${item.chunkIndex}`,
        sourceLabel: `archive:${item.sessionId}:${item.chunkIndex}`,
        scope: { projectId, sessionId: item.sessionId, episodeId: null },
        content,
        provenance: { archiveChunkIndex: item.chunkIndex },
      }),
    );
  return { candidates, unavailable: items.length - candidates.length };
}

/**
 * 把一条候选渲染成注入文本块。首行是 `[RECALL …]` 头，带来源、标签与作用域，
 * 让模型能引用出处、也方便从下游日志反查；scope 值用 JSON.stringify 加引号并转义。
 */
function renderEntry(entry: RecallCandidate): string {
  const scope = [
    `project=${JSON.stringify(entry.scope.projectId)}`,
    entry.scope.sessionId ? `session=${JSON.stringify(entry.scope.sessionId)}` : null,
    entry.scope.episodeId ? `episode=${JSON.stringify(entry.scope.episodeId)}` : null,
  ]
    .filter((value): value is string => value !== null)
    .join(" ");
  return `[RECALL source=${entry.source} label=${JSON.stringify(entry.sourceLabel)} ${scope}]\n${entry.content}`;
}

/** 用 agent 包的分词估算函数做 token 估算：把文本包成一条 system 消息再算，与积木口径一致。 */
function estimateTextTokens(text: string): number {
  if (!text) return 0;
  const message: AgentMessage = { role: "system", content: text };
  return estimateTokens([message]);
}

/** 三个来源的计数都从 0 起，保证输出 `counts` 的键集合固定。 */
function emptyCounts(): Record<AgentRecallSource, AgentRecallSourceCounts> {
  return {
    confirmed_decision: { eligible: 0, included: 0, unavailable: 0, truncated: 0 },
    context_pin: { eligible: 0, included: 0, unavailable: 0, truncated: 0 },
    archive: { eligible: 0, included: 0, unavailable: 0, truncated: 0 },
  };
}

/**
 * 构建每轮只读、确定性的召回上下文。它不改提示词或历史、不做 provider 调用，
 * 也不拿快照或元数据冒充不可用来源的正文。
 *
 * 失败语义：范围或预算不合法、归档归属与项目不符时返回域失败，不返回半成品上下文。
 * 预算：按来源固定顺序（决策 → 钉选 → 归档）逐条试加，加了超预算就跳过该条并计入 `truncated`，
 * 然后继续试后面的条目——即预算紧时先保决策，不会出现「一条放不下后面全丢」。
 */
export function buildAgentRecallContext(
  db: MarkArtLandDb,
  operation: OperationContext,
  input: BuildAgentRecallContextInput,
): DomainResult<AgentRecallContext> {
  const projectId = requiredScopeId(input.projectId, "projectId");
  if (typeof projectId !== "string") return projectId;
  if (operation.projectId?.trim() !== projectId) {
    return domainFailure("invalid_relation", "Recall project does not match operation project");
  }
  const sessionId = requiredScopeId(input.sessionId, "sessionId");
  if (typeof sessionId !== "string") return sessionId;
  const episodeId = input.episodeId?.trim();
  if (input.episodeId !== undefined && !episodeId) {
    return domainFailure("invalid_input", "episodeId must not be blank when provided");
  }
  const tokenBudget = input.tokenBudget ?? DEFAULT_AGENT_RECALL_TOKEN_BUDGET;
  if (!validTokenBudget(tokenBudget)) {
    return domainFailure("invalid_input", "tokenBudget must be a non-negative integer");
  }
  if (input.archive && input.archive.projectId.trim() !== projectId) {
    return domainFailure("invalid_relation", "Archive results do not belong to the recall project");
  }

  const decisions = listConfirmedDecisions(db, operation);
  if (failure(decisions)) return decisions;
  const projectPins = listContextPins(db, operation, { sessionId });
  if (failure(projectPins)) return projectPins;
  const episodePins = episodeId
    ? listContextPins(db, operation, { sessionId, episodeId })
    : domainSuccess<ContextPinView[]>([]);
  if (failure(episodePins)) return episodePins;

  const decisionGroup = confirmedDecisionCandidates(projectId, decisions.value);
  const pinGroup = pinCandidates([...projectPins.value, ...episodePins.value]);
  const archiveGroup = archiveCandidates(projectId, input.archive?.items ?? []);
  const groups: Array<[AgentRecallSource, typeof decisionGroup]> = [
    ["confirmed_decision", decisionGroup],
    ["context_pin", pinGroup],
    ["archive", archiveGroup],
  ];

  const counts = emptyCounts();
  const included: AgentRecallEntry[] = [];
  let text = "";
  for (const [source, group] of groups) {
    counts[source].eligible = group.candidates.length;
    counts[source].unavailable = group.unavailable;
    for (const candidate of group.candidates) {
      const block = renderEntry(candidate);
      const nextText = text ? `${text}\n\n${block}` : block;
      const nextTokens = estimateTextTokens(nextText);
      if (nextTokens > tokenBudget) {
        counts[source].truncated += 1;
        continue;
      }
      text = nextText;
      included.push({ ...candidate, estimatedTokens: estimateTextTokens(block) });
      counts[source].included += 1;
    }
  }

  return domainSuccess({
    scope: { projectId, sessionId, ...(episodeId ? { episodeId } : {}) },
    text,
    entries: included,
    tokenBudget,
    estimatedTokens: estimateTextTokens(text),
    truncatedCount: Object.values(counts).reduce((total, count) => total + count.truncated, 0),
    unavailableCount: Object.values(counts).reduce((total, count) => total + count.unavailable, 0),
    counts,
    archiveState: input.archive ? "provided" : "not_requested",
  });
}
