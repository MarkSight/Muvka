/**
 * 剪辑工程（FCPXML 1.9）导出：把一条交付时间线快照投影成专业剪辑软件能导入的工程文件。
 *
 * 数据通道：交付页导出按钮 → 本路由 → `getDeliveryTimeline` 取快照 → `buildEditingProject` 投影 →
 * 直接把 XML 文本放进 JSON 响应（本仓库不落盘，写盘由客户端触发下载完成）。
 * 边界：同步纯投影，不建任务、不调 provider、不碰文件系统；媒体是否可读由命令层的本地 resolver 判定。
 * 不变量：`missing` 非空就没有 XML——不返回半份工程文件，也不静默丢掉缺媒体的时间线条目。
 * @see docs/designs/2026-08-26-空间预演与剪辑工程交接.md（C-D2 缺媒体必须拒绝写文件、C-D6 unmapped 只作提示）
 */
import { serverContext } from "@/lib/server/context";
import { createOperationContext } from "@/lib/server/dataObjects/contracts";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { getDeliveryTimeline } from "@/lib/server/deliveryTimeline";
import {
  assertEditingProjectWritable,
  buildEditingProject,
  createLocalMediaResolver,
} from "@/lib/server/editingProjectExport";
import { buildEditingProjectFileName } from "@/lib/server/exportFilename";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; timelineId: string }> };

/**
 * 导出一条交付时间线的剪辑工程。
 *
 * 鉴权：`requireProject`；`getDeliveryTimeline` 再按 `context.projectId` 收窄，跨项目的 timelineId
 * 与不存在的 id 都返回 404。
 * 输入：无请求体，`timelineId` 在路径里。
 * 输出：`{ xml, unmapped, filename }`——`xml` 是 FCPXML 文本，`unmapped` 是无法映射的条目属性
 * （只提示，不影响导出），`filename` 按时间线 key 生成。
 * 错误：时间线读取失败按 `domainErrorStatus` 映射（404 `not_found`、409 时间线未完成等）；
 * 有缺媒体条目时 422 `editing_project_missing_media` 并带 `missing` 清单。
 * 副作用：无；`operationId` 只是给审计留一个唯一标识。
 */
export async function GET(_req: Request, ctx: Params) {
  const { projectId, timelineId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db } = serverContext();
  const context = createOperationContext({
    projectId,
    actor: "user",
    source: "api",
    operationId: `export-editing-project-${timelineId}-${crypto.randomUUID()}`,
  });
  const snapshot = getDeliveryTimeline(db, context, timelineId);
  if (!snapshot.ok) {
    return NextResponse.json(
      { error: snapshot.code, message: snapshot.message },
      { status: domainErrorStatus(snapshot.code) },
    );
  }

  const result = buildEditingProject(snapshot.value, createLocalMediaResolver(db));
  if (result.missing.length > 0) {
    return NextResponse.json(
      { error: "editing_project_missing_media", missing: result.missing },
      { status: 422 },
    );
  }
  assertEditingProjectWritable(result); // 写盘守卫：missing 非空时绝不用 xml 回响应（见文件头 C-D2）

  return NextResponse.json({
    xml: result.xml,
    unmapped: result.unmapped,
    filename: buildEditingProjectFileName({ timelineKey: snapshot.value.timeline.timelineKey }),
  });
}
