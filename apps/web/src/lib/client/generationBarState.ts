/**
 * 生成条的「上次成功参数」记忆：按项目加目标类型记住最近一次成功的生成参数，下次打开生成条就用这套值。
 *
 * 失败与取消一律不写，免得把坏配置固化成默认值；「恢复默认」只清当前目标类型，其他类型各留一份。
 * 数据只存 localStorage（键前缀 `mal:genbar:`），没有服务端表。
 * 降级：非浏览器环境、键损坏、字段越界都退回默认值或逐字段夹取，不抛错。
 * @see docs/designs/2026-08-12-提示词可控编辑与增强.md（D-004 增强三态与候选交付）
 */

import type { PromptTargetKind } from "@markartland/shared";

/** 候选条数默认值；读取与写入都会夹到 [1, 16]，与界面输入框的上下限一致。 */
export const DEFAULT_CANDIDATE_COUNT = 4;

/**
 * `auto` 增强模式的文本长度阈值，单位：字符；达到阈值才先出候选走复核，短文本直接走原有的直写路径。
 *
 * 阈值由设计文档要求以固定常量给出（`docs/designs/2026-08-12-提示词可控编辑与增强.md` D-004～D-006
 * 第 3 条）；依据是短文本的改写幅度本来更大、长文本更值得走一遍复核。
 */
export const AUTO_ENHANCE_THRESHOLD = 80;

/** 增强三态：`auto` 按文本长度决定，`on` 总是先出候选，`off` 直接提交。 */
export type EnhanceMode = "auto" | "on" | "off";

/** 生成条要记住的一组参数；每一项都允许 null，表示「还没记过，用默认值」。 */
export interface GenerationBarMemory {
  /** 画幅，如 `16:9`；null 表示没记过。 */
  aspect: string | null;
  /** 时长（秒）或数量（张），随目标类型而定；null 表示没记过。 */
  durationOrCount: number | null;
  /** 模型标识（提交时回传的 `modelRef`）；null 表示没记过，用服务端默认。 */
  modelRef: string | null;
  /** 候选条数，取值域 [1, 16]。 */
  candidateCount: number;
  enhanceMode: EnhanceMode;
  /** 是否启用负向提示。 */
  negativePromptEnabled: boolean;
}

const DEFAULT_MEMORY: GenerationBarMemory = {
  aspect: null,
  durationOrCount: null,
  modelRef: null,
  candidateCount: DEFAULT_CANDIDATE_COUNT,
  enhanceMode: "auto",
  negativePromptEnabled: false,
};

const KEY_PREFIX = "mal:genbar:";

/** 记忆的 localStorage 键；按项目加目标类型隔离，改一个类型不会覆盖其他类型。 */
function storageKey(projectId: string, targetKind: PromptTargetKind): string {
  return `${KEY_PREFIX}${projectId}:${targetKind}`;
}

/** 夹到 [1, 16]；非数字、非有限值或 ≤0 一律退回默认条数。 */
function clampCandidateCount(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_CANDIDATE_COUNT;
  return Math.min(Math.max(Math.floor(n), 1), 16);
}

/** 只认 `on`/`off` 两个字面量，其余（含旧值、脏值）按 `auto` 处理。 */
function normalizeEnhanceMode(value: unknown): EnhanceMode {
  return value === "on" || value === "off" ? value : "auto";
}

/**
 * 把存储文本解析成记忆；任何不合法都逐字段退回默认值，整份解析不出来时返回 null。
 *
 * 逐字段兜底而不是整份丢弃：旧版本少写一个字段时，其余字段的记忆仍然可用。
 */
function parseMemory(raw: string | null): GenerationBarMemory | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  return {
    aspect: typeof rec.aspect === "string" ? rec.aspect : null,
    durationOrCount:
      typeof rec.durationOrCount === "number" && Number.isFinite(rec.durationOrCount)
        ? rec.durationOrCount
        : null,
    modelRef: typeof rec.modelRef === "string" ? rec.modelRef : null,
    candidateCount: clampCandidateCount(rec.candidateCount),
    enhanceMode: normalizeEnhanceMode(rec.enhanceMode),
    negativePromptEnabled: rec.negativePromptEnabled === true,
  };
}

/** 读某个项目 + 目标类型的记忆；没存过、存坏了或非浏览器环境都返回一份默认值（每次都是新对象）。 */
export function readGenerationBarMemory(
  projectId: string,
  targetKind: PromptTargetKind,
): GenerationBarMemory {
  if (typeof window === "undefined") return { ...DEFAULT_MEMORY };
  try {
    const stored = window.localStorage.getItem(storageKey(projectId, targetKind));
    const memory = parseMemory(stored);
    return memory ?? { ...DEFAULT_MEMORY };
  } catch {
    return { ...DEFAULT_MEMORY };
  }
}

/**
 * 写记忆；条数与增强模式在写入前再夹一次，脏值不会落盘。
 *
 * 调用方只在生成成功或采纳后调用，失败、取消不写。写不进去（配额、隐私模式）静默跳过。
 */
export function writeGenerationBarMemory(
  projectId: string,
  targetKind: PromptTargetKind,
  memory: GenerationBarMemory,
): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      storageKey(projectId, targetKind),
      JSON.stringify({
        aspect: memory.aspect,
        durationOrCount: memory.durationOrCount,
        modelRef: memory.modelRef,
        candidateCount: clampCandidateCount(memory.candidateCount),
        enhanceMode: normalizeEnhanceMode(memory.enhanceMode),
        negativePromptEnabled: memory.negativePromptEnabled === true,
      }),
    );
  } catch {
    // localStorage 可能不可用（配额、隐私模式）；存不下就算了。
  }
}

/** 删掉某个项目 + 目标类型的记忆（「恢复默认」）；其他目标类型的记忆不受影响。 */
export function clearGenerationBarMemory(projectId: string, targetKind: PromptTargetKind): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(storageKey(projectId, targetKind));
  } catch {
    // 删不掉就算了。
  }
}

/** 一份新的默认记忆；返回新对象，调用方改动不会污染模块内的常量。 */
export function defaultGenerationBarMemory(): GenerationBarMemory {
  return { ...DEFAULT_MEMORY };
}
