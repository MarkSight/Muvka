"use client";

/**
 * 资产卡下方的衍生资产列表，以及三个衍生模板的入口按钮。
 *
 * 数据通道：props 传入的 `derived` 行与 `candidatesById` 来自资产页 / 生产页的查询（本组件不发请求）；
 * 派生动作由 `onDeriveTemplate` 交回父页面的 mutation，候选选中由 `onSelectCandidate` 上抛。
 * 边界：资产卡外壳、画框与灯箱归父页面（`AdaptiveMediaRail`、`SharedMediaLightbox`），本组件只负责
 * 行内渲染与模板可用性判断。
 * 状态集合：`derived` 为空且没有模板入口时返回 null；模板按钮在条件不满足时禁用并用 `title` 说明
 * 原因，而不是点完再失败；生成中/失败的状态由 `MediaPreview` 按 `generationState` 渲染。
 * 响应式：头部与内容都是 `flex-wrap`，窄屏换行；无专有断点。动画：无。
 */

import type { CSSProperties, ReactNode } from "react";
import { useI18n } from "../lib/i18n/provider";
import { type MediaCandidate, MediaCandidateStrip } from "./MediaCandidateStrip";
import { MediaPreview } from "./MediaPreview";
import {
  type DerivedAssetPreviewItem,
  type DerivedAssetRow,
  derivedAssetPreviewItem,
  derivedAssetPromptText,
  derivedCandidatePreviewItem,
} from "./assetDerivedRowsModel";

export type { DerivedAssetPreviewItem, DerivedAssetRow } from "./assetDerivedRowsModel";

/**
 * 判断衍生来源所需的资产字段子集；`type`/`sheetKind` 决定模板可用性，两个图片路径决定有没有参考图。
 */
export type ThreeViewDerivationAsset = {
  type: string;
  sheetKind: string | null;
  referenceImagePath: string | null;
  generatedImagePath?: string | null;
};

/**
 * 三视图入口要显示哪个动作，或不需要显示。
 *
 * 只有「角色 + 三视图 sheet + 有参考图」才有三视图衍生入口；已有姿态图时按钮改为「重新衍生」。
 * 返回的是字典键，文案由调用方解析，本模块不碰 locale。
 */
export function threeViewDerivationEntry(
  asset: ThreeViewDerivationAsset,
  hasDerivedPoses = false,
): "threeViewRederive" | "threeViewDerivePoses" | null {
  if (asset.type !== "character" || asset.sheetKind !== "three_view" || !asset.referenceImagePath) {
    return null;
  }
  return hasDerivedPoses ? "threeViewRederive" : "threeViewDerivePoses";
}

/** 衍生模板种类；与 `derivedAssets` 的模板归口一一对应，新增模板要同时补字典键与按钮标签。 */
export type DerivedTemplateKind = "pose" | "expression_grid" | "costume_prop_sheet";

/** 一个衍生模板的可用状态；禁用时给出原因字典键，供按钮 `title` 解释。 */
export interface DerivedTemplateState {
  kind: DerivedTemplateKind;
  /** 为真时按钮禁用，原因见 `reasonKey`。 */
  disabled: boolean;
  /** 禁用原因的字典键；可用时为 null。 */
  reasonKey: string | null;
}

/** 逐个模板算可用性（D-015 L5）：姿态图要求角色三视图 sheet + 参考图；两个 sheet 模板只要有参考图
 * 或生成图即可。禁用的模板带 `reasonKey`，让界面在点击前就说明原因，而不是点了才报错。 */
