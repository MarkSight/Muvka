/**
 * 视频生成输入的无内容审计摘要：把一次实发请求的结构性事实（风格片段是否存在、参考图角色、
 * 容量与降级标记）压成结构化字段，供 `auditOwner.event` 记录。
 *
 * 边界：不记录提示词正文、不记录本地路径与 Data Root 引用；摘要是纯函数，不读库、不调 provider。
 * 因此它可以安全地写进审计流，而提示词正文只在内存里流转。
 */

/** 参考图在 provider 请求里承担的角色；`identity_ref` 是场景/道具等非首尾帧素材的兜底归类。 */
export type VideoReferenceRole = "first_frame" | "last_frame" | "identity_ref";

/** 一次视频生成输入的结构化摘要；字段全部来自输入本身，不含正文与路径。 */
export interface VideoGenerationInputSummary {
  /** 风格片段是否命中非空内容的渲染小节（见 {@link summarizeVideoGenerationInput} 的三个来源）。 */
  styleFragmentPresent: boolean;
  /** 风格片段的字符数，不是 token 数。 */
  styleFragmentLength: number;
  /** 是否带身份锁：显式入参，或提示词里有「角色身份描述锁：」/`identity_lock:true`。 */
  identityLockPresent: boolean;
  /** 参考图张数，等于 `referenceRoles` 的长度。 */
  referenceCount: number;
  /** 参考图角色，顺序与请求一致。 */
  referenceRoles: VideoReferenceRole[];
  /** 工作流一次能带的参考图张数上限（`profile.constraints.maxImages`）；`null` 表示未取到 profile。 */
  workflowCapacity: number | null;
  /** 容量为 1 却收到多张参考图，本次只带了单图的降级标记。 */
  singleImageFallback: boolean;
  /** 提示词里带 `prompt_budget_trimmed:true`，说明文本预算被裁过。 */
  budgetTrimmed: boolean;
  /** 提示词里带特征卡降级标记（`feature_card_degraded:true` 等），说明视觉卡不是完整证据。 */
  degradedFeatureCard: boolean;
}

/** {@link summarizeVideoGenerationInput} 的输入；`styleFragment` 与 `workflowCapacity` 允许缺省。 */
export interface VideoGenerationInputSummarySource {
  /** 已编译的最终提示词；只按小节标题和固定标记做文本读取，不解析语义。 */
  prompt: string;
  /** 调用方已解析好的风格片段；缺省时退回从 `prompt` 里按小节标题取。 */
  styleFragment?: string | null;
  /** 调用方已知的身份锁事实；缺省时退回扫提示词标记。 */
  identityLockPresent?: boolean;
  /** 实发参考图的角色序列。 */
  referenceRoles: readonly VideoReferenceRole[];
  /** 工作流参考图容量；`null`/缺省表示未知，摘要里记 `null`，不算降级。 */
  workflowCapacity?: number | null;
}

/**
 * 取提示词里 `heading` 整行匹配的小节正文，直到第一个空行为止；找不到小节返回空串。
 *
 * 只认独立成行的标题（前后空白允许多），所以正文里出现同名短语不会误判；空行是硬边界，
 * 因为编译出来的提示词用空行分节。
 */
function readPromptSection(prompt: string, heading: string): string {
  const lines = prompt.replace(/\r\n?/gu, "\n").split("\n");
  const headingIndex = lines.findIndex((line) => line.trim() === heading);
  if (headingIndex < 0) return "";
  const section: string[] = [];
  for (const line of lines.slice(headingIndex + 1)) {
    if (!line.trim()) break;
    section.push(line);
  }
  return section.join("\n").trim();
}

/**
 * 取第一条去掉行首空白后以 `label` 开头的行的剩余部分；没有这样的行返回空串。
 *
 * 用于「世界观视觉锚点：」这类单行标签；`slice(label.length)` 只在真的前缀匹配时才做，
 * 所以标签出现在行中间不算命中。
 */
function readPromptLineValue(prompt: string, label: string): string {
  const line = prompt
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .find((candidate) => candidate.trimStart().startsWith(label));
  return line?.trimStart().slice(label.length).trim() ?? "";
}

/**
 * 汇总一次视频生成请求的结构性事实，供审计流记录。
 *
 * 纯函数、无副作用；返回体永远不含提示词正文与本地路径（测试按此断言）。
 * 风格片段按优先级取：调用方传入的 `styleFragment` > 提示词渲染出的 `IDENTITY AND STYLE`
 * 小节 > 逐行标签「世界观视觉锚点：」与「叙事风格包：」拼起来的内容。
 */
export function summarizeVideoGenerationInput(
  input: VideoGenerationInputSummarySource,
): VideoGenerationInputSummary {
  const renderedStyleSection = readPromptSection(input.prompt, "IDENTITY AND STYLE");
  // 两种提示词排版并存：渲染式（有 `IDENTITY AND STYLE` 小节）与逐行拼装式（只有标签行），
  // 后者取不到小节正文，只能按标签行拼，否则摘要会把样式存在误报成缺失。
  const assembledStyleSection = [
    readPromptLineValue(input.prompt, "世界观视觉锚点："),
    readPromptLineValue(input.prompt, "叙事风格包："),
  ]
    .filter(Boolean)
    .join("\n");
  const styleSection = input.styleFragment?.trim() || renderedStyleSection || assembledStyleSection;
  const workflowCapacity = input.workflowCapacity ?? null;
  return {
    styleFragmentPresent: styleSection.length > 0,
    styleFragmentLength: styleSection.length,
    identityLockPresent:
      input.identityLockPresent === true ||
      input.prompt.includes("角色身份描述锁：") ||
      input.prompt.includes("identity_lock:true"),
    referenceCount: input.referenceRoles.length,
    referenceRoles: [...input.referenceRoles],
    workflowCapacity,
    // 容量 1 装不下多张参考图，实际只发一张：摘要里单独标出来，便于回查生成结果为何丢参考。
    singleImageFallback: workflowCapacity === 1 && input.referenceRoles.length > 1,
    budgetTrimmed: input.prompt.includes("prompt_budget_trimmed:true"),
    // 三个降级标记对应特征卡证据不完整的三种口径：卡降级、卡由纯文本兜底生成、卡缺失。
    degradedFeatureCard:
      input.prompt.includes("feature_card_degraded:true") ||
      input.prompt.includes('source:"text_fallback"') ||
      input.prompt.includes("card_missing:true"),
  };
}
