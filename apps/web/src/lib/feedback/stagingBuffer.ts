export type StagingState = "staged" | "accepted" | "keptOnly" | "discarded";
export type StagingActionKind = "accept" | "keepOnly" | "discard";

export function transitionStaging(current: StagingState, action: StagingActionKind): StagingState {
  if (current !== "staged") {
    throw new Error(`staging buffer is already terminal: ${current}`);
  }
  if (action === "accept") return "accepted";
  if (action === "keepOnly") return "keptOnly";
  if (action === "discard") return "discarded";
  throw new TypeError(`staging action is invalid: ${String(action)}`);
}
