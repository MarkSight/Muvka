/**
 * 生成提交的「连贯性需确认 → 弹框 → 落确认记忆 → 带 `confirmed: true` 重提一次」客户端编排。
 *
 * 数据通道：各生成入口（制作页资产区 / 资产页 / 资产卡 / 画布 / 资产引用面板 / 视觉连贯性面板）
 * 把提交包成 `submit(confirmed)` 交给本模块 → 本模块决定要不要弹确认框 → 用户确认后按分集写
 * `POST …/continuity/ack` 并重提。
 * 边界：只按码组装本地化原因，不推导准入、不写库。目标级记忆在 confirmed 重提时由服务端保存，
 * 本模块另保留既有分集 ack；准入判定与确认记忆的指纹语义在服务端
 * （`continuityAdmission` / `continuityAudit`），本模块只做客户端编排。
 * 不变量：
 *   1. 只在失败项里确实有 `continuity_confirmation_required` 且用户点了确认时才重提，且只重提一次。
 *   2. 分集 id 只取自失败项 `details.episodeId`，不从当前页面或项目猜；资产生成是项目级的，
 *      `details.episodeId` 为 null 时不写分集 ack；目标记忆由服务端在重提时保存。
 * 同构：与 `app/p/[projectId]/production/continuityPanelActions.ts` 的
 * `retryContinuityConfirmationFailures` 同一口径（那是视频轨的旧版，按 `trackId` 重提）；
 * 两者都在改时同步。
 *
 * @see docs/designs/2026-10-09-连贯性确认记忆与自动修复.md（D-02）
 */
import { api } from "@/lib/api";
import type { Dict } from "@/lib/i18n/dictionaries";
import { knownDiagnosticCodeText } from "./diagnosticCodeText";
import type { TaskSubmissionFailure } from "./taskSubmission";

/** 确认弹框的两段文案：正文用 `t.continuityConfirmBody`，主按钮按设计规范带宾语。 */
export type ContinuityConfirmText = {
  message: string;
  confirmLabel: string;
  dictionary: Dict;
};

/**
 * 用户在确认弹框点了确认之后落一次确认记忆（设计 D-02）。
 *
 * 服务端实时重算审计指纹并连同当前档位落库，请求体刻意为空，客户端传什么都不参与判定。
 * 失败被刻意吞掉：确认记忆只影响「下次是否重复弹窗」，不该打断用户已经在进行的生成重提。
 */
export async function acknowledgeEpisodeContinuity(
  projectId: string,
  episodeId: string,
): Promise<void> {
  try {
    await api(`/api/projects/${projectId}/episodes/${episodeId}/continuity/ack`, {
      method: "POST",
    });
  } catch {
    // 刻意忽略：见上。
  }
}

/**
 * 从失败项里取「需要连贯性确认」的分集 id，去重后排序。
 *
 * 资产生成是项目级的，入口自己不知道目标属于哪一集，所以分集只能从准入结果里读——服务端把
 * `details.episodeId` 随 409 的失败项带回。缺该字段的失败项按「无处可写确认记忆」跳过：
 * 猜一个分集去写会污染别的分集的确认记忆。
 */
export function continuityConfirmationEpisodeIds(
  failures: ReadonlyArray<TaskSubmissionFailure>,
): string[] {
  const ids = new Set<string>();
  for (const failure of failures) {
    if (failure.code !== "continuity_confirmation_required") continue;
    const episodeId = failure.details?.episodeId;
    if (typeof episodeId === "string" && episodeId.trim() !== "") ids.add(episodeId);
  }
  return [...ids].sort();
}

/**
 * 跑一次「需要确认就先确认再重提」的提交。
 *
 * `submit(confirmed)` 返回该次提交的失败项：入口自己负责把响应体或异常归一成失败数组，
 * 本函数不读网络也不解析 HTTP。没有需要确认的失败项时原样返回首次结果；用户取消时不重提，
 * 调用方照常展示首次的失败文案。
 *
 * 弹框的判定是「有没有 `continuity_confirmation_required` 失败项」，不是「有没有分集可写记忆」：
 * 资产生成是项目级的，准入结果里 `details.episodeId` 为 null，这类确认没有分集记忆可写，但确认框与
 * `confirmed: true` 重提照旧要走，否则生成会被一句错误文案卡死。分集 ack 只对带 `episodeId` 的失败项
 * 写；无分集的目标记忆由服务端在 confirmed 重提时保存。写记忆失败只影响「下次是否重复弹窗」，不该挡住用户已经在进行的重提，
 * 所以由注入的 `acknowledge` 自己吞异常。
 *
 * 返回 `retried` 供调用方决定用哪一次的结果覆盖展示。
 */
export async function submitWithContinuityConfirmation(
  submit: (confirmed: boolean) => Promise<TaskSubmissionFailure[]>,
  confirm: (text: ContinuityConfirmText) => Promise<boolean>,
  text: ContinuityConfirmText,
  acknowledge: (episodeId: string) => void,
): Promise<{ failures: TaskSubmissionFailure[]; retried: boolean }> {
  const first = await submit(false);
  const needsConfirmation = first.some(
    (failure) => failure.code === "continuity_confirmation_required",
  );
  if (!needsConfirmation) return { failures: first, retried: false };
  if (!(await confirm(continuityConfirmationText(first, text))))
    return { failures: first, retried: false };
  for (const episodeId of continuityConfirmationEpisodeIds(first)) acknowledge(episodeId);
  return { failures: await submit(true), retried: true };
}

/** 从三类生成响应中提取全部原因，按当前语言展示；未知码不泄露原文或内部 id。 */
export function continuityConfirmationText(
  failures: ReadonlyArray<TaskSubmissionFailure>,
  text: ContinuityConfirmText,
): ContinuityConfirmText {
  const t = text.dictionary;
  const lines = new Set<string>();
  for (const failure of failures) {
    if (failure.code !== "continuity_confirmation_required") continue;
    const nested = record(failure.admission);
    const details = record(failure.details) ?? record(nested?.details);
    const warnings = Array.isArray(details?.confirmationWarnings)
      ? details.confirmationWarnings
      : [details?.dominantAuditItem ?? { code: details?.code, details }];
    for (const warning of warnings) {
      const item = record(warning);
      const facts = record(item?.details);
      const code =
        typeof facts?.identityPolicyFailure === "string" ? facts.identityPolicyFailure : item?.code;
      let label: string;
      if (facts?.gateStatus === "unavailable") label = t.continuityConfirmGateUnavailable;
      else if (facts?.gateStatus === "warn") label = t.continuityConfirmGateWarning;
      else
        label =
          typeof code === "string"
            ? ((t as Record<string, string>)[`ui_${code}`] ??
              knownDiagnosticCodeText(code, t) ??
              (t as Record<string, string>)[`continuityError_${code}`] ??
              t.uiContinuityUnknown)
            : t.uiContinuityUnknown;
      const name = typeof failure.name === "string" ? failure.name.trim() : "";
      lines.add(`• ${name ? `${name}: ` : ""}${label}`);
    }
  }
  if (lines.size === 0) lines.add(`• ${t.uiContinuityUnknown}`);
  return {
    ...text,
    message: [text.message, [...lines].join("\n"), t.continuityConfirmRemember].join("\n\n"),
  };
}

/** 错误详情是接口输入；只读取对象字段，不解析自由文本。 */
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
