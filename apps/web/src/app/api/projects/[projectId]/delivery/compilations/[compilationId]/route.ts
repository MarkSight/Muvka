/**
 * 读取 / 清除一个全片合集。
 *
 * 数据通道：交付页合集面板 → 本路由 → `deliveryCompilation`。
 * 隔离：`requireProject`；合集按 `projectId + compilationId` 定位，别的项目的合集一律 404。
 * 成功：GET 合集快照 `{compilation, members, effectiveStatus, stale, staleReason}`（过期按成员指纹读时重算）；
 * `compilation` 另带 `outputPath` / `srtPath` / `creditsPath`（Data Root 相对 data ref，文件不存在为 null），
 * 失败原因在 `compilation.errorCode`；
 * DELETE `{compilationId}`，连同成员一起清除，产物候选交给媒体回收。
 * 错误：404 `not_found`；409 `invalid_transition`（排队或运行中的合集不可清除，先取消）。
 */
import { serverContext } from "@/lib/server/context";
import { deliveryArtifactPaths } from "@/lib/server/deliveryAssemblyEntry";
import {
  deleteDeliveryCompilation,
  getDeliveryCompilation,
} from "@/lib/server/deliveryCompilation";
import { domainFailureResponse } from "@/lib/server/domainFailureResponse";
import { requireProject } from "@/lib/server/guard";
import { newId } from "@markartland/shared";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; compilationId: string }> };

export async function GET(_req: Request, ctx: Params) {
  const { projectId, compilationId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db } = serverContext();
  const result = getDeliveryCompilation(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    compilationId,
  );
  if (!result.ok) return domainFailureResponse(result);
  const { compilation } = result.value;
  return NextResponse.json({
    ...result.value,
    compilation: {
      ...compilation,
      ...deliveryArtifactPaths(db, projectId, compilation.outputCandidateId),
    },
  });
}

export async function DELETE(_req: Request, ctx: Params) {
  const { projectId, compilationId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const result = deleteDeliveryCompilation(
    serverContext().db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    compilationId,
  );
  if (!result.ok) return domainFailureResponse(result);
  return NextResponse.json(result.value);
}
