const ACTIVE_STATES = new Set(["pending", "queued", "running", "generating"]);
const STATE_KEYS = new Set([
  "state",
  "writeState",
  "eventState",
  "generationState",
  "extractState",
  "audioState",
  "voiceBindState",
]);

export function hasActiveGenerationState(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(hasActiveGenerationState);

  for (const [key, nested] of Object.entries(value)) {
    if (STATE_KEYS.has(key) && typeof nested === "string" && ACTIVE_STATES.has(nested)) return true;
    if (nested && typeof nested === "object" && hasActiveGenerationState(nested)) return true;
  }
  return false;
}

export function activeOnlyRefetchInterval<T>(
  data: T,
  options: { intervalMs: number; select?: (data: T) => unknown },
): number | false {
  return hasActiveGenerationState(options.select ? options.select(data) : data)
    ? options.intervalMs
    : false;
}

export function activeOnlyQueryRefetchInterval<T = unknown>(
  intervalMs: number,
  select?: (data: T | undefined) => unknown,
) {
  return (query: { state: { data?: T } }) =>
    activeOnlyRefetchInterval(query.state.data as T | undefined, { intervalMs, select });
}
