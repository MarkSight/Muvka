"use client";

/**
 * 制作页的视觉一致性面板（T-E06-F03-036）：每个目标一张卡，展示连续性 owner 已经算好的判定。
 *
 * 数据通道：`GET /api/projects/:projectId/visual-continuity?kind=&id=`（读模型见
 * `@/lib/server/visualContinuityView`，本组件只透传它的字段）→ 本面板渲染；写动作各自打所属 owner 的
 * 路由（资产生成、分镜生成、轨道生成、候选选择）。
 * 边界：不自己算哈希、相似度、容量或 gate 结论，也不自动重生成；只把 owner 的结论摆出来。
 * null 语义按读模型：`sent` 为 null 表示候选没有可读快照（不是「没发引用」），空数组才是发过请求但没引用；
 * `contentHash` 为 null 表示读不出正文哈希；`stale` 为 null 表示这次没做失效比较；`effectiveCandidateId`
 * 为 null 表示这个目标一条候选都没有。
 * 不变量：失败的候选照样显示，不会因为选了别的候选被藏起来；被
 * `apps/web/src/components/production/productionSurface.tokens.test.ts` 按源码文本扫描——不得出现
 * Tailwind 原色类、hex/rgb 颜色字面量、任意值字号、非法圆角档、禁用字重与未登记阴影，替换按钮是普通动作，
 * 与保持按钮同为 `btn btn-secondary btn-xs`（D-033：状态色不用于按钮，`btn-danger` 只给确认删除）。
 */

import { useConfirm } from "@/components/ConfirmDialog";
import { CopyIdButton } from "@/components/CopyIdButton";
import { api, requestJson } from "@/lib/api";
import {
  acknowledgeEpisodeContinuity,
  submitWithContinuityConfirmation,
} from "@/lib/client/continuityConfirm";
import { openSettings } from "@/lib/client/openSettings";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import type { TaskSubmissionFailure } from "@/lib/client/taskSubmission";
import { useI18n } from "@/lib/i18n/provider";
import type {
  VisualContinuityCandidateView,
  VisualContinuityCarrierView,
  VisualContinuityItemView,
  VisualContinuityTargetKind,
} from "@/lib/server/visualContinuityView";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  CARRIER_CHIP_CLASS,
  GATE_CHIP_CLASS,
  STALE_CHIP_CLASS,
  SUMMARY_CHIP_CLASS,
  candidateModeText,
  candidateStateText,
  carrierLabelName,
  codeText,
  gateStatusLabelName,
  humanCodeText,
  materialRoleText,
  regenerationReasonText,
  selectionLabelName,
  shortFingerprint,
  staleStatusLabelName,
  subjectNameText,
  summarizeVisualContinuity,
  targetKindText,
  visualContinuityText,
} from "./visualContinuityPresentation";

/**
 * 阻断 / 历史原因的展示：码走三语白话（原码只留 `data-code`），没有词条时说「已记录原因」；
 * detail 是服务端自由文本（语种不受界面控制），默认折叠在「原文」后面，点开才渲染。
 */
function ReasonText({ code, detail }: { code: string; detail?: string | null }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const original = detail?.trim();
  return (
    <>
      <span className="break-all" data-code={code}>
        {humanCodeText(t, code) ?? t.deliveryGateReasonRecorded}
      </span>
      {original && (
        <span className="block">
          <button
            type="button"
            className="btn-ghost btn-xs"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
          >
            {t.deliveryGateOriginalText}
          </button>
          {open && <span className="block break-words text-fg-muted">{original}</span>}
        </span>
      )}
    </>
  );
}

/** 一个写动作的结果；不抛异常，失败时带稳定码交给卡片展示。 */
export interface VisualContinuityActionOutcome {
  ok: boolean;
  /** 失败时的稳定服务端码（409 的响应体会带）；成功时没有。 */
  code?: string;
  message?: string;
  /** 逐条失败项（准入类 409 会带）；连贯性确认要靠里面的 `details.episodeId` 定位分集。 */
  failures?: TaskSubmissionFailure[];
}

