/**
 * Agent 聊天的流式渲染节流与状态判据。
 *
 * 数据通道：`useChat` 的增量 → 这里的阈值/判据 → `AgentConversation` 的渲染。
 * 边界：只放常量与纯函数，不持有状态——这些判据各有回归测试（`streamRendering.test.ts`），
 * 拆出组件才测得动。
 */

/**
 * 流式增量的合并间隔，单位 ms。
 *
 * provider 可能每秒吐很多个小块，不节流的话每块都重渲染整段对话并重新解析 Markdown 表格，
 * 结果是页面上的控件先卡住。下限 100 ms 由 `streamRendering.test.ts` 锁定。
 */
export const CHAT_STREAM_THROTTLE_MS = 120;

/**
 * live 文本块是否按 Markdown 渲染。
 *
 * 恒为 true：流式途中也走 Markdown，否则纯文本切到 Markdown 的一瞬间会跳版。
 * 目前只有 `streamRendering.test.ts` 引用它，组件里直接渲染 `MarkdownView`。
 */
export function shouldRenderMarkdownForTextPart(): boolean {
  return true;
}

/**
 * 是否显示「思考中」状态行。
 *
 * 只在流仍开着、且最后一条可见消息还不是 assistant 回复时显示；助手一旦开始输出就撤掉，
 * 免得旋转图标压在正文上。
 */
export function shouldShowThinkingStatus({
  streaming,
  lastRole,
}: {
  streaming: boolean;
  lastRole?: string;
}): boolean {
  // 只看最后一条消息的角色：轮到用户发言就说明这一轮助手还没吐字。
  return streaming && lastRole !== "assistant";
}
