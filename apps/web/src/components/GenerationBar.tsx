"use client";

/**
 * 常驻生成条：四个固定控件（画幅 / 时长或数量 / 模型 / 候选数）加一个「更多」抽屉（负面提示词、参考强度、
 * 译文预览、槽位编辑器、预设与历史）。
 *
 * 纯 UI：本组件不发任何请求。调用方拿到 `GenerationBarSubmission`——其中的 `reviewMode` 与 `translateTo`
 * 已经编码好增强模式决策与译文预览请求——然后自己 POST `/prompts/generate`、订阅候选流，并且只在成功时写
 * 记忆（失败或取消的运行不写）。以上决策口径见 docs/designs/2026-08-12-提示词可控编辑与增强.md
 * （该文档的 D-004/D-023 等编号与本注释规范的 D-id 不是同一套）。
 * 能力门控（同文档 D-016/D-021/D-025）：只在声明的能力存在时渲染对应控件；`capabilities` 为 null（取不到
 * 能力声明）时可选控件降级为隐藏，主提交通路仍然可用。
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

/** 当前目标模型的能力声明；字段是门控依据，取不到声明时整体为 null。 */
export interface GenerationCapabilities {
  /** 该模型支持负面提示词。 */
  supportsNegativePrompt: boolean;
  /** 提示词语言；`auto` 时不提供译文预览入口。 */
  promptLanguage: "auto" | "en" | "zh";
  /** 该模型支持参考强度三档。 */
  referenceStrengthSupported: boolean;
}

/** 模型下拉项；`ref` 是提交时回传的模型标识，`name` 是显示名。 */
export interface GenerationBarModelOption {
  ref: string;
  name: string;
}

/** 一次提交的完整参数；`negativePrompt` 已按开关归一（关闭时为空串）。 */
export interface GenerationBarParams {
  aspect: string;
  /** 时长（秒）或数量（张），随目标类型而定；界面统一带 `s` 后缀显示。 */
  durationOrCount: number;
  modelRef: string;
  candidateCount: number;
  enhanceMode: EnhanceMode;
  negativePrompt: string;
  referenceStrength: ReferenceStrength;
}

/** 交给调用方的提交包：参数 + 两个已决策好的标志。 */
export interface GenerationBarSubmission {
  params: GenerationBarParams;
  /** 是否要先产出候选再提交（增强三态决策的结果）。 */
  reviewMode: boolean;
  /** 非 null 表示用户要的是译文预览而不是直接生成。 */
  translateTo: "en" | "zh" | null;
}

/** 常驻可见的控件清单（其余在「更多」抽屉里）；测试与外部说明以此为准。 */
export const GENERATION_BAR_VISIBLE_CONTROLS = [
  "aspect",
  "duration_or_count",
  "model",
  "candidateCount",
] as const;

/** 增强三态的展示顺序：自动（按长度阈值）/ 强制开 / 强制关。 */
const ENHANCE_MODES: EnhanceMode[] = ["auto", "on", "off"];

/** 三态到字典键的映射；与 `ENHANCE_MODES` 一一对应，漏一个会有类型错误。 */
const ENHANCE_MODE_LABEL_KEY: Record<
  EnhanceMode,
  "genBarEnhanceAuto" | "genBarEnhanceOn" | "genBarEnhanceOff"
> = {
  auto: "genBarEnhanceAuto",
  on: "genBarEnhanceOn",
  off: "genBarEnhanceOff",
};

