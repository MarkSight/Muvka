/**
 * 多镜头提示词文档的编码与解码，以及按已生成候选数断点续跑。
 *
 * 数据通道：视频 worker 生成多镜头提示词 → 本模块编码成可读文档写进轨道提示词 → worker 解码后逐镜提交。
 * 边界：不调用 provider、不建任务、不碰媒体字节。
 * 不变量：
 *   1. 单镜头保持历史纯文本表示（不带版本头），多镜头才写带版本头的文档。
 *   2. 带版本头但结构不合法一律抛错，不猜、不截断：宁可失败也不要产出错镜头的成片。
 * 单位：时长字段单位秒，由 provider 计费口径决定，不参与帧换算；镜头序号对外从 0 开始。
 */

/** 文档版本头；已存的轨道提示词按这个字符串识别，改名会让老文档解析失败。 */
export const PER_SHOT_PROMPT_VERSION = "PER_SHOT_PROMPT_V1";

/** 解码后的一个镜头：序号（从 0 起）、时长（秒）与提示词。 */
export interface PromoShotPrompt {
  /** 镜头序号，从 0 开始，按文档里的出现顺序。 */
  index: number;
  /** 该镜头时长，单位秒。 */
  durationSec: number;
  prompt: string;
}

/**
 * 把多镜头提示词编码成可读、带版本号的文档。
 *
 * worker 解码这份文档后逐镜提交；单镜头直接返回提示词原文，沿用历史表示。
 * 提示词前后空白会被去掉；多镜头带叙事段时写在 `[NARRATIVE]` 块里。镜头数为 0 抛错。
 */
export function encodePerShotPromptDocument(input: {
  narrative?: string | null;
  shots: Array<{ durationSec: number; prompt: string }>;
}): string {
  if (input.shots.length === 0) throw new Error("promo_shot_prompt_required");
  if (input.shots.length === 1) return input.shots[0]?.prompt.trim() ?? "";
  const sections = input.shots.map(
    (shot, index) =>
      `[SHOT ${index + 1} duration=${shot.durationSec}]\n${shot.prompt.trim()}\n[/SHOT ${index + 1}]`,
  );
  return [
    PER_SHOT_PROMPT_VERSION,
    input.narrative?.trim() ? `[NARRATIVE]\n${input.narrative.trim()}\n[/NARRATIVE]` : "",
    ...sections,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * 解析轨道提示词：是版本化文档就按镜头拆开，否则当成单镜头纯文本。
 *
 * 不是文档时用 `fallbackDurationSec` 当唯一镜头的时长（老数据没有时长信息）。
 * 版本头存在但镜头块缺失、序号从 1 起不连续、序号或时长不是正数、提示词为空，都抛
 * `promo_shot_prompt_invalid`——这些情况说明文档被改坏了，继续跑只会产出错镜头。
 */
export function decodePerShotPromptDocument(
  text: string,
  fallbackDurationSec: number,
): PromoShotPrompt[] {
  const source = text.trim();
  if (!source.startsWith(PER_SHOT_PROMPT_VERSION)) {
    return [{ index: 0, durationSec: fallbackDurationSec, prompt: source }];
  }
  const shots: PromoShotPrompt[] = [];
  const pattern = /\[SHOT (\d+) duration=([\d.]+)\]\n([\s\S]*?)\n\[\/SHOT \1\]/g;
  for (const match of source.matchAll(pattern)) {
    const ordinal = Number(match[1]);
    const durationSec = Number(match[2]);
    const prompt = match[3]?.trim() ?? "";
    if (
      !Number.isInteger(ordinal) ||
      ordinal < 1 ||
      !Number.isFinite(durationSec) ||
      durationSec <= 0 ||
      !prompt
    ) {
      throw new Error("promo_shot_prompt_invalid");
    }
    shots.push({ index: ordinal - 1, durationSec, prompt });
  }
  if (shots.length === 0 || shots.some((shot, index) => shot.index !== index)) {
    throw new Error("promo_shot_prompt_invalid");
  }
  return shots;
}

/**
 * 同一任务已成功的候选就是检查点：跳过前 N 个镜头，返回还没做的部分。
 *
 * N 超过镜头数时按全部做完处理（返回空数组），不抛错；N 为负或非整数抛
 * `promo_shot_checkpoint_invalid`——那说明候选计数被写坏了。
 */
export function pendingPromoShots<T extends PromoShotPrompt>(
  shots: T[],
  succeededCandidateCount: number,
): T[] {
  if (!Number.isInteger(succeededCandidateCount) || succeededCandidateCount < 0) {
    throw new Error("promo_shot_checkpoint_invalid");
  }
  return shots.slice(Math.min(succeededCandidateCount, shots.length));
}
