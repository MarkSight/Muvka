"use client";

/**
 * 首页玻璃生成卡（输入卡）的 owner：工具条触发器、参考牌堆、提示词编辑器与规格弹层的渲染和交互。
 *
 * 数据通道：父级 `CreationHomeShell` 持有草稿与取数——`props.recipe` 是受控草稿，`props.capability`
 * 是 `projectGenerationCapabilityForUi` 投影，`props.modelOptions` / `props.referenceOptions` 是父级
 * 缓存的 `GET /api/me/catalog` 与 `GET /api/creation/assets` 数据。本组件不发请求、不读 provider 名，
 * 所有可用性问题都问 `props.capability`（D-012）。
 * 远端反馈：出网动作只有父级的校验调用——本组件按 `VALIDATION_DEBOUNCE_MS`（300ms）防抖调
 * `props.onValidateRequest`，冲突经 `props.remoteConflicts` 回流；提交走
 * `props.onSubmit(recipe, requestId)`，`requestId` 是 C-005 幂等键（见 `handleSubmit`）。
 * 边界：取数、上传、提交与持久化都在父级；参考的排序/去重/身份键规则在 `creationComposerModel`，
 * 缩略图渲染在 `ReferenceTray`，提交后的结果列表在 `CreationTimeline`——本组件都不重复实现。
 * 不变量：
 *   1. 非法选择不静默丢弃：只描边对应的 chip（`data-conflict`）并用 `aria-disabled` 挡住提交（D-009）；
 *   2. 空草稿（提示词为空且无参考）是卡片的静止态，任何状态下都不渲染错误文案，由 placeholder 暗示；
 *   3. 20260925 反馈「红框内容不能出现」：冲突与草稿问题只描边 chip、不给修复按钮，内联提示框与待移除
 *      面板都不再渲染——不可用角色的参考由各自缩略图上的 X 移除。
 * 状态集合：没有 loading 态，可用性全由投影决定。`capability` 为 null 时走通用首屏规格（模型触发器显示
 * `t.generationComposerModelEmpty`，profile 到达后按能力过滤）；`submitPending` 时提交按钮转 `aria-disabled`；
 * 草稿问题或冲突非空时提交不可用，但按钮仍可聚焦、可朗读（D-010）。
 * 提交结果不由本组件呈现：父级把 `failed` / `idempotency` / `workflow_missing` 三档失败发到共享反馈栈的
 * 右下角 toast（`CreationHomeShell::reportSubmitError`），20261007 之前那三个行内 `role="alert"` 已下线。
 * 响应式：组件自身不带断点；`creationHome.css` 的 768/1024/1440 与 <768 断点只调整外层 shell（栏位、
 * 内边距、抽屉），输入卡结构一致，工具条在可用宽度不足时换行。
 * 动画：只用 CSS 的 `transform`/`opacity`（提交按钮的 hover/active），`prefers-reduced-motion: reduce`
 * 下由 `creationHome.css` 关掉；组件没有 JS 动画。
 */

import { DictationButton } from "@/components/speech/DictationButton";
import { mediaVersionUrl } from "@/lib/client/creationHomeClient";
import { insertTextAtCursor } from "@/lib/client/dictation";
import type { CreationModelCatalogEntry, ResolutionTierNote } from "@/lib/creationModelCatalog";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import {
  type GenerationCapabilityConflict,
  type GenerationInputRole,
  type GenerationRecipe,
  type GenerationRecipeInput,
  type VisibleModelParameterSpec,
  pruneModelParameters,
} from "@muvka/shared";
import {
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  Film,
  Image as ImageIcon,
  Loader2,
  Music,
  Plus,
  SlidersHorizontal,
  Sparkles,
  Video as VideoIcon,
  X,
} from "lucide-react";
import { type ChangeEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatMediaExtent, formatVersionDate } from "../home/mediaVersionFormat";
import { ComposerReferenceStage } from "./ComposerReferenceStage";
import { ModelParameterFields } from "./ModelParameterFields";
import {
  ReferenceTray,
  inputMediaKind,
  referenceDeckStyle,
  referenceRoleLabel,
} from "./ReferenceTray";
import {
  type VideoComposerRoute,
  acceptForKinds,
  switchModality as applyModalityWithCatalog,
  applyVideoComposerRoute,
  referenceSlotPlan,
  videoComposerRouteAvailable,
  videoComposerRouteOf,
} from "./creationCatalogModel";
import {
  type AudioControlState,
  type ComposerConflictField,
  type ComposerModelFamilyOption,
  type ComposerModelOption,
  type ComposerReferenceOption,
  FALLBACK_CREATION_ASPECT_OPTIONS,
  FALLBACK_CREATION_IMAGE_RESOLUTION_OPTIONS,
  type UiCapabilityProjection,
  type UiModeCapability,
  VALIDATION_DEBOUNCE_MS,
  aspectOptionsFor,
  audioControlState,
  composerModelFamilyLabel,
  composerSpecTriggerLabel,
  conflictFieldKeys,
  conflictedReferenceKeys,
  countChoicesFor,
  draftFamilyOptions,
  durationOptionsFor,
  insertMentionText,
  localCapabilityConflicts,
  mergeComposerConflicts,
  modelOptionsForModality,
  moveReferenceInput,
  newGenerationRequestId,
  optionsWithCurrent,
  ratioIconBoxSize,
  referenceInputKey,
  removeReferenceInputs,
  resolutionOptionsFor,
  resolutionTierQuality,
  resolveMentionCaret,
  retargetRecipeModality,
  selectedDraftFamily,
  videoResolutionChoices,
  videoResolutionLabel,
  visibleComposerConflicts,
  visibleDraftIssues,
  withImageOutput,
  withModelParameters,
  withPromptText,
  withRecipeControls,
  withRecipeInputs,
  withRecipeSelection,
  withVideoOutput,
} from "./creationComposerModel";

/** 生成卡的渲染入参；取数、请求与持久化都在父级，本组件只管草稿与交互。 */
export interface GenerationComposerProps {
  /** 受控的标准 recipe 草稿（D-016）。 */
  recipe: GenerationRecipe;
  onRecipeChange: (recipe: GenerationRecipe) => void;
  /** UI 能力投影；每一项可用性判断都取自这里。 */
  capability: UiCapabilityProjection | null;
  /** 父级 validate API 调用返回的字段级冲突。 */
  remoteConflicts?: GenerationCapabilityConflict[];
  /** 父级的提交进行中——提交按钮显示为不可用。 */
  submitPending?: boolean;
  /** 防抖后的远端校验请求；真正的 fetch 在父级。 */
  onValidateRequest?: (recipe: GenerationRecipe) => void;
  /** 父级执行提交；第二个参数是客户端请求 id（C-005 幂等键）。 */
  onSubmit: (recipe: GenerationRecipe, requestId: string) => void;
  /**
   * F-015：按 scope 的上传通道，归父级所有（shell 带着草稿 scope POST
   * `/api/creation/assets/upload`）。没有它时上传入口整块不渲染——不可用的能力宁可不显示，也不做假的。
   */
  onUpload?: (files: FileList | null, slotRole?: GenerationInputRole) => void;
  /** 父级的上传进行中——等待期间禁用选择器。 */
  uploadPending?: boolean;
  /**
   * 20260925 工具栏重设计：父级持有的 `GET /api/me/catalog` 模型行——旧下拉通路，仅为仍按原始模型
   * 列表驱动下拉的调用方保留；模型选择的正主是下面的 `catalogFamilies`。
   */
  modelOptions?: readonly ComposerModelOption[];
  /**
   * 20260926 模型选择器重设计：父级持有的目录条目，由 composer 聚合成每个模型族一行
   * （"MiniMax H3" / "ComfyUI 图像" / "Seedance 2.5"），原始 profile id 不会出现在触发器上。
   * 传入 + `onSelectModelFamily` 是拥有模型选择权的受支持方式；缺省时回退 `modelOptions`。
   *
   * 20260926 可见性规则：传「可见子集」（`visibleCreationCatalog` 过滤后的）——只含启用的连接。
   * 父级的配方逻辑（启动/校准/能力投影）必须喂同一份过滤后的列表，触发器与菜单才不会各说各话，
   * 被禁用的模型既不会被提供也不会被钉住。
   */
  catalogFamilies?: readonly CreationModelCatalogEntry[];
  /**
   * 选中一个模型族——由父级应用（`applyFamily`）：只有父级能重新钉住服务当前模式的 profile，
   * 并让输出规格随族收敛。
   */
  onSelectModelFamily?: (familyId: string) => void;
  /** 视频参考路线选择；由父级按模型目录应用 profile 和输入角色映射。 */
  onSelectVideoRoute?: (route: VideoComposerRoute) => void;
  /**
   * 父级持有的库素材（`GET /api/creation/assets` 分页），由工具条的 @ 菜单提供；缺失时菜单里只有空态
   * 提示，按钮仍在。
   */
  referenceOptions?: readonly ComposerReferenceOption[];
  /** 把一个库素材加成草稿参考；角色推断留在父级。 */
  onAddReference?: (asset: ComposerReferenceOption) => void;
}

