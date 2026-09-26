"use client";

import { LoadingPanel } from "@/components/StageLoadingShell";
import { StateChip } from "@/components/StateChip";
import { api } from "@/lib/api";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import { taskDescription } from "@/lib/client/taskDescription";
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
    <label className="space-y-1 text-xs text-fg-muted">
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
      className="space-y-3"
      aria-labelledby="promo-loop-recipe-heading"
      data-testid="promo-loop-recipe"
    >
      <div>
        <h2 id="promo-loop-recipe-heading" className="text-base font-medium text-fg-heading">
          {t.promoLoopRecipeTitle}
        </h2>
        <p className="mt-1 text-xs text-fg-subtle">{t.promoLoopRecipeHint}</p>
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
            label={t.promoLoopNameLabel}
            value={recipe.name}
            onChange={(value) => update({ name: value })}
            testId="promo-loop-name"
          />
          <label className="space-y-1 text-xs text-fg-muted">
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
        </div>

        <div className="grid gap-3 md:grid-cols-3">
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

        <fieldset className="grid gap-3 rounded-xl border border-line p-3 md:grid-cols-4">
          <legend className="px-1 text-xs text-fg-muted">{t.promoLoopCastingLegend}</legend>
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
            onChange={(value) => updateCasting({ supportCount: Math.max(0, Number(value) || 0) })}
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
          <label className="space-y-1 text-xs text-fg-muted">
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

        <div className="grid gap-3 md:grid-cols-4">
          <RecipeInput
            label={t.promoLoopDurationTiersLabel}
            value={csvValue(recipe.durationTiers)}
            onChange={(value) => update({ durationTiers: csvStrings(value) })}
          />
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
        </div>

        <div className="grid gap-3 md:grid-cols-4">
          <label className="space-y-1 text-xs text-fg-muted">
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
          <RecipeInput
            label={t.promoLoopMaxRetries}
            type="number"
            min={0}
            value={recipe.maxRetries}
            onChange={(value) => update({ maxRetries: Math.max(0, Number(value) || 0) })}
          />
        </div>
        {conflict.length > 0 && (
          <p
            className="rounded-lg border border-status-danger-border bg-status-danger-soft px-3 py-2 text-sm text-status-danger-fg"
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

        <div className="grid gap-3 md:grid-cols-3">
          <RecipeInput
            label={t.promoLoopProofPoolLabel}
            value={csvValue(recipe.gameplayProof.poolAssetIds)}
            onChange={(value) =>
              update({
                gameplayProof: { ...recipe.gameplayProof, poolAssetIds: csvStrings(value) },
              })
            }
          />
          <div className="space-y-2 text-xs text-fg-muted">
            <span className="block">{t.videoRatio}</span>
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
          <div className="space-y-2 text-xs text-fg-muted">
            <span className="block">{t.language}</span>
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
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs text-fg-muted">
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

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
          <button
            type="button"
            className="btn-ghost"
            onClick={() => onChange({ ...DEFAULT_PROMO_LOOP_RECIPE, name: t.promoLoopNameDefault })}
          >
            {t.promoLoopApplyPreset}
          </button>
          <div className="flex items-center gap-3">
            {error && <span className="text-sm text-status-danger-fg">{error}</span>}
            <button
              type="submit"
              className="btn"
              disabled={!validation.ok || isPending}
              data-testid="promo-loop-submit"
            >
              {isPending ? t.promoLoopCreating : t.promoLoopSubmit}
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}

function PromoLoopPhases({ progress }: { progress: LoopReconciliationPhaseProgress }) {
  const { t } = useI18n();
  const phase = (summary: LoopReconciliationPhaseSummary) => {
    const label = summary.phase === "phase1" ? t.promoPhase1Label : t.promoPhase2Label;
    return (
      <div
        className="space-y-2 rounded-lg border border-line p-3"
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
        <p className="text-xs text-fg-subtle">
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
      className="space-y-3"
      aria-labelledby="promo-loop-phases-heading"
      data-testid="promo-loop-phases"
    >
      <div>
        <h2 id="promo-loop-phases-heading" className="text-base font-medium text-fg-heading">
          {t.promoPhasesTitle}
        </h2>
        <p className="mt-1 text-xs text-fg-subtle">{t.promoPhasesHint}</p>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        {phase(progress.phase1)}
        {phase(progress.phase2)}
      </div>
      <div
        className="panel flex items-center justify-center gap-2 p-3 text-sm"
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

function PromoLoopReconciliation({ report }: { report: LoopReconciliation }) {
  const { t } = useI18n();
  const tLabels = t as Record<string, string>;
  const gateLabel = (gate: string) => tLabels[`promoGate_${gate}`] ?? gate;
  return (
    <section
      className="space-y-3"
      aria-labelledby="promo-loop-reconciliation-heading"
      data-testid="promo-loop-reconciliation"
    >
      <div>
        <h2
          id="promo-loop-reconciliation-heading"
          className="text-base font-medium text-fg-heading"
        >
          {t.promoReconciliationTitle}
        </h2>
        <p className="mt-1 text-xs text-fg-subtle">{t.promoReconciliationHint}</p>
      </div>
      <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-6">
        {[
          ["planned", t.promoReconPlanned, report.planned],
          ["succeeded", t.state_succeeded, report.succeeded],
          ["blocked", t.state_blocked, report.blocked.total],
          ["running", t.promoReconRunning, report.running],
          ["passedGate", t.promoReconPassedGate, report.passedGate],
          ["lowConfidence", t.promoReconLowConfidence, report.lowConfidenceFeatureCards],
        ].map(([id, label, value]) => (
          <div key={id} className="panel p-3" data-testid={`promo-reconciliation-${id}`}>
            <p className="text-xs text-fg-subtle">{label}</p>
            {/* §3.3 registers 600 for key statistics values only; §3.1 requires
                tabular-nums so the stat cards do not shift as digits change. */}
            <p className="mt-1 text-lg font-semibold tabular-nums text-fg-heading">{value}</p>
          </div>
        ))}
      </div>
      <div className="panel flex flex-wrap gap-4 p-3 text-xs text-fg-muted">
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
      <div className="panel overflow-x-auto">
        {report.items.length === 0 ? (
          <p className="px-3 py-5 text-sm text-fg-subtle">{t.promoReconEmpty}</p>
        ) : (
          <table className="w-full min-w-[760px] text-left text-xs">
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
            <tbody className="divide-y divide-edge">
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

const stageLabels: Record<string, string> = {
  script: "promoStage_script",
  shooting_plan: "promoStage_shooting_plan",
  storyboard: "promoStage_storyboard",
  keyframe: "promoStage_keyframe",
  track_prompt: "promoStage_track_prompt",
  video: "promoStage_video",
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
  const [recipe, setRecipe] = React.useState<PromoLoopRecipeDraft>(() => ({
    ...DEFAULT_PROMO_LOOP_RECIPE,
    name: t.promoLoopNameDefault,
  }));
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
        <h1 className="text-lg font-medium text-fg-heading">{t.promoBatchPageTitle}</h1>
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
            <h1 className="text-lg font-medium text-fg-heading">{t.promoBatchPageTitle}</h1>
            <p className="mt-1 text-sm text-fg-subtle">{t.promoBatchPageHint}</p>
          </div>
          <Link
            href={`/p/${projectId}/script#clip-plan`}
            className="btn inline-flex items-center gap-1.5"
            data-testid="promo-batch-create"
          >
            <Plus size={15} />
            {t.promoBatchCreateNew}
          </Link>
        </header>

        {state === "empty" && (
          <div
            className="panel border border-accent/30 p-4 text-sm text-fg-muted"
            data-testid="promo-batch-empty"
          >
            <strong className="text-fg">{t.promoBatchEmptyTitle}</strong> {t.promoBatchEmptyNext}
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
            <h2 id="promo-batch-list-heading" className="text-base font-medium text-fg-heading">
              {t.promoBatchListTitle}
            </h2>
            <span className="text-xs text-fg-subtle tabular-nums">
              {interpolateMessage(t.promoBatchCount, {
                count: batches.data?.batches?.length ?? 0,
              })}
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
                        <p className="truncate text-sm text-fg">{batch.name ?? batch.id}</p>
                        <p className="text-xs text-fg-subtle">{batch.id}</p>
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
                            {t.promoBatchRetryFailed}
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
                            {t.stop}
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
                            {t.promoBatchResume}
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="px-3 py-5 text-sm text-fg-subtle">{t.promoBatchListEmpty}</div>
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
  const { t } = useI18n();
  const tLabels = t as Record<string, string>;
  const stages = (clips[0] ? Object.keys(clips[0].stages) : []) as PromoBatchStage[];
  return (
    <section className="space-y-3" aria-labelledby="promo-batch-matrix-heading">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 id="promo-batch-matrix-heading" className="text-base font-medium text-fg-heading">
            {t.promoMatrixTitle}
          </h2>
          <p className="mt-1 text-xs text-fg-subtle">{t.promoMatrixHint}</p>
        </div>
        <span className="text-xs text-fg-subtle tabular-nums">
          {interpolateMessage(t.promoMatrixClipCount, { count: clips.length })}
        </span>
      </div>
      <div className="panel overflow-x-auto" data-testid="promo-batch-matrix">
        {clips.length === 0 ? (
          <div className="px-3 py-5 text-sm text-fg-subtle">{t.promoMatrixEmpty}</div>
        ) : (
          <table className="w-full min-w-[900px] text-left text-xs">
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
            <tbody className="divide-y divide-edge">
              {clips.map((row) => (
                <tr key={row.clipId} data-testid={`promo-batch-clip-${row.clipId}`}>
                  <th className="px-3 py-2 font-mono font-medium text-fg">{row.clipId}</th>
                  {stages.map((stage) => {
                    const cell = row.stages[stage];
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
                            <button
                              type="button"
                              className="btn-ghost btn-xs inline-flex items-center gap-1"
                              disabled={retry.isPending}
                              onClick={() => retry.mutate(cell.taskId as string)}
                            >
                              {retry.isPending && retry.variables === cell.taskId ? (
                                <Loader2 size={11} className="animate-spin" />
                              ) : (
                                <RotateCcw size={11} />
                              )}
                              {t.retry}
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
      <h1 className="text-lg font-medium text-fg-heading">{title}</h1>
      <div className="panel space-y-3 p-5" data-testid="promo-batch-state">
        <p className="text-sm text-fg-muted">{message}</p>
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
  const { t } = useI18n();
  return (
    <section
      className="space-y-3"
      aria-labelledby="promo-project-tasks-heading"
      data-testid="promo-project-tasks"
    >
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 id="promo-project-tasks-heading" className="text-base font-medium text-fg-heading">
            {title}
          </h2>
          <p className="mt-1 text-xs text-fg-subtle">{t.promoProjectTasksHint}</p>
        </div>
        <span className="text-xs text-fg-subtle tabular-nums">
          {interpolateMessage(t.promoProjectTasksCount, { count: tasks.length })}
        </span>
      </div>
      <div className="panel overflow-x-auto">
        {empty ? (
          <div className="space-y-2 px-3 py-6 text-center text-sm text-fg-subtle">
            <p>{t.promoProjectTasksEmptyTitle}</p>
            <p>{t.promoProjectTasksEmptyNext}</p>
          </div>
        ) : (
          <table className="w-full min-w-[760px] text-left text-xs">
            <thead className="text-fg-subtle">
              <tr>
                <th className="px-3 py-2 font-medium">{t.taskType}</th>
                <th className="px-3 py-2 font-medium">{t.promoProjectColTask}</th>
                <th className="w-40 px-3 py-2 font-medium">{t.taskModel}</th>
                <th className="w-28 px-3 py-2 font-medium">{t.taskState}</th>
                <th className="w-32 px-3 py-2 font-medium" />
              </tr>
            </thead>
            <tbody className="divide-y divide-edge">
              {tasks.map((task) => (
                <tr key={task.id} data-task-id={task.id}>
                  <td className="px-3 py-2 font-mono text-fg-muted">
                    {(t as Record<string, string>)[`taskType_${task.type}`] ?? task.type}
                  </td>
                  <td className="px-3 py-2 text-fg">
                    {taskDescription(t, task)}
                    {task.failureReason && (
                      <span className="block text-status-danger-fg">{task.failureReason}</span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-fg-muted">{task.model ?? "—"}</td>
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
                        {t.stop}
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
                        {t.retry}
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
