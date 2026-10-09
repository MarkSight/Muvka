/**
 * 连贯性自动修复的计划与执行 owner（2026-10-09 连贯性确认记忆与自动修复设计 D-03）。
 *
 * 数据通道：`continuityAudit` 的审计结果 → 本模块分类 → 免费结构修复走 `continuityCommands`
 * 既有命令；生成类修复只产出目标清单，由客户端复用既有生成路由派发（模型路由、准入、计费
 * 全部沿用原路径，见设计 D-04）。
 * 不变量：计划是纯读（dry-run）；执行不信任客户端回传的计划，落地前重新计算；本模块不直写
 * 任何表，不创建生成任务，不 import `workers.ts`（避免给 `continuityAudit → … → continuityAdmission`
 * 的依赖链外新增边）。fail-closed：凡是需要「自动择一」或清理无法定位行的问题一律列为需人工，
 * 不替用户猜（冲突绑定、身份歧义、跨项目引用、hash 缺索引等）。
 * 天气/时间/服装/伤势四条不可验证项不进计划：它们无法被「修复」，由确认记忆（ack）通道消化。
 */
import { type MarkArtLandDb, episodeCharacterBindings } from "@markartland/db";
import type {
  ContinuityAck,
  ContinuityAuditCode,
  ContinuityAuditItem,
  ContinuityAuditResult,
  ContinuityObjectKind,
} from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { auditEpisodeContinuity, fingerprintContinuityAudit } from "../continuityAudit";
import { deleteEpisodeCharacterBinding, writeEpisodeContinuityAck } from "./continuityCommands";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";

/** 非空 id 字符串。 */
const IdSchema = z.string().trim().min(1);

/** 免费结构修复动作：不调模型、即时完成；目前只有「删除悬空绑定」一种。 */
export type ContinuityRepairFreeAction = {
  kind: "delete_binding";
  characterAssetId: string;
  /** 触发修复的审计 code，供确认框与报告点名。 */
  sourceCode: ContinuityAuditCode;
};

/** 生成类修复目标：由客户端复用既有生成路由派发（设计 D-04），服务端不建任务。 */
export type ContinuityRepairGenerationAction = {
  kind: "asset" | "derived_asset" | "storyboard" | "video_track";
  id: string;
  sourceCode: ContinuityAuditCode;
};

/** 自动修复输入：项目与分集定位；归属校验在审计与命令层内部做。 */
export const ContinuityAutoRepairInputSchema = z
  .object({
    projectId: IdSchema,
    episodeId: IdSchema,
  })
  .strict();

/** {@link planContinuityAutoRepair} 的入参类型。 */
export type ContinuityAutoRepairInput = z.input<typeof ContinuityAutoRepairInputSchema>;

/** 需人工处理的 finding 投影：只保留定位与码，不透传英文 reason/remediation（面板走 i18n）。 */
export type ContinuityRepairManualItem = {
  code: ContinuityAuditCode;
  status: ContinuityAuditItem["status"];
  shotId?: string;
  trackId?: string;
  objectKind?: ContinuityObjectKind;
  objectId?: string;
};

/** 一次自动修复的完整计划：`fingerprint` 对应计划所依据的审计快照。 */
export type ContinuityRepairPlan = {
  projectId: string;
  episodeId: string;
  fingerprint: string;
  auditStatus: ContinuityAuditResult["status"];
  freeActions: ContinuityRepairFreeAction[];
  generationActions: ContinuityRepairGenerationAction[];
  manualItems: ContinuityRepairManualItem[];
};

/** 单条免费动作的执行结果；`reused` 表示绑定本来就不存在（幂等命中）。 */
export type ContinuityRepairFreeActionResult = {
  kind: "delete_binding";
  characterAssetId: string;
  reused: boolean;
};

/** 执行结果：免费动作逐条结果 + 修复后的确认记忆（供下次生成免弹窗）。 */
export type ContinuityAutoRepairExecution = {
  plan: ContinuityRepairPlan;
  freeActionResults: ContinuityRepairFreeActionResult[];
  failures: { characterAssetId: string; code: string; message: string }[];
  ack: ContinuityAck | null;
};

/**
 * 按审计结果把 finding 分类成「免费修复 / 生成派发 / 需人工」。
 *
 * 判别依据（与审计产生 finding 的位置字段一一对应，改审计时必须同步这里）：
 * - 绑定层悬空 = `continuity_dangling_reference` 且无 `shotId/trackId`（关系层悬空带 `shotId`）；
 * - 缺图按 `object.kind` 分流：分镜 → 重绘分镜图，资产/衍生资产 → 重绘资产图；
 * - `continuity_stale` 按 `shotId`/`trackId` 分流到分镜重绘 / 轨道重生成；
 * - 前驱轨缺产物 → 重生成 `object.id` 指向的前驱轨；
 * - `reference_unavailable` 且 `details.missing === "media"` → 重绘对应来源的图；
 *   `missing === "content_hash"` 无法自动补索引，转人工。
 */
