"use client";

import { LoadingPanel } from "@/components/StageLoadingShell";
import { StateChip } from "@/components/StateChip";
import { api } from "@/lib/api";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import { isTaskUnfinished } from "@/lib/client/taskStreamPreview";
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
import { Loader2, Plus, RotateCcw, Square } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import * as React from "react";
import { type PromoTaskRow, promoBatchPageState, visiblePromoTasks } from "./pageState";

export type PromoLoopVariantAxis = "hook" | "style" | "cast" | "cta" | "duration";

export interface PromoLoopRecipeDraft {
  name: string;
  purpose: "ua_creative" | "social_short" | "official_trailer";
  narrativeStyleIds: string[];
  sceneStyleIds: string[];
  formats: string[];
  casting: {
    total: number;
    leadCount: number;
    supportCount: number;
    pool: string[];
    rotation: "round_robin" | "random" | "weighted";
    seed: string;
    noRepeatWithinN: number;
  };
  durationTiers: Array<string | number>;
  aspects: Array<"16:9" | "9:16">;
  locales: Array<"zh" | "en">;
  count: number;
  variantAxis: PromoLoopVariantAxis;
  variantsPerClip: number;
  hookTypeIds: string[];
  ctaVariantIds: string[];
  gameplayProof: { required: boolean; poolAssetIds: string[] };
  audio: { source: "ltx_sync"; narration: boolean; music: false };
  overlay: { subtitles: boolean; gameName: boolean; cta: boolean };
  engineTier: string;
  maxRetries: number;
  concurrency: number;
}

