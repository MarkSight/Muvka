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

/**
 * 按轮次标识（`activeTurn.startedAt`）决定要不要接回远端轮次。
 *
 * 续跑会在同一会话里连开新一轮，布尔「远端活动」判不出换了一轮，所以按 startedAt 判重：
 * 本地流开着时见到的远端轮次就是本地自己的，直接记为已处理；本地流结束后出现未处理过的
 * startedAt 才重连，每个 startedAt 只重连一次（失败不自动重试）。
 */
export function nextTurnReconnect(input: {
  remoteStartedAt: number | null;
  localStreaming: boolean;
  handledStartedAt: number | null;
}): { reconnect: boolean; handledStartedAt: number | null } {
  const { remoteStartedAt, localStreaming, handledStartedAt } = input;
  if (remoteStartedAt === null) return { reconnect: false, handledStartedAt };
  if (localStreaming) return { reconnect: false, handledStartedAt: remoteStartedAt };
  if (remoteStartedAt === handledStartedAt) return { reconnect: false, handledStartedAt };
  return { reconnect: true, handledStartedAt: remoteStartedAt };
}