function classifyFindings(
  db: MarkArtLandDb,
  projectId: string,
  episodeId: string,
  audit: ContinuityAuditResult,
): Pick<ContinuityRepairPlan, "freeActions" | "generationActions" | "manualItems"> {
  const freeActions: ContinuityRepairFreeAction[] = [];
  const seenFree = new Set<string>();
  const generationActions: ContinuityRepairGenerationAction[] = [];
  const seenGeneration = new Set<string>();
  const manualItems: ContinuityRepairManualItem[] = [];

  const pushGeneration = (
    kind: ContinuityRepairGenerationAction["kind"],
    id: string,
    sourceCode: ContinuityAuditCode,
  ) => {
    const key = `${kind}:${id}`;
    if (seenGeneration.has(key)) return;
    seenGeneration.add(key);
    generationActions.push({ kind, id, sourceCode });
  };

  for (const item of audit.items) {
    if (item.code === "continuity_dangling_reference" && !item.shotId && !item.trackId) {
      const boundAssetId = item.object?.id;
      if (boundAssetId) {
        // 悬空绑定按「指向哪张图」反查绑定行，删的是坏绑定而不是资产本身；
        // 定位不到绑定行（说明悬空来自关联行或轨道引用）就转人工。
        const rows = db
          .select()
          .from(episodeCharacterBindings)
          .where(
            and(
              eq(episodeCharacterBindings.projectId, projectId),
              eq(episodeCharacterBindings.scriptEpisodeId, episodeId),
              eq(episodeCharacterBindings.boundAssetId, boundAssetId),
            ),
          )
          .all();
        for (const row of rows) {
          const key = row.characterAssetId;
          if (seenFree.has(key)) continue;
          seenFree.add(key);
          freeActions.push({
            kind: "delete_binding",
            characterAssetId: key,
            sourceCode: item.code,
          });
        }
        if (rows.length > 0) continue;
      }
      manualItems.push(manualItemOf(item));
      continue;
    }
    if (item.code === "continuity_missing_image") {
      if (item.object?.kind === "storyboard" && item.shotId) {
        pushGeneration("storyboard", item.shotId, item.code);
        continue;
      }
      if (item.object?.kind === "asset" && item.object.id) {
        pushGeneration("asset", item.object.id, item.code);
        continue;
      }
      if (item.object?.kind === "derived_asset" && item.object.id) {
        pushGeneration("derived_asset", item.object.id, item.code);
        continue;
      }
      manualItems.push(manualItemOf(item));
      continue;
    }
    if (item.code === "continuity_stale") {
      if (item.shotId && item.object?.kind === "storyboard") {
        pushGeneration("storyboard", item.shotId, item.code);
        continue;
      }
      if (item.trackId && item.object?.kind === "video_track") {
        pushGeneration("video_track", item.trackId, item.code);
        continue;
      }
      manualItems.push(manualItemOf(item));
      continue;
    }
    if (
      item.code === "continuity_predecessor_output_missing" &&
      item.object?.kind === "video_track"
    ) {
      pushGeneration("video_track", item.object.id, item.code);
      continue;
    }
    if (item.code === "reference_unavailable") {
      const missing = item.details?.missing;
      const sourceKind = item.details?.sourceKind;
      const sourceId = item.details?.sourceId;
      if (missing === "media" && typeof sourceId === "string" && sourceId) {
        if (sourceKind === "asset") {
          pushGeneration("asset", sourceId, item.code);
          continue;
        }
        if (sourceKind === "derived_asset") {
          pushGeneration("derived_asset", sourceId, item.code);
          continue;
        }
        if (sourceKind === "storyboard_image") {
          pushGeneration("storyboard", sourceId, item.code);
          continue;
        }
      }
      manualItems.push(manualItemOf(item));
      continue;
    }
    // 天气/时间/服装/伤势四条不可验证项与审计自身不可用不进计划（ack 通道消化/无动作可做）。
    if (isUnverifiableAttributeCode(item.code) || item.code === "continuity_audit_unavailable") {
      continue;
    }
    manualItems.push(manualItemOf(item));
  }
  return { freeActions, generationActions, manualItems };
}

/** 四条自由文本不可验证项：无法修复、由确认记忆消化。 */
function isUnverifiableAttributeCode(code: ContinuityAuditCode): boolean {
  return (
    code === "continuity_weather_unverifiable" ||
    code === "continuity_time_unverifiable" ||
    code === "continuity_clothing_unverifiable" ||
    code === "continuity_injury_unverifiable"
  );
}

