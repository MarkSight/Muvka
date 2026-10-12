/**
 * 全片合集集合入口：列出项目内的合集、新建一个空的 preview 合集（D-510）。
 *
 * 数据通道：交付页「全片合集」面板 → 本路由 → `deliveryCompilation`（合集的唯一命令 owner）。
 * 隔离：`requireProject`；合集按项目隔离，他人项目 404。
 * 新建输入：严格 JSON `{aspect, locale, compilationKey?, transition?}`；`compilationKey` 缺省为
 * `series:<aspect>:<locale>`，同 key 重复新建幂等返回既有合集（200），新建返回 201。
 * 成功：GET `{compilations}`；POST 合集快照 `{compilation, members, effectiveStatus, stale, staleReason}`。
 * 错误：404 `not_found`；400 `invalid_input`；409 `already_exists`（同 key 但画幅或语言不同）。
 */
import { serverContext } from "@/lib/server/context";
import { AssemblyRequestFields, deliveryArtifactPaths } from "@/lib/server/deliveryAssemblyEntry";
import {
  createDeliveryCompilation,
  listDeliveryCompilations,
} from "@/lib/server/deliveryCompilation";
import { domainFailureResponse } from "@/lib/server/domainFailureResponse";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { newId } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string }> };

const Body = z.strictObject({
  aspect: AssemblyRequestFields.aspect,
  locale: AssemblyRequestFields.locale,
  compilationKey: z.string().trim().min(1).max(200).optional(),
  /** 集间过渡参数（单位 ms）；缺省空对象 = 硬切。 */
  transition: z.record(z.string(), z.unknown()).optional(),
});

function contextFor(projectId: string) {
  return { projectId, actor: "user" as const, source: "api" as const, operationId: newId("op") };
}

export async function GET(_req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db } = serverContext();
  return NextResponse.json({
    compilations: listDeliveryCompilations(db, contextFor(projectId)).map((compilation) => ({
      ...compilation,
      ...deliveryArtifactPaths(db, projectId, compilation.outputCandidateId),
    })),
  });
}

export async function POST(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { aspect, locale, compilationKey, transition } = parsed.data;
  const result = createDeliveryCompilation(serverContext().db, contextFor(projectId), {
    compilationKey: compilationKey ?? `series:${aspect}:${locale}`,
    aspectRatio: aspect,
    locale,
    ...(transition ? { transition } : {}),
  });
  if (!result.ok) return domainFailureResponse(result);
  return NextResponse.json(result.value, { status: result.reused ? 200 : 201 });
}
