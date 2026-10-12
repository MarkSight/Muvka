/**
 * 镜头音轨策略与台词时长对齐（D-301 / D-302 / D-309 公式部分 / D-310）：
 * 把分镜 `dialogue[]` / `soundEffects[]` 变成「这个镜头的声音由谁、按什么顺序、占多长」的计划。
 *
 * 纯函数：不读库、不调用模型、不计费；台词实测时长（ffprobe）由调用方在 TTS 之后传入。
 * 所有时间常量与估速都是自评初值，必须用样片校准，因此都可通过参数注入，不要在调用点硬编码。
 */
import { H3_FRAME_GRID } from "@markartland/providers";
import type { SoundEffect } from "@markartland/shared";

export type ShotAudioMode = "tts_driven" | "ambient_only" | "silent";

/** 台词类型：只有 `dialogue` 的说话人在画内，其余三类不驱动口型。 */
export type ShotAudioLineKind = "dialogue" | "narration" | "voiceover" | "inner_monologue";

export interface ShotAudioRosterEntry {
  assetId: string;
  name: string;
  aliases: readonly string[];
}

export interface ShotAudioDialogueInput {
  characterAssetId: string | null;
  speaker: string;
  line: string;
  /** 分镜里是自由字符串；识别不了的值按普通对白处理。 */
  kind: string;
}

export interface ShotAudioLine {
  /** 镜内序号 `l1`、`l2`…，只在本计划内唯一。 */
  lineId: string;
  speakerAssetId: string | null;
  /** 去掉括注后的说话人名；解析不到时保留原写法。 */
  speaker: string;
  text: string;
  kind: ShotAudioLineKind;
  /** 说话人是否在画内；决定是否驱动口型。 */
  inFrame: boolean;
  /** 说话人括注，如「电话，低」，作为语气提示。 */
  toneHint: string | null;
  /** 走旁白音色（旁白，或说话人无法解析）。 */
  narrator: boolean;
}

export interface ShotAudioWarning {
  code: "speaker_unresolved";
  lineId: string;
}

export interface ShotAudioPlan {
  mode: ShotAudioMode;
  lines: ShotAudioLine[];
  /** 结构化画内音效（类别与 `atSec` 直接取自分镜，不再解析文本）。 */
  sfx: SoundEffect[];
  warnings: ShotAudioWarning[];
  /** 是否至少有一句由画内说话人说出（D-305 据此决定要不要走口型图）。 */
  hasInFrameSpeaker: boolean;
}

export interface PlanShotAudioInput {
  dialogue: readonly ShotAudioDialogueInput[];
  soundEffects: readonly SoundEffect[];
  roster: readonly ShotAudioRosterEntry[];
}

const PAREN = /[（(]([^）)]*)[）)]/g;
const OFF_SCREEN_TAGS: ReadonlyArray<{ pattern: RegExp; kind: ShotAudioLineKind }> = [
  { pattern: /^(?:os|o\.s\.|内心独白|心声)$/i, kind: "inner_monologue" },
  { pattern: /^(?:vo|v\.o\.|画外音)$/i, kind: "voiceover" },
];
const KIND_ALIASES: Record<string, ShotAudioLineKind> = {
  narration: "narration",
  旁白: "narration",
  voiceover: "voiceover",
  voice_over: "voiceover",
  画外音: "voiceover",
  inner_monologue: "inner_monologue",
  monologue: "inner_monologue",
  内心独白: "inner_monologue",
};

interface ParsedSpeaker {
  name: string;
  toneHint: string | null;
  kindOverride: ShotAudioLineKind | null;
}

/** 拆出括注：`OS` / `画外音` 类括注改变台词类型，其余括注当语气提示。 */
function parseSpeaker(raw: string): ParsedSpeaker {
  const hints: string[] = [];
  let kindOverride: ShotAudioLineKind | null = null;
  for (const match of raw.matchAll(PAREN)) {
    const inner = (match[1] ?? "").trim();
    if (!inner) continue;
    const tag = OFF_SCREEN_TAGS.find((t) => t.pattern.test(inner));
    if (tag) kindOverride = tag.kind;
    else hints.push(inner);
  }
  return {
    name: raw.replace(PAREN, "").trim(),
    toneHint: hints.length > 0 ? hints.join("；") : null,
    kindOverride,
  };
}

