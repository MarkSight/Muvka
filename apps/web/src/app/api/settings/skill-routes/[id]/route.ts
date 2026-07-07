import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { deleteSkillRoute, saveSkillRoute } from "@/lib/server/skillRouting";
import { SkillRouteUpsertSchema } from "@markartland/shared";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ id: string }> };

const CONFIG_ERROR_STATUS: Record<string, number> = {
  skill_route_conflict: 409,
  skill_route_not_found: 404,
  skill_route_invalid_conditions: 400,
  skill_route_skill_unknown: 400,
};

/** 覆盖一行：内置 id 写 shadow 行，自定义 id 就地更新。 */
export async function PUT(req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const parsed = SkillRouteUpsertSchema.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  const { db } = serverContext();
  const result = saveSkillRoute(db, { ...parsed.data, id });
  if ("error" in result) {
    return NextResponse.json(
      { error: result.error, message: result.message },
      { status: CONFIG_ERROR_STATUS[result.error] ?? 400 },
    );
  }
  return NextResponse.json({ route: result.row });
}

/** 删除：内置 id 的 shadow 行 = 重置为内置默认；自定义 id = 移除。 */
export async function DELETE(_req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const { db } = serverContext();
  const result = deleteSkillRoute(db, id);
  if ("error" in result) {
    return NextResponse.json(
      { error: result.error, message: result.message },
      { status: CONFIG_ERROR_STATUS[result.error] ?? 400 },
    );
  }
  return NextResponse.json({ ok: true, reset: result.reset });
}
