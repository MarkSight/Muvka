/**
 * 批次重试端点：`POST /api/projects/[projectId]/batches/[batchId]/retry-failed`。
 *
 * 动作落在 {@link postPromoBatchAction} 的 `retry-failed` 分支：在一个事务里把终态批次拉回可运行、
 * 重试失败任务、重放已成功的交接。
 * 幂等：没有失败任务也没有可重放的交接时返回现状（`reused: true`），并把批次状态还原成
 * `completed_with_failures`。
 * 边界：鉴权、错误码映射与事务都在 `../actions`，本文件只有路由声明。
 */

import { postPromoBatchAction } from "../actions";

/** 路由参数：项目与批次 id。 */
type Params = { params: Promise<{ projectId: string; batchId: string }> };

/**
 * 重试批次里失败的任务，并补跑中断的下游交接。
 *
 * 鉴权与隔离：由 `../actions` 里的 `requireProject` 把关，批次按项目查。
 * 输入：不读 body。
 * 成功：`{batch, retriedTaskIds, replayedTaskIds, reused}`。
 * 错误：项目或批次不可见 404 `not_found`；命令自身的失败码原样透出（404/400/409）。
 * 副作用：重试失败任务、重放相 2 交接、可能把批次状态改回 `pending`；全部发生在一个事务里。
 */
export function POST(req: Request, ctx: Params) {
  return postPromoBatchAction("retry-failed", req, ctx);
}
