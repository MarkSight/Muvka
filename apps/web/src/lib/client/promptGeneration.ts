/**
 * 提示词生成入口的共享决策：该不该先确认覆盖，以及请求用 generate 还是 regenerate 模式。
 *
 * 上游（production 页、画布）各自从不同形状的字段得出「已有提示词」这个布尔值，本模块只管这个
 * 布尔值之后的口径；提示词模板归 `prompt_generation` 任务，本处不持有模板。
 */

/** 各调用点判断「是否已有提示词」用的字段形状不一，这里只归口布尔值之后的模式决策。 */
export function promptGenerationMode(hasExisting: boolean): "generate" | "regenerate" {
  return hasExisting ? "regenerate" : "generate";
}

/** 只在确实会覆盖已有提示词时才弹确认；用户取消返回 false，调用方据此不发请求。 */
export async function confirmRegenerate(
  hasExisting: boolean,
  confirmFn: () => boolean | Promise<boolean>,
): Promise<boolean> {
  if (!hasExisting) return true;
  return await confirmFn();
}