/** 把 finding 投影成需人工条目，剥离英文 reason/remediation 与 details（面板只按码走 i18n）。 */
function manualItemOf(item: ContinuityAuditItem): ContinuityRepairManualItem {
  return {
    code: item.code,
    status: item.status,
    ...(item.shotId === undefined ? {} : { shotId: item.shotId }),
    ...(item.trackId === undefined ? {} : { trackId: item.trackId }),
    ...(item.object === undefined
      ? {}
      : { objectKind: item.object.kind, objectId: item.object.id }),
  };
}

/**
 * 产出自动修复计划（dry-run，只读）。
 *
 * 审计不可用返回 `continuity_unavailable`：没有可信 finding 就没有可执行的计划，
 * 调用方不得把空计划当成「无需修复」。
 */
export function planContinuityAutoRepair(
  db: MarkArtLandDb,
  input: ContinuityAutoRepairInput,
): DomainResult<ContinuityRepairPlan> {
  const parsed = ContinuityAutoRepairInputSchema.safeParse(input);
  if (!parsed.success) {
    return domainFailure("invalid_input", "Invalid continuity auto-repair input", {
      details: parsed.error.flatten(),
    });
  }
  const audit = auditEpisodeContinuity(db, {
    projectId: parsed.data.projectId,
    episodeId: parsed.data.episodeId,
  });
  if (audit.status === "unavailable") {
    return domainFailure("continuity_unavailable", "Continuity audit is unavailable");
  }
  const classified = classifyFindings(db, parsed.data.projectId, parsed.data.episodeId, audit);
  return domainSuccess({
    projectId: parsed.data.projectId,
    episodeId: parsed.data.episodeId,
    fingerprint: fingerprintContinuityAudit(audit),
    auditStatus: audit.status,
    ...classified,
  });
}

/**
 * 执行自动修复：重新计算计划（不信任客户端回传），逐条执行免费动作，最后按修复后的
 * 实时状态写确认记忆。
 *
 * 修复后的 ack 是用户这次「确认计划」的自然延伸：免费项已消除、生成项已获用户同意派发，
 * 剩余 finding（需人工项 + 四条不可验证项）就是用户在计划里看过并接受的状态，不再重复弹窗。
 * 生成任务由调用方（面板）按 `plan.generationActions` 复用既有生成路由派发；本函数不等待
 * 生成完成——生成完成后 finding 若再变化，指纹失配会自然要求下一次确认。
 * 单条免费动作失败不中断其余动作；失败清单随结果返回，由面板展示。
 */
export function executeContinuityAutoRepair(
  db: MarkArtLandDb,
  context: OperationContext,
  input: ContinuityAutoRepairInput,
): DomainResult<ContinuityAutoRepairExecution> {
  const planned = planContinuityAutoRepair(db, input);
  if (!planned.ok) return planned;
  const plan = planned.value;
  const freeActionResults: ContinuityRepairFreeActionResult[] = [];
  const failures: ContinuityAutoRepairExecution["failures"] = [];
  for (const action of plan.freeActions) {
    const result = deleteEpisodeCharacterBinding(db, context, {
      scriptEpisodeId: plan.episodeId,
      characterAssetId: action.characterAssetId,
    });
    if (result.ok) {
      freeActionResults.push({
        kind: "delete_binding",
        characterAssetId: action.characterAssetId,
        reused: result.reused ?? false,
      });
    } else {
      failures.push({
        characterAssetId: action.characterAssetId,
        code: result.code,
        message: result.message,
      });
    }
  }
  // 修复改变了 finding 集合：ack 必须按执行后的实时审计写，而不是沿用计划时的指纹。
  // 修复后的 ack 是用户这次「确认计划」的自然延伸：免费项已消除、生成项已获用户同意派发，
  // 剩余 finding（需人工项 + 四条不可验证项）就是用户在计划里看过并接受的状态，不再重复弹窗。
  // 生成任务由调用方（面板）按 `plan.generationActions` 复用既有生成路由派发；本函数不等待
  // 生成完成——生成完成后 finding 若再变化，指纹失配会自然要求下一次确认。
  // 修复后审计不可用（极小概率的读模型抖动）就不写 ack：宁可靠下次确认也不留下错误凭据。
  const postAudit = auditEpisodeContinuity(db, {
    projectId: plan.projectId,
    episodeId: plan.episodeId,
  });
  let ack: ContinuityAck | null = null;
  if (postAudit.status !== "unavailable") {
    const ackResult = writeEpisodeContinuityAck(db, context, {
      scriptEpisodeId: plan.episodeId,
      fingerprint: fingerprintContinuityAudit(postAudit),
    });
    ack = ackResult.ok ? ackResult.value : null;
  }
  return domainSuccess({
    plan,
    freeActionResults,
    failures,
    ack,
  });
}
