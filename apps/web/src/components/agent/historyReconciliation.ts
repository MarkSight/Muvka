export function shouldApplyHistorySnapshot(input: {
  localStreaming: boolean;
  incomingRevision: number;
  localTurnStartedRevision: number | null;
}): boolean {
  if (input.localStreaming) return false;
  if (input.localTurnStartedRevision === null) return true;
  return input.incomingRevision > input.localTurnStartedRevision;
}
