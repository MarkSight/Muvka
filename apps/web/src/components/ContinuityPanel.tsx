"use client";

/**
 * 剧集连续性面板：策略/强制档位的编辑、角色视觉绑定的增删，以及审计结果的展示。
 *
 * 数据通道：两个查询键（`continuity` 与 `continuity-audit`，都按 projectId + episodeId 作用域）；
 * 写操作走同一路由的 PATCH（策略）/ POST（新增绑定）/ DELETE（删除绑定），成功后失效这两个键。
 * 自动修复走 `continuity/auto-repair`（GET 计划 → 确认 → POST 执行免费项），生成类修复按计划清单
 * 复用既有生成路由派发（2026-10-09 连贯性确认记忆与自动修复设计 D-04/D-06），分桶派发逻辑
 * 收在 `continuityPanelActions` 里供测试直接调用。
 * 审计判定与 finding 文案全在服务端，本组件只负责分组展示，不自己推导结论。
 * 边界：绑定目标（资产/衍生资产）目前是手工输入 id，没有选择器；审计的判定规则归服务端 owner。
 * 默认折叠：标题行（整体状态 + 重新审计）之外的内容都在 `details` 里，原始诊断码不进默认视图。
 * 技术详情里同样不露原始码与内部 id：码经 `knownDiagnosticCodeText` / `ui_<code>` 转三语白话，
 * shot / track id 只收进「复制 ID」按钮（`data-copy-id`）；服务端 reason / remediation 收进每条默认折叠的「原文」。
 * 状态集合：任一查询 loading → 加载文案；任一查询 error → 不可用文案；两者都有数据后，按审计 status
 * 分「全部通过」与分组列表两种；绑定为空显示空态。
 * 响应式：策略两列、绑定三列从 `sm` 断点起生效，窄屏堆叠。动画：无。
 * 不变量：保存策略必须带 `expectedVersion`（读到的 `continuity.version`，服务端按它做 compare-and-set），
 * 版本不一致时服务端返回 409：失效 continuity 键拿回最新版本号（否则 staleTime 内重试永远带旧版本，
 * 409 死循环），界面显示版本冲突专用三语文案；本地草稿（策略/档位选择）不自动覆盖，由用户核对后重存。
 */

import {
  buildContinuityRepairReport,
  dispatchContinuityRepairGenerations,
  splitGenerationActions,
} from "@/app/p/[projectId]/production/continuityPanelActions";
import { useConfirm } from "@/components/ConfirmDialog";
import { CopyIdButton } from "@/components/CopyIdButton";
import { api } from "@/lib/api";
import { knownDiagnosticCodeText } from "@/lib/client/diagnosticCodeText";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { continuityFindingLabel, groupContinuityFindings } from "./continuityPresentation";

/** 剧集级连续性策略：手工维护 / 不检查 / 继承上一镜的输出。 */
type Policy = "manual" | "none" | "inherit_previous_output";
/** 审计结果的强制档位：关闭 / 只警告 / 确定性检查直接阻断。 */
type Enforcement = "off" | "warn" | "block_deterministic";
/** 审计状态；`pass` 只出现在整体结果上，单条发现不会是 pass。 */
type AuditStatus = "pass" | "warning" | "unverifiable" | "blocked" | "unavailable";

/** 一条角色视觉绑定：角色资产 → 资产或衍生资产。 */
type Binding = {
  characterAssetId: string;
  boundAssetKind: "asset" | "derived_asset";
  boundAssetId: string;
};

/** 服务端读回的连续性视图；`version` 是剧集行的乐观并发版本号，保存时要原样带回。 */
type Continuity = {
  policy: Policy;
  enforcement: Enforcement;
  version: number;
  /** warn 级警告的确认记忆；null = 从未确认。 */
  ack: { fingerprint: string; enforcement: Enforcement; confirmedAt: number } | null;
  bindings: Binding[];
};

/** 一条审计发现；`status` 不会是 `pass`（pass 只在整体状态上出现）。 */
type AuditItem = {
  code: string;
  status: Exclude<AuditStatus, "pass">;
  shotId?: string;
  trackId?: string;
  reason: string;
  remediation: string;
};

