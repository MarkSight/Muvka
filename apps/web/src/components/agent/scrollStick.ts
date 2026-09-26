/**
 * 判断聊天滚动容器该不该跟到底部。
 *
 * 这里要挡的两个回归：
 *  - 首次渲染（挂载、切到某个会话）时 `scrollTop` 还是 0，按「离底部够近」判定必然不成立，
 *    视图会停在顶部——用户回到会话看到的是最早那条消息。首次渲染一律跳到底。
 *  - 流式输出期间不得抢用户的滚动位置：只有人本来就贴着底部时才继续跟。
 */
export function shouldStickToBottom(params: {
  firstRender: boolean;
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
  /** 距底部多少 px 之内仍算「正在跟读」 */
  threshold?: number;
}): boolean {
  if (params.firstRender) return true;
  const distanceFromBottom = params.scrollHeight - params.scrollTop - params.clientHeight;
  return distanceFromBottom <= (params.threshold ?? 80);
}

/**
 * 区分「用户自己滚开」和「我们自己 `scrollTo` 触发的滚动事件」。
 *
 * 跟随只用一次性 `scrollTo` 完成：不做 transform 平移内容层（滚动条会和内容对不上），也不每帧
 * 写 `scrollTop`（那会盖掉用户的手滚）；要不要跟由上面的阈值决定，所以这里只需认出自己制造的那次
 * 滚动事件。调用方在自己调 `scrollTo` 前打一个短命标记，滚动事件结束后清掉；本模块不碰 DOM 事件。
 */
export function isUserInitiatedScrollPause(params: {
  distanceFromBottom: number;
  threshold?: number;
  sourceIsProgrammatic: boolean;
}): boolean {
  if (params.sourceIsProgrammatic) return false;
  return params.distanceFromBottom > (params.threshold ?? 80);
}