/** 卡片能发的四个写动作；具体打到哪个 owner 路由由 `actionsFor` 决定。 */
export interface VisualContinuityActions {
  /** 保持身份重生成（只对资产 / 派生资产）。 */
  preserveIdentity(): Promise<VisualContinuityActionOutcome>;
  /** 换身份重生成；必须带上用户看到的那个生效候选 id，服务端据此拒绝对已过期页面的操作。 */
  replaceIdentity(expectedSelectedCandidateId: string): Promise<VisualContinuityActionOutcome>;
  /** 按目标类型重生成（资产 / 分镜 / 轨道）。 */
  regenerate(): Promise<VisualContinuityActionOutcome>;
  /** 选候选；`confirmed` 为真表示用户已确认视觉 gate 的告警。 */
  selectCandidate(
    candidateId: string,
    options: { confirmed: boolean },
  ): Promise<VisualContinuityActionOutcome>;
}

/** 动作会因「身份」分叉的两种目标；分镜与轨道只有重生成。 */
const ASSET_KINDS: ReadonlySet<VisualContinuityTargetKind> = new Set(["asset", "derived_asset"]);

/** 主体 id → 资产名的目录；制作页按已加载的资产清单传入。 */
export type VisualContinuityAssetNames = ReadonlyMap<string, string>;

/**
 * 一条材料载体行：材料身份与角色、负责的主体、真正发出去的引用与降级原因。
 *
 * `sent` 为 null 时不渲染发送信息；`reduced` 且快照没记原因时退回稳定码
 * `reduction_reason_unrecorded`，不编文案。
 */
function CarrierRow({
  carrier,
  assetNames,
}: {
  carrier: VisualContinuityCarrierView;
  assetNames?: VisualContinuityAssetNames;
}) {
  const { t } = useI18n();
  const sent = carrier.sent;
  return (
    <li
      className="flex flex-wrap items-center gap-x-2 gap-y-1 break-words text-12 text-fg"
      data-carrier={carrier.carrier}
      data-required={carrier.required ? "true" : "false"}
      data-material-id={carrier.materialId}
    >
      <span className={`chip ${CARRIER_CHIP_CLASS[carrier.carrier]}`}>
        {visualContinuityText(t, carrierLabelName(carrier.carrier))}
      </span>
      <span className="text-fg-subtle">
        {visualContinuityText(t, carrier.required ? "required" : "optional")}
      </span>
      <span className="text-fg-subtle">{materialRoleText(t, carrier.semanticRole)}</span>
      <CopyIdButton id={carrier.materialId} />
      <span>
        {visualContinuityText(t, "subjects")}:{" "}
        {carrier.subjectIds.length > 0
          ? carrier.subjectIds.map((id) => subjectNameText(t, id, assetNames)).join(", ")
          : "—"}
      </span>
      {sent && (
        <span className="text-fg-muted" data-provider-role={sent.providerRole ?? undefined}>
          {visualContinuityText(t, "carrier")}: {materialRoleText(t, sent.semanticRole)}
          {/* 十六进制指纹不是用户语言，只留 data 属性供排障 */}
          <span hidden data-fingerprint={shortFingerprint(sent.contentHash) ?? undefined} />
        </span>
      )}
      {carrier.reduced && (
        <span className="text-status-warning-fg">
          {codeText(t, carrier.reductionReason ?? "reduction_reason_unrecorded")}
        </span>
      )}
    </li>
  );
}

/**
 * 一条候选行：gate 状态、状态与选中许可、指纹、系统给的码，以及不可选时的原因。
 *
 * 不可选只禁用按钮并把原因显示在行下方，候选本身照常留在列表里；`confirmation_required` 不算不可选，
 * 走确认后再选中。
 */