/** 一次审计的整体结果与明细。 */
type Audit = { status: AuditStatus; items: AuditItem[] };

/** 自动修复计划（服务端 dry-run 产出，形状见 `continuityAutoRepair.ts`）。 */
type RepairPlan = {
  fingerprint: string;
  auditStatus: AuditStatus;
  freeActions: { kind: "delete_binding"; characterAssetId: string; sourceCode: string }[];
  generationActions: { kind: string; id: string; sourceCode: string }[];
  manualItems: { code: string; status: string }[];
};

/** 自动修复执行结果：免费动作逐条结果、失败清单与修复后的确认记忆。 */
type RepairExecution = {
  plan: RepairPlan;
  freeActionResults: { kind: string; characterAssetId: string; reused: boolean }[];
  failures: { characterAssetId: string; code: string; message: string }[];
  ack: { fingerprint: string; enforcement: string; confirmedAt: number } | null;
};

/** 状态到配色的映射；key 必须覆盖 `AuditStatus`，新增状态两处都要补。 */
const STATUS_CLASS: Record<AuditStatus, string> = {
  pass: "bg-status-success-soft text-status-success-fg",
  warning: "bg-status-warning-soft text-status-warning-fg",
  unverifiable: "bg-status-awaiting-soft text-status-awaiting-fg",
  blocked: "bg-status-danger-soft text-status-danger-fg",
  unavailable: "bg-chip text-fg-muted",
};

/** 状态到字典键的映射；与 `STATUS_CLASS` 同一组 key，漏一个会有类型错误。 */
const STATUS_LABEL: Record<AuditStatus, keyof Dict> = {
  pass: "continuityStatusPass",
  warning: "continuityStatusWarning",
  unverifiable: "continuityStatusUnverifiable",
  blocked: "continuityStatusBlocked",
  unavailable: "continuityStatusUnavailable",
};

/**
 * 一条发现的服务端自由文本（reason / remediation，语种不受界面语言控制）：默认折叠在「原文」后面，
 * 点开才渲染，zh / ja 正文里就不会夹英文。没有按码登记的本地化修复词条，所以不单独显示修复行。
 */
function FindingOriginalText({ reason, remediation }: { reason: string; remediation: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-1">
      <button
        type="button"
        className="btn-ghost btn-xs"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {t.deliveryGateOriginalText}
      </button>
      {open && (
        <div className="break-words text-fg-muted">
          <p>{reason}</p>
          <p>
            {t.continuityRemediationLabel}: {remediation}
          </p>
        </div>
      )}
    </div>
  );
}

/**
 * 剧集连续性面板本体，挂在制作页里。
 *
 * 读写都交回服务端的 owner（读投影、写命令），本组件只呈现结果；local state 仅是编辑草稿（策略、
 * 档位、绑定输入框），不是数据的第二份来源。
 * 查询成功后把策略/档位回填到本地草稿，但编辑中（`isEditing`）不回填，避免把用户正在改的选择冲掉。
 */
