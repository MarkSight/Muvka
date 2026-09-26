/**
 * 原生音画审批事件的读取口：按请求或项目查 `approval_events` 里的最新审批状态。
 *
 * 数据通道：`apps/web/src/lib/server/approvalHost.ts` 与审批路由追加事件行 → 本模块读状态。
 * 事件是只追加流水，同一个 `requestId` 会有多条（requested / approved / rejected），
 * 读取一律按 `createdAt` 倒序取最新一条，不能假设一行一请求。
 * 审批类别写在 `toolName` 列，与旧的工具审批共用同一列，靠
 * {@link NATIVE_WORKFLOW_APPROVAL_KINDS} 的取值区分。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 * 本文件只读 `approval_events`，注释里也不得出现调用形态的表写入。
 * 现状：2026-09-25 全仓检索未发现调用方，`NativeApprovalEventInput` 也无人引用；
 * 表本身的写入 owner 是 `apps/web/src/lib/server/approvalHost.ts`。
 *
 * @see docs/designs/2026-09-11-原生音画节点制作重塑.md
 */

import { type MarkArtLandDb, approvalEvents } from "@markartland/db";
import { and, desc, eq, gte } from "drizzle-orm";
import type { DomainResult } from "./contracts";
import { domainFailure, domainSuccess } from "./contracts";

// ── 原生音画审批类别 ───────────────────────────────────────────────────────────────

/**
 * 原生音画工作流各阶段的审批类别取值；存进 `approval_events.toolName` 列，
 * 用来把新工作流的审批和旧的工具审批区分开。
 */
export const NATIVE_WORKFLOW_APPROVAL_KINDS = {
  /** 执行原生 H3 FL2VA/Ref2VA 生成前的人工审批。 */
  NATIVE_GENERATION: "native_generation",
  /** 运行音频+视频联合质量评估前的人工审批。 */
  NATIVE_QUALITY_ASSESSMENT: "native_quality_assessment",
  /** 提交原生音画操作图新版本前的人工审批。 */
  NATIVE_GRAPH_COMMIT: "native_graph_commit",
  /** 提交 Seedance 2.5 生成请求前的人工审批。 */
  SEEDANCE_GENERATION: "seedance_generation",
  /** 上传原生生成所需音频参考前的人工审批。 */
  NATIVE_AUDIO_REFERENCE: "native_audio_reference",
  /** 上传带音轨的视频参考前的人工审批。 */
  NATIVE_VIDEO_REFERENCE: "native_video_reference",
} as const;

/** {@link NATIVE_WORKFLOW_APPROVAL_KINDS} 的取值联合，即审批类别 id。 */
export type NativeWorkflowApprovalKind =
  (typeof NATIVE_WORKFLOW_APPROVAL_KINDS)[keyof typeof NATIVE_WORKFLOW_APPROVAL_KINDS];

// ── 审批事件契约 ─────────────────────────────────────────────────────────────────

/** 一条待写审批事件的入参；字段与 `approval_events` 列一一对应。 */
export interface NativeApprovalEventInput {
  requestId: string;
  /** 项目隔离键；读取方必须按它过滤，跨项目请求视为不可见。 */
  projectId: string;
  sessionId: string;
  turnId: string;
  toolCallId: string;
  /** 审批类别放在这一列：取 {@link NativeWorkflowApprovalKind} 的取值之一。 */
  toolName: string;
  /** 操作参数的规范化 JSON 哈希（canonical JSON），用于判断同一请求是否换了参数。 */
  toolArgsHash: string;
  /** 原生工作流的审批类别。 */
  approvalKind: NativeWorkflowApprovalKind;
  /** 这次审批针对的工作流 schema 版本；原生工作流为 2 及以上。 */
  schemaVersion: number;
  /** 发起方标识（用户 id 或 agent 标识），只作审计。 */
  actor: string;
}

// ── 查询 helper ──────────────────────────────────────────────────────────────

/** 审批状态投影；`createdAt` 是事件写入时刻，epoch 毫秒。 */
export interface NativeApprovalStatus {
  requestId: string;
  toolName: string;
  /** `approval_events.status` 原值；本模块只把 `requested` 当作未决。 */
  status: string;
  actor: string;
  /** 拒绝理由；`null` 表示没有填写（批准或未决都可能是 null）。 */
  reason: string | null;
  /** 事件写入时刻，epoch 毫秒。 */
  createdAt: number;
}

/**
 * 查某个原生音画请求的最新审批状态。
 *
 * 只看最近 24 小时内的事件（硬编码窗口）：更早的请求一律当作没有审批记录，
 * 与 `approvalHost` 里 5 分钟的审批有效期是两回事，后者管请求能否落定。
 * 返回 `null` 表示窗口内没有该请求的事件（不是出错）。
 */
export function getNativeOperationApproval(
  db: MarkArtLandDb,
  requestId: string,
): DomainResult<NativeApprovalStatus | null> {
  const events = db
    .select()
    .from(approvalEvents)
    .where(
      and(
        eq(approvalEvents.requestId, requestId),
        gte(approvalEvents.createdAt, Date.now() - 24 * 60 * 60 * 1000),
      ),
    )
    .orderBy(desc(approvalEvents.createdAt))
    .limit(1)
    .all();

  const event = events[0];
  if (!event) return domainSuccess(null);
  return domainSuccess({
    requestId: event.requestId,
    toolName: event.toolName,
    status: event.status,
    actor: event.actor,
    reason: event.reason,
    createdAt: event.createdAt,
  });
}

/**
 * 列出某项目里还没落定的原生音画审批（`status = 'requested'`），按写入时间倒序。
 *
 * 隔离边界：只查传入 `projectId` 的行，项目外的请求不会出现在结果里。
 * `sinceMs` 给出写入时间下界（epoch 毫秒），省略则不设下界。
 * 注意：表里不会自动剔除过期行——审批过期只在有人尝试裁决时才追加 `expired` 终态，
 * 所以结果里的行可能早已过期，调用方不能把「出现在列表里」当作仍可推进的许可。
 */
export function listPendingNativeApprovals(
  db: MarkArtLandDb,
  projectId: string,
  sinceMs?: number,
): NativeApprovalStatus[] {
  const conditions = [
    eq(approvalEvents.projectId, projectId),
    eq(approvalEvents.status, "requested"),
  ];
  if (sinceMs !== undefined) {
    conditions.push(gte(approvalEvents.createdAt, sinceMs));
  }
  return db
    .select()
    .from(approvalEvents)
    .where(and(...conditions))
    .orderBy(desc(approvalEvents.createdAt))
    .all()
    .map((event) => ({
      requestId: event.requestId,
      toolName: event.toolName,
      status: event.status,
      actor: event.actor,
      reason: event.reason,
      createdAt: event.createdAt,
    }));
}

/**
 * 判断一个 `toolName` 是不是原生音画工作流类别（即是否需要走新式审批跟踪）。
 * 只做与 {@link NATIVE_WORKFLOW_APPROVAL_KINDS} 的精确取值比对，不做前缀或别名匹配。
 */
export function isNativeWorkflowApproval(toolName: string): boolean {
  const nativeKinds = new Set<string>(Object.values(NATIVE_WORKFLOW_APPROVAL_KINDS));
  return nativeKinds.has(toolName);
}
