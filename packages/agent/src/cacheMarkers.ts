import type { AgentMessage } from "./types.js";

/**
 * Double cache marker strategy.
 *
 * Marker A sits on the stable prefix (system prompt + tool definitions) and
 * never moves, so the per-session fixed cost is cached once.
 * Marker B sits on the SECOND-TO-LAST message. On the next turn the provider
 * finds the longest cached prefix ending at marker B's previous position, so
 * a normal turn re-reads the entire history from cache and only pays for the
 * newest exchange. Keeping B off the very last message means the marker
 * position itself is part of the cached prefix of the following call.
 */
export function applyCacheMarkers(messages: AgentMessage[]): AgentMessage[] {
  const out = messages.map((m) => {
    if (!m.cacheMarker) return m;
    const { cacheMarker: _, ...rest } = m;
    return rest as AgentMessage;
  });

  // Marker B: second-to-last non-system message.
  const idx = out.length >= 2 ? out.length - 2 : out.length - 1;
  if (idx >= 0) {
    const target = out[idx];
    if (target && target.role !== "system") {
      out[idx] = { ...target, cacheMarker: true };
    }
  }
  return out;
}

/**
 * Marker A is applied at payload-build time: the serialized tool list's last
 * entry gets a cache marker, covering system + tools as one stable prefix.
 */
export const TOOLS_CACHE_MARKER = true;