function normalizeKind(raw: string, override: ShotAudioLineKind | null): ShotAudioLineKind {
  return override ?? KIND_ALIASES[raw.trim().toLowerCase()] ?? "dialogue";
}

function findRosterEntry(
  name: string,
  roster: readonly ShotAudioRosterEntry[],
): ShotAudioRosterEntry | null {
  const key = name.trim().toLowerCase();
  if (!key) return null;
  return (
    roster.find(
      (r) =>
        r.name.trim().toLowerCase() === key ||
        r.aliases.some((a) => a.trim().toLowerCase() === key),
    ) ?? null
  );
}

/** 按 D-301 / D-302 生成镜头音轨计划。 */
export function planShotAudio(input: PlanShotAudioInput): ShotAudioPlan {
  const lines: ShotAudioLine[] = [];
  const warnings: ShotAudioWarning[] = [];
  for (const entry of input.dialogue) {
    const text = entry.line.trim();
    if (!text) continue;
    const lineId = `l${lines.length + 1}`;
    const parsed = parseSpeaker(entry.speaker);
    const kind = normalizeKind(entry.kind, parsed.kindOverride);
    const byId = entry.characterAssetId
      ? (input.roster.find((r) => r.assetId === entry.characterAssetId) ?? null)
      : null;
    const matched = byId ?? findRosterEntry(parsed.name, input.roster);
    const speakerAssetId = matched?.assetId ?? entry.characterAssetId ?? null;
    const isNarration = kind === "narration";
    const narrator = isNarration || speakerAssetId === null;
    // 旁白本就没有角色，不算解析失败；其余无法归属的才警示。
    if (speakerAssetId === null && !isNarration)
      warnings.push({ code: "speaker_unresolved", lineId });
    lines.push({
      lineId,
      speakerAssetId,
      speaker: matched?.name ?? parsed.name,
      text,
      kind,
      inFrame: kind === "dialogue" && speakerAssetId !== null,
      toneHint: parsed.toneHint,
      narrator,
    });
  }
  const sfx = input.soundEffects
    .map((s) => ({ ...s, text: s.text.trim() }))
    .filter((s) => s.text !== "");
  const mode: ShotAudioMode =
    lines.length > 0 ? "tts_driven" : sfx.length > 0 ? "ambient_only" : "silent";
  return { mode, lines, sfx, warnings, hasInFrameSpeaker: lines.some((l) => l.inFrame) };
}

export interface LineEstimateOptions {
  /** 语速，字 / 秒。 */
  charsPerSecond: number;
}

/** 自评初值：审计口径 4.5 字 / 秒。 */
export const DEFAULT_CHARS_PER_SECOND = 4.5;

/** TTS 之前的台词时长估算（毫秒）；只数文字，不数标点与空白。 */
export function estimateLineMs(text: string, options: Partial<LineEstimateOptions> = {}): number {
  const rate = options.charsPerSecond ?? DEFAULT_CHARS_PER_SECOND;
  const chars = Array.from(text).filter((c) => /[\p{L}\p{N}]/u.test(c)).length;
  return Math.round((chars / rate) * 1000);
}

export interface FrameGrid {
  step: number;
  offset: number;
  min: number;
  max: number;
}

export interface ShotTimingOptions {
  leadMs: number;
  tailMs: number;
  /** 同一说话人相邻两句的间隙。 */
  gapMs: number;
  /** 说话人切换时的间隙。 */
  speakerSwitchGapMs: number;
  fps: number;
  frameGrid: FrameGrid;
  /** 画面是双人同框；两人交替时据此建议拆成正反打（D-310）。 */
  twoShot: boolean;
  /** 单镜允许的最多说话人数，超过建议拆镜。 */
  maxSpeakers: number;
}

/** 自评初值（D-309）；帧网格取 H3 的 17k+5，24 fps。 */
export const DEFAULT_SHOT_AUDIO_TIMING: ShotTimingOptions = {
  leadMs: 300,
  tailMs: 400,
  gapMs: 250,
  speakerSwitchGapMs: 400,
  fps: 24,
  frameGrid: H3_FRAME_GRID,
  twoShot: false,
  maxSpeakers: 2,
};

