/**
 * 场景光影基准：为场景资产设置或清除一份确定性光影规格，分镜与场景提示词清单据此统一取光。
 *
 * 数据通道：场景资产详情页 → 本路由 → `setSceneLightingBaseline`（`assets.lighting_baseline` 的唯一写者）。
 * 边界：只写基准，不触发任何重生成——提示词清单指纹变化由既有「提示词需更新」比对读出。
 * 隔离：`requireProject`；Agent 不可写本路由（没有 Agent 适配器登记）。
 */
import { serverContext } from "@/lib/server/context";
import { setSceneLightingBaseline } from "@/lib/server/dataObjects/assetCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { LightingSpecSchema, newId } from "@muvka/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; assetId: string }> };

const Body = z.object({ lighting: LightingSpecSchema.nullable() }).strict();

/**
 * 设置（或传 `null` 清除）场景光影基准。
 *
 * 输入：`{ lighting: LightingSpec | null }`（strict）。
 * 输出：200 `{ asset }`；相同值幂等返回，不写库。
 * 错误：404 `not_found`（越权 / 资产不存在）；400 `invalid_input`；409 `asset_not_scene`（非场景资产）。
 */
export async function PUT(req: Request, ctx: Params) {
  const { projectId, assetId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { db } = serverContext();
  const result = setSceneLightingBaseline(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    assetId,
    parsed.data.lighting,
  );
  if (!result.ok) {
    if (result.code === "not_found") {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    if (result.code === "invalid_transition") {
      return NextResponse.json({ error: "asset_not_scene" }, { status: 409 });
    }
    return NextResponse.json({ error: result.code }, { status: 400 });
  }
  return NextResponse.json({ asset: result.value });
}
