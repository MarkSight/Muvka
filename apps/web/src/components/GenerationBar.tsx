"use client";

/**
 * D-001~D-005/D-015/D-021~D-025/D-010~D-014: the always-on generation bar.
 *
 * Four fixed controls (aspect / duration-or-count / model / candidate count)
 * plus a "more" drawer (negative prompt, reference strength, translation
 * preview, slot editor, presets & history). It is pure UI: it never issues a
 * network request. The caller receives a `GenerationBarSubmission` whose
 * `reviewMode`/`translateTo` already encode the enhance-mode decision (D-004)
 * and any translation-preview request (D-023); the caller posts to
 * `/prompts/generate`, subscribes to the candidate stream, and writes memory
 * on SUCCESS only (D-002 - failed/cancelled runs never become the default).
 *
 * Capability-gated surfaces (D-016/D-021/D-025) render only when the declared
 * capability is present; when `capabilities` is null (route unreachable) the
 * optional controls degrade to hidden and the main submit path still works.
 */

import {
  AUTO_ENHANCE_THRESHOLD,
  DEFAULT_CANDIDATE_COUNT,
  type EnhanceMode,
  clearGenerationBarMemory,
  readGenerationBarMemory,
} from "@/lib/client/generationBarState";
import { shouldProduceCandidate } from "@/lib/client/promptReviewState";
import { useI18n } from "@/lib/i18n/provider";
import {
  REFERENCE_STRENGTH_DEFAULT,
  type ReferenceStrength,
  referenceStrengthPhrase,
} from "@markartland/shared";
import type { PromptTargetKind } from "@markartland/shared";
import { useState } from "react";
import { PromptPresetPanel } from "./PromptPresetPanel";
import { PromptSlotEditor } from "./PromptSlotEditor";

export interface GenerationCapabilities {
  supportsNegativePrompt: boolean;
  promptLanguage: "auto" | "en" | "zh";
  referenceStrengthSupported: boolean;
}

export interface GenerationBarModelOption {
  ref: string;
  name: string;
}

export interface GenerationBarParams {
  aspect: string;
  durationOrCount: number;
  modelRef: string;
  candidateCount: number;
  enhanceMode: EnhanceMode;
  negativePrompt: string;
  referenceStrength: ReferenceStrength;
}

export interface GenerationBarSubmission {
  params: GenerationBarParams;
  /** D-004: whether this submission should produce a candidate before commit. */
  reviewMode: boolean;
  /** D-023: non-null when the user asked for a translation preview. */
  translateTo: "en" | "zh" | null;
}

export const GENERATION_BAR_VISIBLE_CONTROLS = [
  "aspect",
  "duration_or_count",
  "model",
  "candidateCount",
] as const;

const ENHANCE_MODES: EnhanceMode[] = ["auto", "on", "off"];

const ENHANCE_MODE_LABEL_KEY: Record<
  EnhanceMode,
  "genBarEnhanceAuto" | "genBarEnhanceOn" | "genBarEnhanceOff"
> = {
  auto: "genBarEnhanceAuto",
  on: "genBarEnhanceOn",
  off: "genBarEnhanceOff",
};

