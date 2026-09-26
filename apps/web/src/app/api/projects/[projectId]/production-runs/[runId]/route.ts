/**
 * 单条生产运行的读入口：运行视图加事件摘要列表。
 *
 * 数据通道：运行面板 → 本路由 → `productionRunReadModel.readRunView`；视图由事件日志与预算事件聚合，
 * 本层不缓存也不改写。
 * 边界：只有 GET，没有写入口；控制动作走同级的 `actions` 子路由。
 * 鉴权与隔离：`requireProject`，读到的视图再比对 `projectId`，别家项目的运行按 404 处理。
 */
import { serverContext } from "@/lib/server/context";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { requireProject } from "@/lib/server/guard";
import { readRunView } from "@/lib/server/productionRunReadModel";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; runId: string }> };

/**
 * 读一条运行的完整视图与事件列表。
 *
 * 输入：`runId` 取自路径，不校验格式，交给 owner 查行。
 * 输出：`{view, events}`；`events` 是不含 payload 的事件摘要，按 `seq` 升序。
 * 错误：404 `not_found`（运行不存在，或存在但不属于本项目——两种刻意不区分）；其余领域错误按
 * {@link domainErrorStatus} 映射。
 * 副作用：无，纯读。
 */
export async function GET(_request: Request, context: Params) {
  const { projectId, runId } = await context.params;
  const project = await requireProject(projectId);
  if (!project) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const { db } = serverContext();
  const result = readRunView(db, runId);

  if (!result.ok) {
    return NextResponse.json(
      {
        error: result.code,
        message: result.message,
        ...(result.details === undefined ? {} : { details: result.details }),
      },
      { status: domainErrorStatus(result.code) },
    );
  }

  // 视图里的项目归属必须与路径一致，否则按不存在处理。
  if (result.value.view.projectId !== projectId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  return NextResponse.json({
    view: result.value.view,
    events: result.value.events,
  });
}