export function derivationTemplateStates(asset: ThreeViewDerivationAsset): DerivedTemplateState[] {
  const hasReferenceImage = Boolean(asset.referenceImagePath ?? asset.generatedImagePath);
  const isThreeViewSheet = asset.type === "character" && asset.sheetKind === "three_view";
  return [
    {
      kind: "pose",
      disabled: !asset.referenceImagePath || !isThreeViewSheet,
      reasonKey: !asset.referenceImagePath
        ? "deriveNeedsReference"
        : !isThreeViewSheet
          ? "deriveNeedsThreeViewSheet"
          : null,
    },
    {
      kind: "expression_grid",
      disabled: !hasReferenceImage,
      reasonKey: hasReferenceImage ? null : "deriveNeedsReference",
    },
    {
      kind: "costume_prop_sheet",
      disabled: !hasReferenceImage,
      reasonKey: hasReferenceImage ? null : "deriveNeedsReference",
    },
  ];
}

/**
 * 三视图 sheet 该给哪条提示：已有姿态图给 `derived_pose_reference`，没有姿态图给
 * `three_view_sheet_reference_warning`；其它 sheet 类型返回 null。
 *
 * 组件目前只为后者渲染文案（`threeViewVideoReferenceWarning`）；前者的取值由测试锁定，还没有渲染分支。
 */
export function threeViewReferenceHint(input: {
  sheetKind: string | null;
  poseCount: number;
}): "derived_pose_reference" | "three_view_sheet_reference_warning" | null {
  if (input.sheetKind !== "three_view") return null;
  return input.poseCount > 0 ? "derived_pose_reference" : "three_view_sheet_reference_warning";
}

/** 衍生缩略图统一用 8rem 宽的画框（比例由外层 `ratio` 决定），保证同一行的缩略图对齐。 */
function assetPreviewFrameStyle(width = "8rem"): CSSProperties {
  return { width };
}

/**
 * 渲染一张资产卡下的衍生资产区：行内缩略图、名称/提示词、状态标签、候选条与额外动作槽。
 *
 * 候选按 `derived_asset:{derivedId}:image` 的形状从 `candidatesById` 里取，这个键形由候选归口决定，
 * 改键形要同时改取数侧。有生成图的行才可点开预览；没有生成图的行不挂点击，避免打开空灯箱。
 * `renderActions` 由父页面注入（编辑/删除等），本组件不认识具体动作。
 */