/**
 * 生成条的受控程度是混合的：本地控件状态（画幅、时长、模型、候选数、增强模式、负面开关等）由组件自己
 * 持有，用上次用过的记忆播种一次；`value` 是只读输入，只参与增强阈值判断与槽位编辑。
 *
 * 提交时机：点主按钮或抽屉里的入口时把完整参数包交给 `onSubmit`；本组件不保存、不重试、不做并发控制——
 * 是否还有任务在跑由调用方判断。`onApplyText` 把槽位/预设/历史选中的文本推回调用方的输入框。
 */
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
  /** 当前提示词字段值——只用于增强阈值判断与槽位编辑，本组件不修改它。 */
  value: string;
  models: GenerationBarModelOption[];
  defaultModelRef: string;
  /** 画幅候选；不传用内置常见档位。 */
  aspects?: string[];
  /** 时长（秒）候选；不传用 `[5]`。 */
  durations?: number[];
  /** 模型能力声明；null 表示取不到，只保留主提交通路。 */
  capabilities: GenerationCapabilities | null;
  /** 「自动」增强判定用的长度阈值；默认取共享常量。 */
  autoThreshold?: number;
  onSubmit: (submission: GenerationBarSubmission) => void;
  /** 把槽位/预设/历史选中的文本推回调用方的输入框。 */
  onApplyText: (text: string) => void;
}) {
  const { t } = useI18n();
  // 记忆只在挂载时读一次做初值：之后的修改留在本地 state，由调用方在成功提交后落库。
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

  /** 组装参数；负面提示词只在开关打开时取去空白后的文本，关闭即空串（不留残留内容）。 */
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

  /** 「恢复默认」：先清掉持久化记忆，再把本地控件重置到调用方声明的初值。 */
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

  /**
   * 「同参数再来一次」：用记忆里的参数重提，缺失的维度沿用当前值。
   *
   * 注意负面提示词用的是当前输入框内容而不是记忆里的文本（memory 只记住开关状态），
   * `reviewMode` 仍按增强模式与当前提示词长度现算，不沿用上次的决策。
   */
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
    <div className="space-y-2 rounded-xl border border-line bg-panel p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1">
          <span className="text-fg-subtle">{t.genBarAspect}</span>
          <select
            className="input w-auto"
            value={aspect}
            onChange={(event) => setAspect(event.target.value)}
          >
            {/* 画幅候选取调用方声明；当前唯一调用方不传，用这组常见档位兜底。 */}
            {(aspects?.length ? aspects : ["16:9", "9:16", "1:1", "3:4", "4:3"]).map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1">
          <span className="text-fg-subtle">{t.genBarDuration}</span>
          <select
            className="input w-auto"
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
          <span className="text-fg-subtle">{t.genBarModel}</span>
          <select
            className="input w-auto"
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
          <span className="text-fg-subtle">{t.genBarCandidates}</span>
          <input
            type="number"
            min={1}
            max={16}
            className="input w-16"
            value={candidateCount}
            onChange={(event) => setCandidateCount(clampCount(event.target.value))}
          />
        </label>
        <div className="flex items-center gap-0.5 rounded-full border border-line p-0.5">
          {ENHANCE_MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              className={`rounded-full px-2 py-1 transition-colors ${
                enhanceMode === mode ? "bg-chip text-fg-heading" : "text-fg-muted hover:text-fg"
              }`}
              onClick={() => setEnhanceMode(mode)}
            >
              {t[ENHANCE_MODE_LABEL_KEY[mode]]}
            </button>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-1">
          <button type="button" className="btn btn-secondary btn-xs" onClick={replayLast}>
            {t.genBarReplayLast}
          </button>
          <button type="button" className="btn btn-secondary btn-xs" onClick={restoreDefault}>
            {t.genBarRestoreDefault}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-xs"
            onClick={() => setMoreOpen((open) => !open)}
          >
            {t.genBarMore}
          </button>
        </div>
      </div>

      {moreOpen && (
        <div className="space-y-3 border-t border-line pt-2">
          {activeCapabilities?.supportsNegativePrompt && (
            <label className="block space-y-1">
              <span className="flex items-center gap-2 text-fg-subtle">
                <input
                  type="checkbox"
                  checked={negativePromptEnabled}
                  onChange={(event) => setNegativePromptEnabled(event.target.checked)}
                />
                {t.genBarNegativePrompt}
              </span>
              {negativePromptEnabled && (
                <textarea
                  className="input w-full resize-y"
                  rows={2}
                  value={negativePrompt}
                  onChange={(event) => setNegativePrompt(event.target.value)}
                />
              )}
            </label>
          )}
          {activeCapabilities?.referenceStrengthSupported && (
            <label className="flex items-center gap-2">
              <span className="text-fg-subtle">{t.slotStyle}</span>
              <select
                className="input w-auto"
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
              className="btn btn-secondary btn-xs"
              // 译文预览走「先出候选再提交」的通路；目标语言取声明值，`zh` 以外都按 `en`。
              onClick={() => submit(true, activeCapabilities.promptLanguage === "zh" ? "zh" : "en")}
            >
              {t.genBarTranslationPreview}
            </button>
          )}
          <div>
            <p className="mb-1 text-fg-subtle">{t.genBarSplitSlots}</p>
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
        className="btn w-full"
        // 主提交：增强模式为 auto 时由提示词长度与阈值现算是否先出候选。
        onClick={() =>
          submit(shouldProduceCandidate(enhanceMode, value.length, autoThreshold), null)
        }
      >
        {t.genBarEnhanceLabel}
      </button>
    </div>
  );
}

/** 候选数夹取：非数字回落默认候选数，其余向下取整后夹在 1..16。上限 16 与输入框的 `max` 必须同步；
 * 该上限的来源未核实（设计文档只给了默认值 4）。 */
function clampCount(raw: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_CANDIDATE_COUNT;
  return Math.min(Math.max(Math.floor(n), 1), 16);
}