function CandidateRow({
  candidate,
  index,
  disabled,
  pending,
  onSelect,
}: {
  candidate: VisualContinuityCandidateView;
  /** 候选在列表里的序号（从 1 起）：可见文字用序号，不露候选 id。 */
  index: number;
  disabled: boolean;
  pending: boolean;
  onSelect: () => void;
}) {
  const { t } = useI18n();
  const blocked = candidate.selection === "blocked" || candidate.selection === "already_selected";
  // blocked 只用来禁用按钮与说明原因；confirmation_required 先确认，不算 blocked
  return (
    <li
      className="flex flex-wrap items-center gap-x-2 gap-y-1 break-words border-t border-line py-1 text-12 text-fg first:border-t-0"
      data-candidate-id={candidate.candidateId}
      data-selection={candidate.selection}
    >
      <span className={`chip ${GATE_CHIP_CLASS[candidate.gateStatus]}`}>
        {visualContinuityText(t, gateStatusLabelName(candidate.gateStatus))}
      </span>
      <span className="text-fg">
        {t.visualContinuityCandidate} {index}
      </span>
      <CopyIdButton id={candidate.candidateId} />
      <span className="text-fg-subtle">{candidateStateText(t, candidate.state)}</span>
      <span className="text-fg-subtle">
        {visualContinuityText(t, selectionLabelName(candidate.selection))}
      </span>
      {candidate.mode && (
        <span className="text-fg-subtle">{candidateModeText(t, candidate.mode)}</span>
      )}
      {candidate.sentCarrierCount !== null && (
        <span className="text-fg-subtle">
          {t.visualContinuityCandidateSentCount.replace(
            "{count}",
            String(candidate.sentCarrierCount),
          )}
        </span>
      )}
      {/* 十六进制指纹不是用户语言，只留 data 属性供排障 */}
      <span
        hidden
        data-fingerprint={shortFingerprint(candidate.expectedFingerprint) ?? undefined}
      />
      {candidate.codes.length > 0 && (
        <span className="flex flex-wrap gap-1">
          {candidate.codes.map((code) => (
            <code key={code} data-code={code} className="text-fg-muted">
              {codeText(t, code)}
            </code>
          ))}
        </span>
      )}
      <button
        type="button"
        className="btn-ghost btn-xs ml-auto"
        disabled={disabled || blocked || pending}
        aria-label={`${visualContinuityText(t, "selectCandidate")} ${index}`}
        onClick={onSelect}
      >
        {visualContinuityText(t, "selectCandidate")}
      </button>
      {blocked && (
        <p
          className="w-full text-12 text-status-danger-fg"
          data-select-blocked={candidate.selection}
        >
          {visualContinuityText(t, "selectionBlocked")}
        </p>
      )}
    </li>
  );
}

