/**
 * 决定是否用服务端历史快照覆盖当前消息列表。
 *
 * 数据库是事实来源，但本地刚发出的一轮在服务端落库前，轮询拿回的仍是旧快照，直接覆盖会把
 * 用户刚看到的内容打回去。判定：本地流未结束时不覆盖；本地开跑时记下的修订号不比快照旧时
 * 也不覆盖；只有服务端修订号更高（说明这一轮已落库）才接受快照。
 */
export function shouldApplyHistorySnapshot(input: {
  localStreaming: boolean;
  incomingRevision: number;
  localTurnStartedRevision: number | null;
}): boolean {
  if (input.localStreaming) return false;
  if (input.localTurnStartedRevision === null) return true;
  return input.incomingRevision > input.localTurnStartedRevision;
}
