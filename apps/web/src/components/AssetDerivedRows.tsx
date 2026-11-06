"use client";

/**
 * 资产卡下方的衍生资产列表，以及三个衍生模板、新增视角与场景光影基准的入口。
 *
 * 数据通道：props 传入的 `derived` 行与 `candidatesById` 来自资产页 / 生产页的查询（本组件不发请求）；
 * 派生动作由 `onDeriveTemplate` 交回父页面的 mutation，候选选中由 `onSelectCandidate` 上抛；
 * 新增视角（`AddViewDialog`）与场景光影基准（`SceneLightingBaseline`）同样只收集参数，提交经回调交给
 * 父页面调用 derive-view / lighting-baseline 路由（D-713 / D-714 / D-716）。
 * 边界：资产卡外壳、画框与灯箱归父页面（`AdaptiveMediaRail`、`SharedMediaLightbox`），本组件只负责
 * 行内渲染与模板可用性判断。
 * 状态集合：`derived` 为空且没有模板入口时返回 null；模板按钮在条件不满足时禁用并用 `title` 说明
 * 原因，而不是点完再失败；生成中/失败的状态由 `MediaPreview` 按 `generationState` 渲染。
 * 响应式：头部与内容都是 `flex-wrap`，窄屏换行；无专有断点。动画：无。
 */

import { type LightingSpec, LightingSpecSchema, type ViewAngleSpec } from "@muvka/shared";
import { ChevronDown } from "lucide-react";
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from "react";
import { useI18n } from "../lib/i18n/provider";
import { FormDialog } from "./FormDialog";
import { LightingControl } from "./LightingControl";
import { type MediaCandidate, MediaCandidateStrip } from "./MediaCandidateStrip";
import { MediaPreview } from "./MediaPreview";
import { ViewAngleControl } from "./ViewAngleControl";
import {
  type DerivedAssetPreviewItem,
  type DerivedAssetRow,
  derivedAssetPreviewItem,
  derivedAssetPromptText,
  derivedCandidatePreviewItem,
} from "./assetDerivedRowsModel";
import { lightingWithPreset } from "./imageRefineModel";

export type { DerivedAssetPreviewItem, DerivedAssetRow } from "./assetDerivedRowsModel";
/** 视角与光影规格类型随组件一并导出，页面不必直接依赖共享包根入口。 */
export type { LightingSpec, ViewAngleSpec };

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
 * 派生菜单触发器的可用性：全部模板都不可用、或有派生任务提交中时整体禁用。
 *
 * 全部不可用时带上第一个原因键，让触发器的 `title` 在点击前就说明缺什么；
 * 提交中禁用不带原因（按钮自己显示忙态）。
 */
