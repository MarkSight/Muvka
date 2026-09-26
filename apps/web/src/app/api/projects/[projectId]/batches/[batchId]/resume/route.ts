/**
 * 批次恢复端点：`POST /api/projects/[projectId]/batches/[batchId]/resume`。
 *
 * 动作落在 {@link postPromoBatchAction} 的 `resume` 分支：清掉停止位并回到 `pending`，
 * 让编排器重新接手；没有停止位时是空操作。
 * 幂等：批次已是终态时直接返回现状（`reused: true`）——恢复不负责重试失败，那是 `retry-failed`。
 * 边界：鉴权、错误码映射都在 `../actions`，本文件只有路由声明。
 */

import { postPromoBatchAction } from "../actions";

/** 路由参数：项目与批次 id。 */
type Params = { params: Promise<{ projectId: string; batchId: string }> };

/**
 * 恢复一个批次。
 *
 * 鉴权与隔离：由 `../actions` 里的 `requireProject` 把关，批次按项目查。
 * 输入：不读 body。
 * 成功：`{batch, reused}`；`reused` 表示本来就没在停止状态。
 * 错误：项目或批次不可见 404 `not_found`；命令自身的失败码原样透出（404/400/409）。
 * 副作用：清 `stopRequested` 并把状态改回 `pending`；不取消也不新建任务。
 */
export function POST(req: Request, ctx: Params) {
  return postPromoBatchAction("resume", req, ctx);
}