const DEFAULT_PROMO_LOOP_RECIPE: PromoLoopRecipeDraft = {
  name: "角色高光循环",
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

export type PromoLoopTaskRow = PromoTaskRow & {
  payload?: Record<string, unknown>;
  maxRetries?: number;
};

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

function detectVariantAxisConflict(recipe: PromoLoopRecipeDraft): PromoLoopVariantAxis[] {
  return variantDimensions(recipe);
}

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

function csvValue(values: readonly (string | number)[]): string {
  return values.join(", ");
}

function csvStrings(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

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
    <label className="space-y-1 text-xs text-zinc-400">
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
      className="space-y-3"
      aria-labelledby="promo-loop-recipe-heading"
      data-testid="promo-loop-recipe"
    >
      <div>
        <h2 id="promo-loop-recipe-heading" className="text-base font-semibold text-white">
          循环配方编辑
        </h2>
        <p className="mt-1 text-xs text-zinc-500">
          冻结本轮总指令；页面只提交结构化配方，不生成提示词模板。
        </p>
      </div>
      <form
        className="panel grid gap-4 p-4"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <div className="grid gap-3 md:grid-cols-3">
          <RecipeInput
            label="配方名称"
            value={recipe.name}
            onChange={(value) => update({ name: value })}
            testId="promo-loop-name"
          />
          <label className="space-y-1 text-xs text-zinc-400">
            <span>投放用途</span>
            <select
              className="input w-full"
              value={recipe.purpose}
              onChange={(event) =>
                update({ purpose: event.target.value as PromoLoopRecipeDraft["purpose"] })
              }
            >
              <option value="ua_creative">ua_creative（默认买量）</option>
              <option value="social_short">social_short</option>
              <option value="official_trailer">official_trailer</option>
            </select>
          </label>
          <RecipeInput
            label="循环数量"
            type="number"
            min={1}
            value={recipe.count}
            onChange={(value) => update({ count: Math.max(1, Number(value) || 1) })}
            testId="promo-loop-count"
          />
        </div>

        <div className="grid gap-3 md:grid-cols-3">
          <RecipeInput
            label="叙事风格（逗号分隔）"
            value={csvValue(recipe.narrativeStyleIds)}
            onChange={(value) => update({ narrativeStyleIds: csvStrings(value) })}
          />
          <RecipeInput
            label="场景风格（逗号分隔）"
            value={csvValue(recipe.sceneStyleIds)}
            onChange={(value) => update({ sceneStyleIds: csvStrings(value) })}
          />
          <RecipeInput
            label="形式（逗号分隔）"
            value={csvValue(recipe.formats)}
            onChange={(value) => update({ formats: csvStrings(value) })}
          />
        </div>

        <fieldset className="grid gap-3 rounded border border-edge p-3 md:grid-cols-4">
          <legend className="px-1 text-xs text-zinc-400">选角规则</legend>
          <RecipeInput
            label="总人数"
            type="number"
            min={1}
            value={recipe.casting.total}
            onChange={(value) => updateCasting({ total: Math.max(1, Number(value) || 1) })}
          />
          <RecipeInput
            label="主角数"
            type="number"
            min={1}
            value={recipe.casting.leadCount}
            onChange={(value) => updateCasting({ leadCount: Math.max(1, Number(value) || 1) })}
          />
          <RecipeInput
            label="配角数"
            type="number"
            min={0}
            value={recipe.casting.supportCount}
            onChange={(value) => updateCasting({ supportCount: Math.max(0, Number(value) || 0) })}
          />
          <RecipeInput
            label="角色池（逗号分隔）"
            value={csvValue(recipe.casting.pool)}
            onChange={(value) => updateCasting({ pool: csvStrings(value) })}
          />
          <RecipeInput
            label="seed"
            value={recipe.casting.seed}
            onChange={(value) => updateCasting({ seed: value || "default" })}
          />
          <RecipeInput
            label="连续不重复 N"
            type="number"
            min={0}
            value={recipe.casting.noRepeatWithinN}
            onChange={(value) =>
              updateCasting({ noRepeatWithinN: Math.max(0, Number(value) || 0) })
            }
          />
          <label className="space-y-1 text-xs text-zinc-400">
            <span>轮换</span>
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

        <div className="grid gap-3 md:grid-cols-4">
          <RecipeInput
            label="时长档位（逗号分隔）"
            value={csvValue(recipe.durationTiers)}
            onChange={(value) => update({ durationTiers: csvStrings(value) })}
          />
          <RecipeInput
            label="每片变体数"
            type="number"
            min={1}
            value={recipe.variantsPerClip}
            onChange={(value) => update({ variantsPerClip: Math.max(1, Number(value) || 1) })}
          />
          <RecipeInput
            label="引擎档位"
            value={recipe.engineTier}
            onChange={(value) => update({ engineTier: value })}
          />
          <RecipeInput
            label="并发数"
            type="number"
            min={1}
            value={recipe.concurrency}
            onChange={(value) => update({ concurrency: Math.max(1, Number(value) || 1) })}
          />
        </div>

        <div className="grid gap-3 md:grid-cols-4">
          <label className="space-y-1 text-xs text-zinc-400">
            <span>变体轴（单选）</span>
            <select
              className="input w-full"
              value={recipe.variantAxis}
              onChange={(event) =>
                update({ variantAxis: event.target.value as PromoLoopVariantAxis })
              }
              data-testid="promo-loop-variant-axis"
            >
              <option value="hook">hook</option>
              <option value="style">style</option>
              <option value="cast">cast</option>
              <option value="cta">cta</option>
              <option value="duration">duration</option>
            </select>
          </label>
          <RecipeInput
            label="钩子变体（逗号分隔）"
            value={csvValue(recipe.hookTypeIds)}
            onChange={(value) => update({ hookTypeIds: csvStrings(value) })}
          />
          <RecipeInput
            label="CTA 变体（逗号分隔）"
            value={csvValue(recipe.ctaVariantIds)}
            onChange={(value) => update({ ctaVariantIds: csvStrings(value) })}
          />
          <RecipeInput
            label="最大重试"
            type="number"
            min={0}
            value={recipe.maxRetries}
            onChange={(value) => update({ maxRetries: Math.max(0, Number(value) || 0) })}
          />
        </div>
        {conflict.length > 0 && (
          <p
            className="rounded border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-300"
            role="alert"
            data-testid="promo-loop-variant-conflict"
          >
            变体轴冲突：{conflict.join("、")}。一次循环只能展开一个实验轴。
          </p>
        )}

        <div className="grid gap-3 md:grid-cols-3">
          <RecipeInput
            label="玩法证明池（资产 ID，逗号分隔）"
            value={csvValue(recipe.gameplayProof.poolAssetIds)}
            onChange={(value) =>
              update({
                gameplayProof: { ...recipe.gameplayProof, poolAssetIds: csvStrings(value) },
              })
            }
          />
          <div className="space-y-2 text-xs text-zinc-400">
            <span className="block">画幅</span>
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
          </div>
          <div className="space-y-2 text-xs text-zinc-400">
            <span className="block">语言</span>
            <label className="mr-3 inline-flex items-center gap-1">
              <input
                type="checkbox"
                checked={recipe.locales.includes("zh")}
                onChange={() => toggleLocale("zh")}
              />
              中文
            </label>
            <label className="inline-flex items-center gap-1">
              <input
                type="checkbox"
                checked={recipe.locales.includes("en")}
                onChange={() => toggleLocale("en")}
              />
              English
            </label>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs text-zinc-400">
          <span>音频：LTX 同步音频（不做音乐）</span>
          <span>叠加层：字幕 / 游戏名 / CTA 由确定性后期处理</span>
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
            要求玩法证明
          </label>
          <label className="inline-flex items-center gap-1">
            <input
              type="checkbox"
              checked={recipe.overlay.subtitles}
              onChange={(event) =>
                update({ overlay: { ...recipe.overlay, subtitles: event.target.checked } })
              }
            />
            字幕
          </label>
          <label className="inline-flex items-center gap-1">
            <input
              type="checkbox"
              checked={recipe.overlay.gameName}
              onChange={(event) =>
                update({ overlay: { ...recipe.overlay, gameName: event.target.checked } })
              }
            />
            游戏名
          </label>
          <label className="inline-flex items-center gap-1">
            <input
              type="checkbox"
              checked={recipe.overlay.cta}
              onChange={(event) =>
                update({ overlay: { ...recipe.overlay, cta: event.target.checked } })
              }
            />
            CTA
          </label>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-edge pt-3">
          <button
            type="button"
            className="btn-ghost"
            onClick={() => onChange(DEFAULT_PROMO_LOOP_RECIPE)}
          >
            套用用户原话式预设
          </button>
          <div className="flex items-center gap-3">
            {error && <span className="text-sm text-red-300">{error}</span>}
            <button
              type="submit"
              className="btn"
              disabled={!validation.ok || isPending}
              data-testid="promo-loop-submit"
            >
              {isPending ? "创建中…" : "冻结配方并创建循环"}
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}

function PromoLoopPhases({ progress }: { progress: LoopReconciliationPhaseProgress }) {
  const phase = (summary: LoopReconciliationPhaseSummary) => (
    <div
      className="space-y-2 rounded border border-edge p-3"
      data-testid={`promo-loop-${summary.phase}`}
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium text-zinc-200">{summary.label}</h3>
        <StateChip state={summary.state} />
      </div>
      <div
        className="h-2 overflow-hidden rounded bg-zinc-800"
        role="progressbar"
        tabIndex={0}
        aria-valuenow={summary.percent}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`${summary.label}进度`}
      >
        <div className="h-full bg-accent transition-all" style={{ width: `${summary.percent}%` }} />
      </div>
      <p className="text-xs text-zinc-500">
        {summary.completed}/{summary.total} 个阶段完成 · {summary.percent}% · blocked{" "}
        {summary.blocked}
      </p>
      <div className="flex flex-wrap gap-1 text-[11px] text-zinc-500">
        {summary.stages.map((stage) => (
          <span key={stage} className="rounded bg-zinc-900 px-1.5 py-0.5">
            {stage}
          </span>
        ))}
      </div>
    </div>
  );
  return (
    <section
      className="space-y-3"
      aria-labelledby="promo-loop-phases-heading"
      data-testid="promo-loop-phases"
    >
      <div>
        <h2 id="promo-loop-phases-heading" className="text-base font-semibold text-white">
          两相流水线进度
        </h2>
        <p className="mt-1 text-xs text-zinc-500">
          相 1 全批完成后才打开 barrier，相 1 失败的片段不会进入相 2。
        </p>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        {phase(progress.phase1)}
        {phase(progress.phase2)}
      </div>
      <div
        className="panel flex items-center justify-center gap-2 p-3 text-sm"
        data-testid="promo-loop-barrier"
      >
        <span className="text-zinc-400">barrier</span>
        <StateChip
          state={
            progress.barrier === "locked"
              ? "blocked"
              : progress.barrier === "complete"
                ? "succeeded"
                : "running"
          }
        />
        <span className="text-zinc-500">
          {progress.barrier === "locked"
            ? "等待相 1 全批完成"
            : progress.barrier === "complete"
              ? "两相已完成"
              : "可以切换到视频相"}
        </span>
      </div>
    </section>
  );
}

