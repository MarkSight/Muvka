export type RegenerateDecision = "accept" | "keepOnly" | "discard";
export interface RegenerateBufferContract {
  stage(candidate: { kind: string; id: string }): Promise<RegenerateDecision>;
}

export function resolveRegenerateFlow(
  g1Contract: RegenerateBufferContract | undefined,
): "buffered" | "legacy-confirm" {
  return g1Contract && typeof g1Contract.stage === "function" ? "buffered" : "legacy-confirm";
}