export function GenerationBar({
  projectId,
  target,
  value,
  models,
  defaultModelRef,
  aspects,
  durations,
  capabilities,
  autoThreshold = AUTO_ENHANCE_THRESHOLD,
  onSubmit,
  onApplyText,
}: {
  projectId: string;
  target: { kind: PromptTargetKind; id: string };
  /** current prompt field value - feeds the auto-threshold decision and slot editor */
  value: string;
  models: GenerationBarModelOption[];
  defaultModelRef: string;
  aspects?: string[];
  durations?: number[];
  capabilities: GenerationCapabilities | null;
  autoThreshold?: number;
  onSubmit: (submission: GenerationBarSubmission) => void;
  /** push slot-applied / preset-used / history-used text into the caller's field */
  onApplyText: (text: string) => void;
}) {
  const { t } = useI18n();
  const memory = readGenerationBarMemory(projectId, target.kind);

  const [aspect, setAspect] = useState<string>(memory.aspect ?? aspects?.[0] ?? "16:9");
  const [durationOrCount, setDurationOrCount] = useState<number>(
    memory.durationOrCount ?? durations?.[0] ?? 5,
  );
  const [modelRef, setModelRef] = useState<string>(memory.modelRef ?? defaultModelRef);
  const [candidateCount, setCandidateCount] = useState<number>(memory.candidateCount);
  const [enhanceMode, setEnhanceMode] = useState<EnhanceMode>(memory.enhanceMode);
  const [negativePromptEnabled, setNegativePromptEnabled] = useState<boolean>(
    memory.negativePromptEnabled,
  );
  const [negativePrompt, setNegativePrompt] = useState("");
  const [referenceStrength, setReferenceStrength] = useState<ReferenceStrength>(
    REFERENCE_STRENGTH_DEFAULT,
  );
  const [moreOpen, setMoreOpen] = useState(false);

  const activeCapabilities = capabilities;

  function buildParams(overrides?: Partial<GenerationBarParams>): GenerationBarParams {
    return {
      aspect,
      durationOrCount,
      modelRef,
      candidateCount,
      enhanceMode,
      negativePrompt: negativePromptEnabled ? negativePrompt.trim() : "",
      referenceStrength,
      ...overrides,
    };
  }

  function submit(reviewMode: boolean, translateTo: "en" | "zh" | null) {
    onSubmit({ params: buildParams(), reviewMode, translateTo });
  }

  function restoreDefault() {
    clearGenerationBarMemory(projectId, target.kind);
    setAspect(aspects?.[0] ?? "16:9");
    setDurationOrCount(durations?.[0] ?? 5);
    setModelRef(defaultModelRef);
    setCandidateCount(DEFAULT_CANDIDATE_COUNT);
    setEnhanceMode("auto");
    setNegativePromptEnabled(false);
    setNegativePrompt("");
  }

  function replayLast() {
    const last = readGenerationBarMemory(projectId, target.kind);
    const params: GenerationBarParams = {
      aspect: last.aspect ?? aspect,
      durationOrCount: last.durationOrCount ?? durationOrCount,
      modelRef: last.modelRef ?? modelRef,
      candidateCount: last.candidateCount,
      enhanceMode: last.enhanceMode,
      negativePrompt: last.negativePromptEnabled ? negativePrompt : "",
      referenceStrength,
    };
    onSubmit({
      params,
      reviewMode: shouldProduceCandidate(params.enhanceMode, value.length, autoThreshold),
      translateTo: null,
    });
  }

  return (
    <div className="space-y-2 rounded-md border border-edge bg-panel p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1">
          <span className="text-zinc-500">{t.genBarAspect}</span>
          <select
            className="rounded border border-edge bg-black/20 px-2 py-1 text-zinc-200"
            value={aspect}
            onChange={(event) => setAspect(event.target.value)}
          >
            {(aspects?.length ? aspects : ["16:9", "9:16", "1:1", "3:4", "4:3"]).map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1">
          <span className="text-zinc-500">{t.genBarDuration}</span>
          <select
            className="rounded border border-edge bg-black/20 px-2 py-1 text-zinc-200"
            value={durationOrCount}
            onChange={(event) => setDurationOrCount(Number(event.target.value))}
          >
            {(durations?.length ? durations : [5]).map((d) => (
              <option key={d} value={d}>
                {d}s
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1">
          <span className="text-zinc-500">{t.genBarModel}</span>
          <select
            className="rounded border border-edge bg-black/20 px-2 py-1 text-zinc-200"
            value={modelRef}
            onChange={(event) => setModelRef(event.target.value)}
          >
            {models.map((model) => (
              <option key={model.ref} value={model.ref}>
                {model.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1">
          <span className="text-zinc-500">{t.genBarCandidates}</span>
          <input
            type="number"
            min={1}
            max={16}
            className="w-16 rounded border border-edge bg-black/20 px-2 py-1 text-zinc-200"
            value={candidateCount}
            onChange={(event) => setCandidateCount(clampCount(event.target.value))}
          />
        </label>
        <div className="flex items-center gap-0.5 rounded border border-edge">
          {ENHANCE_MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              className={`px-2 py-1 ${
                enhanceMode === mode
                  ? "bg-accent/25 text-accent"
                  : "text-zinc-500 hover:bg-zinc-800"
              }`}
              onClick={() => setEnhanceMode(mode)}
            >
              {t[ENHANCE_MODE_LABEL_KEY[mode]]}
            </button>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            className="chip bg-zinc-800 text-zinc-300 hover:bg-zinc-700"
            onClick={replayLast}
          >
            {t.genBarReplayLast}
          </button>
          <button
            type="button"
            className="chip bg-zinc-800 text-zinc-300 hover:bg-zinc-700"
            onClick={restoreDefault}
          >
            {t.genBarRestoreDefault}
          </button>
          <button
            type="button"
            className="chip bg-zinc-800 text-zinc-300 hover:bg-zinc-700"
            onClick={() => setMoreOpen((open) => !open)}
          >
            {t.genBarMore}
          </button>
        </div>
      </div>

      {moreOpen && (
        <div className="space-y-3 border-t border-edge pt-2">
          {activeCapabilities?.supportsNegativePrompt && (
            <label className="block space-y-1">
              <span className="flex items-center gap-2 text-zinc-500">
                <input
                  type="checkbox"
                  checked={negativePromptEnabled}
                  onChange={(event) => setNegativePromptEnabled(event.target.checked)}
                />
                {t.genBarNegativePrompt}
              </span>
              {negativePromptEnabled && (
                <textarea
                  className="w-full rounded border border-edge bg-black/20 px-2 py-1 text-zinc-200"
                  rows={2}
                  value={negativePrompt}
                  onChange={(event) => setNegativePrompt(event.target.value)}
                />
              )}
            </label>
          )}
          {activeCapabilities?.referenceStrengthSupported && (
            <label className="flex items-center gap-2">
              <span className="text-zinc-500">{t.slotStyle}</span>
              <select
                className="rounded border border-edge bg-black/20 px-2 py-1 text-zinc-200"
                value={referenceStrength}
                onChange={(event) => setReferenceStrength(event.target.value as ReferenceStrength)}
              >
                {(["low", "medium", "high"] as ReferenceStrength[]).map((strength) => (
                  <option key={strength} value={strength}>
                    {referenceStrengthPhrase(strength)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {activeCapabilities && activeCapabilities.promptLanguage !== "auto" && (
            <button
              type="button"
              className="chip bg-accent/20 text-accent hover:bg-accent/30"
              onClick={() => submit(true, activeCapabilities.promptLanguage === "zh" ? "zh" : "en")}
            >
              {t.genBarTranslationPreview}
            </button>
          )}
          <div>
            <p className="mb-1 text-zinc-500">{t.genBarSplitSlots}</p>
            <PromptSlotEditor text={value} onApply={onApplyText} />
          </div>
          <PromptPresetPanel
            projectId={projectId}
            targetKind={target.kind}
            currentText={value}
            onUseText={onApplyText}
          />
        </div>
      )}

      <button
        type="button"
        className="w-full rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"
        onClick={() =>
          submit(shouldProduceCandidate(enhanceMode, value.length, autoThreshold), null)
        }
      >
        {t.genBarEnhanceLabel}
      </button>
    </div>
  );
}

function clampCount(raw: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_CANDIDATE_COUNT;
  return Math.min(Math.max(Math.floor(n), 1), 16);
}