export function ContinuityPanel({
  projectId,
  episodeId,
}: { projectId: string; episodeId: string }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const key = ["continuity", projectId, episodeId] as const;
  const auditKey = ["continuity-audit", projectId, episodeId] as const;
  const [isEditing, setIsEditing] = useState(false);
  const [policy, setPolicy] = useState<Policy>("manual");
  const [enforcement, setEnforcement] = useState<Enforcement>("warn");
  const [characterAssetId, setCharacterAssetId] = useState("");
  const [boundAssetId, setBoundAssetId] = useState("");
  const [boundAssetKind, setBoundAssetKind] = useState<Binding["boundAssetKind"]>("asset");
  const [repairReport, setRepairReport] = useState<string | null>(null);

  const continuity = useQuery({
    queryKey: key,
    queryFn: () =>
      api<{ continuity: Continuity }>(
        `/api/projects/${projectId}/episodes/${episodeId}/continuity`,
      ),
  });
  const audit = useQuery({
    queryKey: auditKey,
    queryFn: () =>
      api<{ audit: Audit }>(`/api/projects/${projectId}/episodes/${episodeId}/continuity/audit`),
  });

  useEffect(() => {
    // 编辑中不回填：用户的草稿优先，等保存成功（或重新挂载）再以服务端为准。
    if (!continuity.data || isEditing) return;
    setPolicy(continuity.data.continuity.policy);
    setEnforcement(continuity.data.continuity.enforcement);
  }, [continuity.data, isEditing]);

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: key });
    queryClient.invalidateQueries({ queryKey: auditKey });
  };
  const saveSettings = useMutation({
    // expectedVersion 用当前读到的版本号，服务端按它做 compare-and-set；没读到数据时给 0，与库里
    // 版本不一致就返回 409，不会静默覆盖别的会话刚写入的内容。
    mutationFn: () =>
      api(`/api/projects/${projectId}/episodes/${episodeId}/continuity`, {
        method: "PATCH",
        json: { policy, enforcement, expectedVersion: continuity.data?.continuity.version ?? 0 },
      }),
    onSuccess: () => {
      setIsEditing(false);
      refresh();
    },
    onError: (error) => {
      if (error instanceof Error && error.message === "version_conflict") {
        // 409 = 策略在别的会话被更新。失效本键拿回最新版本号，重试才不会一直带旧 expectedVersion；
        // 本地草稿不自动覆盖（编辑中不回填由上方 useEffect 保证），用户核对后再保存。
        queryClient.invalidateQueries({ queryKey: key });
      }
    },
  });
  const createBinding = useMutation({
    // 绑定写入是 upsert（同「剧集 + 角色」一行），所以重复提交不会产生第二行；成功后清空输入框。
    mutationFn: () =>
      api(`/api/projects/${projectId}/episodes/${episodeId}/continuity`, {
        method: "POST",
        json: { characterAssetId, boundAssetKind, boundAssetId },
      }),
    onSuccess: () => {
      setCharacterAssetId("");
      setBoundAssetId("");
      refresh();
    },
  });
  const deleteBinding = useMutation({
    // request 方法 DELETE 也带 JSON body（路由按 DeleteBindingBody 解析）；删不存在的绑定算成功。
    mutationFn: (id: string) =>
      api(`/api/projects/${projectId}/episodes/${episodeId}/continuity`, {
        method: "DELETE",
        json: { characterAssetId: id },
      }),
    onSuccess: refresh,
  });
  // 自动修复编排（设计 D-06）：GET 计划 → 确认框（免费修复 N 项 / 派发生成 M 项 / 需人工 K 项）
  // → POST 执行免费项 → 按 plan.generationActions 复用既有生成路由派发生成 → 失效查询并展示报告。
  // 生成派发失败只计数不中断：一类模型没配不该挡住其余修复结果展示。
  const executeRepair = useMutation({
    mutationFn: async () => {
      const path = `/api/projects/${projectId}/episodes/${episodeId}/continuity/auto-repair`;
      const { plan } = await api<{ plan: RepairPlan }>(path);
      if (plan.freeActions.length === 0 && plan.generationActions.length === 0) {
        setRepairReport(t.continuityAutoRepairNothingToFix);
        return;
      }
      const approved = await confirm({
        title: t.continuityAutoRepairPlanTitle,
        message: interpolateMessage(t.continuityAutoRepairPlanBody, {
          freeCount: plan.freeActions.length,
          generationCount: plan.generationActions.length,
          manualCount: plan.manualItems.length,
        }),
        confirmLabel: t.continuityAutoRepairConfirmAction,
        destructive: plan.freeActions.length > 0,
      });
      if (!approved) return;
      const { execution } = await api<{ execution: RepairExecution }>(path, {
        method: "POST",
        json: { confirmed: true },
      });
      const dispatchResult = await dispatchContinuityRepairGenerations(
        projectId,
        splitGenerationActions(execution.plan.generationActions),
        api,
      );
      setRepairReport(buildContinuityRepairReport(execution, dispatchResult, t));
    },
    onSuccess: refresh,
    onError: () => setRepairReport(t.continuityAutoRepairFailed),
  });

  // 先判 loading 再判 error：两个查询都就绪前不渲染半个面板。
  if (continuity.isLoading || audit.isLoading)
    return <div className="panel p-3 text-13 text-fg-subtle">{t.continuityLoading}</div>;
  if (continuity.isError || audit.isError) {
    return <div className="panel p-3 text-13 text-status-danger-fg">{t.continuityUnavailable}</div>;
  }

  const data = continuity.data?.continuity;
  const result = audit.data?.audit;
  if (!data || !result) return null;
  // 保存撞上 409 时用版本冲突的专用可行动文案；其余失败仍显示通用操作失败。
  const saveVersionConflict =
    saveSettings.error instanceof Error && saveSettings.error.message === "version_conflict";
  // 与读到的值比较：没改动时保存按钮禁用，避免无意义写入（服务端对「两个字段都没变」也只是回读）。
  const isDirty = policy !== data.policy || enforcement !== data.enforcement;

  return (
    <section className="panel space-y-4 p-3" aria-label={t.continuityPanelAria}>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto text-14 font-medium text-fg-heading">{t.continuityTitle}</h2>
        <span className={`chip ${STATUS_CLASS[result.status]}`}>
          {t[STATUS_LABEL[result.status]]}
        </span>
        {data.ack && (
          <span className="chip bg-status-success-soft text-status-success-fg">
            {t.continuityAckConfirmed}
          </span>
        )}
        <button
          type="button"
          className="btn-ghost"
          onClick={() => queryClient.invalidateQueries({ queryKey: auditKey })}
        >
          {t.continuityRunAuditAgain}
        </button>
      </div>

      {/* 默认折叠：外面只留标题与整体状态，策略、绑定与审计明细（含原始码）都在展开区里 */}
      <details data-continuity-collapsed="true">
        <summary className="cursor-pointer text-12 text-fg-muted">
          {t.visualContinuityAdvanced}
        </summary>
        <div className="mt-3 space-y-4">
          <div className="space-y-2 border-t border-line pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="btn-outline btn-sm"
                disabled={executeRepair.isPending}
                onClick={() => executeRepair.mutate()}
              >
                {t.continuityAutoRepair}
              </button>
              {executeRepair.isPending && (
                <span className="text-12 text-fg-muted">{t.continuityAutoRepairRunning}</span>
              )}
            </div>
            {repairReport && <output className="text-12 text-fg-muted">{repairReport}</output>}
          </div>
          {(saveSettings.isError || createBinding.isError || deleteBinding.isError) && (
            <p role="alert" className="text-13 text-status-danger-fg">
              {saveVersionConflict ? t.versionConflict : t.operationFailed}
            </p>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1 text-12 text-fg-muted">
              {t.continuityEpisodePolicy}
              <select
                className="input w-full"
                value={policy}
                onChange={(event) => {
                  setIsEditing(true);
                  setPolicy(event.target.value as Policy);
                }}
              >
                <option value="manual">{t.continuityPolicyManual}</option>
                <option value="none">{t.continuityPolicyNone}</option>
                <option value="inherit_previous_output">
                  {t.continuityPolicyInheritPreviousOutput}
                </option>
              </select>
            </label>
            <label className="space-y-1 text-12 text-fg-muted">
              {t.continuityAuditEnforcement}
              <select
                className="input w-full"
                value={enforcement}
                onChange={(event) => {
                  setIsEditing(true);
                  setEnforcement(event.target.value as Enforcement);
                }}
              >
                <option value="off">{t.continuityEnforcementOff}</option>
                <option value="warn">{t.continuityEnforcementWarn}</option>
                <option value="block_deterministic">
                  {t.continuityEnforcementBlockDeterministic}
                </option>
              </select>
            </label>
          </div>
          <button
            type="button"
            className="btn"
            disabled={!isDirty || saveSettings.isPending}
            onClick={() => saveSettings.mutate()}
          >
            {t.continuitySavePolicy}
          </button>

          <div className="space-y-2 border-t border-line pt-3">
            <h3 className="text-14 font-medium text-fg-heading">{t.continuityCharacterBindings}</h3>
            {data.bindings.length === 0 ? (
              <p className="text-12 text-fg-subtle">{t.continuityNoCharacterBindings}</p>
            ) : (
              data.bindings.map((binding) => (
                <div
                  key={binding.characterAssetId}
                  className="flex items-center gap-2 text-12 text-fg-muted"
                >
                  <span className="truncate">
                    {binding.characterAssetId} → {binding.boundAssetKind}:{binding.boundAssetId}
                  </span>
                  <button
                    type="button"
                    className="btn-ghost ml-auto text-status-danger-fg"
                    disabled={deleteBinding.isPending}
                    onClick={async () => {
                      // 删绑定是破坏性动作：确认后才发请求，取消则什么都不做。
                      if (
                        await confirm({
                          title: t.continuityRemoveBindingTitle,
                          message: t.continuityRemoveBindingMessage,
                          confirmLabel: t.continuityRemoveBindingAction,
                          destructive: true,
                        })
                      )
                        deleteBinding.mutate(binding.characterAssetId);
                    }}
                  >
                    {t.continuityRemoveBindingAction}
                  </button>
                </div>
              ))
            )}
            <div className="grid gap-2 sm:grid-cols-3">
              <input
                className="input"
                value={characterAssetId}
                onChange={(event) => setCharacterAssetId(event.target.value)}
                placeholder={t.continuityCharacterAssetIdPlaceholder}
              />
              <select
                className="input"
                value={boundAssetKind}
                onChange={(event) =>
                  setBoundAssetKind(event.target.value as Binding["boundAssetKind"])
                }
              >
                <option value="asset">{t.continuityBaseAsset}</option>
                <option value="derived_asset">{t.continuityDerivedAsset}</option>
              </select>
              <input
                className="input"
                value={boundAssetId}
                onChange={(event) => setBoundAssetId(event.target.value)}
                placeholder={t.continuityBoundAssetIdPlaceholder}
              />
            </div>
            <button
              type="button"
              className="btn-ghost"
              disabled={!characterAssetId.trim() || !boundAssetId.trim() || createBinding.isPending}
              onClick={() => createBinding.mutate()}
            >
              {t.continuitySaveBinding}
            </button>
          </div>

          <div className="space-y-2 border-t border-line pt-3">
            <h3 className="text-14 font-medium text-fg-heading">{t.continuityAuditFindings}</h3>
            {result.status === "pass" ? (
              <p className="text-12 text-status-success-fg">{t.continuityAllChecksPassed}</p>
            ) : (
              // 同 code + 同 status 的发现合成一组，只显示组标题与影响对象数，明细在展开区里。
              groupContinuityFindings(result.items).map(({ key, item, items }) => (
                <div key={key} className="rounded-lg border border-line p-2 text-12">
                  <div className="flex items-center gap-2">
                    <span className={`chip ${STATUS_CLASS[item.status]}`}>
                      {t[STATUS_LABEL[item.status]]}
                    </span>
                    <span className="text-fg-muted">
                      {t.uiContinuityObjects}: {items.length}
                    </span>
                  </div>
                  <p className="mt-1 text-fg">{continuityFindingLabel(t, item.code)}</p>
                  <details className="mt-2">
                    <summary className="cursor-pointer text-fg-muted">
                      {t.uiTechnicalDetails}
                    </summary>
                    <ul className="mt-2 max-h-48 space-y-2 overflow-y-auto break-words">
                      {items.map((finding, index) => (
                        <li key={`${finding.shotId ?? ""}:${finding.trackId ?? ""}:${index}`}>
                          {/* 无主体 id 的单对象发现（天气 / 时间 / 服装 / 受伤）：第一行只会重复组标题，且没有可复制的 id，整行不渲染 */}
                          {(finding.shotId ?? finding.trackId) ? (
                            <span className="flex flex-wrap items-center gap-2">
                              <span className="text-fg">
                                {knownDiagnosticCodeText(finding.code, t) ??
                                  continuityFindingLabel(t, finding.code)}
                              </span>
                              <CopyIdButton id={(finding.shotId ?? finding.trackId) as string} />
                            </span>
                          ) : null}
                          <FindingOriginalText
                            reason={finding.reason}
                            remediation={finding.remediation}
                          />
                        </li>
                      ))}
                    </ul>
                  </details>
                </div>
              ))
            )}
          </div>
        </div>
      </details>
      {dialog}
    </section>
  );
}