function videoComposerRouteLabel(route: VideoComposerRoute, t: Dict): string {
  switch (route) {
    case "text":
      return t.generationComposerModeVideoText;
    case "omni_reference":
      return t.generationComposerModeReference;
    case "first_last":
      return t.generationComposerModeFirstLast;
    case "smart_multi_frame":
      return t.generationComposerModeSmartMultiFrame;
    case "first":
      return t.generationComposerModeFirst;
    case "last":
      return t.generationComposerModeLast;
    case "edit":
      return t.generationComposerModeEdit;
    case "extend":
      return t.generationComposerModeExtend;
  }
}

const VIDEO_COMPOSER_ROUTES: readonly VideoComposerRoute[] = [
  "text",
  "omni_reference",
  "first_last",
  "smart_multi_frame",
];

interface ComposerChipSelectProps {
  ariaLabel: string;
  chip: string;
  conflict?: string;
  value: string;
  options: Array<{ value: string; label: string; disabled?: boolean }>;
  onChange: (value: string) => void;
  /**
   * 20260925 工具栏重设计：裸 select 去掉胶囊底色——该行的触发器在悬停前读起来像纯文本（参考图3 顶栏）。
   */
  bare?: boolean;
}

/**
 * 20260926 图片规格对齐即梦: K ladder tiers carry their quality prefix —
 * `标清 1.5K` / `高清 2K` / `超清 4K` (reference panel); tiers outside the
 * ladder render verbatim.
 */
function resolutionOptionLabel(resolution: string, t: Dict): string {
  const quality = resolutionTierQuality(resolution);
  if (quality === "standard") return `${t.generationComposerResolutionStandard} ${resolution}`;
  if (quality === "hd") return `${t.generationComposerResolutionHd} ${resolution}`;
  if (quality === "uhd") return `${t.generationComposerResolutionUhd} ${resolution}`;
  return resolution.toUpperCase();
}

function resolutionTierNoteLabel(note: ResolutionTierNote, t: Dict): string {
  const labels: Record<ResolutionTierNote, string> = {
    draft: t.generationComposerTierDraft,
    native: t.generationComposerTierNative,
    hd: t.generationComposerTierHd,
    upscaled: t.generationComposerTierUpscaled,
  };
  return labels[note];
}

/**
 * 紧凑的规格选择器（D-009/D-010、D4）：原生 select 做成胶囊 chip，保留真实表单控件语义、键盘导航与
 * 可访问性。
 */
function ComposerChipSelect(props: ComposerChipSelectProps) {
  return (
    <label
      className={`generation-composer-chip generation-composer-chip-select${props.bare ? " generation-composer-chip-bare" : ""}`}
      data-chip={props.chip}
      data-conflict={props.conflict}
    >
      <span className="sr-only">{props.ariaLabel}</span>
      <select
        aria-label={props.ariaLabel}
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
      >
        {props.options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </option>
        ))}
      </select>
      <ChevronDown size={14} aria-hidden="true" />
    </label>
  );
}

/**
 * F-015 / 20260925 输入卡重设计：参考截图里那个倾斜的上传框——真实的可访问按钮（打开多选文件对话框，
 * D-010/D-014：可访问名、可见焦点）加一个隐藏的 file input。composer 不发请求，上传由父级的 `onUpload`
 * 按 scope POST；上传落地后参考牌堆的缩略图排在附件列前面，这个框缩成其后的紧凑「+」chip（20260925
 * 图2）。每次 change 后清空 input，重选同一个文件仍然有效。
 */
function ComposerUploadBox({
  onUpload,
  pending,
  caption,
  compact,
}: {
  onUpload: (files: FileList | null) => void;
  pending?: boolean;
  caption?: string | null;
  /** 20260925 图2：已有参考后该框缩成缩略图列尾部的小「+」chip，说明文字随之消失。 */
  compact?: boolean;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement | null>(null);
  function handleChange(event: ChangeEvent<HTMLInputElement>) {
    onUpload(event.target.files);
    event.target.value = "";
  }
  return (
    <>
      <button
        type="button"
        className={compact ? "generation-composer-upload-chip" : "generation-composer-upload-box"}
        data-composer-upload="true"
        aria-label={t.creationHomeUploadAsset}
        title={t.creationHomeUploadAsset}
        disabled={pending === true}
        onClick={() => inputRef.current?.click()}
      >
        <Plus size={compact ? 15 : 20} aria-hidden="true" />
        {!compact && caption ? (
          <span className="generation-composer-upload-caption" aria-hidden="true">
            {caption}
          </span>
        ) : null}
      </button>
      <input
        ref={inputRef}
        type="file"
        multiple
        accept="image/*,video/*,audio/*"
        className="sr-only"
        tabIndex={-1}
        aria-label={t.creationHomeUploadAsset}
        onChange={handleChange}
      />
    </>
  );
}

/**
 * 20260925 工具栏重设计：触发器 + 弹层的公共实现。触发器是带 `aria-expanded` 的真实 button；弹层在
 * 外部 pointerdown、Escape（焦点回到触发器）或调用方 close 回调后关闭。单选菜单选后关闭，规格面板连续调整。
 * 选项由调用方通过 children 回调渲染成
 * 真实 button（D-010）。
 *
 * 弹层用 portal 挂到 `document.body` 并带 fixed 坐标，避免被工作区滚动容器裁掉。
 * 坐标会夹回视口，宽面板与贴底的 composer 都不越界。
 */
function ComposerMenu(props: {
  /** 稳定的 data 钩子，同时是被冲突描边的 chip 名（`data-chip`）。 */
  id: string;
  ariaLabel: string;
  trigger: ReactNode;
  popoverClassName?: string;
  conflict?: boolean | string;
  /**
   * 单选菜单保留 listbox 契约（role/option/aria-selected）。多分区的弹层（画幅面板）不走这套——它的
   * 选项是按分区成组的切换按钮。
   */
  listbox?: boolean;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    // 先贴触发器的下边缘；宽度/高度量到之后下面那个 effect 再夹回视口。
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect) setPos({ top: rect.bottom + 6, left: rect.left });
  }, [open]);

  // 弹层尺寸可测后把它夹回视口：横向会溢出就右对齐，纵向会溢出就翻到触发器上方（贴底的 composer）。
  useEffect(() => {
    if (!open || !pos) return;
    const el = popoverRef.current;
    if (!el) return;
    const menuRect = el.getBoundingClientRect();
    const viewportWidth = document.documentElement.clientWidth;
    const viewportHeight = document.documentElement.clientHeight;
    let { top, left } = pos;
    if (left + menuRect.width > viewportWidth - 12) {
      left = Math.max(12, viewportWidth - 12 - menuRect.width);
    }
    if (menuRect.height > 0 && top + menuRect.height > viewportHeight - 12) {
      top = Math.max(12, top - menuRect.height - 50);
    }
    if (left !== pos.left || top !== pos.top) setPos({ top, left });
  }, [open, pos]);

  useEffect(() => {
    if (!open) return;
    function handlePointerDown(event: PointerEvent) {
      const target = event.target as Node;
      if (rootRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      setOpen(false);
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      // 捕获阶段：早于 React root 的冒泡处理器，这次 Escape 归打开的菜单所有，shell 的抽屉不会被关掉。
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    }
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="generation-composer-menu-root">
      <button
        type="button"
        ref={triggerRef}
        className="generation-composer-trigger"
        data-composer-trigger={props.id}
        data-chip={props.id}
        data-conflict={props.conflict ? "true" : undefined}
        aria-haspopup={props.listbox === false ? "dialog" : "listbox"}
        aria-expanded={open}
        aria-label={props.ariaLabel}
        title={props.ariaLabel}
        onClick={() => setOpen((current) => !current)}
      >
        {props.trigger}
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={popoverRef}
            className={`generation-composer-menu popover${props.popoverClassName ? ` ${props.popoverClassName}` : ""}`}
            style={{ top: pos.top, left: pos.left }}
            role={props.listbox === false ? "dialog" : "listbox"}
            aria-label={props.ariaLabel}
            tabIndex={-1}
            data-composer-menu={props.id}
          >
            {props.children(() => {
              setOpen(false);
              triggerRef.current?.focus();
            })}
          </div>,
          document.body,
        )}
    </div>
  );
}