function PromoLoopReconciliation({ report }: { report: LoopReconciliation }) {
  return (
    <section
      className="space-y-3"
      aria-labelledby="promo-loop-reconciliation-heading"
      data-testid="promo-loop-reconciliation"
    >
      <div>
        <h2 id="promo-loop-reconciliation-heading" className="text-base font-semibold text-white">
          循环对账单
        </h2>
        <p className="mt-1 text-xs text-zinc-500">
          计划量、结果、视觉门、特征卡置信度与创意标签在同一份只读对账中呈现。
        </p>
      </div>
      <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-6">
        {[
          ["计划", report.planned],
          ["成功", report.succeeded],
          ["blocked", report.blocked.total],
          ["运行中", report.running],
          ["过视觉门", report.passedGate],
          ["低置信特征卡", report.lowConfidenceFeatureCards],
        ].map(([label, value]) => (
          <div key={label} className="panel p-3" data-testid={`promo-reconciliation-${label}`}>
            <p className="text-xs text-zinc-500">{label}</p>
            <p className="mt-1 text-lg font-semibold text-white">{value}</p>
          </div>
        ))}
      </div>
      <div className="panel flex flex-wrap gap-4 p-3 text-xs text-zinc-400">
        <span>
          变体轴：<strong className="text-zinc-200">{report.variantAxis}</strong>
        </span>
        <span>
          seed：<strong className="text-zinc-200">{report.seed}</strong>
        </span>
        <span>
          合成玩法证明占比：
          <strong className="text-zinc-200">
            {Math.round(report.syntheticGameplayProofRatio * 100)}%
          </strong>
        </span>
        {Object.entries(report.blocked.byReason).map(([reason, count]) => (
          <span key={reason}>
            blocked/{reason}：{count}
          </span>
        ))}
      </div>
      <div className="panel overflow-x-auto">
        {report.items.length === 0 ? (
          <p className="px-3 py-5 text-sm text-zinc-500">
            还没有可对账片段。下一步：先冻结循环配方并创建批次。
          </p>
        ) : (
          <table className="w-full min-w-[760px] text-left text-xs">
            <thead className="text-zinc-500">
              <tr>
                <th className="px-3 py-2">片段</th>
                <th className="px-3 py-2">状态</th>
                <th className="px-3 py-2">视觉门</th>
                <th className="px-3 py-2">特征卡</th>
                <th className="px-3 py-2">标签向量</th>
                <th className="px-3 py-2">原因</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-edge">
              {report.items.map((item) => (
                <tr key={item.clipId} data-testid={`promo-reconciliation-item-${item.clipId}`}>
                  <td className="px-3 py-2 font-mono text-zinc-300">{item.clipId}</td>
                  <td className="px-3 py-2">
                    <StateChip state={item.state} />
                  </td>
                  <td className="px-3 py-2">{item.deliveryGate}</td>
                  <td className="px-3 py-2">{item.featureCardConfidence ?? "—"}</td>
                  <td className="max-w-60 px-3 py-2 text-zinc-500">
                    {item.tagVector ? JSON.stringify(item.tagVector) : "—"}
                  </td>
                  <td className="px-3 py-2 text-red-300">{item.blockedReason ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

type PromoBatchTaskRow = Pick<
  PromoTaskRow,
  "id" | "state" | "failureReason" | "retryCount" | "createdAt"
> & {
  maxRetries: number;
  payload?: Record<string, unknown>;
};

const DETERMINISTIC_FAILURE =
  /model_not_configured|dependency_missing|missing_dependency|invalid_input|unauthorized|forbidden|authentication|auth_failed|invalid_credentials|quota_exceeded|insufficient_quota/i;

function isDeterministicFailure(reason: string | null): boolean {
  return reason !== null && DETERMINISTIC_FAILURE.test(reason);
}

const stageLabels: Partial<Record<PromoBatchStage, string>> = {
  script: "剧本",
  shooting_plan: "拍摄计划",
  storyboard: "分镜",
  keyframe: "关键帧",
  track_prompt: "轨道提示词",
  video: "视频",
};

interface PromoBatchRow {
  id: string;
  name?: string | null;
  state: string;
  createdAt?: number | null;
}

interface PromoBatchResponse {
  batches?: PromoBatchRow[];
}

interface PromoBatchDetailResponse extends PromoBatchResponse {
  view: PromoBatchView;
  reconciliation: LoopReconciliation | null;
}

const EMPTY_LOOP_PHASE_PROGRESS: LoopReconciliationPhaseProgress = {
  phase1: {
    phase: "phase1",
    label: "相 1：文本 / 视觉",
    stages: [],
    completed: 0,
    total: 0,
    blocked: 0,
    percent: 0,
    state: "pending",
  },
  phase2: {
    phase: "phase2",
    label: "相 2：视频 / 合成",
    stages: [],
    completed: 0,
    total: 0,
    blocked: 0,
    percent: 0,
    state: "waiting",
  },
  barrier: "locked",
};

type TaskMutation = UseMutationResult<unknown, Error, string, unknown>;
type BatchAction = "stop" | "resume" | "retry-failed";
type ProjectPromoTaskRow = PromoTaskRow & PromoBatchTaskRow;

function isRetryablePromoTaskForBatch(task: ProjectPromoTaskRow, batchId: string): boolean {
  if (task.payload?.batchId !== batchId) return false;
  if (typeof task.payload.stage !== "string") return false;
  return Boolean(
    task.state === "failed" &&
      !isDeterministicFailure(task.failureReason) &&
      task.retryCount < task.maxRetries,
  );
}

async function loadPromoBatches(projectId: string): Promise<PromoBatchResponse> {
  try {
    return await api<PromoBatchResponse>(`/api/projects/${projectId}/batches`);
  } catch (error) {
    // `GET /batches` is the read owner (promoBatchView). A 405 can now only come
    // from an older running build, so degrade to an empty console rather than
    // blanking the whole page.
    if (error instanceof Error && error.message === "request_failed_405") {
      return { batches: [] };
    }
    throw error;
  }
}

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

function PromoBatchPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const queryClient = useQueryClient();
  const [recipe, setRecipe] = React.useState(DEFAULT_PROMO_LOOP_RECIPE);
  const batches = useQuery({
    queryKey: ["promo-batches", projectId],
    queryFn: () => loadPromoBatches(projectId),
  });
  const activeBatchId = batches.data?.batches?.[0]?.id ?? null;
  const batchDetail = useQuery({
    queryKey: ["promo-batch-detail", projectId, activeBatchId],
    queryFn: () => loadPromoBatchDetail(projectId, activeBatchId as string),
    enabled: activeBatchId !== null,
    refetchInterval: 2500,
  });
  const tasks = useQuery({
    queryKey: ["tasks", projectId],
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
      api(`/api/projects/${projectId}/batches`, {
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
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["promo-batches", projectId] });
      void queryClient.invalidateQueries({ queryKey: ["promo-batch-detail", projectId] });
      invalidateTasksQuery(queryClient, projectId);
    },
  });

  const taskRows = visiblePromoTasks(tasks.data?.tasks ?? []);
  const batchView = batchDetail.data?.view;
  const reconciliation =
    batchDetail.data?.reconciliation ??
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
  const phaseProgress =
    batchDetail.data?.reconciliation?.phaseProgress ?? EMPTY_LOOP_PHASE_PROGRESS;
  const state = promoBatchPageState({
    isLoading:
      tasks.isLoading || batches.isLoading || (activeBatchId !== null && batchDetail.isLoading),
    tasks: taskRows,
    error: tasks.error ?? batchDetail.error,
  });

  if (state === "loading") {
    return (
      <div className="space-y-4">
        <h1 className="text-lg font-semibold text-white">游戏宣发批量循环</h1>
        <LoadingPanel label={t.loading} />
      </div>
    );
  }

  if (state === "permission_denied") {
    return (
      <PromoBatchStatePanel title="无法访问批量循环" message="当前项目不允许查看批量循环任务。" />
    );
  }

  if (state === "error") {
    return (
      <PromoBatchStatePanel
        title="批量循环加载失败"
        message="任务列表暂时无法读取，请稍后重试。"
        action={
          <button
            type="button"
            className="btn"
            onClick={() => {
              void tasks.refetch();
              void batchDetail.refetch();
            }}
          >
            {t.retry}
          </button>
        }
      />
    );
  }

  return (
    <React.Fragment>
      <div className="space-y-6">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="text-xs uppercase tracking-wide text-accent">promo_batch</p>
            <h1 className="text-lg font-semibold text-white">游戏宣发批量循环</h1>
            <p className="mt-1 text-sm text-zinc-500">
              循环配方、两相流水线、对账单与全项目任务流集中在此处。
            </p>
          </div>
          <Link
            href={`/p/${projectId}/script#clip-plan`}
            className="btn inline-flex items-center gap-1.5"
            data-testid="promo-batch-create"
          >
            <Plus size={15} />
            创建新批次
          </Link>
        </header>

        {state === "empty" && (
          <div
            className="panel border-accent/30 p-4 text-sm text-zinc-400"
            data-testid="promo-batch-empty"
          >
            <strong className="text-zinc-200">还没有批量循环。</strong>{" "}
            下一步：先确认玩法证明素材，再冻结循环配方并创建第一轮批次。
          </div>
        )}

        <PromoLoopRecipeEditor
          recipe={recipe}
          onChange={setRecipe}
          onSubmit={() => createBatch.mutate()}
          isPending={createBatch.isPending}
          error={createBatch.error instanceof Error ? createBatch.error.message : null}
        />

        <PromoLoopPhases progress={phaseProgress} />

        <PromoLoopReconciliation report={reconciliation} />

        <section className="space-y-3" aria-labelledby="promo-batch-list-heading">
          <div className="flex items-center justify-between gap-3">
            <h2 id="promo-batch-list-heading" className="text-base font-semibold text-white">
              批次列表
            </h2>
            <span className="text-xs text-zinc-500">
              {batches.data?.batches?.length ?? 0} 个批次
            </span>
          </div>
          <div className="panel" data-testid="promo-batch-list">
            {(batches.data?.batches ?? []).length > 0 ? (
              <ul className="divide-y divide-edge">
                {batches.data?.batches?.map((batch) => {
                  const hasRetryableFailure =
                    batch.state === "completed_with_failures" ||
                    taskRows.some((task) => isRetryablePromoTaskForBatch(task, batch.id));
                  const canStop = batch.state === "pending" || batch.state === "running";
                  const canResume = batch.state === "stopping" || batch.state === "stopped";
                  return (
                    <li
                      key={batch.id}
                      className="flex items-center justify-between gap-3 px-3 py-2.5"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-sm text-zinc-200">{batch.name ?? batch.id}</p>
                        <p className="text-xs text-zinc-500">{batch.id}</p>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <StateChip state={batch.state} />
                        {hasRetryableFailure && (
                          <button
                            type="button"
                            className="btn-ghost inline-flex items-center gap-1 px-2 py-0.5 text-xs"
                            disabled={batchAction.isPending}
                            onClick={() =>
                              batchAction.mutate({ batchId: batch.id, action: "retry-failed" })
                            }
                            data-testid={`promo-batch-retry-failed-${batch.id}`}
                          >
                            <RotateCcw size={11} />
                            {t.retry}失败项
                          </button>
                        )}
                        {canStop && (
                          <button
                            type="button"
                            className="btn-ghost inline-flex items-center gap-1 px-2 py-0.5 text-xs"
                            disabled={batchAction.isPending}
                            onClick={() =>
                              batchAction.mutate({ batchId: batch.id, action: "stop" })
                            }
                          >
                            <Square size={11} />
                            停止
                          </button>
                        )}
                        {canResume && (
                          <button
                            type="button"
                            className="btn-ghost inline-flex items-center gap-1 px-2 py-0.5 text-xs"
                            disabled={batchAction.isPending}
                            onClick={() =>
                              batchAction.mutate({ batchId: batch.id, action: "resume" })
                            }
                          >
                            <RotateCcw size={11} />
                            继续
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="px-3 py-5 text-sm text-zinc-500">
                还没有批次。先完成片段规划，再创建第一轮批量出片。
              </div>
            )}
          </div>
        </section>

        <PromoBatchMatrix clips={batchView?.clips ?? []} retry={retry} />

        <PromoProjectTasks
          tasks={taskRows}
          empty={state === "empty"}
          retry={retry}
          cancel={cancel}
          title={t.tasks}
        />
      </div>
    </React.Fragment>
  );
}

export default Object.assign(PromoBatchPage, {
  DEFAULT_PROMO_LOOP_RECIPE,
  detectVariantAxisConflict,
  validatePromoLoopRecipe,
});

function PromoBatchMatrix({
  clips,
  retry,
}: {
  clips: PromoBatchClipView[];
  retry: TaskMutation;
}) {
  const stages = (clips[0] ? Object.keys(clips[0].stages) : []) as PromoBatchStage[];
  return (
    <section className="space-y-3" aria-labelledby="promo-batch-matrix-heading">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 id="promo-batch-matrix-heading" className="text-base font-semibold text-white">
            片段出片进度
          </h2>
          <p className="mt-1 text-xs text-zinc-500">每个状态格直接聚合任务流中的最新任务。</p>
        </div>
        <span className="text-xs text-zinc-500">{clips.length} 个片段</span>
      </div>
      <div className="panel overflow-x-auto" data-testid="promo-batch-matrix">
        {clips.length === 0 ? (
          <div className="px-3 py-5 text-sm text-zinc-500">
            还没有可出片的片段。先在片段规划表中完成配方并创建批次。
          </div>
        ) : (
          <table className="w-full min-w-[900px] text-left text-xs">
            <thead className="text-zinc-500">
              <tr>
                <th className="px-3 py-2 font-medium">片段</th>
                {stages.map((stage) => (
                  <th key={stage} className="px-3 py-2 font-medium">
                    {stageLabels[stage] ?? stage}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-edge">
              {clips.map((row) => (
                <tr key={row.clipId} data-testid={`promo-batch-clip-${row.clipId}`}>
                  <th className="px-3 py-2 font-mono font-medium text-zinc-300">{row.clipId}</th>
                  {stages.map((stage) => {
                    const cell = row.stages[stage];
                    const retryable = Boolean(
                      cell.taskId &&
                        cell.state === "failed" &&
                        !isDeterministicFailure(cell.failureReason) &&
                        cell.retryCount < cell.maxRetries,
                    );
                    const reason = cell.failureReason ?? undefined;
                    return (
                      <td
                        key={stage}
                        className="px-3 py-2 align-top"
                        data-testid={`promo-batch-cell-${row.clipId}-${stage}`}
                        title={reason}
                        aria-label={
                          reason
                            ? `${stageLabels[stage] ?? stage}：${reason}`
                            : (stageLabels[stage] ?? stage)
                        }
                      >
                        <div className="flex min-w-24 flex-col items-start gap-1">
                          <StateChip state={cell.state} error={reason} />
                          {cell.state === "blocked" && reason && (
                            <span className="max-w-32 text-[11px] text-red-400">{reason}</span>
                          )}
                          {retryable && cell.taskId && (
                            <button
                              type="button"
                              className="btn-ghost inline-flex items-center gap-1 px-2 py-0.5 text-[11px]"
                              disabled={retry.isPending}
                              onClick={() => retry.mutate(cell.taskId as string)}
                            >
                              {retry.isPending && retry.variables === cell.taskId ? (
                                <Loader2 size={11} className="animate-spin" />
                              ) : (
                                <RotateCcw size={11} />
                              )}
                              重试
                            </button>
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
    <div className="space-y-4">
      <h1 className="text-lg font-semibold text-white">{title}</h1>
      <div className="panel space-y-3 p-5" data-testid="promo-batch-state">
        <p className="text-sm text-zinc-400">{message}</p>
        {action}
      </div>
    </div>
  );
}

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
  return (
    <section
      className="space-y-3"
      aria-labelledby="promo-project-tasks-heading"
      data-testid="promo-project-tasks"
    >
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 id="promo-project-tasks-heading" className="text-base font-semibold text-white">
            {title}
          </h2>
          <p className="mt-1 text-xs text-zinc-500">
            显示该项目全部任务，包括非批量与 agent 发起的任务。
          </p>
        </div>
        <span className="text-xs text-zinc-500">{tasks.length} 项</span>
      </div>
      <div className="panel overflow-x-auto">
        {empty ? (
          <div className="space-y-2 px-3 py-6 text-center text-sm text-zinc-500">
            <p>还没有任务。</p>
            <p>先在剧本页完成片段规划，再从上方创建第一轮批次。</p>
          </div>
        ) : (
          <table className="w-full min-w-[760px] text-left text-xs">
            <thead className="text-zinc-500">
              <tr>
                <th className="px-3 py-2 font-medium">类型</th>
                <th className="px-3 py-2 font-medium">任务</th>
                <th className="w-40 px-3 py-2 font-medium">模型</th>
                <th className="w-28 px-3 py-2 font-medium">状态</th>
                <th className="w-32 px-3 py-2 font-medium" />
              </tr>
            </thead>
            <tbody className="divide-y divide-edge">
              {tasks.map((task) => (
                <tr key={task.id} data-task-id={task.id}>
                  <td className="px-3 py-2 font-mono text-zinc-400">{task.type}</td>
                  <td className="px-3 py-2 text-zinc-200">
                    {task.description}
                    {task.failureReason && (
                      <span className="block text-red-400">{task.failureReason}</span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-zinc-400">{task.model ?? "—"}</td>
                  <td className="px-3 py-2">
                    <StateChip state={task.state} error={task.failureReason} />
                  </td>
                  <td className="px-3 py-2 text-right">
                    {isTaskUnfinished(task) && (
                      <button
                        type="button"
                        className="btn-ghost inline-flex items-center gap-1 whitespace-nowrap px-2 py-0.5"
                        disabled={cancel.isPending}
                        onClick={() => cancel.mutate(task.id)}
                      >
                        {cancel.isPending && cancel.variables === task.id ? (
                          <Loader2 size={11} className="animate-spin" />
                        ) : (
                          <Square size={11} />
                        )}
                        停止
                      </button>
                    )}
                    {task.state === "failed" && (
                      <button
                        type="button"
                        className="btn-ghost ml-1 inline-flex items-center gap-1 whitespace-nowrap px-2 py-0.5"
                        disabled={retry.isPending}
                        onClick={() => retry.mutate(task.id)}
                      >
                        {retry.isPending && retry.variables === task.id ? (
                          <Loader2 size={11} className="animate-spin" />
                        ) : (
                          <RotateCcw size={11} />
                        )}
                        重试
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
