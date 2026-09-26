import type { AgentMessage } from "./types.js";

/**
 * 给一次请求的消息列表重打两个缓存断点，返回新数组，不改入参。
 *
 * 滚动双标记：上一次请求留在尾部的标记本次命中原缓存，本次新写的尾部标记供下一次请求复用，
 * 于是每轮只有最后一个断点之后的增量需要重新计算。跳过运行时注入的消息（`systemInjected`）——
 * 它们只在当轮有效，下一轮常常消失或换内容，挂上标记会让缓存断点错位。
 *
 * 先清掉所有旧标记再重打，所以重复调用结果一致（幂等），历史里遗留的标记也不会累积。
 */
export function applyCacheMarkers(messages: AgentMessage[]): AgentMessage[] {
  const out = messages.map((m) => {
    if (!m.cacheMarker) return m;
    const { cacheMarker: _, ...rest } = m;
    return rest as AgentMessage;
  });

  // 从后往前取最近两条可标记的消息；`system` 角色不参与（它走 `instructions` 单独传）。
  const indices: number[] = [];
  for (let idx = out.length - 1; idx >= 0 && indices.length < 2; idx--) {
    const message = out[idx];
    if (!message || message.role === "system" || message.systemInjected) continue;
    indices.push(idx);
  }

  for (const idx of indices) {
    const target = out[idx];
    if (target) out[idx] = { ...target, cacheMarker: true };
  }
  return out;
}

// system + tools 这一段前缀不打标记：它由 `ToolRegistry.serialize` 保证序列化结果稳定，
// 跨请求逐字节一致即自动命中 provider 的自动前缀缓存（见 aiSdkClient.ts 的说明）。