export function deriveMenuTrigger(
  states: DerivedTemplateState[],
  derivePendingKind: string | null | undefined,
): { disabled: boolean; reasonKey: string | null } {
  if (derivePendingKind != null) return { disabled: true, reasonKey: null };
  if (states.every((entry) => entry.disabled)) {
    return {
      disabled: true,
      reasonKey: states.find((entry) => entry.reasonKey)?.reasonKey ?? null,
    };
  }
  return { disabled: false, reasonKey: null };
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

/** 视角衍生支持的基础资产类型（与服务端 `deriveViewPose` 的前置一致）。 */
const VIEW_DERIVABLE_TYPES = new Set(["character", "scene", "prop"]);

/**
 * 「新增视角」入口的可用性：角色 / 场景 / 道具才有入口（其它类型返回 null，不渲染按钮）；
 * 没有参考图也没有生成图时禁用并给原因键，让按钮在点击前就说明缺什么。
 */
export function addViewEntry(asset: {
  type: string;
  referenceImagePath: string | null;
  generatedImagePath?: string | null;
}): { disabled: boolean; reasonKey: string | null } | null {
  if (!VIEW_DERIVABLE_TYPES.has(asset.type)) return null;
  const hasImage = Boolean(asset.generatedImagePath ?? asset.referenceImagePath);
  return hasImage
    ? { disabled: false, reasonKey: null }
    : { disabled: true, reasonKey: "deriveNeedsReference" };
}

/**
 * 视角衍生行的默认名称：用字典词表按参数确定性拼出（水平角、俯仰角、景别、焦距），
 * 同一参数同一界面语言永远同一个名字；长度远小于服务端 80 字符上限。
 */
export function defaultViewAngleName(view: ViewAngleSpec, t: object): string {
  const dict = t as Record<string, string>;
  const shot = dict[`viewShotSize_${view.shotSize}`] ?? view.shotSize;
  return [
    `${dict.viewAngleAzimuth} ${view.azimuthDeg}°`,
    `${dict.viewAngleElevation} ${view.elevationDeg}°`,
    shot,
    `${view.lensMm}mm`,
  ].join(" · ");
}

/**
 * 解析资产行上的场景光影基准：服务端列是规范 JSON 文本，也接受已解析的对象；
 * 不是合法 `LightingSpec`（含坏文本）一律当作「没有基准」，不抛错。
 */
export function parseLightingBaseline(raw: unknown): LightingSpec | null {
  if (raw === null || raw === undefined) return null;
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const parsed = LightingSpecSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * 分镜所属场景的光影基准：在分镜关联的资产里取场景类型、有基准者，按资产 id 排序取第一个——
 * 与服务端提示词清单（按资产 id 排序取回基准）同一口径，精修对话框默认填入的就是清单里用的那一份。
 */
export function sceneLightingForAssets(
  linkedAssetIds: readonly string[],
  assets: ReadonlyArray<{ id: string; type: string; lightingBaseline?: unknown }>,
): LightingSpec | null {
  const linked = new Set(linkedAssetIds);
  const scenes = assets
    .filter((asset) => linked.has(asset.id) && asset.type === "scene")
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  for (const scene of scenes) {
    const lighting = parseLightingBaseline(scene.lightingBaseline);
    if (lighting) return lighting;
  }
  return null;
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
  onAddView,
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
  /** 点「新增视角」：父页面打开 `AddViewDialog`；不传则不显示按钮。 */
  onAddView?: () => void;
}) {
  const { t } = useI18n();
  const poseCount = derived.filter((row) => row.kind === "pose").length;
  // 这里算出的入口值只决定整段要不要出现（true/false 判定）；三视图按钮本身由父页面渲染。
  const derivationLabel = baseAsset ? threeViewDerivationEntry(baseAsset, poseCount > 0) : null;
  const templateStates = baseAsset && onDeriveTemplate ? derivationTemplateStates(baseAsset) : null;
  const addView = baseAsset && onAddView ? addViewEntry(baseAsset) : null;
  if (derived.length === 0 && !derivationLabel && !templateStates && !addView) return null;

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
        <div className="ml-auto flex items-center gap-1">
          {addView && (
            <button
              type="button"
              className="btn-ghost px-2 py-1 text-11"
              disabled={addView.disabled}
              title={
                addView.reasonKey ? (t as Record<string, string>)[addView.reasonKey] : undefined
              }
              onClick={onAddView}
            >
              {t.viewAngleAdd}
            </button>
          )}
          {templateStates && (
            <DeriveMenu
              states={templateStates}
              labels={templateLabel}
              pendingKind={derivePendingKind ?? null}
              onPick={(kind) => onDeriveTemplate?.(kind)}
            />
          )}
        </div>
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
              className="asset-derived-card rounded-lg border border-line bg-panel p-2 text-12 text-fg-muted"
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

/** 新增视角的默认取景：右前 45°、平视、中景、50mm。 */
const DEFAULT_VIEW: ViewAngleSpec = {
  version: 1,
  azimuthDeg: 45,
  elevationDeg: 0,
  shotSize: "medium",
  lensMm: 50,
};

/**
 * 「新增视角」对话框：`ViewAngleControl` 选取景参数 + 衍生行名称，提交交给父页面（derive-view 路由）。
 *
 * 数据通道：参数只在组件内草稿里，`onSubmit` 返回错误文本（失败）或 null（成功，随即关闭）；
 * 提交中禁用主按钮防止重复提交，失败保持打开并在对话框内显示一行错误，用户可改参数再试。
 * 名称：默认由 `defaultViewAngleName` 跟着参数变；用户手改过一次就不再被参数覆盖。
 * 响应式：沿用 `FormDialog` 的 `min(460px, 100vw - 32px)`。Dark / Light 只用语义 token。
 */
export function AddViewDialog({
  baseName,
  onSubmit,
  onClose,
}: {
  /** 基础资产名，只用于对话框的可读标题。 */
  baseName: string;
  onSubmit: (input: { view: ViewAngleSpec; name: string }) => Promise<string | null>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [view, setView] = useState<ViewAngleSpec>(DEFAULT_VIEW);
  const [customName, setCustomName] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const name = customName ?? defaultViewAngleName(view, t);

  async function submit() {
    if (pending || !name.trim()) return;
    setPending(true);
    setErrorText(null);
    const error = await onSubmit({ view, name: name.trim() });
    setPending(false);
    if (error === null) onClose();
    else setErrorText(error);
  }

  return (
    <FormDialog title={`${t.viewAngleAdd} · ${baseName}`} onClose={onClose}>
      <ViewAngleControl value={view} onChange={setView} />
      <label className="block space-y-1">
        <span className="text-12 font-medium text-fg-muted">{t.assetName}</span>
        <input
          className="input"
          value={name}
          maxLength={80}
          onChange={(event) => setCustomName(event.target.value)}
        />
      </label>
      {errorText && (
        <p role="alert" className="text-12 text-status-danger-fg">
          {errorText}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn btn-outline" disabled={pending} onClick={onClose}>
          {t.cancel}
        </button>
        <button
          type="button"
          className="btn"
          disabled={pending || !name.trim()}
          onClick={() => void submit()}
        >
          {t.viewAngleAdd}
        </button>
      </div>
    </FormDialog>
  );
}

/**
 * 场景资产的「光影基准」区：`LightingControl` 编辑草稿 + 保存 / 清除，说明文案提示只会让提示词变「待更新」。
 *
 * 数据通道：`value` 是服务端当前基准（null = 未设置），保存 / 清除经回调交给父页面（lighting-baseline 路由），
 * 本组件不发请求。草稿随 `value` 变化重置（保存或清除成功后服务端值回来即与草稿对齐）。
 * 状态：未设置时保存始终可用（可以直接采用默认预设），已设置时只有改动后才可保存；清除只在已设置时出现；
 * 保存 / 清除进行中两个按钮都禁用；错误以 alert 一行显示。
 */
export function SceneLightingBaseline({
  value,
  pending,
  errorText,
  onSave,
  onClear,
}: {
  value: LightingSpec | null;
  pending: boolean;
  errorText?: string | null;
  onSave: (lighting: LightingSpec) => void;
  onClear: () => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<LightingSpec>(value ?? lightingWithPreset("soft_daylight"));
  const valueKey = JSON.stringify(value);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在服务端值变化时重置草稿，不随草稿自身变化
  useEffect(() => {
    setDraft(value ?? lightingWithPreset("soft_daylight"));
  }, [valueKey]);
  const dirty = JSON.stringify(draft) !== valueKey;

  return (
    <section className="space-y-2 border-t border-line pt-2" data-testid="scene-lighting-baseline">
      <h4 className="text-11 uppercase tracking-wide text-fg-subtle">{t.lightingBaselineTitle}</h4>
      <p className="text-11 text-fg-subtle">{t.lightingBaselineHint}</p>
      <LightingControl value={draft} onChange={setDraft} />
      {errorText && (
        <p role="alert" className="text-12 text-status-danger-fg">
          {errorText}
        </p>
      )}
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={pending || (value !== null && !dirty)}
          onClick={() => onSave(draft)}
        >
          {t.lightingBaselineSave}
        </button>
        {value !== null && (
          <button type="button" className="btn-ghost btn-sm" disabled={pending} onClick={onClear}>
            {t.lightingBaselineClear}
          </button>
        )}
      </div>
    </section>
  );
}

/**
 * 「派生」菜单：三个派生模板收进一个触发器，避免窄卡片里三个按钮被截断溢出（D-043）。
 *
 * 行为：点触发器开合；Esc 或点菜单外关闭并把焦点还给触发器；选中一项即关闭。不可用的模板在菜单里
 * 禁用并用 `title` 说明原因。触发器整体禁用的条件见 `deriveMenuTrigger`。
 */
function DeriveMenu({
  states,
  labels,
  pendingKind,
  onPick,
}: {
  states: DerivedTemplateState[];
  labels: Record<DerivedTemplateKind, string>;
  pendingKind: string | null;
  onPick: (kind: DerivedTemplateKind) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const trigger = deriveMenuTrigger(states, pendingKind);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    const onPointer = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onPointer);
    };
  }, [open]);

  const triggerReason = trigger.reasonKey
    ? (t as Record<string, string>)[trigger.reasonKey]
    : undefined;

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        className="btn-ghost px-2 py-1 text-11"
        disabled={trigger.disabled}
        title={triggerReason}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        {t.assetsDeriveMenu}
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {open && (
        <div
          role="menu"
          aria-label={t.assetsDeriveMenu}
          className="popover absolute right-0 top-full z-20 mt-1 min-w-44"
        >
          {states.map((entry) => {
            const reason = entry.reasonKey
              ? (t as Record<string, string>)[entry.reasonKey]
              : undefined;
            return (
              <button
                key={entry.kind}
                type="button"
                role="menuitem"
                className="flex w-full items-center rounded-lg px-2 py-1.5 text-left text-12 text-fg hover:bg-hover-panel hover:text-fg-heading disabled:text-fg-disabled disabled:hover:bg-transparent"
                disabled={entry.disabled}
                title={reason}
                onClick={() => {
                  setOpen(false);
                  onPick(entry.kind);
                }}
              >
                {labels[entry.kind]}
              </button>
            );
          })}
        </div>
      )}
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
