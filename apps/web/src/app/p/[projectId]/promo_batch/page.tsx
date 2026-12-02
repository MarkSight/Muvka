"use client";

/**
 * 买量批次控制台：建批次、看两阶段进度与对账读数、按镜头矩阵重试单个阶段的失败任务。
 *
 * 数据通道：`GET /api/projects/{projectId}/batches` 取批次列表，带上 `batchId` 时同一个接口再返回该批次的
 * `view`（镜头 × 阶段矩阵）与 `reconciliation`（对账读数）；任务行来自 `/api/projects/{projectId}/tasks`，
 * 与任务页共用 `["tasks", projectId]` 这份缓存。写操作是 `/tasks/{id}/retry|cancel` 与
 * `/batches/{id}/{stop|resume|retry-failed}`，成功后失效对应 query（含 `invalidateTasksQuery`）；
 * 列表与详情每 2500ms 轮询一次，本页不另开 SSE 订阅。
 *
 * 加载、权限与错误继续由页面状态模型裁定；任务为空不代表没有批次。没有批次时保留配置、
 * 创建引导与项目任务，不展示零值批次读数。配方、选中批次、矩阵、任务分别占一个工作区。
 *
 * 动画：只有加载图标的 `animate-spin` 和进度条的 `transition-colors`，没有自研 keyframes。
 *
 * 不变量：
 *   1. 默认选中最新批次，手动选择不受列表轮询重排影响；详情与操作始终对应选中批次；
 *   2. 被 `promo_batch/page.test.ts`、`lib/i18n/dictionaries.test.ts` 与
 *      `lib/server/promoLiteralBoundaries.test.ts` 按源码文本扫描：注释里不得出现生成提示词的接口路径、
 *      `prompt` 后紧跟引号的写法、ASCII 引号包中文，以及中文字面量参与比较的写法。
 */

import { LoadingPanel } from "@/components/StageLoadingShell";
import { StateChip } from "@/components/StateChip";
import { TaskRetryButton } from "@/components/queue/TaskRetryButton";
import { PageToolbar } from "@/components/shell/PageToolbar";
import { api } from "@/lib/api";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import { taskDescription } from "@/lib/client/taskDescription";
import { tasksQueryKey } from "@/lib/client/taskQueueStore";
import { isTaskUnfinished } from "@/lib/client/taskStreamPreview";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type {
  LoopReconciliation,
  LoopReconciliationPhaseProgress,
  LoopReconciliationPhaseSummary,
  PromoBatchClipView,
  PromoBatchStage,
  PromoBatchView,
} from "@/lib/server/promoBatchView";
import {
  type UseMutationResult,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Check, Loader2, Play, Plus, RotateCcw, Square } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import * as React from "react";
import { type PromoTaskRow, promoBatchPageState, visiblePromoTasks } from "./pageState";
import "./promoBatchWorkbench.css";

/** 循环配方的变体轴：一个批次只允许沿一个维度做变体，冲突判定见 `validatePromoLoopRecipe`。 */
export type PromoLoopVariantAxis = "hook" | "style" | "cast" | "cta" | "duration";

/**
 * 循环配方草稿：建批表单的本地状态，也是 `detectVariantAxisConflict` / `validatePromoLoopRecipe` 的输入。
 *
 * 只有一部分字段会随建批请求发出（见 `createBatch` 的 body）；其余字段只留在草稿里，其中一部分
 * 参与变体轴校验与冲突提示。
 */
export interface PromoLoopRecipeDraft {
  name: string;
  /** 买量目的，与项目创建时的同一枚举。 */
  purpose: "ua_creative" | "social_short" | "official_trailer";
  narrativeStyleIds: string[];
  sceneStyleIds: string[];
  formats: string[];
  /**
   * 选角规则。
   *
   * `total` 是每片出现的人数，`leadCount` + `supportCount` 应等于它（本页不校验）；
   * `pool` 是候选位 id 列表，元素多于 `total` 时 `cast` 才成为可用的变体轴。
   */
  casting: {
    total: number;
    leadCount: number;
    supportCount: number;
    pool: string[];
    rotation: "round_robin" | "random" | "weighted";
    /** 选角随机种子；同一个种子重放出同一套阵容，空串在表单里折算为 `default`。 */
    seed: string;
    /** 同一位面在连续多少片内不重复（服务端要求非负整数）；0 表示不做这项约束。 */
    noRepeatWithinN: number;
  };
  /** 片段时长档位，单位秒；表单里以逗号分隔的文本编辑。 */
  durationTiers: Array<string | number>;
  /** 画幅取值域（D-019）；只随请求发送，不参与变体轴判定。 */
  aspects: Array<"16:9" | "9:16">;
  locales: Array<"zh" | "en">;
  /** 一次提交生成的片段数。 */
  count: number;
  /** 本批次允许的变体轴。 */
  variantAxis: PromoLoopVariantAxis;
  /** 每个镜头的候选数，随请求映射为 `candidatesPerTrack`。 */
  variantsPerClip: number;
  hookTypeIds: string[];
  ctaVariantIds: string[];
  /** 玩法实证：`required` 为真时批次里必须有实证片段，素材从 `poolAssetIds` 里取。 */
  gameplayProof: { required: boolean; poolAssetIds: string[] };
  /** 音频来源固定为 `ltx_sync`；`music` 只能是 `false`，配方不带背景音乐轨。 */
  audio: { source: "ltx_sync"; narration: boolean; music: false };
  /** 烧录内容开关：字幕、游戏名、行动号召。 */
  overlay: { subtitles: boolean; gameName: boolean; cta: boolean };
  /** 引擎档位，随请求映射为 `modelTier`。 */
  engineTier: string;
  /** 单任务最大重试次数，0 表示不重试。 */
  maxRetries: number;
  /** 批次内并发任务数。 */
  concurrency: number;
}

/** 新建批次的默认配方；表单初始化与「套用预设」两处都会把 `name` 换成当前语言的默认名。 */
const DEFAULT_PROMO_LOOP_RECIPE: PromoLoopRecipeDraft = {
  name: "Character highlights loop",
  purpose: "ua_creative",
  narrativeStyleIds: ["promo-narrative-cinematic-teaser"],
  sceneStyleIds: ["style-2-d-flat-design"],
  formats: ["character_spotlight"],
  casting: {
    total: 3,
    leadCount: 1,
    supportCount: 2,
    pool: ["lead", "support-a", "support-b"],
    rotation: "round_robin",
    seed: "default",
    noRepeatWithinN: 5,
  },
  durationTiers: ["15"],
  aspects: ["16:9", "9:16"],
  locales: ["zh", "en"],
  count: 50,
  variantAxis: "hook",
  variantsPerClip: 1,
  hookTypeIds: ["movement"],
  ctaVariantIds: ["default"],
  gameplayProof: { required: true, poolAssetIds: [] },
  audio: { source: "ltx_sync", narration: false, music: false },
  overlay: { subtitles: true, gameName: true, cta: true },
  engineTier: "preview",
  maxRetries: 2,
  concurrency: 1,
};

/** 任务行加上本页要用的两个可选字段；字段语义见 `./pageState` 的 `PromoTaskRow`。 */
export type PromoLoopTaskRow = PromoTaskRow & {
  payload?: Record<string, unknown>;
  maxRetries?: number;
};

/**
 * 列出配方里「有多个取值」的维度，顺序固定为 hook → style → cast → cta → duration。
 *
 * 顺序会被冲突提示直接拼进文案，所以不要调整判断次序。
 */
function variantDimensions(recipe: PromoLoopRecipeDraft): PromoLoopVariantAxis[] {
  const dimensions: PromoLoopVariantAxis[] = [];
  if (recipe.hookTypeIds.length > 1) dimensions.push("hook");
  if (recipe.narrativeStyleIds.length > 1 || recipe.sceneStyleIds.length > 1) {
    dimensions.push("style");
  }
  if (recipe.casting.pool.length > recipe.casting.total) dimensions.push("cast");
  if (recipe.ctaVariantIds.length > 1) dimensions.push("cta");
  if (recipe.durationTiers.length > 1) dimensions.push("duration");
  return dimensions;
}