export interface TimedLine {
  /** 台词实测（或估算）时长，毫秒。 */
  ms: number;
  /** 说话人键，用来判断是否切换；解析不到时传 `narrator` 之类的固定值。 */
  speaker: string;
}

export type ShotSplitReason = "dialogue_overflow" | "too_many_speakers" | "reverse_shot";

export interface ShotSplitSuggestion {
  reason: ShotSplitReason;
  /** 每组是原台词序号；组内保持原顺序，且不丢任何一句。 */
  groups: number[][];
  /** 单句就超过时长上限、拆镜也救不了的台词序号。 */
  oversizedLines: number[];
}

export interface ShotTiming {
  needMs: number;
  /** 不小于需时的最小网格帧数；溢出时为网格上限。 */
  frameCount: number;
  durationMs: number;
  overflow: boolean;
  split: ShotSplitSuggestion | null;
}

function needMsOf(lines: readonly TimedLine[], t: ShotTimingOptions): number {
  if (lines.length === 0) return 0;
  let total = t.leadMs + t.tailMs;
  lines.forEach((line, i) => {
    total += line.ms;
    const prev = lines[i - 1];
    if (prev) total += prev.speaker === line.speaker ? t.gapMs : t.speakerSwitchGapMs;
  });
  return total;
}

/** 最小的 `step * k + offset` 帧数，且不小于 `frames` 与网格下限。 */
function snapFrames(frames: number, grid: FrameGrid): number {
  const target = Math.max(frames, grid.min);
  const k = Math.max(0, Math.ceil((target - grid.offset) / grid.step));
  return grid.offset + k * grid.step;
}

function speakerRuns(lines: readonly TimedLine[]): number[][] {
  const runs: number[][] = [];
  lines.forEach((line, i) => {
    const prev = lines[i - 1];
    if (prev && prev.speaker === line.speaker) runs[runs.length - 1]?.push(i);
    else runs.push([i]);
  });
  return runs;
}

/** 贪心装箱：在需时与说话人数都不超限的前提下尽量多放。 */
function packGroups(
  lines: readonly TimedLine[],
  maxNeedMs: number,
  t: ShotTimingOptions,
): number[][] {
  const groups: number[][] = [];
  let current: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const next = [...current, i];
    const nextLines = next.map((n) => lines[n] as TimedLine);
    const speakers = new Set(nextLines.map((l) => l.speaker)).size;
    if (current.length > 0 && (needMsOf(nextLines, t) > maxNeedMs || speakers > t.maxSpeakers)) {
      groups.push(current);
      current = [i];
    } else {
      current = next;
    }
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/**
 * 台词 → 镜头时长（D-309）与拆镜建议（D-310）。
 * 不截断台词：超出网格上限只报 `overflow`，是否拆镜由分镜动作决定。
 */
export function planShotTiming(
  lines: readonly TimedLine[],
  options: Partial<ShotTimingOptions> = {},
): ShotTiming {
  const t = { ...DEFAULT_SHOT_AUDIO_TIMING, ...options };
  const needMs = needMsOf(lines, t);
  const maxMs = (t.frameGrid.max / t.fps) * 1000;
  const overflow = needMs > maxMs;
  const frameCount = overflow
    ? t.frameGrid.max
    : snapFrames(Math.ceil((needMs / 1000) * t.fps), t.frameGrid);
  const durationMs = Math.round((frameCount / t.fps) * 1000);

  const speakers = new Set(lines.map((l) => l.speaker));
  const runs = speakerRuns(lines);
  let reason: ShotSplitReason | null = null;
  if (overflow) reason = "dialogue_overflow";
  else if (speakers.size > t.maxSpeakers) reason = "too_many_speakers";
  else if (t.twoShot && speakers.size === 2 && runs.length >= 3) reason = "reverse_shot";

  let split: ShotSplitSuggestion | null = null;
  if (reason) {
    const groups = reason === "reverse_shot" ? runs : packGroups(lines, maxMs, t);
    const oversizedLines = lines
      .map((line, i) => (needMsOf([line], t) > maxMs ? i : -1))
      .filter((i) => i >= 0);
    split = { reason, groups, oversizedLines };
  }
  return { needMs, frameCount, durationMs, overflow, split };
}
