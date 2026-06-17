import type { AgentMessage } from "./types.js";

/**
 * Double cache marker strategy.
 *
 * The provider sees a rolling double buffer at the tail: the previous tail
 * marker is read on the next request, while the new tail marker writes the
 * breakpoint for the following request. Runtime-injected messages are skipped
 * because they are ephemeral and often disappear or change on the next turn.
 */
export function applyCacheMarkers(messages: AgentMessage[]): AgentMessage[] {
  const out = messages.map((m) => {
    if (!m.cacheMarker) return m;
    const { cacheMarker: _, ...rest } = m;
    return rest as AgentMessage;
  });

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

/**
 * Marker A is applied at payload-build time: the serialized tool list's last
 * entry gets a cache marker, covering system + tools as one stable prefix.
 */
export const TOOLS_CACHE_MARKER = true;