/** `variantDimensions` 的同义入口，导出给页面测试断言「哪些维度冲突」。 */
function detectVariantAxisConflict(recipe: PromoLoopRecipeDraft): PromoLoopVariantAxis[] {
  return variantDimensions(recipe);
}

/**
 * 校验配方是否只沿一个变体轴取值。
 *
 * 规则：有多个维度可取多值时失败；只有一个维度可取多值时，它必须等于配方选中的 `variantAxis`。
 * 失败返回 `variant_axis_conflict` 与冲突维度列表（顺序取自 `variantDimensions`），成功不保证服务端也接受。
 */
function validatePromoLoopRecipe(recipe: PromoLoopRecipeDraft):
  | { ok: true }
  | {
      ok: false;
      code: "variant_axis_conflict";
      conflictDimensions: PromoLoopVariantAxis[];
    } {
  const dimensions = variantDimensions(recipe);
  if (dimensions.length > 1 || (dimensions.length === 1 && dimensions[0] !== recipe.variantAxis)) {
    return { ok: false, code: "variant_axis_conflict", conflictDimensions: dimensions };
  }
  return { ok: true };
}

/** 把数组渲染成逗号加空格的文本，与 `csvStrings` 互逆（空项除外）。 */
function csvValue(values: readonly (string | number)[]): string {
  return values.join(", ");
}

