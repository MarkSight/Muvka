/**
 * 批次停止端点：`POST /api/projects/[projectId]/batches/[batchId]/stop`。
 *
 * 动作落在 {@link postPromoBatchAction} 的 `stop` 分支：置停止位并取消该批次的活动任务，
 * 真正的收尾由 worker 负责。
 * 幂等：批次已是终态或已经下了停止位时原样返回现状（`reused: true`），不重复取消任务。
 * 边界：鉴权、错误码映射与事务都在 `../actions`，本文件只有路由声明。
 */

import { postPromoBatchAction } from "../actions";

/** 路由参数：项目与批次 id。 */
type Params = { params: Promise<{ projectId: string; batchId: string }> };

/**
 * 请求停止一个批次。
 *
 * 鉴权与隔离：由 `../actions` 里的 `requireProject` 把关，批次按项目查。
 * 输入：不读 body。
 * 成功：`{batch, reused}`。
 * 错误：项目或批次不可见 404 `not_found`；命令自身的失败码原样透出（404/400/409）。
 * 副作用：置 `stopRequested`、状态转 `stopping`，并取消该批次的 pending/running 任务。
 */
export function POST(req: Request, ctx: Params) {
  return postPromoBatchAction("stop", req, ctx);
}