/** 菜单里的一个可选行：真实 button，选中时右侧带勾。 */
function ComposerMenuOption(props: {
  selected?: boolean;
  disabled?: boolean;
  title?: string;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={props.selected === true}
      className="generation-composer-menu-option"
      data-composer-option="true"
      disabled={props.disabled}
      title={props.title}
      onClick={props.onSelect}
    >
      <span className="generation-composer-menu-option-body">{props.children}</span>
      {props.selected === true && (
        <Check size={14} aria-hidden="true" className="generation-composer-menu-check" />
      )}
    </button>
  );
}

/** 不可选的提示行（provider 分组标题 / 空态）。 */
function ComposerMenuHint(props: { children: ReactNode; hint?: boolean }) {
  return (
    <p
      className={`generation-composer-menu-hint${props.hint ? " generation-composer-menu-empty" : ""}`}
    >
      {props.children}
    </p>
  );
}

/**
 * 渲染整张生成卡。草稿是受控的：所有变更走 `props.onRecipeChange`，本组件不保留 recipe 副本。
 *
 * 父级需要知道的：`onValidateRequest` 由 300ms 防抖的 effect 调用（每次草稿变化重置计时）；
 * 提交时本组件生成 C-005 幂等键（`newGenerationRequestId()`），服务端对「同键不同内容」返回 409
 * `idempotency_conflict`，由父级翻成右下角提示（本组件不渲染提交结果）。
 */