/** 一个目标卡片：资产、派生资产、分镜行或视频轨。 */
export function VisualContinuityItemCard({
  item,
  actions,
  assetNames,
}: {
  item: VisualContinuityItemView;
  actions: VisualContinuityActions;
  assetNames?: VisualContinuityAssetNames;
}) {
  const { t } = useI18n();
  const { confirm, dialog } = useConfirm();
  const [outcome, setOutcome] = useState<VisualContinuityActionOutcome | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const headingId = `visual-continuity-${item.targetKind}-${item.targetId}`;

  const run = async (tag: string, action: () => Promise<VisualContinuityActionOutcome>) => {
    // 同一时刻只跑一个动作：pending 非空时按钮全禁用；无论成败都清掉 pending
    setPending(tag);
    setOutcome(null);
    try {
      setOutcome(await action());
    } finally {
      setPending(null);
    }
  };

  const isAsset = ASSET_KINDS.has(item.targetKind);
  const canReplace = isAsset && item.effectiveCandidateId !== null;

  const onPreserve = () => run("preserve", () => actions.preserveIdentity());
  const onReplace = async () => {
    const expected = item.effectiveCandidateId;
    if (!expected) return;
    // 换身份是破坏性动作（服务端也要求 confirmed）：必须确认，并把生效候选 id 一并做过期校验
    const accepted = await confirm({
      title: visualContinuityText(t, "replaceConfirmTitle"),
      message: `${visualContinuityText(t, "replaceConfirmMessage")}\n${item.label} · ${expected}`,
      destructive: true,
    });
    if (!accepted) return;
    await run("replace", () => actions.replaceIdentity(expected));
  };
  const onRegenerate = () => run("regenerate", () => actions.regenerate());
  const onRepair = () => run("repair", () => actions.regenerate());
  const onSelect = (candidate: VisualContinuityCandidateView) => {
    if (candidate.selection === "confirmation_required") {
      // 需要用户确认的 gate：确认后才带 confirmed=true 提交，取消则什么都不发
      void (async () => {
        const accepted = await confirm({
          title: visualContinuityText(t, "gateHeading"),
          message: codeText(t, "visual_gate_confirmation_required"),
        });
        if (!accepted) return;
        await run("select", () =>
          actions.selectCandidate(candidate.candidateId, { confirmed: true }),
        );
      })();
      return;
    }
    void run("select", () => actions.selectCandidate(candidate.candidateId, { confirmed: false }));
  };

  const summary = summarizeVisualContinuity(item);
  const adoptCandidate = summary.adoptCandidateId
    ? item.candidates.find((candidate) => candidate.candidateId === summary.adoptCandidateId)
    : undefined;

  return (
    <article
      className="panel min-w-0 space-y-2 p-3"
      aria-labelledby={headingId}
      data-target-kind={item.targetKind}
      data-target-id={item.targetId}
      data-gate-status={item.gateStatus}
      data-legacy={item.legacy ? "true" : "false"}
      data-pending-evidence={item.pendingEvidence ? "true" : "false"}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3
          id={headingId}
          className="mr-auto min-w-0 break-words text-14 font-medium text-fg-heading"
        >
          {item.label}
        </h3>
        <span
          className={`chip ${SUMMARY_CHIP_CLASS[summary.state]}`}
          data-summary-badge={summary.state}
        >
          {visualContinuityText(t, summary.labelName)}
        </span>
      </div>

      {/* 默认只给一句人话：当前状态下一步该做什么；原始诊断码与 id 都在下面的「高级」里 */}
      {summary.state === "blocked" && item.blocked && (
        <p
          className="rounded-lg border border-status-danger-border bg-status-danger-soft p-2 text-12 text-status-danger-fg"
          role="alert"
          data-blocked-code={item.blocked.code}
        >
          {humanCodeText(t, item.blocked.code) ?? visualContinuityText(t, "summaryBlocked")}
        </p>
      )}
      {summary.nextStepName && (
        <p
          className="text-12 text-fg-muted"
          data-next-step="true"
          data-legacy-note={item.legacy ? "true" : undefined}
        >
          {visualContinuityText(t, summary.nextStepName)}
        </p>
      )}
      {summary.visionHint && (
        <div className="flex items-center justify-between gap-2">
          <p className="text-12 text-status-awaiting-fg" data-vision-hint="true">
            {visualContinuityText(t, "visionHint")}
          </p>
          <button
            type="button"
            className="btn btn-outline btn-xs shrink-0"
            onClick={() => openSettings("services")}
          >
            {t.refineGoToSettings}
          </button>
        </div>
      )}
      {adoptCandidate && (
        <div>
          <button
            type="button"
            className="btn btn-secondary btn-xs"
            disabled={pending !== null}
            onClick={() => onSelect(adoptCandidate)}
          >
            {visualContinuityText(t, "adopt")}
          </button>
        </div>
      )}

      <details className="rounded-lg border border-line p-2 text-12" data-advanced="true">
        <summary className="cursor-pointer text-fg">{visualContinuityText(t, "advanced")}</summary>
        <div className="mt-2 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="chip bg-chip text-fg-muted">{targetKindText(t, item.targetKind)}</span>
            <span
              className={`chip ${GATE_CHIP_CLASS[item.gateStatus]}`}
              data-gate-chip={item.gateStatus}
              aria-label={`${visualContinuityText(t, "gateHeading")}: ${visualContinuityText(
                t,
                gateStatusLabelName(item.gateStatus),
              )}`}
            >
              {visualContinuityText(t, gateStatusLabelName(item.gateStatus))}
            </span>
            {item.stale && (
              <span
                className={`chip ${STALE_CHIP_CLASS[item.stale.status]}`}
                data-stale-chip={item.stale.status}
              >
                {visualContinuityText(t, staleStatusLabelName(item.stale.status))}
              </span>
            )}
          </div>

          {item.blocked && (
            <p className="break-words text-status-danger-fg" data-blocked-detail="true">
              <span className="font-medium">{visualContinuityText(t, "blocked")}: </span>
              <ReasonText code={item.blocked.code} detail={item.blocked.detail} />
            </p>
          )}

          {/* 已被之后一次成功结果取代的旧失败：只作历史留底，不再是现状 */}
          {item.blockedHistory && (
            <p className="break-words text-fg-subtle" data-history="true">
              <span className="font-medium">{visualContinuityText(t, "history")}: </span>
              <ReasonText code={item.blockedHistory.code} detail={item.blockedHistory.detail} />
            </p>
          )}

          {item.closureCode && (
            <p className="text-12 text-status-warning-fg" data-closure-code={item.closureCode}>
              <code>{codeText(t, item.closureCode)}</code>
            </p>
          )}

          {item.codes.length > 0 && (
            <ul
              className="flex flex-wrap gap-1"
              aria-label={visualContinuityText(t, "gateHeading")}
            >
              {item.codes.map((code) => (
                <li key={code}>
                  <code data-code={code} className="chip bg-chip text-fg">
                    {codeText(t, code)}
                  </code>
                </li>
              ))}
            </ul>
          )}

          <div className="space-y-1">
            <h4 className="text-12 font-medium text-fg">
              {visualContinuityText(t, "subjects")} / {visualContinuityText(t, "carrier")}
            </h4>
            {item.carriers.length === 0 ? (
              <p className="text-12 text-fg-subtle" data-carriers-empty="true">
                {visualContinuityText(t, "noCandidates")}
              </p>
            ) : (
              <ul className="space-y-1">
                {item.carriers.map((carrier) => (
                  <CarrierRow key={carrier.materialId} carrier={carrier} assetNames={assetNames} />
                ))}
              </ul>
            )}
          </div>

          {/* 必填材料没有可证明载体的主体：这是需要人工确认的缺口，不是失败结论 */}
          {item.uncheckedRequiredSubjectIds.length > 0 && (
            <p className="text-12 text-status-danger-fg" data-unchecked-subjects="true">
              {visualContinuityText(t, "uncheckedSubjects")}:{" "}
              {item.uncheckedRequiredSubjectIds
                .map((id) => subjectNameText(t, id, assetNames))
                .join(", ")}
            </p>
          )}

          <div className="space-y-1">
            <h4 className="text-12 font-medium text-fg">{visualContinuityText(t, "reductions")}</h4>
            {item.reductions.length === 0 ? (
              <p className="text-12 text-fg-subtle">{visualContinuityText(t, "noReductions")}</p>
            ) : (
              <ul className="space-y-1">
                {item.reductions.map((reduction) => (
                  <li
                    key={reduction.materialId}
                    className="flex flex-wrap items-center gap-2 break-words text-12 text-status-warning-fg"
                    data-reduction-material-id={reduction.materialId}
                  >
                    <CopyIdButton id={reduction.materialId} />
                    <span className="text-fg-subtle">
                      {materialRoleText(t, reduction.semanticRole)}
                    </span>
                    <code>{codeText(t, reduction.reason ?? "reduction_reason_unrecorded")}</code>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* 只有 stale 默认展开；unverifiable 折叠着，避免把「读不出」当成告警推给用户 */}
          {item.stale && (
            <details
              className="rounded-lg border border-line p-2 text-12"
              open={item.stale.status === "stale"}
            >
              <summary className="cursor-pointer text-fg">
                {visualContinuityText(t, "staleHeading")}:{" "}
                {visualContinuityText(t, staleStatusLabelName(item.stale.status))}
              </summary>
              <div className="mt-2 space-y-1 text-fg">
                {item.stale.reasons.length > 0 && (
                  <p className="flex flex-wrap gap-1">
                    <span className="text-fg-subtle">
                      {visualContinuityText(t, "staleReasons")}:
                    </span>
                    {item.stale.reasons.map((reason) => (
                      <code key={reason} data-stale-reason={reason}>
                        {codeText(t, reason)}
                      </code>
                    ))}
                  </p>
                )}
                {item.stale.changedMaterialIds.length > 0 && (
                  <p
                    className="flex flex-wrap items-center gap-1 break-words"
                    data-changed-materials="true"
                    data-material-ids={item.stale.changedMaterialIds.join(",")}
                  >
                    <span className="text-fg-subtle">
                      {visualContinuityText(t, "changedMaterials")}:{" "}
                      {item.stale.changedMaterialIds.length}
                    </span>
                    <CopyIdButton id={item.stale.changedMaterialIds.join(", ")} />
                  </p>
                )}
                {item.stale.addedMaterialIds.length > 0 && (
                  <p
                    className="flex flex-wrap items-center gap-1 break-words"
                    data-added-materials="true"
                    data-material-ids={item.stale.addedMaterialIds.join(",")}
                  >
                    <span className="text-fg-subtle">
                      {t.visualContinuityAddedMaterials}: {item.stale.addedMaterialIds.length}
                    </span>
                    <CopyIdButton id={item.stale.addedMaterialIds.join(", ")} />
                  </p>
                )}
                {item.stale.removedMaterialIds.length > 0 && (
                  <p
                    className="flex flex-wrap items-center gap-1 break-words"
                    data-removed-materials="true"
                    data-material-ids={item.stale.removedMaterialIds.join(",")}
                  >
                    <span className="text-fg-subtle">
                      {t.visualContinuityRemovedMaterials}: {item.stale.removedMaterialIds.length}
                    </span>
                    <CopyIdButton id={item.stale.removedMaterialIds.join(", ")} />
                  </p>
                )}
              </div>
            </details>
          )}

          {item.regeneration.length > 0 && (
            <div className="space-y-1" data-regeneration="true">
              <h4 className="text-12 font-medium text-fg">
                {visualContinuityText(t, "regeneration")}
              </h4>
              <ul className="space-y-1">
                {item.regeneration.map((node) => (
                  <li
                    key={`${node.kind}:${node.id}`}
                    className="flex flex-wrap items-center gap-2 break-words text-12 text-fg"
                    data-regeneration-node={`${node.kind}:${node.id}`}
                    data-material-ids={node.materialIds.join(",")}
                  >
                    <span>
                      {targetKindText(t, node.kind)}
                      {ASSET_KINDS.has(node.kind as VisualContinuityTargetKind) &&
                        ` · ${subjectNameText(t, node.id, assetNames)}`}
                    </span>
                    <CopyIdButton id={node.id} />
                    <span className="text-fg-subtle">{regenerationReasonText(t, node.reason)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <details className="rounded-lg border border-line p-2 text-12">
            <summary className="cursor-pointer text-fg">
              {visualContinuityText(t, "candidates")}: {item.candidates.length}
            </summary>
            {item.candidates.length === 0 ? (
              <p className="mt-2 text-fg-subtle">{visualContinuityText(t, "noCandidates")}</p>
            ) : (
              <ul className="mt-1">
                {item.candidates.map((candidate, index) => (
                  <CandidateRow
                    key={candidate.candidateId}
                    candidate={candidate}
                    index={index + 1}
                    disabled={pending !== null}
                    pending={pending === "select"}
                    onSelect={() => onSelect(candidate)}
                  />
                ))}
              </ul>
            )}
          </details>
        </div>
      </details>

      <div className="flex flex-wrap items-center gap-2" data-actions="true">
        {/* 资产 / 派生资产给保持与换身份；分镜、轨道只给重生成；旧数据另给修复入口（同为重生成） */}
        {isAsset && (
          <>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              disabled={pending !== null}
              onClick={onPreserve}
              title={visualContinuityText(t, "preserveIdentity")}
            >
              {visualContinuityText(t, "preserveIdentity")}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              disabled={pending !== null || !canReplace}
              onClick={onReplace}
              title={visualContinuityText(t, "replaceIdentity")}
            >
              {visualContinuityText(t, "replaceIdentity")}
            </button>
          </>
        )}
        {!isAsset && (
          <button
            type="button"
            className="btn btn-secondary btn-xs"
            disabled={pending !== null}
            onClick={onRegenerate}
          >
            {visualContinuityText(t, "regeneration")}
          </button>
        )}
        {item.repair.available && (
          <button
            type="button"
            className="btn-ghost btn-xs"
            disabled={pending !== null || item.repair.kind === null}
            onClick={onRepair}
          >
            {visualContinuityText(t, "repairLegacy")}
          </button>
        )}
      </div>

      {/* 只在失败时给反馈；成功不弹提示，靠失效后重新取到的卡片反映结果 */}
      {outcome && !outcome.ok && (
        <p
          className="text-12 text-status-danger-fg"
          role="alert"
          data-action-error={outcome.code ?? "action_failed"}
        >
          <code className="break-all">
            {codeText(t, outcome.code ?? visualContinuityText(t, "failedAction"))}
          </code>
          {outcome.message && <span className="block break-words">{outcome.message}</span>}
        </p>
      )}

      {dialog}
    </article>
  );
}

/* ── 数据与动作容器 ─────────────────────────────────────────────────────────── */

/**
 * 发一个写动作，把失败压成 `{ ok: false, code }`：不抛异常，调用方统一走卡片上的错误提示。
 *
 * `code` 依次取响应体的 `code`、`error`，都没有时用 `request_failed_<status>` 兜底。
 */
async function submit(
  path: string,
  body: Record<string, unknown>,
  method: "POST" | "PATCH" = "POST",
): Promise<VisualContinuityActionOutcome> {
  const result = await requestJson<
    Record<string, unknown>,
    { code?: string; error?: string; message?: string; failures?: TaskSubmissionFailure[] }
  >(path, { method, json: body });
  if (result.ok) return { ok: true };
  const failure = result.failure.body;
  return {
    ok: false,
    code: failure?.code ?? failure?.error ?? `request_failed_${result.failure.status}`,
    ...(failure?.message ? { message: failure.message } : {}),
    ...(failure?.failures?.length ? { failures: failure.failures } : {}),
  };
}

/**
 * 剧集范围的面板：读页面当前的行投影，一个目标一张卡。query key 里带 `targetIds` 拼成的串，所以切标签页
 * （或行本身变化）都会按当前显示的内容重新取数。
 *
 * `targetIds` 为空时整块不渲染；读失败只显示一行「不可用」文案，不冒充空态。写动作成功后按固定前缀
 * 失效相关查询（本面板、资产、分镜表、轨道、任务），让页面其他区块跟上。
 */
export function VisualContinuityPanel({
  projectId,
  kind,
  targetIds,
  assetNames,
  className = "",
}: {
  projectId: string;
  kind: VisualContinuityTargetKind;
  targetIds: readonly string[];
  /** 资产 id → 名字；由制作页按已加载的资产清单传入，面板不自己取数。 */
  assetNames?: VisualContinuityAssetNames;
  className?: string;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  // 面板自己的确认框实例：卡片里的那个只服务 gate 与换身份，资产类动作的连贯性确认走这里。
  const { confirm, dialog: assetConfirmDialog } = useConfirm();
  const idsKey = [...targetIds].join(",");
  // 行投影进 query key：内容或顺序变了就重新取，面板不会显示上一次的行
  const query = useQuery({
    queryKey: ["visual-continuity", projectId, kind, idsKey],
    enabled: targetIds.length > 0,
    queryFn: () =>
      api<{ items: VisualContinuityItemView[] }>(
        `/api/projects/${projectId}/visual-continuity?kind=${encodeURIComponent(kind)}` +
          `&id=${encodeURIComponent(idsKey)}`,
      ),
  });

  const invalidate = () => {
    // 动作会改动资产 / 分镜 / 轨道与任务，统一按前缀失效，顺序无关
    queryClient.invalidateQueries({ queryKey: ["visual-continuity", projectId] });
    queryClient.invalidateQueries({ queryKey: ["episode-assets", projectId] });
    queryClient.invalidateQueries({ queryKey: ["assets", projectId] });
    queryClient.invalidateQueries({ queryKey: ["episode-storyboard-table", projectId] });
    queryClient.invalidateQueries({ queryKey: ["episode-tracks", projectId] });
    invalidateTasksQuery(queryClient, projectId);
  };

  /**
   * 资产类动作的确认-重提：准入要求连贯性确认时弹框，确认后带 `confirmed: true` 重提一次并落确认记忆。
   *
   * 返回最后一次动作结果：没有需要确认的失败项、或用户取消时就是首次结果，卡片按既有方式显示错误码。
   * `replaceIdentity` 不带这层包装——它自己的 `confirmed: true` 是身份替换的确认，与准入无关。
   */
  const runAssetAction = async (
    run: (confirmed: boolean) => Promise<VisualContinuityActionOutcome>,
  ): Promise<VisualContinuityActionOutcome> => {
    let last: VisualContinuityActionOutcome = { ok: true };
    await submitWithContinuityConfirmation(
      async (confirmed) => {
        last = await run(confirmed);
        return last.ok ? [] : (last.failures ?? []);
      },
      confirm,
      {
        dictionary: t,
        message: t.continuityConfirmBody,
        confirmLabel: t.continuityConfirmGenerate,
      },
      (episodeId) => void acknowledgeEpisodeContinuity(projectId, episodeId),
    );
    return last;
  };

  const actionsFor = (item: VisualContinuityItemView): VisualContinuityActions => {
    // 资产 / 派生资产走 assets/generate；分镜与轨道各自有生成路由
    const assetIds = item.targetKind === "asset" ? { assetIds: [item.targetId] } : {};
    const derivedAssetIds =
      item.targetKind === "derived_asset" ? { derivedAssetIds: [item.targetId] } : {};
    const batch = { ...assetIds, ...derivedAssetIds };
    return {
      preserveIdentity: async () => {
        const outcome = await runAssetAction((confirmed) =>
          submit(`/api/projects/${projectId}/assets/generate`, {
            ...batch,
            promptMode: "reuse",
            generationMode: "preserve_identity",
            ...(confirmed ? { confirmed: true } : {}),
          }),
        );
        if (outcome.ok) invalidate();
        return outcome;
      },
      replaceIdentity: async (expectedSelectedCandidateId) => {
        const outcome = await submit(`/api/projects/${projectId}/assets/generate`, {
          ...batch,
          promptMode: "reuse",
          generationMode: "replace_identity",
          confirmed: true,
          expectedSelectedCandidateId,
        });
        if (outcome.ok) invalidate();
        return outcome;
      },
      regenerate: async () => {
        const outcome =
          item.targetKind === "storyboard"
            ? await submit(`/api/projects/${projectId}/storyboards/generate`, {
                storyboardIds: [item.targetId],
                promptMode: "reuse",
              })
            : item.targetKind === "video_track"
              ? await submit(`/api/projects/${projectId}/tracks/generate`, {
                  trackIds: [item.targetId],
                })
              : await runAssetAction((confirmed) =>
                  submit(`/api/projects/${projectId}/assets/generate`, {
                    ...batch,
                    promptMode: "reuse",
                    ...(confirmed ? { confirmed: true } : {}),
                  }),
                );
        if (outcome.ok) invalidate();
        return outcome;
      },
      selectCandidate: async (candidateId, options) => {
        // 需要确认的 gate：走 select 路由并带上确认来源，服务端据此记录人工介入
        const outcome = options.confirmed
          ? await submit(`/api/projects/${projectId}/media-candidates/${candidateId}/select`, {
              confirmed: true,
              actor: "user",
              reason: "page_visual_gate_confirmation",
            })
          : await submit(`/api/projects/${projectId}/media-candidates/${candidateId}`, {}, "PATCH");
        if (outcome.ok) invalidate();
        return outcome;
      },
    };
  };

  // 没有目标就不渲染：面板不把「页面没有行」当成加载或失败状态
  if (targetIds.length === 0) return null;
  if (query.isLoading) {
    return (
      <section
        className={`panel p-3 text-14 text-fg-subtle ${className}`}
        aria-label={t.continuityPanelAria}
      >
        {t.continuityLoading}
      </section>
    );
  }
  if (query.isError) {
    return (
      <section
        className={`panel p-3 text-13 text-status-danger-fg ${className}`}
        aria-label={t.continuityPanelAria}
      >
        {t.continuityUnavailable}
      </section>
    );
  }

  const items = query.data?.items ?? [];
  if (items.length === 0) return null;
  return (
    <section className={`space-y-3 ${className}`} aria-label={t.continuityPanelAria}>
      <h2 className="text-14 font-medium text-fg-heading">{t.continuityTitle}</h2>
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        {items.map((item) => (
          <VisualContinuityItemCard
            key={`${item.targetKind}:${item.targetId}`}
            item={item}
            actions={actionsFor(item)}
            assetNames={assetNames}
          />
        ))}
      </div>
      {/* 资产类动作的连贯性确认框：`useConfirm` 的 dialog 必须在组件树里渲染一次才会出现。 */}
      {assetConfirmDialog}
    </section>
  );
}
