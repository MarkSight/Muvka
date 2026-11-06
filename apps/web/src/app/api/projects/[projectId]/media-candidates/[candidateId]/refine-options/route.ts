/**
 * 精修入口的可用性查询：来源是否就绪、所选模型支持哪些精修模式、能否做宫格切分。
 *
 * 数据通道：候选条打开精修面板 → 本路由 → `resolveRefineSource`（本机探测）+
 * `resolveImageRefineCapabilities`（与受理路由同一份能力解析，fail-closed）。
 * 只读，不发任何供应商请求；界面只渲染 `available` 的模式。
 */
import { serverContext } from "@/lib/server/context";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { resolveImageRefineCapabilities } from "@/lib/server/imageRefineCapability";
import { resolveRefineSource } from "@/lib/server/imageRefineSource";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; candidateId: string }> };

/**
 * 查询精修可用性。
 *
 * 输入：可选查询参数 `model`（模型 ref），缺省取项目的默认图片模型。
 * 输出：200 `{ source: { ready, reason, width, height }, capabilities, gridSplit: { available } }`；
 * `gridSplit.available` 只看来源就绪（本地处理，不依赖模型）。
 * 错误：404 `not_found`（项目越权与候选不存在不区分）。
 */
export async function GET(req: Request, ctx: Params) {
  const { projectId, candidateId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db } = serverContext();
  const source = await resolveRefineSource(db, projectId, candidateId, req.signal);
  if (!source.ok && source.reason === "not_found") {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const requested = new URL(req.url).searchParams.get("model")?.trim();
  const modelRef = requested || defaultModelRefForKind(db, projectId, "image");
  return NextResponse.json({
    source: source.ok
      ? { ready: true, reason: null, width: source.width, height: source.height }
      : {
          ready: false,
          reason: source.reason,
          width: source.width ?? null,
          height: source.height ?? null,
        },
    capabilities: resolveImageRefineCapabilities(db, projectId, modelRef),
    gridSplit: { available: source.ok },
  });
}