export function AssetDerivedRows({
  projectId,
  derived,
  candidatesById,
  ratio,
  onSelectCandidate,
  onOpenPreview,
  renderActions,
  baseAsset,
  onDeriveTemplate,
  derivePendingKind,
}: {
  projectId: string;
  derived: DerivedAssetRow[];
  candidatesById: Map<string, MediaCandidate[]>;
  ratio: string;
  onSelectCandidate: (candidateId: string) => void;
  onOpenPreview: (preview: DerivedAssetPreviewItem) => void;
  renderActions?: (derived: DerivedAssetRow) => ReactNode;
  baseAsset?: ThreeViewDerivationAsset;
  onDeriveTemplate?: (kind: DerivedTemplateKind) => void;
  derivePendingKind?: string | null;
}) {
  const { t } = useI18n();
  const poseCount = derived.filter((row) => row.kind === "pose").length;
  // 这里算出的入口值只决定整段要不要出现（true/false 判定）；三视图按钮本身由父页面渲染。
  const derivationLabel = baseAsset ? threeViewDerivationEntry(baseAsset, poseCount > 0) : null;
  const templateStates = baseAsset && onDeriveTemplate ? derivationTemplateStates(baseAsset) : null;
  if (derived.length === 0 && !derivationLabel && !templateStates) return null;

  const templateLabel: Record<DerivedTemplateKind, string> = {
    pose: t.deriveThreeView,
    expression_grid: t.deriveExpressionGrid,
    costume_prop_sheet: t.deriveCostumePropSheet,
  };

  return (
    <div className="border-t border-line pt-2">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span className="text-11 uppercase tracking-wide text-fg-subtle">{t.derived}</span>
        <span className="text-11 text-fg-subtle">{derived.length}</span>
        {templateStates && (
          <div className="ml-auto flex flex-wrap items-center gap-1">
            {templateStates.map((entry) => {
              const reason = entry.reasonKey
                ? (t as Record<string, string>)[entry.reasonKey]
                : undefined;
              return (
                <button
                  key={entry.kind}
                  type="button"
                  className="btn-ghost px-2 py-1 text-11"
                  // 有任一模板在生成时全部禁用，避免同一资产并发派发多个衍生任务。
                  disabled={entry.disabled || derivePendingKind != null}
                  title={reason}
                  onClick={() => onDeriveTemplate?.(entry.kind)}
                >
                  {templateLabel[entry.kind]}
                </button>
              );
            })}
          </div>
        )}
      </div>
      {baseAsset &&
        threeViewReferenceHint({ sheetKind: baseAsset.sheetKind, poseCount }) ===
          "three_view_sheet_reference_warning" && (
          <p className="mb-2 text-11 text-status-warning-fg">{t.threeViewVideoReferenceWarning}</p>
        )}
      <div className="space-y-2">
        {derived.map((d) => {
          // 候选键形由候选归口给出：目标类型 + 目标 id + 媒体种类，缺候选时为 []。
          const candidates = candidatesById.get(`derived_asset:${d.id}:image`) ?? [];
          const actions = renderActions?.(d);
          return (
            <div
              key={d.id}
              className="asset-derived-card rounded-lg border border-line bg-panel p-2 text-xs text-fg-muted"
            >
              <div className="flex min-w-0 items-start gap-2">
                <div
                  className="asset-derived-preview-frame shrink-0 overflow-hidden rounded-lg border border-line"
                  style={assetPreviewFrameStyle()}
                >
                  <MediaPreview
                    projectId={projectId}
                    src={d.generatedImagePath}
                    kind="image"
                    ratio={ratio}
                    state={d.generationState}
                    alt={d.name}
                    className="w-full rounded-none border-0"
                    onClick={
                      d.generatedImagePath
                        ? () => {
                            const item = derivedAssetPreviewItem(d, ratio);
                            if (item) onOpenPreview(item);
                          }
                        : undefined
                    }
                  />
                </div>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="chip shrink-0 bg-chip text-fg-muted">{d.kind}</span>
                    <span className="truncate font-medium text-fg">{d.name}</span>
                    <span className="ml-auto shrink-0">
                      <StateChip state={d.generationState} />
                    </span>
                  </div>
                  {derivedAssetPromptText(d) && (
                    <p className="line-clamp-2 whitespace-pre-wrap font-mono text-11 leading-4 text-fg-subtle">
                      {derivedAssetPromptText(d)}
                    </p>
                  )}
                  {actions && <div className="pt-0.5">{actions}</div>}
                </div>
              </div>
              {candidates.length > 0 && (
                <MediaCandidateStrip
                  projectId={projectId}
                  candidates={candidates}
                  kind="image"
                  ratio={ratio}
                  onSelect={onSelectCandidate}
                  onPreview={(candidate) => {
                    const item = derivedCandidatePreviewItem(candidate, d, ratio);
                    if (item) onOpenPreview(item);
                  }}
                  size="sm"
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** 生成状态标签：状态是任务表的字符串枚举，未知值回退到 idle 配色，标签走 `state_*` 字典键、
 * 缺键时显示原始值。 */
function StateChip({ state }: { state: string }) {
  const { t } = useI18n();
  const colors: Record<string, string> = {
    idle: "bg-chip text-fg-subtle",
    queued: "bg-chip text-fg-subtle",
    generating: "bg-status-running-soft text-status-running-fg",
    succeeded: "bg-status-success-soft text-status-success-fg",
    failed: "bg-status-danger-soft text-status-danger-fg",
    cancelled: "bg-chip text-fg-subtle",
    remote_pending: "bg-status-running-soft text-status-running-fg",
    abandoned_pending: "bg-chip text-fg-subtle",
    expired: "bg-chip text-fg-subtle",
    ignored: "bg-chip text-fg-subtle",
  };
  const label = (t as Record<string, string>)[`state_${state}`] ?? state;
  return <span className={`chip ${colors[state] ?? colors.idle}`}>{label}</span>;
}
