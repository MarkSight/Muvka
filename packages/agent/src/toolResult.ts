/**
 * 判断一次工具调用结果是否表示失败。
 *
 * 判据：非 null 的对象且自身带 `error` 属性。只认属性存在，不看值——`{ error: null }`
 * 同样算失败。主 agent 循环和技能隔离子循环必须用同一个判据：它决定「必需工具是否
 * 已成功」和 `tool_commit` 完成条件，两处判法一漂，技能就会带着失败的工具结果提交。
 */
export function isToolResultError(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  return Object.prototype.hasOwnProperty.call(result, "error");
}