/** 解析输入框里的逗号分隔文本：去首尾空白、丢掉空项，不改大小写也不去重。 */
function csvStrings(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * 配方表单里的一行受控输入。
 *
 * 只把原始字符串交给调用方，不做数值校验：数字输入的空串由调用方的 `Number(value) || 默认值` 折算，
 * 所以这里的 `min` 只是浏览器提示，不是下限保证。
 */
function RecipeInput({
  label,
  value,
  onChange,
  type = "text",
  min,
  testId,
}: {
  label: string;
  value: string | number;
  onChange: (value: string) => void;
  type?: "text" | "number";
  min?: number;
  testId?: string;
}) {
  return (
    <label className="space-y-1 text-12 text-fg-muted">
      <span>{label}</span>
      <input
        className="input w-full"
        type={type}
        min={min}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        data-testid={testId}
      />
    </label>
  );
}

/**
 * 建批配方表单：收集草稿、就地校验变体轴冲突，通过后由调用方提交。
 *
 * 提交按钮在冲突未解决或请求在飞时禁用。画幅与语言是纯多选，取消到空不会被本页拦住——服务端
 * `BatchParamsSchema` 要求 `aspects` 至少一项，那时请求以 `invalid_input` 失败。预设按钮用默认配方
 * 覆盖整份草稿，只把名字换成当前语言。
 */
function PromoLoopRecipeEditor({
  recipe,
  onChange,
  onSubmit,
  isPending,
  error,
}: {
  recipe: PromoLoopRecipeDraft;
  onChange: (recipe: PromoLoopRecipeDraft) => void;
  onSubmit: () => void;
  isPending: boolean;
  error: string | null;
}) {
  const { t } = useI18n();
  const validation = validatePromoLoopRecipe(recipe);
  const update = (patch: Partial<PromoLoopRecipeDraft>) => onChange({ ...recipe, ...patch });
  const updateCasting = (patch: Partial<PromoLoopRecipeDraft["casting"]>) =>
    update({ casting: { ...recipe.casting, ...patch } });
  const conflict = validation.ok ? [] : validation.conflictDimensions;
  const toggleAspect = (aspect: "16:9" | "9:16") =>
    update({
      aspects: recipe.aspects.includes(aspect)
        ? recipe.aspects.filter((item) => item !== aspect)
        : [...recipe.aspects, aspect],
    });
  const toggleLocale = (locale: "zh" | "en") =>
    update({
      locales: recipe.locales.includes(locale)
        ? recipe.locales.filter((item) => item !== locale)
        : [...recipe.locales, locale],
    });

  return (
    <section
      id="promo-loop-recipe"
      tabIndex={-1}
      className="space-y-3"
      aria-labelledby="promo-loop-recipe-heading"
      data-testid="promo-loop-recipe"
    >
      <div>
        <h2 id="promo-loop-recipe-heading" className="text-18 font-medium text-fg-heading">
          {t.promoLoopRecipeTitle}
        </h2>
        <p className="mt-1 text-12 text-fg-subtle">{t.promoLoopRecipeHint}</p>
      </div>
      <form
        className="panel promo-recipe-form"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <div className="promo-recipe-grid">
          <RecipeInput
            label={t.promoLoopNameLabel}
            value={recipe.name}
            onChange={(value) => update({ name: value })}
            testId="promo-loop-name"
          />
          <label className="space-y-1 text-12 text-fg-muted">
            <span>{t.promoPurpose}</span>
            <select
              className="input w-full"
              value={recipe.purpose}
              onChange={(event) =>
                update({ purpose: event.target.value as PromoLoopRecipeDraft["purpose"] })
              }
            >
              <option value="ua_creative">{t.promoPurpose_ua_creative}</option>
              <option value="social_short">{t.promoPurpose_social_short}</option>
              <option value="official_trailer">{t.promoPurpose_official_trailer}</option>
            </select>
          </label>
          <RecipeInput
            label={t.promoLoopCountLabel}
            type="number"
            min={1}
            value={recipe.count}
            onChange={(value) => update({ count: Math.max(1, Number(value) || 1) })}
            testId="promo-loop-count"
          />
          <fieldset className="space-y-2 text-12 text-fg-muted">
            <legend>{t.videoRatio}</legend>
            <label className="mr-3 inline-flex items-center gap-1">
              <input
                type="checkbox"
                checked={recipe.aspects.includes("16:9")}
                onChange={() => toggleAspect("16:9")}
              />
              16:9
            </label>
            <label className="inline-flex items-center gap-1">
              <input
                type="checkbox"
                checked={recipe.aspects.includes("9:16")}
                onChange={() => toggleAspect("9:16")}
              />
              9:16
            </label>
          </fieldset>
          <RecipeInput
            label={t.promoLoopProofPoolLabel}
            value={csvValue(recipe.gameplayProof.poolAssetIds)}
            onChange={(value) =>
              update({
                gameplayProof: { ...recipe.gameplayProof, poolAssetIds: csvStrings(value) },
              })
            }
          />
          <fieldset className="space-y-2 text-12 text-fg-muted">
            <legend>{t.language}</legend>
            <label className="mr-3 inline-flex items-center gap-1">
              <input
                type="checkbox"
                checked={recipe.locales.includes("zh")}
                onChange={() => toggleLocale("zh")}
              />
              {t.promoLocale_zh}
            </label>
            <label className="inline-flex items-center gap-1">
              <input
                type="checkbox"
                checked={recipe.locales.includes("en")}
                onChange={() => toggleLocale("en")}
              />
              {t.promoLocale_en}
            </label>
          </fieldset>
        </div>

        <details className="promo-recipe-advanced">
          <summary>{t.advanced}</summary>
          <div className="promo-recipe-advanced-body">
            <div className="promo-recipe-grid">
              <RecipeInput
                label={t.promoLoopVariantsPerClip}
                type="number"
                min={1}
                value={recipe.variantsPerClip}
                onChange={(value) => update({ variantsPerClip: Math.max(1, Number(value) || 1) })}
              />
              <RecipeInput
                label={t.promoLoopEngineTier}
                value={recipe.engineTier}
                onChange={(value) => update({ engineTier: value })}
              />
              <RecipeInput
                label={t.promoLoopConcurrency}
                type="number"
                min={1}
                value={recipe.concurrency}
                onChange={(value) => update({ concurrency: Math.max(1, Number(value) || 1) })}
              />
              <RecipeInput
                label={t.promoLoopMaxRetries}
                type="number"
                min={0}
                value={recipe.maxRetries}
                onChange={(value) => update({ maxRetries: Math.max(0, Number(value) || 0) })}
              />
            </div>
            <div className="promo-recipe-grid">
              <RecipeInput
                label={t.promoLoopNarrativeStylesLabel}
                value={csvValue(recipe.narrativeStyleIds)}
                onChange={(value) => update({ narrativeStyleIds: csvStrings(value) })}
              />
              <RecipeInput
                label={t.promoLoopSceneStylesLabel}
                value={csvValue(recipe.sceneStyleIds)}
                onChange={(value) => update({ sceneStyleIds: csvStrings(value) })}
              />
              <RecipeInput
                label={t.promoLoopFormatsLabel}
                value={csvValue(recipe.formats)}
                onChange={(value) => update({ formats: csvStrings(value) })}
              />
            </div>

            <fieldset className="promo-recipe-grid rounded-xl border border-line p-3">
              <legend className="px-1 text-12 text-fg-muted">{t.promoLoopCastingLegend}</legend>
              <RecipeInput
                label={t.promoLoopCastingTotal}
                type="number"
                min={1}
                value={recipe.casting.total}
                onChange={(value) => updateCasting({ total: Math.max(1, Number(value) || 1) })}
              />
              <RecipeInput
                label={t.promoLoopCastingLeads}
                type="number"
                min={1}
                value={recipe.casting.leadCount}
                onChange={(value) => updateCasting({ leadCount: Math.max(1, Number(value) || 1) })}
              />
              <RecipeInput
                label={t.promoLoopCastingSupports}
                type="number"
                min={0}
                value={recipe.casting.supportCount}
                onChange={(value) =>
                  updateCasting({ supportCount: Math.max(0, Number(value) || 0) })
                }
              />
              <RecipeInput
                label={t.promoLoopCastingPool}
                value={csvValue(recipe.casting.pool)}
                onChange={(value) => updateCasting({ pool: csvStrings(value) })}
              />
              <RecipeInput
                label="seed"
                value={recipe.casting.seed}
                onChange={(value) => updateCasting({ seed: value || "default" })}
              />
              <RecipeInput
                label={t.promoLoopCastingNoRepeat}
                type="number"
                min={0}
                value={recipe.casting.noRepeatWithinN}
                onChange={(value) =>
                  updateCasting({ noRepeatWithinN: Math.max(0, Number(value) || 0) })
                }
              />
              <label className="space-y-1 text-12 text-fg-muted">
                <span>{t.promoLoopRotation}</span>
                <select
                  className="input w-full"
                  value={recipe.casting.rotation}
                  onChange={(event) =>
                    updateCasting({
                      rotation: event.target.value as PromoLoopRecipeDraft["casting"]["rotation"],
                    })
                  }
                >
                  <option value="round_robin">round_robin</option>
                  <option value="random">random</option>
                  <option value="weighted">weighted</option>
                </select>
              </label>
            </fieldset>

            <div className="promo-recipe-grid">
              <RecipeInput
                label={t.promoLoopDurationTiersLabel}
                value={csvValue(recipe.durationTiers)}
                onChange={(value) => update({ durationTiers: csvStrings(value) })}
              />
              <label className="space-y-1 text-12 text-fg-muted">
                <span>{t.promoLoopVariantAxisLabel}</span>
                <select
                  className="input w-full"
                  value={recipe.variantAxis}
                  onChange={(event) =>
                    update({ variantAxis: event.target.value as PromoLoopVariantAxis })
                  }
                  data-testid="promo-loop-variant-axis"
                >
                  <option value="hook">{t.promoAxis_hook}</option>
                  <option value="style">{t.promoAxis_style}</option>
                  <option value="cast">{t.promoAxis_cast}</option>
                  <option value="cta">{t.promoAxis_cta}</option>
                  <option value="duration">{t.promoAxis_duration}</option>
                </select>
              </label>
              <RecipeInput
                label={t.promoLoopHookVariantsLabel}
                value={csvValue(recipe.hookTypeIds)}
                onChange={(value) => update({ hookTypeIds: csvStrings(value) })}
              />
              <RecipeInput
                label={t.promoLoopCtaVariantsLabel}
                value={csvValue(recipe.ctaVariantIds)}
                onChange={(value) => update({ ctaVariantIds: csvStrings(value) })}
              />
            </div>
            <div className="flex flex-wrap items-center gap-3 text-12 text-fg-muted">
              <span>{t.promoLoopAudioNote}</span>
              <span>{t.promoLoopOverlayNote}</span>
              <label className="inline-flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={recipe.gameplayProof.required}
                  onChange={(event) =>
                    update({
                      gameplayProof: { ...recipe.gameplayProof, required: event.target.checked },
                    })
                  }
                />
                {t.promoLoopRequireProof}
              </label>
              <label className="inline-flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={recipe.overlay.subtitles}
                  onChange={(event) =>
                    update({ overlay: { ...recipe.overlay, subtitles: event.target.checked } })
                  }
                />
                {t.promoOverlaySubtitles}
              </label>
              <label className="inline-flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={recipe.overlay.gameName}
                  onChange={(event) =>
                    update({ overlay: { ...recipe.overlay, gameName: event.target.checked } })
                  }
                />
                {t.promoOverlayGameName}
              </label>
              <label className="inline-flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={recipe.overlay.cta}
                  onChange={(event) =>
                    update({ overlay: { ...recipe.overlay, cta: event.target.checked } })
                  }
                />
                {t.promoOverlayCta}
              </label>
            </div>
          </div>
        </details>

        {conflict.length > 0 && (
          <p
            className="rounded-lg border border-status-danger-border bg-status-danger-soft px-3 py-2 text-14 text-status-danger-fg"
            role="alert"
            data-testid="promo-loop-variant-conflict"
          >
            {interpolateMessage(t.promoLoopVariantConflict, {
              axes: conflict
                .map((axis) => (t as Record<string, string>)[`promoAxis_${axis}`] ?? axis)
                .join("、"),
            })}
          </p>
        )}

        <div className="promo-recipe-actions flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            className="btn-ghost"
            onClick={() => onChange({ ...DEFAULT_PROMO_LOOP_RECIPE, name: t.promoLoopNameDefault })}
          >
            {t.promoLoopApplyPreset}
          </button>
          <div className="flex flex-wrap items-center gap-3">
            {error && (
              <span className="text-14 text-status-danger-fg" role="alert">
                {error}
              </span>
            )}
            <button
              type="submit"
              className="btn"
              disabled={!validation.ok || isPending}
              data-testid="promo-loop-submit"
            >
              {isPending ? (
                <Loader2 size={15} className="animate-spin" aria-hidden="true" />
              ) : (
                <Play size={15} aria-hidden="true" />
              )}
              {isPending ? t.promoLoopCreating : t.promoLoopSubmit}
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}

/**
 * 两阶段进度与屏障状态。
 *
 * `phaseProgress` 为空占位时渲染零进度，不会因为没有批次而消失；barrier 的三态映射到 `StateChip` 的
 * blocked / succeeded / running，与阶段的 state 词表不同。阶段名走 `promoStage_<stage>` 查表，查不到
 * 就显示原始 stage 名。
 */
function PromoLoopPhases({ progress }: { progress: LoopReconciliationPhaseProgress }) {
  const { t } = useI18n();
  const phase = (summary: LoopReconciliationPhaseSummary) => {
    const label = summary.phase === "phase1" ? t.promoPhase1Label : t.promoPhase2Label;
    return (
      <div
        className="promo-phase-card space-y-2 p-3"
        data-testid={`promo-loop-${summary.phase}`}
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-medium text-fg">{label}</h3>
          <StateChip state={summary.state} />
        </div>
        <div
          className="h-2 overflow-hidden rounded-full bg-chip"
          role="progressbar"
          tabIndex={0}
          aria-valuenow={summary.percent}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={interpolateMessage(t.promoPhaseProgressAria, { label })}
        >
          <div
            className="h-full bg-accent transition-colors"
            style={{ width: `${summary.percent}%` }}
          />
        </div>
        <p className="text-12 text-fg-subtle">
          {interpolateMessage(t.promoPhaseProgress, {
            completed: summary.completed,
            total: summary.total,
            percent: summary.percent,
            blocked: summary.blocked,
          })}
        </p>
        <div className="flex flex-wrap gap-1 text-11 text-fg-subtle">
          {summary.stages.map((stage) => (
            <span key={stage} className="rounded-lg bg-chip px-1.5 py-0.5">
              {(t as Record<string, string>)[`promoStage_${stage}`] ?? stage}
            </span>
          ))}
        </div>
      </div>
    );
  };
  return (
    <section
      id="promo-loop-phases"
      tabIndex={-1}
      className="space-y-3"
      aria-labelledby="promo-loop-phases-heading"
      data-testid="promo-loop-phases"
    >
      <div>
        <h2 id="promo-loop-phases-heading" className="text-18 font-medium text-fg-heading">
          {t.promoPhasesTitle}
        </h2>
        <p className="mt-1 text-12 text-fg-subtle">{t.promoPhasesHint}</p>
      </div>
      <div className="promo-phase-grid">
        {phase(progress.phase1)}
        {phase(progress.phase2)}
      </div>
      <div
        className="panel promo-phase-barrier flex flex-wrap items-center gap-2 p-3 text-14"
        data-barrier={progress.barrier}
        data-testid="promo-loop-barrier"
      >
        <span className="text-fg-muted">{t.promoBarrierLabel}</span>
        <StateChip
          state={
            progress.barrier === "locked"
              ? "blocked"
              : progress.barrier === "complete"
                ? "succeeded"
                : "running"
          }
        />
        <span className="text-fg-subtle">
          {progress.barrier === "locked"
            ? t.promoBarrierWaiting
            : progress.barrier === "complete"
              ? t.promoBarrierComplete
              : t.promoBarrierReady}
        </span>
      </div>
    </section>
  );
}

/**
 * 对账报告：六张计数卡 + 变体轴/种子/合成实证比例 + 逐片段明细表。
 *
 * 计数是服务端每次现算的读数，不是前端累加；明细为空只表示本批次还没有片段行。
 */
function PromoLoopReconciliation({ report }: { report: LoopReconciliation }) {
  const { t } = useI18n();
  const tLabels = t as Record<string, string>;
  const gateLabel = (gate: string) => tLabels[`promoGate_${gate}`] ?? gate;
  return (
    <section
      id="promo-loop-reconciliation"
      tabIndex={-1}
      className="space-y-3"
      aria-labelledby="promo-loop-reconciliation-heading"
      data-testid="promo-loop-reconciliation"
    >
      <div>
        <h2 id="promo-loop-reconciliation-heading" className="text-18 font-medium text-fg-heading">
          {t.promoReconciliationTitle}
        </h2>
        <p className="mt-1 text-12 text-fg-subtle">{t.promoReconciliationHint}</p>
      </div>
      <div className="promo-reconciliation-counts">
        {[
          ["planned", t.promoReconPlanned, report.planned],
          ["succeeded", t.state_succeeded, report.succeeded],
          ["blocked", t.state_blocked, report.blocked.total],
          ["running", t.promoReconRunning, report.running],
          ["passedGate", t.promoReconPassedGate, report.passedGate],
          ["lowConfidence", t.promoReconLowConfidence, report.lowConfidenceFeatureCards],
        ].map(([id, label, value]) => (
          <div key={id} className="panel p-3" data-testid={`promo-reconciliation-${id}`}>
            <p className="text-12 text-fg-subtle">{label}</p>
            {/* 关键统计值用 600 字重（`docs/design-rules/DESIGN.md` §3.3），
                并加 `tabular-nums`（§3.1），数字变化时卡片宽度不跳。 */}
            <p className="mt-1 text-24 font-semibold tabular-nums text-fg-heading">{value}</p>
          </div>
        ))}
      </div>
      <div className="panel flex flex-wrap gap-4 p-3 text-12 text-fg-muted">
        <span>
          {t.promoReconVariantAxis}
          <strong className="text-fg">
            {(report.variantAxis &&
              (tLabels[`promoAxis_${report.variantAxis}`] ?? report.variantAxis)) ||
              "—"}
          </strong>
        </span>
        <span>
          seed：<strong className="text-fg">{report.seed ?? "—"}</strong>
        </span>
        <span>
          {t.promoReconSyntheticProof}
          <strong className="text-fg">
            {Math.round(report.syntheticGameplayProofRatio * 100)}%
          </strong>
        </span>
        {Object.entries(report.blocked.byReason).map(([reason, count]) => (
          <span key={reason}>{interpolateMessage(t.promoReconBlockedBy, { reason, count })}</span>
        ))}
      </div>
      <div
        className="panel promo-batch-table-scroll"
        role={report.items.length ? "region" : undefined}
        aria-labelledby={report.items.length ? "promo-loop-reconciliation-heading" : undefined}
        tabIndex={report.items.length ? 0 : undefined}
      >
        {report.items.length === 0 ? (
          <p className="px-3 py-5 text-14 text-fg-subtle">{t.promoReconEmpty}</p>
        ) : (
          <table className="w-full min-w-[760px] text-left text-12">
            <thead className="text-fg-subtle">
              <tr>
                <th className="px-3 py-2">{t.promoReconColClip}</th>
                <th className="px-3 py-2">{t.status}</th>
                <th className="px-3 py-2">{t.promoReconColGate}</th>
                <th className="px-3 py-2">{t.promoReconColFeatureCard}</th>
                <th className="px-3 py-2">{t.promoReconColTags}</th>
                <th className="px-3 py-2">{t.promoReconColReason}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {report.items.map((item) => (
                <tr key={item.clipId} data-testid={`promo-reconciliation-item-${item.clipId}`}>
                  <td className="px-3 py-2 font-mono text-fg">{item.clipId}</td>
                  <td className="px-3 py-2">
                    <StateChip state={item.state} />
                  </td>
                  <td className="px-3 py-2">
                    {item.deliveryGate ? gateLabel(item.deliveryGate) : "—"}
                  </td>
                  <td className="px-3 py-2">{item.featureCardConfidence ?? "—"}</td>
                  <td className="max-w-60 px-3 py-2 text-fg-subtle">
                    {item.tagVector ? JSON.stringify(item.tagVector) : "—"}
                  </td>
                  <td className="px-3 py-2 text-status-danger-fg">{item.blockedReason ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

/** 本页展示与重试判定要用的任务行字段：状态、失败原因、重试次数与上限。 */
type PromoBatchTaskRow = Pick<
  PromoTaskRow,
  "id" | "state" | "failureReason" | "retryCount" | "createdAt"
> & {
  maxRetries: number;
  payload?: Record<string, unknown>;
};

/**
 * 重试也不会好转的失败原因。
 *
 * 命中这些 code 说明是配置、鉴权、输入或额度的问题（由各 worker 归一化后写进 `failureReason`），
 * 所以本页不显示重试按钮。匹配不分大小写、取子串，新增错误 code 时同步在这里补。
 */
const DETERMINISTIC_FAILURE =
  /model_not_configured|dependency_missing|missing_dependency|invalid_input|unauthorized|forbidden|authentication|auth_failed|invalid_credentials|quota_exceeded|insufficient_quota/i;

/**
 * 失败原因是否属于确定性失败。
 *
 * `reason` 为 null 一律当作可重试：没有记录到原因时不该替用户屏蔽掉重试。
 */
function isDeterministicFailure(reason: string | null): boolean {
  return reason !== null && DETERMINISTIC_FAILURE.test(reason);
}

/** 服务端阶段名到 i18n key 的映射；key 缺项时回退到 `promoStage_<stage>` 或原始阶段名。 */
const stageLabels: Record<string, string> = {
  script: "promoStage_script",
  shooting_plan: "promoStage_shooting_plan",
  storyboard: "promoStage_storyboard",
  keyframe: "promoStage_keyframe",
  track_prompt: "promoStage_track_prompt",
  video: "promoStage_video",
};

/** 批次列表行；`name` 为 null 时列表显示 id。 */
interface PromoBatchRow {
  id: string;
  name?: string | null;
  state: string;
  createdAt?: number | null;
}

/** 批次列表响应；`batches` 缺失按空列表处理。 */
interface PromoBatchResponse {
  batches?: PromoBatchRow[];
}

/** 带 `batchId` 的响应：多了镜头矩阵与对账读数，没有对账数据时 `reconciliation` 为 null。 */
interface PromoBatchDetailResponse extends PromoBatchResponse {
  view: PromoBatchView;
  reconciliation: LoopReconciliation | null;
}

/**
 * 没有对账数据时的占位读数。
 *
 * 第二阶段初始为 `waiting`、屏障为 `locked`，与「第一阶段还没跑完」一致；`label` 字段本页不渲染
 * （标题走 `promoPhase1Label` / `promoPhase2Label`），这里是照着服务端类型形状补齐的。
 */
const EMPTY_LOOP_PHASE_PROGRESS: LoopReconciliationPhaseProgress = {
  phase1: {
    phase: "phase1",
    label: "Phase 1: text / visual",
    stages: [],
    completed: 0,
    total: 0,
    blocked: 0,
    percent: 0,
    state: "pending",
  },
  phase2: {
    phase: "phase2",
    label: "Phase 2: video / composite",
    stages: [],
    completed: 0,
    total: 0,
    blocked: 0,
    percent: 0,
    state: "waiting",
  },
  barrier: "locked",
};

/** 单条任务的重试/取消 mutation；`variables` 是任务 id，用于只给正在处理的那一行转圈。 */
type TaskMutation = UseMutationResult<unknown, Error, string, unknown>;
/** 批次级动作：停、续、重试该批次的失败任务。 */
type BatchAction = "stop" | "resume" | "retry-failed";
/** 页面任务行 = 展示字段 + 本页重试判定需要的字段。 */
type ProjectPromoTaskRow = PromoTaskRow & PromoBatchTaskRow;

/** 工作区沿用旧锚点；隐藏区域保持挂载，切换不会丢失配方和高级设置的展开状态。 */
const PROMO_WORKSPACE_TARGETS = {
  batch: "promo-batch-list",
  recipe: "promo-loop-recipe",
  matrix: "promo-batch-stage-matrix",
  tasks: "promo-project-tasks",
} as const;
type PromoWorkspace = keyof typeof PROMO_WORKSPACE_TARGETS;
const PROMO_WORKSPACES = Object.keys(PROMO_WORKSPACE_TARGETS) as PromoWorkspace[];

function workspaceForAnchor(anchor: string): PromoWorkspace | null {
  if (anchor.startsWith("promo-loop-phases") || anchor.startsWith("promo-loop-reconciliation")) {
    return "batch";
  }
  return PROMO_WORKSPACES.find((key) => anchor.startsWith(PROMO_WORKSPACE_TARGETS[key])) ?? null;
}

/**
 * 判断任务是否属于该批次且值得重试。
 *
 * 三个条件缺一不可：`payload.batchId` 等于该批次、`payload.stage` 是字符串（没有 stage 的任务行
 * 不参与批次重试）、状态为 failed 且不是确定性失败且重试次数还没到上限。
 */
function isRetryablePromoTaskForBatch(task: ProjectPromoTaskRow, batchId: string): boolean {
  if (task.payload?.batchId !== batchId) return false;
  if (typeof task.payload.stage !== "string") return false;
  return Boolean(
    task.state === "failed" &&
      !isDeterministicFailure(task.failureReason) &&
      task.retryCount < task.maxRetries,
  );
}

/**
 * 读批次列表。
 *
 * 只对 405 做降级：批次读取的 owner 已经是 `GET /batches`（`promoBatchView`），405 只可能来自还在跑的
 * 旧版本构建，这时给空列表而不是把整页撑成错误态；其他错误照常抛出。
 */
async function loadPromoBatches(projectId: string): Promise<PromoBatchResponse> {
  try {
    return await api<PromoBatchResponse>(`/api/projects/${projectId}/batches`);
  } catch (error) {
    if (error instanceof Error && error.message === "request_failed_405") {
      return { batches: [] };
    }
    throw error;
  }
}

/**
 * 读单个批次的阶段矩阵与对账读数。
 *
 * 返回 null 的含义是「这个批次看不到」：`not_found` 与 404 都归到这里（批次被删或不属于本项目）；
 * 其他错误照样抛出，交给页面错误态处理。
 */
async function loadPromoBatchDetail(
  projectId: string,
  batchId: string,
): Promise<PromoBatchDetailResponse | null> {
  try {
    return await api<PromoBatchDetailResponse>(
      `/api/projects/${projectId}/batches?batchId=${encodeURIComponent(batchId)}`,
    );
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === "not_found" || error.message === "request_failed_404")
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * 批次控制台页面：持有 `promo-batches`、`promo-batch-detail`、`tasks` 三份 query。
 *
 * 项目切换时重置本地配方和选择；批次切换只更新详情查询，列表与工作区仍可操作。
 */
function PromoBatchPage() {
  const { projectId } = useParams<{ projectId: string }>();
  return <PromoBatchWorkspace key={projectId} projectId={projectId} />;
}

function PromoBatchWorkspace({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [selectedBatchId, setSelectedBatchId] = React.useState<string | null>(null);
  const [workspace, setWorkspace] = React.useState<PromoWorkspace | null>(null);
  const [anchorToFocus, setAnchorToFocus] = React.useState<string | null>(null);
  const [recipe, setRecipe] = React.useState<PromoLoopRecipeDraft>(() => ({
    ...DEFAULT_PROMO_LOOP_RECIPE,
    name: t.promoLoopNameDefault,
  }));
  const batches = useQuery({
    queryKey: ["promo-batches", projectId],
    queryFn: () => loadPromoBatches(projectId),
    refetchInterval: 2500,
  });
  const batchRows = batches.data?.batches ?? [];
  const activeBatch = batchRows.find((batch) => batch.id === selectedBatchId) ?? batchRows[0];
  const activeBatchId = activeBatch?.id ?? null;
  const activeWorkspace = workspace ?? (activeBatchId === null ? "recipe" : "batch");

  React.useEffect(() => {
    if (selectedBatchId !== activeBatchId) setSelectedBatchId(activeBatchId);
  }, [activeBatchId, selectedBatchId]);

  const openWorkspace = (next: PromoWorkspace, focusContent = false) => {
    const anchor = PROMO_WORKSPACE_TARGETS[next];
    setWorkspace(next);
    setAnchorToFocus(focusContent ? anchor : null);
    if (window.location.hash !== `#${anchor}`) {
      window.history.pushState(window.history.state, "", `#${anchor}`);
    }
  };

  React.useEffect(() => {
    const followAnchor = () => {
      const anchor = window.location.hash.slice(1);
      const next = workspaceForAnchor(anchor);
      if (next || !anchor) {
        setWorkspace(next);
        setAnchorToFocus(next ? anchor : null);
      }
    };
    followAnchor();
    window.addEventListener("hashchange", followAnchor);
    return () => window.removeEventListener("hashchange", followAnchor);
  }, []);
  const batchDetail = useQuery({
    queryKey: ["promo-batch-detail", projectId, activeBatchId],
    queryFn: () => loadPromoBatchDetail(projectId, activeBatchId as string),
    enabled: activeBatchId !== null,
    refetchInterval: 2500,
  });
  const tasks = useQuery({
    queryKey: tasksQueryKey(projectId),
    queryFn: () => api<{ tasks: ProjectPromoTaskRow[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: 2500,
  });

  const retry = useMutation({
    mutationFn: (taskId: string) =>
      api(`/api/projects/${projectId}/tasks/${taskId}/retry`, { method: "POST" }),
    onSuccess: () => {
      invalidateTasksQuery(queryClient, projectId);
      void queryClient.invalidateQueries({ queryKey: ["promo-batch-detail", projectId] });
    },
  });
  const cancel = useMutation({
    mutationFn: (taskId: string) =>
      api(`/api/projects/${projectId}/tasks/${taskId}/cancel`, { method: "POST" }),
    onSuccess: () => {
      invalidateTasksQuery(queryClient, projectId);
      void queryClient.invalidateQueries({ queryKey: ["promo-batch-detail", projectId] });
    },
  });
  const batchAction = useMutation({
    mutationFn: ({ batchId, action }: { batchId: string; action: BatchAction }) =>
      api(`/api/projects/${projectId}/batches/${batchId}/${action}`, { method: "POST" }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["promo-batches", projectId] });
      void queryClient.invalidateQueries({ queryKey: ["promo-batch-detail", projectId] });
      invalidateTasksQuery(queryClient, projectId);
    },
  });
  const createBatch = useMutation({
    mutationFn: () =>
      api<{ batchId?: string }>(`/api/projects/${projectId}/batches`, {
        method: "POST",
        json: {
          name: recipe.name,
          mode: "generate",
          generateCount: recipe.count,
          params: {
            aspects: recipe.aspects,
            modelTier: recipe.engineTier,
            candidatesPerTrack: recipe.variantsPerClip,
            maxRetries: recipe.maxRetries,
            concurrency: recipe.concurrency,
          },
        },
      }),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: ["promo-batches", projectId] });
      setSelectedBatchId(result.batchId ?? null);
      openWorkspace("batch", true);
      void queryClient.invalidateQueries({ queryKey: ["promo-batch-detail", projectId] });
      invalidateTasksQuery(queryClient, projectId);
    },
  });

  const taskRows = visiblePromoTasks(tasks.data?.tasks ?? []);
  const currentDetail =
    batchDetail.data?.view?.batch?.id === activeBatchId ? batchDetail.data : undefined;
  const batchView = currentDetail?.view;
  // 旧版本没有对账数据时保留零值占位；首次加载由当前工作区显示等待状态。
  const reconciliation =
    currentDetail?.reconciliation ??
    ({
      batchId: activeBatchId ?? "",
      planned: 0,
      succeeded: 0,
      blocked: { total: 0, byReason: {} },
      running: 0,
      passedGate: 0,
      lowConfidenceFeatureCards: 0,
      syntheticGameplayProofRatio: 0,
      variantAxis: null,
      seed: null,
      phaseProgress: EMPTY_LOOP_PHASE_PROGRESS,
      items: [],
    } satisfies LoopReconciliation);
  const phaseProgress = currentDetail?.reconciliation?.phaseProgress ?? EMPTY_LOOP_PHASE_PROGRESS;
  const state = promoBatchPageState({
    isLoading: tasks.isLoading || batches.isLoading,
    tasks: taskRows,
    error: tasks.error ?? batches.error,
  });

  React.useEffect(() => {
    if (
      !anchorToFocus ||
      state === "loading" ||
      workspaceForAnchor(anchorToFocus) !== activeWorkspace
    )
      return;
    const needsDetail =
      activeWorkspace === "matrix" ||
      anchorToFocus.startsWith("promo-loop-phases") ||
      anchorToFocus.startsWith("promo-loop-reconciliation");
    if (needsDetail && batchDetail.isLoading) return;
    const target = document.getElementById(anchorToFocus);
    if (!target || target.closest("[hidden]")) return;
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: "nearest" });
    setAnchorToFocus(null);
  }, [anchorToFocus, activeWorkspace, state, batchDetail.isLoading]);

  const workspaceLabels: Record<PromoWorkspace, string> = {
    batch: t.promoBatchListTitle,
    recipe: t.promoLoopRecipeTitle,
    matrix: t.promoMatrixTitle,
    tasks: t.tasks,
  };
  const canResume = activeBatch?.state === "stopping" || activeBatch?.state === "stopped";
  const actionPending = (action: BatchAction) =>
    batchAction.isPending &&
    batchAction.variables?.batchId === activeBatchId &&
    batchAction.variables?.action === action;
  const detailFeedback = batchDetail.isLoading ? (
    <LoadingPanel label={t.loading} />
  ) : batchDetail.error ? (
    <div className="panel promo-batch-feedback space-y-3 p-4" role="alert">
      <p className="text-14 text-fg-muted">
        {promoBatchPageState({ isLoading: false, tasks: [], error: batchDetail.error }) ===
        "permission_denied"
          ? t.promoBatchDeniedMessage
          : t.promoBatchErrorMessage}
      </p>
      <button type="button" className="btn-ghost" onClick={() => void batchDetail.refetch()}>
        {t.retry}
      </button>
    </div>
  ) : null;
  const createEntry = (
    <button type="button" className="btn" onClick={() => openWorkspace("recipe", true)}>
      <Plus size={15} aria-hidden="true" />
      {t.promoBatchCreateNew}
    </button>
  );

  if (state === "loading") {
    return (
      <div className="space-y-4">
        <PageToolbar title={t.promoBatchPageTitle} bleed />
        <LoadingPanel label={t.loading} />
      </div>
    );
  }

  if (state === "permission_denied") {
    return (
      <PromoBatchStatePanel title={t.promoBatchDeniedTitle} message={t.promoBatchDeniedMessage} />
    );
  }

  if (state === "error") {
    return (
      <PromoBatchStatePanel
        title={t.promoBatchErrorTitle}
        message={t.promoBatchErrorMessage}
        action={
          <button
            type="button"
            className="btn"
            onClick={() => {
              void tasks.refetch();
              void batches.refetch();
            }}
          >
            {t.retry}
          </button>
        }
      />
    );
  }

  return (
    <div className="promo-batch-workbench">
      <PageToolbar title={t.promoBatchPageTitle} bleed />
      <div className="promo-batch-intro">
        <p className="text-14 text-fg-subtle">{t.promoBatchPageHint}</p>
        <div className="promo-batch-actions">
          <Link
            href={`/p/${projectId}/script#clip-plan`}
            className="btn-ghost"
            data-testid="promo-batch-create"
          >
            {t.promoPlanningEyebrowClipPlan}
          </Link>
          {activeWorkspace !== "recipe" && createEntry}
        </div>
      </div>

      <div className="promo-batch-jump-list" role="tablist" aria-label={t.promoBatchPageTitle}>
        {PROMO_WORKSPACES.map((key, index) => (
          <a
            key={key}
            id={`promo-tab-${key}`}
            className="btn-ghost promo-batch-tab"
            role="tab"
            href={`#${PROMO_WORKSPACE_TARGETS[key]}`}
            aria-selected={activeWorkspace === key}
            aria-controls={`promo-workspace-${key}`}
            tabIndex={activeWorkspace === key ? 0 : -1}
            onClick={(event) => {
              if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              openWorkspace(key);
            }}
            onKeyDown={(event) => {
              let nextIndex = index;
              if (event.key === "ArrowRight") nextIndex = (index + 1) % PROMO_WORKSPACES.length;
              else if (event.key === "ArrowLeft") {
                nextIndex = (index + PROMO_WORKSPACES.length - 1) % PROMO_WORKSPACES.length;
              } else if (event.key === "Home") nextIndex = 0;
              else if (event.key === "End") nextIndex = PROMO_WORKSPACES.length - 1;
              else if (event.key !== " ") return;
              event.preventDefault();
              const next = PROMO_WORKSPACES[nextIndex] ?? key;
              openWorkspace(next);
              document.getElementById(`promo-tab-${next}`)?.focus();
            }}
          >
            {workspaceLabels[key]}
          </a>
        ))}
      </div>

      {activeBatch && (
        <div className="panel promo-batch-selection" data-testid="promo-batch-selection">
          <label className="promo-batch-picker text-12 text-fg-muted">
            <span>
              {t.selectedChoice} · {t.promoBatchListTitle}
            </span>
            <select
              className="input w-full"
              value={activeBatch.id}
              onChange={(event) => setSelectedBatchId(event.target.value)}
              data-testid="promo-batch-select"
            >
              {batchRows.map((batch) => (
                <option key={batch.id} value={batch.id}>
                  {batch.name ? `${batch.name} · ${batch.id}` : batch.id}
                </option>
              ))}
            </select>
          </label>
          <StateChip state={activeBatch.state} />
          <fieldset className="promo-batch-actions" aria-label={activeBatch.name || activeBatch.id}>
            {(activeBatch.state === "completed_with_failures" ||
              taskRows.some((task) => isRetryablePromoTaskForBatch(task, activeBatch.id))) && (
              <button
                type="button"
                className={canResume ? "btn-ghost" : "btn"}
                disabled={batchAction.isPending}
                onClick={() =>
                  batchAction.mutate({ batchId: activeBatch.id, action: "retry-failed" })
                }
                data-testid={`promo-batch-retry-failed-${activeBatch.id}`}
              >
                {actionPending("retry-failed") ? (
                  <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                ) : (
                  <RotateCcw size={14} aria-hidden="true" />
                )}
                {t.promoBatchRetryFailed}
              </button>
            )}
            {(activeBatch.state === "pending" || activeBatch.state === "running") && (
              <button
                type="button"
                className="btn-ghost promo-batch-stop text-status-danger-fg"
                disabled={batchAction.isPending}
                onClick={() => batchAction.mutate({ batchId: activeBatch.id, action: "stop" })}
              >
                {actionPending("stop") ? (
                  <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                ) : (
                  <Square size={14} aria-hidden="true" />
                )}
                {t.stop}
              </button>
            )}
            {canResume && (
              <button
                type="button"
                className="btn"
                disabled={batchAction.isPending}
                onClick={() => batchAction.mutate({ batchId: activeBatch.id, action: "resume" })}
              >
                {actionPending("resume") ? (
                  <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                ) : (
                  <Play size={14} aria-hidden="true" />
                )}
                {t.promoBatchResume}
              </button>
            )}
          </fieldset>
          {batchAction.error && batchAction.variables?.batchId === activeBatch.id && (
            <p className="promo-batch-action-error text-14 text-status-danger-fg" role="alert">
              {batchAction.error.message}
            </p>
          )}
        </div>
      )}

      <div
        id="promo-workspace-recipe"
        role="tabpanel"
        aria-labelledby="promo-tab-recipe"
        hidden={activeWorkspace !== "recipe"}
        className="promo-batch-config"
      >
        {activeBatchId === null && (
          <div className="panel promo-batch-empty-guide" data-testid="promo-batch-empty">
            <p className="text-14 font-medium text-fg">{t.promoBatchEmptyTitle}</p>
            <p className="mt-1 text-14 text-fg-muted">{t.promoBatchEmptyNext}</p>
          </div>
        )}
        <PromoLoopRecipeEditor
          recipe={recipe}
          onChange={setRecipe}
          onSubmit={() => {
            if (validatePromoLoopRecipe(recipe).ok && !createBatch.isPending) createBatch.mutate();
          }}
          isPending={createBatch.isPending}
          error={createBatch.error instanceof Error ? createBatch.error.message : null}
        />
      </div>
      <div
        id="promo-workspace-batch"
        role="tabpanel"
        aria-labelledby="promo-tab-batch"
        hidden={activeWorkspace !== "batch"}
        className="promo-batch-activity"
      >
        <section
          id="promo-batch-list"
          tabIndex={-1}
          className="space-y-3"
          aria-labelledby="promo-batch-list-heading"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <h2 id="promo-batch-list-heading" className="text-18 font-medium text-fg-heading">
              {t.promoBatchListTitle}
            </h2>
            <span className="text-12 text-fg-subtle tabular-nums">
              {interpolateMessage(t.promoBatchCount, {
                count: batchRows.length,
              })}
            </span>
          </div>
          <div className="panel" data-testid="promo-batch-list">
            {batchRows.length > 0 ? (
              <ul className="promo-batch-list">
                {batchRows.map((batch) => (
                  <li key={batch.id}>
                    <button
                      type="button"
                      className="promo-batch-list-row"
                      aria-pressed={activeBatchId === batch.id}
                      onClick={() => setSelectedBatchId(batch.id)}
                    >
                      <span className="min-w-0">
                        <span className="promo-batch-row-name text-14 font-medium text-fg">
                          {activeBatchId === batch.id && <Check size={14} aria-hidden="true" />}
                          {batch.name || batch.id}
                        </span>
                        <span className="block text-12 text-fg-subtle">{batch.id}</span>
                      </span>
                      <StateChip state={batch.state} />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="space-y-3 px-3 py-5 text-14 text-fg-subtle">
                <p>{t.promoBatchListEmpty}</p>
                {createEntry}
              </div>
            )}
          </div>
        </section>
        {activeBatchId !== null &&
          (detailFeedback ?? (
            <div className="promo-batch-summary">
              <PromoLoopPhases progress={phaseProgress} />
              <PromoLoopReconciliation report={reconciliation} />
            </div>
          ))}
      </div>

      <div
        id="promo-workspace-matrix"
        role="tabpanel"
        aria-labelledby="promo-tab-matrix"
        hidden={activeWorkspace !== "matrix"}
      >
        {activeBatchId !== null ? (
          <div className="promo-batch-detail">
            {detailFeedback ?? <PromoBatchMatrix clips={batchView?.clips ?? []} retry={retry} />}
          </div>
        ) : (
          <section id="promo-batch-stage-matrix" tabIndex={-1} className="panel space-y-3 p-4">
            <p className="text-14 text-fg-subtle">{t.promoMatrixEmpty}</p>
            {createEntry}
          </section>
        )}
      </div>

      <div
        id="promo-workspace-tasks"
        role="tabpanel"
        aria-labelledby="promo-tab-tasks"
        hidden={activeWorkspace !== "tasks"}
      >
        <PromoProjectTasks
          tasks={taskRows}
          empty={state === "empty"}
          retry={retry}
          cancel={cancel}
          title={t.tasks}
        />
        {state === "empty" && <div className="mt-3">{createEntry}</div>}
      </div>
    </div>
  );
}

/**
 * 页面组件的导出形态。
 *
 * `Object.assign` 把默认配方与两个纯校验函数挂在页面上，页面测试据此直接断言配方语义，
 * 不必渲染组件：`DEFAULT_PROMO_LOOP_RECIPE`、`detectVariantAxisConflict`、`validatePromoLoopRecipe`。
 */
export default Object.assign(PromoBatchPage, {
  DEFAULT_PROMO_LOOP_RECIPE,
  detectVariantAxisConflict,
  validatePromoLoopRecipe,
});

/**
 * 镜头 × 阶段矩阵：沿服务端键序合并各行阶段，旧行缺失的阶段显示占位，不隐藏其他行的新增阶段。
 *
 * 单元格的重试条件与 `isRetryablePromoTaskForBatch` 同一套，只是字段来自单元格本身；重试按钮只给
 * 正在重试的那一格显示转圈（比较 `retry.variables`）。
 */
function PromoBatchMatrix({
  clips,
  retry,
}: {
  clips: PromoBatchClipView[];
  retry: TaskMutation;
}) {
  const { t } = useI18n();
  const tLabels = t as Record<string, string>;
  const stages = [
    ...new Set(clips.flatMap((clip) => Object.keys(clip.stages ?? {}))),
  ] as PromoBatchStage[];
  return (
    <section
      id="promo-batch-stage-matrix"
      tabIndex={-1}
      className="space-y-3"
      aria-labelledby="promo-batch-matrix-heading"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <div>
          <h2 id="promo-batch-matrix-heading" className="text-18 font-medium text-fg-heading">
            {t.promoMatrixTitle}
          </h2>
          <p className="mt-1 text-12 text-fg-subtle">{t.promoMatrixHint}</p>
        </div>
        <span className="text-12 text-fg-subtle tabular-nums">
          {interpolateMessage(t.promoMatrixClipCount, { count: clips.length })}
        </span>
      </div>
      <div
        className="panel promo-batch-table-scroll"
        role={clips.length ? "region" : undefined}
        aria-labelledby={clips.length ? "promo-batch-matrix-heading" : undefined}
        tabIndex={clips.length ? 0 : undefined}
        data-testid="promo-batch-matrix"
      >
        {clips.length === 0 ? (
          <div className="px-3 py-5 text-14 text-fg-subtle">{t.promoMatrixEmpty}</div>
        ) : (
          <table className="w-full min-w-[900px] text-left text-12">
            <thead className="text-fg-subtle">
              <tr>
                <th className="px-3 py-2 font-medium">{t.promoReconColClip}</th>
                {stages.map((stage) => (
                  <th key={stage} className="px-3 py-2 font-medium">
                    {tLabels[stageLabels[stage] ?? `promoStage_${stage}`] ?? stage}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {clips.map((row) => (
                <tr key={row.clipId} data-testid={`promo-batch-clip-${row.clipId}`}>
                  <th className="px-3 py-2 font-mono font-medium text-fg">{row.clipId}</th>
                  {stages.map((stage) => {
                    const cell = row.stages?.[stage];
                    if (!cell) {
                      return (
                        <td
                          key={stage}
                          className="px-3 py-2"
                          data-testid={`promo-batch-cell-${row.clipId}-${stage}`}
                        >
                          —
                        </td>
                      );
                    }
                    const retryable = Boolean(
                      cell.taskId &&
                        cell.state === "failed" &&
                        !isDeterministicFailure(cell.failureReason) &&
                        cell.retryCount < cell.maxRetries,
                    );
                    const reason = cell.failureReason ?? undefined;
                    const stageLabel =
                      tLabels[stageLabels[stage] ?? `promoStage_${stage}`] ?? stage;
                    return (
                      <td
                        key={stage}
                        className="px-3 py-2 align-top"
                        data-testid={`promo-batch-cell-${row.clipId}-${stage}`}
                        title={reason}
                        aria-label={reason ? `${stageLabel}：${reason}` : stageLabel}
                      >
                        <div className="flex min-w-24 flex-col items-start gap-1">
                          <StateChip state={cell.state} error={reason} />
                          {cell.state === "blocked" && reason && (
                            <span className="max-w-32 text-11 text-status-danger-fg">{reason}</span>
                          )}
                          {retryable && cell.taskId && (
                            <TaskRetryButton
                              failureReason={cell.failureReason}
                              className="btn-ghost btn-xs inline-flex items-center gap-1"
                              busy={retry.isPending && retry.variables === cell.taskId}
                              idleIcon={<RotateCcw size={11} />}
                              disabled={retry.isPending}
                              onRetry={() => retry.mutate(cell.taskId as string)}
                            />
                          )}
                        </div>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

/** 权限或错误状态下的整页面板；`action` 传重试按钮，loading 与 empty 不走这里。 */
function PromoBatchStatePanel({
  title,
  message,
  action,
}: {
  title: string;
  message: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="promo-batch-workbench">
      <PageToolbar title={title} bleed />
      <div className="panel promo-batch-feedback space-y-3 p-5" data-testid="promo-batch-state">
        <p className="text-14 text-fg-muted">{message}</p>
        {action}
      </div>
    </div>
  );
}

/**
 * 项目任务表：本页只读列出全部任务，附单条的停止与重试。
 *
 * `empty` 由页面状态传入（项目一条任务都没有），此时显示引导文案而不是空表头；停止只在任务未结束
 * 时出现，重试只在 failed 时出现。
 */
function PromoProjectTasks({
  tasks,
  empty,
  retry,
  cancel,
  title,
}: {
  tasks: PromoTaskRow[];
  empty: boolean;
  retry: TaskMutation;
  cancel: TaskMutation;
  title: string;
}) {
  const { t } = useI18n();
  return (
    <section
      id="promo-project-tasks"
      tabIndex={-1}
      className="space-y-3"
      aria-labelledby="promo-project-tasks-heading"
      data-testid="promo-project-tasks"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <div>
          <h2 id="promo-project-tasks-heading" className="text-18 font-medium text-fg-heading">
            {title}
          </h2>
          <p className="mt-1 text-12 text-fg-subtle">{t.promoProjectTasksHint}</p>
        </div>
        <span className="text-12 text-fg-subtle tabular-nums">
          {interpolateMessage(t.promoProjectTasksCount, { count: tasks.length })}
        </span>
      </div>
      <div
        className="panel promo-batch-table-scroll"
        role={tasks.length ? "region" : undefined}
        aria-labelledby={tasks.length ? "promo-project-tasks-heading" : undefined}
        tabIndex={tasks.length ? 0 : undefined}
      >
        {empty ? (
          <div className="space-y-2 px-3 py-6 text-center text-14 text-fg-subtle">
            <p>{t.promoProjectTasksEmptyTitle}</p>
            <p>{t.promoProjectTasksEmptyNext}</p>
          </div>
        ) : (
          <table className="promo-project-task-table w-full text-left text-12">
            <thead className="text-fg-subtle">
              <tr>
                <th className="px-3 py-2 font-medium">{t.taskType}</th>
                <th className="px-3 py-2 font-medium">{t.promoProjectColTask}</th>
                <th className="w-40 px-3 py-2 font-medium">{t.taskModel}</th>
                <th className="w-28 px-3 py-2 font-medium">{t.taskState}</th>
                <th className="w-32 px-3 py-2 font-medium" />
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {tasks.map((task) => (
                <tr key={task.id} data-task-id={task.id}>
                  <td className="px-3 py-2 font-mono text-fg-muted" data-label={t.taskType}>
                    {(t as Record<string, string>)[`taskType_${task.type}`] ?? task.type}
                  </td>
                  <td className="px-3 py-2 text-fg" data-label={t.promoProjectColTask}>
                    {taskDescription(t, task)}
                    {task.failureReason && (
                      <span className="block text-status-danger-fg">{task.failureReason}</span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-fg-muted" data-label={t.taskModel}>
                    {task.model ?? "—"}
                  </td>
                  <td className="px-3 py-2" data-label={t.taskState}>
                    <StateChip state={task.state} error={task.failureReason} />
                  </td>
                  <td className="promo-task-actions px-3 py-2 text-right">
                    {isTaskUnfinished(task) && (
                      <button
                        type="button"
                        className="btn-ghost promo-batch-stop text-status-danger-fg inline-flex items-center gap-1 px-2 py-0.5"
                        disabled={cancel.isPending}
                        onClick={() => cancel.mutate(task.id)}
                      >
                        {cancel.isPending && cancel.variables === task.id ? (
                          <Loader2 size={11} className="animate-spin" />
                        ) : (
                          <Square size={11} />
                        )}
                        {t.stop}
                      </button>
                    )}
                    {task.state === "failed" && (
                      <TaskRetryButton
                        failureReason={task.failureReason}
                        className="btn-ghost ml-1 inline-flex items-center gap-1 whitespace-nowrap px-2 py-0.5"
                        busy={retry.isPending && retry.variables === task.id}
                        idleIcon={<RotateCcw size={11} />}
                        disabled={retry.isPending}
                        onRetry={() => retry.mutate(task.id)}
                      />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {(retry.error || cancel.error) && (
        <p className="text-14 text-status-danger-fg" role="alert">
          {(retry.error || cancel.error)?.message}
        </p>
      )}
    </section>
  );
}