export function GenerationComposer(props: GenerationComposerProps) {
  const { t } = useI18n();
  const { recipe, capability } = props;
  const modeCapability: UiModeCapability | null =
    capability?.modes.find((mode) => mode.mode === recipe.mode) ?? null;

  const issues = useMemo(() => visibleDraftIssues(recipe), [recipe]);
  // 本地冲突算完再和父级带回来的远端冲突合并（按 code+path 去重，本地优先），最后统一过滤掉
  // 空草稿专属的 `recipe_incomplete`。
  const conflicts = useMemo(() => {
    const local = capability ? localCapabilityConflicts(recipe, capability) : [];
    // 20260912 修复：原始空草稿不显示 validate API 的 `recipe_incomplete`（空草稿无报错），
    // 由 placeholder 暗示即可。
    return visibleComposerConflicts(
      recipe,
      mergeComposerConflicts(local, props.remoteConflicts ?? []),
    );
  }, [recipe, capability, props.remoteConflicts]);
  const conflictFields = useMemo<Set<ComposerConflictField>>(
    () => conflictFieldKeys(conflicts),
    [conflicts],
  );

  // 20260925 工具栏重设计：模型下拉列父级目录里本模态的条目；规格下拉把画幅/分辨率/张数/时长收进一个
  // 弹层。时长另外提供一级 chip，冲突同时描边时长 chip 与规格触发器。
  const catalogOptions = useMemo(
    () => modelOptionsForModality(props.modelOptions ?? [], recipe.modality),
    [props.modelOptions, recipe.modality],
  );
  const catalogFamilies = useMemo(
    () => draftFamilyOptions(recipe, props.catalogFamilies ?? []),
    [recipe, props.catalogFamilies],
  );
  const activeFamily = useMemo(
    () => selectedDraftFamily(recipe, props.catalogFamilies ?? [], catalogFamilies),
    [recipe, props.catalogFamilies, catalogFamilies],
  );
  function catalogEntryForFamily(family: ComposerModelFamilyOption) {
    const entries = (props.catalogFamilies ?? []).filter(
      (entry) => entry.familyId === family.id && entry.capability.modality === recipe.modality,
    );
    return (
      entries.find((entry) => entry.capability.profileRef === capability?.profileRef) ??
      entries.find((entry) => entry.capability.modes.some((mode) => mode.mode === recipe.mode)) ??
      entries[0]
    );
  }
  const activeCatalogFamily = activeFamily ? catalogEntryForFamily(activeFamily) : undefined;
  // 规格弹层只有一个触发器，多项冲突时按下面的固定顺序取第一个命中的字段描边（顺序即优先级）。
  const specConflictField = useMemo<ComposerConflictField | null>(() => {
    for (const field of ["aspect", "resolution", "duration", "count"] as const) {
      if (conflictFields.has(field)) return field;
    }
    return null;
  }, [conflictFields]);

  const [droppedParamCount, setDroppedParamCount] = useState<number | null>(null);

  const modelParamSpecs = useMemo<VisibleModelParameterSpec[]>(() => {
    if (recipe.selection.policy !== "pinned") return [];
    const specs = activeCatalogFamily?.parameters?.[recipe.mode];
    return (specs as VisibleModelParameterSpec[] | undefined) ?? [];
  }, [recipe.selection.policy, recipe.mode, activeCatalogFamily]);

  const hasParamConflict = useMemo(() => {
    return props.remoteConflicts?.some(
      (c) => c.path[0] === "modelParameters" || c.path[c.path.length - 1] === "modelParameters",
    );
  }, [props.remoteConflicts]);

  const prevRecipeRef = useRef<{ policy: string; model?: string; mode: string }>({
    policy: recipe.selection.policy,
    model: recipe.selection.policy === "pinned" ? recipe.selection.modelName : undefined,
    mode: recipe.mode,
  });

  useEffect(() => {
    const prev = prevRecipeRef.current;
    const currentPolicy = recipe.selection.policy;
    const currentModel =
      recipe.selection.policy === "pinned" ? recipe.selection.modelName : undefined;
    const currentMode = recipe.mode;

    if (prev.policy !== currentPolicy || prev.model !== currentModel || prev.mode !== currentMode) {
      prevRecipeRef.current = { policy: currentPolicy, model: currentModel, mode: currentMode };
      if (recipe.modelParameters && Object.keys(recipe.modelParameters).length > 0) {
        if (currentPolicy !== "pinned") {
          const droppedCount = Object.keys(recipe.modelParameters).length;
          setDroppedParamCount(droppedCount);
          props.onRecipeChange(withModelParameters(recipe, null));
        } else {
          const specs =
            (activeCatalogFamily?.parameters?.[currentMode] as
              | VisibleModelParameterSpec[]
              | undefined) ?? [];
          const { kept, droppedKeys } = pruneModelParameters(
            recipe.modelParameters,
            specs,
            currentMode,
          );
          if (droppedKeys.length > 0) {
            setDroppedParamCount(droppedKeys.length);
            props.onRecipeChange(withModelParameters(recipe, kept));
          }
        }
      }
    }
  }, [recipe, activeCatalogFamily, props.onRecipeChange]);

  // 20260912：提示词输入框自动增高——玻璃卡里它是无边框的，随内容长到 CSS 的 max-height
  // （340px，creationHome.css）为止，更长就在框内滚动。每次渲染后重新量高，任何草稿变化
  //（含 hydration）都能调整到正确高度。
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const firstLastUploadRef = useRef<HTMLInputElement | null>(null);
  const smartMultiUploadRef = useRef<HTMLInputElement | null>(null);
  const pendingFrameRoleRef = useRef<GenerationInputRole | null>(null);
  useEffect(() => {
    const element = promptRef.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  });

  const { onValidateRequest } = props;
  useEffect(() => {
    if (!onValidateRequest) return;
    // D-002/D-009：草稿稳定 300ms 才发一次远端校验，真正的 API 调用在父级（见文件头）。
    // `onValidateRequest` 变化会重置计时，父级必须给稳定引用。
    const timer = setTimeout(() => onValidateRequest(recipe), VALIDATION_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [recipe, onValidateRequest]);

  const video = recipe.modality === "video" ? recipe.output.video : null;
  const durationChoices = video
    ? optionsWithCurrent(
        modeCapability ? durationOptionsFor(modeCapability, video.resolution).map(String) : [],
        String(video.durationSec),
      )
    : [];
  const image = recipe.modality === "image" ? recipe.output.image : null;
  const audio: AudioControlState | null = video
    ? audioControlState(
        modeCapability?.audioOutput ?? (capability ? "optional" : "none"),
        video.audioIntent,
      )
    : null;
  const videoRoute = videoComposerRouteOf(recipe);
  const isFirstLastVideo = video !== null && recipe.mode === "first_last";
  const isSmartMultiFrame =
    video !== null &&
    recipe.mode === "reference" &&
    recipe.controls.videoReferenceStrategy === "smart_multi_frame";
  const currentLegacyRoute = ["first", "last", "edit", "extend"].includes(recipe.mode)
    ? ([recipe.mode] as VideoComposerRoute[])
    : [];
  // 模式是固定创作入口；目录收窄只能禁用，不能让参考入口随部署变化消失。
  const videoRouteOptions = [...VIDEO_COMPOSER_ROUTES, ...currentLegacyRoute].map((route) => ({
    route,
    disabled:
      props.catalogFamilies !== undefined &&
      !videoComposerRouteAvailable(props.catalogFamilies, route),
  }));
  const capabilityReferencePlan = referenceSlotPlan(modeCapability);
  const frameStagePlan = {
    frames: ["first_frame", "last_frame"] as GenerationInputRole[],
    pool: { kinds: [] as ("image" | "video" | "audio")[], max: 0 },
  };
  const smartImageMax = modeCapability
    ? Math.min(
        modeCapability.maxMixedInputs,
        modeCapability.inputRoles.find((input) => input.role === "reference_image")?.max ?? 0,
      )
    : 10;
  const smartMultiStagePlan = {
    frames: [],
    pool: { kinds: ["image"] as ("image" | "video" | "audio")[], max: smartImageMax },
  };
  const referenceStagePlan = isFirstLastVideo
    ? frameStagePlan
    : isSmartMultiFrame
      ? smartMultiStagePlan
      : capabilityReferencePlan;
  const stageConflictKeys = useMemo(
    () => new Set(conflictedReferenceKeys(recipe, conflicts)),
    [recipe, conflicts],
  );

  /** 冲突否掉的规格 chip 描边（D-009 的字段映射）。 */
  function chipConflict(field: ComposerConflictField): string | undefined {
    return conflictFields.has(field) ? "true" : undefined;
  }

  /** 改提示词正文；受控组件，值经父级回流。 */
  function setPromptText(text: string) {
    props.onRecipeChange(withPromptText(recipe, text));
  }

  /** 语音输入结果插入提示词光标处（选区则替换）；只改草稿，不提交。 */
  function insertDictation(text: string) {
    const element = promptRef.current;
    const value = recipe.prompt.text;
    const next = insertTextAtCursor(
      value,
      element?.selectionStart ?? value.length,
      element?.selectionEnd ?? value.length,
      text,
    );
    setPromptText(next.value);
    requestAnimationFrame(() => {
      element?.focus();
      element?.setSelectionRange(next.caret, next.caret);
    });
  }

  /**
   * 切换图片/视频。同模态不做任何事；目录在手时走目录感知路径——重钉到新模态目录推荐的档并收敛
   * 输出块。钉选若跨模态原样保留，提交会被服务端按 capability_conflict 拒掉，而界面只在模态 chip
   * 上描边、模型触发器又兜底显示别的族，用户只会觉得「点击没反应」（20261007 修复）。
   * 参考不在这里删，新模态不接受的角色随后由冲突暴露（D-009）；目录缺失时退回无目录重建。
   */
  function switchModality(modality: "image" | "video") {
    if (modality === recipe.modality) return;
    if (props.catalogFamilies && props.catalogFamilies.length > 0) {
      props.onRecipeChange(applyModalityWithCatalog(props.catalogFamilies, recipe, modality));
      return;
    }
    props.onRecipeChange(retargetRecipeModality(recipe, modality, capability));
  }

  /**
   * 表单提交。父级提交进行中（`submitPending`）直接返回，避免重复提交；草稿非法或存在冲突时按钮只是
   * `aria-disabled`，仍会走到这里——挡下提交的不是这个分支，而是父级的校验与解析。
   */
  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (props.submitPending) return;
    props.onSubmit(recipe, newGenerationRequestId());
  }

  // 20260925 反馈（红框内容不能出现）：冲突与草稿问题不再渲染成消息框，草稿非法时只描边受影响的
  // chip 并挡住提交（`submitUnavailable`）。
  const submitUnavailable = props.submitPending || issues.length > 0 || conflicts.length > 0;

  // 20260925 输入卡重设计：@ 提及——输入「@」打开参考菜单（草稿里已上传的资产，用文件名做标签），
  // 选中一项把触发用的「@」改写成 `@{label} ` 记号。提及仍只是提示词正文——被引用的媒体本身另走
  // recipe input（对应参考截图里的「@图片1 模仿 @视频1」写法）。
  /** 提及状态；`trigger`/`caret` 是相对 textarea 当前值的下标。 */
  const [mention, setMention] = useState<{ trigger: number; caret: number } | null>(null);
  /** 键盘导航高亮的候选序号（`mentionItems` 的下标）。 */
  const [mentionActive, setMentionActive] = useState(0);
  /** 提及菜单的候选：草稿已有的参考，按 ordinal 排序。 */
  const mentionItems = useMemo(
    () => [...recipe.inputs].sort((a, b) => a.ordinal - b.ordinal),
    [recipe.inputs],
  );

  /** 输入变化时重算提及触发点；光标不在「@」后就关闭菜单。 */
  function handlePromptChange(event: ChangeEvent<HTMLTextAreaElement>) {
    const value = event.target.value;
    setPromptText(value);
    setMention(resolveMentionCaret(value, event.target.selectionStart));
    setMentionActive(0);
  }

  /** 把菜单里选中的参考写成提示词记号，并让焦点回到 textarea 继续输入。 */
  function selectMention(input: GenerationRecipeInput) {
    if (!mention) return;
    props.onRecipeChange(
      withPromptText(
        recipe,
        insertMentionText(recipe.prompt.text, mention, input.label ?? input.mediaVersionId),
      ),
    );
    setMention(null);
    promptRef.current?.focus();
  }

  /** 快捷键提交与提及菜单的键盘导航：Ctrl/Cmd+Enter 提交；菜单展开时上下循环、Enter 选中、Escape 关闭。 */
  function handlePromptKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      if (!props.submitPending) {
        props.onSubmit(recipe, newGenerationRequestId());
      }
      return;
    }
    if (!mention) return;
    if (event.key === "Escape") {
      // 这次 Escape 归提及菜单所有，同一次按键不能再触发 shell 的抽屉关闭。
      event.stopPropagation();
      setMention(null);
      return;
    }
    if (mentionItems.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setMentionActive((index) => (index + 1) % mentionItems.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setMentionActive((index) => (index - 1 + mentionItems.length) % mentionItems.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const item = mentionItems[mentionActive];
      if (item) selectMention(item);
    }
  }

  return (
    <form
      className="generation-composer"
      data-composer="true"
      data-modality={recipe.modality}
      onSubmit={handleSubmit}
    >
      {/*
       * 20260925 输入卡重设计（参考截图）+ 图2 反馈：附件列在提示词左边，且让参考打头——缩略图列是
       * 卡身第一个元素，上传入口缩成列尾的紧凑「+」chip 跟在它后面；还没有参考时这一列就只有倾斜上传框。
       */}
      <div className="generation-composer-body" data-composer-body="true">
        {/* 附件列带牌堆几何变量（见 `referenceDeckStyle`），上传 chip 才能跟着牌堆展开；列宽是
            `creationHome.css` 里冻结的 gutter——牌堆在预留空间内生长，加参考不会推动右侧提示词。 */}
        <div
          className="generation-composer-attachments"
          data-reference-stage={
            isFirstLastVideo ? "first-last" : isSmartMultiFrame ? "smart-multi-frame" : undefined
          }
          style={referenceDeckStyle(recipe.inputs)}
        >
          {isFirstLastVideo || isSmartMultiFrame ? (
            <>
              <ComposerReferenceStage
                inputs={recipe.inputs}
                plan={referenceStagePlan}
                variant={isFirstLastVideo ? "first-last" : "smart-multi-frame"}
                conflictKeys={stageConflictKeys}
                uploadPending={props.uploadPending}
                onPick={
                  props.onUpload
                    ? (role) => {
                        if (role) {
                          pendingFrameRoleRef.current = role;
                          firstLastUploadRef.current?.click();
                        } else {
                          smartMultiUploadRef.current?.click();
                        }
                      }
                    : undefined
                }
                onRemove={(key) =>
                  props.onRecipeChange(
                    withRecipeInputs(recipe, removeReferenceInputs(recipe.inputs, [key])),
                  )
                }
                onMove={(ordinal, delta) =>
                  props.onRecipeChange(
                    withRecipeInputs(recipe, moveReferenceInput(recipe.inputs, ordinal, delta)),
                  )
                }
              />
              {isSmartMultiFrame && (
                <p className="gc-stage-hint">{t.generationComposerSmartMultiFrameHint}</p>
              )}
              {props.onUpload && isFirstLastVideo && (
                <input
                  ref={firstLastUploadRef}
                  type="file"
                  accept={acceptForKinds(["image"])}
                  className="sr-only"
                  tabIndex={-1}
                  aria-label={t.generationComposerUploadBoxHint}
                  onChange={(event) => {
                    props.onUpload?.(event.target.files, pendingFrameRoleRef.current ?? undefined);
                    pendingFrameRoleRef.current = null;
                    event.target.value = "";
                  }}
                />
              )}
              {props.onUpload && isSmartMultiFrame && (
                <input
                  ref={smartMultiUploadRef}
                  type="file"
                  multiple
                  accept={acceptForKinds(["image"])}
                  className="sr-only"
                  tabIndex={-1}
                  aria-label={t.generationComposerPoolAdd}
                  onChange={(event) => {
                    props.onUpload?.(event.target.files);
                    event.target.value = "";
                  }}
                />
              )}
            </>
          ) : (
            <>
              {/* D-002 #2：参考缩略图——标签、角色、显式移除。 */}
              <ReferenceTray
                inputs={recipe.inputs}
                onRemove={(key) =>
                  props.onRecipeChange(
                    withRecipeInputs(recipe, removeReferenceInputs(recipe.inputs, [key])),
                  )
                }
              />
              {props.onUpload && (
                <ComposerUploadBox
                  onUpload={props.onUpload}
                  pending={props.uploadPending}
                  caption={recipe.modality === "video" ? t.generationComposerUploadBoxHint : null}
                  compact={recipe.inputs.length > 0}
                />
              )}
            </>
          )}
        </div>

        {/* D-002 #3：无边框、随内容增高的提示词编辑器。 */}
        <label className="generation-composer-prompt">
          <span className="sr-only">{t.generationComposerPromptLabel}</span>
          <textarea
            ref={promptRef}
            className="generation-composer-prompt-input break-words"
            rows={5}
            value={recipe.prompt.text}
            placeholder={
              recipe.modality === "video"
                ? t.generationComposerPromptPlaceholderVideo
                : t.generationComposerPromptPlaceholderImage
            }
            aria-label={t.generationComposerPromptLabel}
            onChange={handlePromptChange}
            onKeyDown={handlePromptKeyDown}
            onBlur={(event) => {
              const next = event.relatedTarget;
              if (next instanceof Element && next.closest('[data-mention-menu="true"]')) return;
              setMention(null);
            }}
          />
        </label>

        {mention && (
          <div
            className="generation-composer-mention popover"
            role="listbox"
            aria-label={t.generationComposerMentionLabel}
            // 焦点留在 textarea（键盘导航在它的 keydown 里）；-1 让辅助技术仍能以编程方式访问 listbox。
            tabIndex={-1}
            data-mention-menu="true"
          >
            {mentionItems.length === 0 ? (
              <p className="generation-composer-mention-empty break-words">
                {t.generationComposerMentionEmpty}
              </p>
            ) : (
              mentionItems.map((input, index) => {
                // 20261004 反馈：菜单行与页脚 @ 素材菜单一样配小预览图——图片走授权媒体入口，
                // 视频/音频渲染种类磁贴，别让文件名裸排在行里。
                const kind = inputMediaKind(input.role);
                return (
                  <button
                    key={referenceInputKey(input)}
                    type="button"
                    role="option"
                    aria-selected={index === mentionActive}
                    className="generation-composer-mention-option"
                    data-mention-option="true"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => selectMention(input)}
                  >
                    {kind === "image" ? (
                      <img
                        className="generation-composer-asset-thumb"
                        src={mediaVersionUrl(input.mediaVersionId)}
                        alt=""
                        loading="lazy"
                      />
                    ) : (
                      <span className="generation-composer-asset-icon" aria-hidden="true">
                        {kind === "video" ? <Film size={16} /> : <Music size={16} />}
                      </span>
                    )}
                    <span className="min-w-0 flex-1 truncate">
                      {input.label ?? input.mediaVersionId}
                    </span>
                    <span className="shrink-0 text-12 text-fg-muted">
                      {referenceRoleLabel(t, input.role)}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        )}
      </div>

      {/*
       * 20260912：规格行——一行紧凑胶囊 chip，每个直接显示当前值（D-009 允许保留非法值以便用户看到
       * 并改回来），行尾是圆形强调色提交按钮。
       */}
      {/*
       * 20260925 工具栏重设计（参考图2/图3）：一行无边框工具条——图片/视频下拉 → 模式 → 模型下拉
       *（已配置连接或官方预设，两者都没有时显示 `t.generationComposerModelEmpty`）→ 画幅/分辨率/张数
       * 弹层 → @ 素材菜单——然后是高级折叠区与圆形强调色提交。没有胶囊外框：触发器是纯图标+文字。
       */}
      <div className="generation-composer-spec" data-composer-spec="true">
        <div className="generation-composer-chips" data-composer-chips="true">
          {/* #2：图片/视频做成一个下拉（参考图2），当前行带勾。 */}
          <ComposerMenu
            id="modality"
            ariaLabel={t.generationComposerModalityLabel}
            trigger={
              <>
                {recipe.modality === "video" ? (
                  <VideoIcon size={16} aria-hidden="true" />
                ) : (
                  <ImageIcon size={16} aria-hidden="true" />
                )}
                <span>
                  {recipe.modality === "video"
                    ? t.generationComposerModalityVideo
                    : t.generationComposerModalityImage}
                </span>
                <ChevronDown size={14} aria-hidden="true" />
              </>
            }
          >
            {(close) => (
              <>
                <ComposerMenuOption
                  selected={recipe.modality === "image"}
                  onSelect={() => {
                    close();
                    switchModality("image");
                  }}
                >
                  <ImageIcon size={16} aria-hidden="true" />
                  {t.generationComposerModalityImage}
                </ComposerMenuOption>
                <ComposerMenuOption
                  selected={recipe.modality === "video"}
                  onSelect={() => {
                    close();
                    switchModality("video");
                  }}
                >
                  <VideoIcon size={16} aria-hidden="true" />
                  {t.generationComposerModalityVideo}
                </ComposerMenuOption>
              </>
            )}
          </ComposerMenu>

          {recipe.modality === "video" && (
            <ComposerMenu
              id="mode"
              ariaLabel={t.generationComposerModeLabel}
              popoverClassName="generation-composer-mode-menu"
              trigger={
                <>
                  <Sparkles size={16} aria-hidden="true" />
                  <span>{videoComposerRouteLabel(videoRoute, t)}</span>
                  <ChevronDown size={14} aria-hidden="true" />
                </>
              }
            >
              {(close) => (
                <>
                  {videoRouteOptions.map(({ route, disabled }) => (
                    <ComposerMenuOption
                      key={route}
                      selected={route === videoRoute}
                      disabled={disabled}
                      title={disabled ? t["generation.capability.mode_unsupported"] : undefined}
                      onSelect={() => {
                        close();
                        if (props.onSelectVideoRoute) {
                          props.onSelectVideoRoute(route);
                        } else {
                          props.onRecipeChange(
                            applyVideoComposerRoute(props.catalogFamilies ?? [], recipe, route),
                          );
                        }
                      }}
                    >
                      <Sparkles size={16} aria-hidden="true" />
                      {videoComposerRouteLabel(route, t)}
                    </ComposerMenuOption>
                  ))}
                </>
              )}
            </ComposerMenu>
          )}

          {/*
           * #3：模型下拉——每个模型族一行（"MiniMax H3"、"ComfyUI 图像"、"Seedance 2.5"），
           * 绝不按能力 profile 一行（20260926 反馈：只有总称，不出现
           * `comfyui:comfyui-minimax-h3-configa-…` 这种长串）。选族是父级的事（`applyFamily`），
           * 由它为当前模式钉住族的 profile。没有配置时触发器和菜单里都渲染 暂无模型。
           */}
          <ComposerMenu
            id="model"
            ariaLabel={t.generationComposerModelPolicyLabel}
            conflict={chipConflict("selection")}
            trigger={
              <>
                <span
                  className={activeFamily ? undefined : "generation-composer-trigger-placeholder"}
                >
                  {activeFamily
                    ? composerModelFamilyLabel(activeFamily)
                    : catalogOptions.length === 0
                      ? t.generationComposerModelEmpty
                      : t.generationComposerModelPolicyAuto}
                </span>
                <ChevronDown size={14} aria-hidden="true" />
              </>
            }
          >
            {(close) => (
              <>
                {/* 目录只放已可运行的模型；空态只留「暂无模型」，不解释原因（20261007 反馈：
                    多余的去处指引是噪音，被过滤连接的状态由设置页承载）。 */}
                {catalogFamilies.length === 0 && (
                  <ComposerMenuHint hint>{t.generationComposerModelEmpty}</ComposerMenuHint>
                )}
                {catalogFamilies.map((family) => {
                  const entry = catalogEntryForFamily(family);
                  const status =
                    entry?.availability === "connected"
                      ? t.generationComposerModelAvailable
                      : entry?.availability === "degraded"
                        ? t.generationComposerModelDegraded
                        : t.generationComposerModelUnavailable;
                  return (
                    <ComposerMenuOption
                      key={family.id}
                      selected={activeFamily?.id === family.id}
                      title={composerModelFamilyLabel(family)}
                      onSelect={() => {
                        close();
                        // The family pick is the shell's to apply: it re-pins the
                        // profile that serves the draft's current mode and
                        // conforms the output spec to that profile.
                        if (props.onSelectModelFamily) {
                          props.onSelectModelFamily(family.id);
                          return;
                        }
                        const first = family.options[0];
                        if (!first) return;
                        props.onRecipeChange(
                          withRecipeSelection(recipe, {
                            policy: "pinned",
                            providerId: first.providerId,
                            modelName: first.modelName,
                          }),
                        );
                      }}
                    >
                      <span className="generation-composer-model-copy">
                        <span className="truncate">{composerModelFamilyLabel(family)}</span>
                        {entry && (
                          <span className="generation-composer-model-meta">
                            {entry.familyProviderName} ·{" "}
                            {entry.deployment === "local"
                              ? t.generationComposerModelLocal
                              : t.generationComposerModelCloud}{" "}
                            · {status}
                          </span>
                        )}
                      </span>
                    </ComposerMenuOption>
                  );
                })}
              </>
            )}
          </ComposerMenu>

          {/*
           * #4：规格弹层（目标图）——画幅、分辨率、生成数量共用一个触发器，图片与视频都可选 1–4 个。
           * 每个选项都是真实按钮；这些字段任一冲突都描边触发器。
           */}
          <ComposerMenu
            id="spec"
            ariaLabel={t.generationComposerSpecLabel}
            conflict={specConflictField !== null}
            popoverClassName="generation-composer-spec-popover"
            listbox={false}
            trigger={
              <>
                <span>{composerSpecTriggerLabel(recipe, t.generationComposerAspectAdaptive)}</span>
                <ChevronDown size={14} aria-hidden="true" />
              </>
            }
          >
            {(close) => {
              const currentAspect = video ? video.aspect : (image?.aspect ?? "");
              const aspectChoices = optionsWithCurrent(
                modeCapability
                  ? aspectOptionsFor(modeCapability)
                  : FALLBACK_CREATION_ASPECT_OPTIONS,
                currentAspect,
              );
              const resolutionChoices = video
                ? videoResolutionChoices(modeCapability)
                : optionsWithCurrent(
                    modeCapability
                      ? resolutionOptionsFor(modeCapability)
                      : // 图片的 K 档兜底独立于 VIDEO-RES-001 视频三档。
                        FALLBACK_CREATION_IMAGE_RESOLUTION_OPTIONS,
                    image?.resolution ?? "",
                  ).map((resolution) => ({
                    resolution,
                    label: resolutionOptionLabel(resolution, t),
                  }));
              return (
                <>
                  <div className="generation-composer-spec-header">
                    <strong>{t.generationComposerSpecLabel}</strong>
                    <button
                      type="button"
                      className="creation-icon-btn"
                      aria-label={t.close}
                      onClick={close}
                    >
                      <X size={16} aria-hidden="true" />
                    </button>
                  </div>
                  <fieldset className="generation-composer-spec-section">
                    <legend className="generation-composer-spec-legend">
                      {t.generationComposerRatioSection}
                    </legend>
                    <div className="generation-composer-ratio-row">
                      {aspectChoices.map((aspect) => (
                        <button
                          key={aspect}
                          type="button"
                          className="generation-composer-ratio-option"
                          data-spec-choice={aspect}
                          aria-pressed={aspect === currentAspect}
                          onClick={() => {
                            props.onRecipeChange(
                              video
                                ? withVideoOutput(recipe, { aspect })
                                : withImageOutput(recipe, { aspect }),
                            );
                          }}
                        >
                          <span
                            className="generation-composer-ratio-icon"
                            aria-hidden="true"
                            style={
                              // 20261004 视频规格对齐即梦：方框尺寸按画幅比例算出来（`ratioIconBoxSize`），
                              // 21:9 是宽扁条、9:16 是竖长条；`adaptive` 等没有固定比例的值回退方块。
                              ratioIconBoxSize(aspect) ?? { width: 14, height: 14 }
                            }
                          >
                            {aspect === "adaptive" ? <SlidersHorizontal size={12} /> : null}
                          </span>
                          <span className="generation-composer-ratio-label">
                            {aspect === "adaptive" ? t.generationComposerAspectAdaptive : aspect}
                          </span>
                        </button>
                      ))}
                    </div>
                  </fieldset>

                  <fieldset className="generation-composer-spec-section">
                    <legend className="generation-composer-spec-legend">
                      {t.generationComposerResolutionSection}
                    </legend>
                    <div className="generation-composer-segment-row generation-composer-resolution-row">
                      {resolutionChoices.map(({ resolution, label }) => {
                        const tierNote =
                          !video && resolution
                            ? activeCatalogFamily?.tierNotes[resolution]
                            : undefined;
                        return (
                          <button
                            key={label}
                            type="button"
                            className="generation-composer-choice-option"
                            data-spec-choice={resolution ?? label}
                            disabled={resolution === null}
                            aria-pressed={
                              video
                                ? label === videoResolutionLabel(video.resolution)
                                : resolution === image?.resolution
                            }
                            onClick={() => {
                              if (resolution === null) return;
                              if (video) {
                                // 各分辨率允许的时长不同：新分辨率不接受当前时长时退到它的第一档，
                                // 否则保留原时长，避免把用户选的时长悄悄换成非法值。
                                const nextDurations = modeCapability
                                  ? durationOptionsFor(modeCapability, resolution)
                                  : [];
                                const nextDuration =
                                  nextDurations.length > 0 &&
                                  !nextDurations.includes(video.durationSec)
                                    ? nextDurations[0]
                                    : video.durationSec;
                                props.onRecipeChange(
                                  withVideoOutput(recipe, {
                                    resolution,
                                    durationSec: nextDuration,
                                  }),
                                );
                              } else {
                                props.onRecipeChange(withImageOutput(recipe, { resolution }));
                              }
                            }}
                          >
                            <span className="generation-composer-resolution-copy">
                              <span className="generation-composer-resolution-label">
                                {label}
                                <Sparkles
                                  size={12}
                                  aria-hidden="true"
                                  className="generation-composer-resolution-sparkle"
                                />
                              </span>
                              {tierNote && (
                                <span className="generation-composer-tier-note">
                                  {resolutionTierNoteLabel(tierNote, t)}
                                </span>
                              )}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </fieldset>

                  {(image || video) && (
                    <fieldset className="generation-composer-spec-section">
                      <legend className="generation-composer-spec-legend">
                        {t.generationComposerCountSection}
                      </legend>
                      <div className="generation-composer-segment-row generation-composer-count-row">
                        {countChoicesFor(video?.count ?? image?.count ?? 1).map((count) => (
                          <button
                            key={count}
                            type="button"
                            className="generation-composer-choice-option"
                            data-spec-choice={String(count)}
                            data-spec-count={String(count)}
                            aria-pressed={count === (video?.count ?? image?.count ?? 1)}
                            onClick={() => {
                              props.onRecipeChange(
                                video
                                  ? withVideoOutput(recipe, { count })
                                  : withImageOutput(recipe, { count }),
                              );
                            }}
                          >
                            {count}
                          </button>
                        ))}
                      </div>
                    </fieldset>
                  )}
                </>
              );
            }}
          </ComposerMenu>

          {video && (
            <ComposerChipSelect
              bare
              ariaLabel={t.generationComposerDurationLabel}
              chip="duration"
              conflict={chipConflict("duration")}
              value={String(video.durationSec)}
              options={durationChoices.map((value) => ({ value, label: `${value}s` }))}
              onChange={(value) =>
                props.onRecipeChange(withVideoOutput(recipe, { durationSec: Number(value) }))
              }
            />
          )}

          {/* D-009 L-006：声音控件跟随模式的音频输出策略（见 `audioControlState`）。 */}
          {audio && audio.kind === "choice" && (
            <ComposerChipSelect
              bare
              ariaLabel={t.generationComposerAudioLabel}
              chip="audio"
              conflict={chipConflict("audio")}
              value={audio.intent}
              options={[
                { value: "silent", label: t.generationComposerAudioSilent },
                { value: "native", label: t.generationComposerAudioNative },
              ]}
              onChange={(audioIntent) =>
                props.onRecipeChange(
                  withVideoOutput(recipe, {
                    audioIntent: audioIntent as "silent" | "native",
                  }),
                )
              }
            />
          )}
          {audio && audio.kind === "locked-native" && (
            <div
              className="generation-composer-chip-static"
              data-chip="audio"
              aria-label={`${t.generationComposerAudioNative}. ${t.generationComposerAudioAlwaysNote}`}
              title={t.generationComposerAudioAlwaysNote}
            >
              <span className="break-words">{t.generationComposerAudioNative}</span>
              <span className="block break-words text-12 text-fg-muted" data-audio-note="always">
                {t.generationComposerAudioAlwaysNote}
              </span>
            </div>
          )}

          {recipe.selection.policy === "pinned" &&
            modelParamSpecs.length > 0 &&
            (() => {
              const overrideCount = Object.keys(recipe.modelParameters ?? {}).length;
              const chipLabel =
                (t as Record<string, string>)["generation.modelParams.chip"] ?? "Model settings";
              return (
                <ComposerMenu
                  id="modelParameters"
                  ariaLabel={chipLabel}
                  conflict={hasParamConflict}
                  popoverClassName="w-80 p-3"
                  trigger={
                    <span
                      className="generation-composer-chip generation-composer-chip-bare"
                      data-chip="modelParameters"
                      data-conflict={hasParamConflict ? "true" : undefined}
                    >
                      {overrideCount > 0 ? `${chipLabel} · ${overrideCount}` : chipLabel}
                    </span>
                  }
                >
                  {() => (
                    <div className="space-y-3">
                      <div className="flex items-center justify-between pb-1 border-b border-line">
                        <span className="font-semibold text-12 text-fg">{chipLabel}</span>
                      </div>
                      <ModelParameterFields
                        specs={modelParamSpecs}
                        values={recipe.modelParameters ?? {}}
                        conflicts={props.remoteConflicts}
                        density="comfortable"
                        onChange={(next) => {
                          setDroppedParamCount(null);
                          props.onRecipeChange(withModelParameters(recipe, next));
                        }}
                      />
                    </div>
                  )}
                </ComposerMenu>
              );
            })()}

          {/*
           * #5：@ 按钮——下拉列出父级持有的库素材；选中一项把它追加成草稿参考（角色由 shell 推断）。
           * 素材库为空时显示共享的空态提示 `t.generationComposerMentionEmpty`。
           *
           * 20260925 反馈：行里显示素材缩略图与原始文件名（生成产物没有文件名时退回 mediaType），
           * 不再只显示 mime 类型。
           */}
          <ComposerMenu
            id="mention"
            ariaLabel={t.generationComposerAssetMentionLabel}
            popoverClassName="generation-composer-asset-menu"
            trigger={<AtSign size={16} aria-hidden="true" />}
          >
            {(close) => (
              <>
                {(props.referenceOptions ?? []).filter(
                  (asset) => !isSmartMultiFrame || asset.mediaKind === "image",
                ).length === 0 && (
                  <ComposerMenuHint hint>{t.generationComposerMentionEmpty}</ComposerMenuHint>
                )}
                {(props.referenceOptions ?? [])
                  .filter((asset) => !isSmartMultiFrame || asset.mediaKind === "image")
                  .map((asset) => {
                    const extent = formatMediaExtent(asset);
                    const date = formatVersionDate(asset.createdAt);
                    const name = asset.displayName ?? asset.mediaType;
                    return (
                      <ComposerMenuOption
                        key={asset.id}
                        title={name}
                        onSelect={() => {
                          props.onAddReference?.(asset);
                          close();
                        }}
                      >
                        {asset.mediaKind === "image" ? (
                          // 与参考牌堆同一个授权媒体入口；浏览器缩放，lazy 加载避免长列表变贵。
                          <img
                            className="generation-composer-asset-thumb"
                            src={mediaVersionUrl(asset.id)}
                            alt=""
                            loading="lazy"
                          />
                        ) : (
                          <span className="generation-composer-asset-icon" aria-hidden="true">
                            {asset.mediaKind === "video" ? (
                              <Film size={16} />
                            ) : asset.mediaKind === "audio" ? (
                              <Music size={16} />
                            ) : (
                              <ImageIcon size={16} />
                            )}
                          </span>
                        )}
                        <span className="min-w-0 flex-1 truncate">{name}</span>
                        <span className="generation-composer-menu-meta">
                          {[extent, date].filter((bit) => bit !== null).join(" · ")}
                        </span>
                      </ComposerMenuOption>
                    );
                  })}
              </>
            )}
          </ComposerMenu>

          {/* 语音输入（D-813）：沿用工具栏触发器外观，识别文本进提示词光标处。 */}
          <DictationButton className="generation-composer-trigger" onText={insertDictation} />

          {/* F-015：按 scope 的上传入口在提示词左侧的附件列里（20260925 输入卡重设计）。 */}
        </div>

        {droppedParamCount !== null && droppedParamCount > 0 && (
          <div
            className="flex items-center justify-between text-11 text-fg-muted px-2.5 py-1.5 bg-surface border border-line rounded-lg mt-1"
            data-testid="model-params-dropped-hint"
          >
            <span>
              {interpolateMessage(
                (t as Record<string, string>)["generation.modelParams.dropped"] ??
                  "{count} model settings were removed because the selected model doesn't support them.",
                { count: droppedParamCount },
              )}
            </span>
            <button
              type="button"
              className="cursor-pointer text-fg-subtle hover:text-fg ml-2 text-12"
              onClick={() => setDroppedParamCount(null)}
              aria-label={t.close ?? "Close"}
            >
              ×
            </button>
          </div>
        )}

        {/* D-009 第二层：高级折叠区，按能力门控。放在 chip 滚动容器之外，面板才不会被裁掉。 */}
        <details
          className="generation-composer-advanced"
          data-advanced="true"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget))
              event.currentTarget.open = false;
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || !event.currentTarget.open) return;
            event.stopPropagation();
            event.currentTarget.open = false;
            event.currentTarget.querySelector("summary")?.focus();
          }}
        >
          <summary className="generation-composer-chip generation-composer-advanced-toggle btn-ghost">
            <SlidersHorizontal size={14} aria-hidden="true" />
            <span>{t.generationComposerAdvancedLabel}</span>
          </summary>
          <div className="generation-composer-advanced-panel popover">
            {video && (
              <label>
                <span className="generation-composer-field-label">
                  {t.generationComposerDurationLabel}
                </span>
                <select
                  className="input"
                  aria-label={t.generationComposerDurationLabel}
                  value={String(video.durationSec)}
                  onChange={(event) =>
                    props.onRecipeChange(
                      withVideoOutput(recipe, { durationSec: Number(event.target.value) }),
                    )
                  }
                >
                  {durationChoices.map((value) => (
                    <option key={value} value={value}>
                      {value}s
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              <span className="generation-composer-field-label">
                {t.generationComposerSeedLabel}
              </span>
              <input
                type="number"
                className="input"
                min={0}
                max={4294967295}
                aria-label={t.generationComposerSeedLabel}
                placeholder={t.generationComposerSeedPlaceholder}
                value={recipe.controls.seed ?? ""}
                onChange={(event) => {
                  // 空串表示不指定 seed；范围与 `GenerationRecipeSchema`（0..4294967295）一致，
                  // 越界值夹回区间，非数字当未填。
                  const raw = event.target.value.trim();
                  const parsed = raw === "" ? undefined : Number.parseInt(raw, 10);
                  const seed =
                    parsed !== undefined && Number.isFinite(parsed)
                      ? Math.min(4294967295, Math.max(0, parsed))
                      : undefined;
                  props.onRecipeChange(
                    withRecipeControls(recipe, {
                      ...recipe.controls,
                      seed,
                    }),
                  );
                }}
              />
            </label>
            <label className="generation-composer-check">
              <input
                type="checkbox"
                aria-label={t.generationComposerPromptEnhancementLabel}
                checked={recipe.controls.promptEnhancement}
                onChange={(event) =>
                  props.onRecipeChange(
                    withRecipeControls(recipe, {
                      ...recipe.controls,
                      promptEnhancement: event.target.checked,
                    }),
                  )
                }
              />
              <span>{t.generationComposerPromptEnhancementLabel}</span>
            </label>
            <label className="generation-composer-check">
              <input
                type="checkbox"
                aria-label={t.generationComposerWatermarkLabel}
                checked={recipe.controls.watermark ?? false}
                onChange={(event) =>
                  props.onRecipeChange(
                    withRecipeControls(recipe, {
                      ...recipe.controls,
                      watermark: event.target.checked,
                    }),
                  )
                }
              />
              <span>{t.generationComposerWatermarkLabel}</span>
            </label>
            {modeCapability?.economyMode && (
              <label className="generation-composer-check">
                <input
                  type="checkbox"
                  aria-label={t.generationComposerEconomyModeLabel}
                  checked={recipe.controls.economyMode ?? false}
                  onChange={(event) =>
                    props.onRecipeChange(
                      withRecipeControls(recipe, {
                        ...recipe.controls,
                        economyMode: event.target.checked,
                      }),
                    )
                  }
                />
                <span>{t.generationComposerEconomyModeLabel}</span>
              </label>
            )}
            {modeCapability && modeCapability.frameRatePolicies.length > 1 && (
              <label>
                <span className="generation-composer-field-label">
                  {t.generationComposerFrameRateLabel}
                </span>
                <select
                  aria-label={t.generationComposerFrameRateLabel}
                  className="input"
                  value={video?.frameRatePolicy ?? modeCapability.frameRatePolicies[0]}
                  onChange={(event) =>
                    props.onRecipeChange(
                      withVideoOutput(recipe, {
                        frameRatePolicy: event.target.value as "provider_native" | "24fps",
                      }),
                    )
                  }
                >
                  {modeCapability.frameRatePolicies.map((policy) => (
                    <option key={policy} value={policy}>
                      {policy}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        </details>

        {/* D-010：不可用状态用 `aria-disabled` 表达，仍可聚焦、可解释。20261007 反馈：按钮收成
            圆形箭头（无文字），提交中图标转 spinner；可朗读名仍由 aria-label 提供。 */}
        <button
          type="submit"
          className="generation-composer-submit"
          data-generation-submit="true"
          data-unavailable={submitUnavailable ? "true" : undefined}
          aria-disabled={submitUnavailable ? "true" : undefined}
          aria-label={
            props.submitPending ? t.generationComposerSubmitting : t.generationComposerSubmit
          }
        >
          {props.submitPending ? (
            <Loader2 size={20} className="gc-spin" aria-hidden="true" />
          ) : (
            <ArrowUp size={20} aria-hidden="true" />
          )}
        </button>
      </div>
    </form>
  );
}
