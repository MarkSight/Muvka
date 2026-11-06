/**
 * Agent 消息里 @ 引用的语法：服务端解析与客户端判定共用这一份定义，两侧不会对「什么算提及」各说各话。
 *
 * 形态：`@[chapter:名称]` / `@[workspace:kind]` / `@[asset:id或名称]`；其它 kind 不识别。
 * 纯模块：不依赖服务端，客户端组件可直接引用（排队输入只允许纯文字，含提及的文本要拒绝）。
 */

/** 提及的匹配模式；带全局标记，调用方每次用 `matchAll` 或新建 RegExp，不要复用 `lastIndex`。 */
export const AGENT_MENTION_PATTERN = /@\[(chapter|workspace|asset):([^\]]+)\]/g;

/** 文本里是否含有至少一个可识别的 @ 提及。 */
export function containsAgentMention(text: string): boolean {
  return new RegExp(AGENT_MENTION_PATTERN.source).test(text);
}
