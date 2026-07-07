import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import {
  SKILL_ROUTE_SLOT_DECLARATIONS,
  listSkillRouteSummaries,
  saveSkillRoute,
} from "@/lib/server/skillRouting";
import { SkillRouteUpsertSchema } from "@markartland/shared";
import { NextResponse } from "next/server";

/**
 * 技能路由矩阵（决策管线四件套的配置面）。
 * GET 同时下发 slot 声明（含显式访问顺序）——UI 渲染的层级必须与 resolver
 * 实际查找的层级来自同一声明（铁律：UI 可见层数 == 实际查找层数）。
 */
export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { db } = serverContext();
  return NextResponse.json({
    slots: SKILL_ROUTE_SLOT_DECLARATIONS,
    routes: listSkillRouteSummaries(db),
  });
}

const CONFIG_ERROR_STATUS: Record<string, number> = {
  skill_route_conflict: 409,
  skill_route_not_found: 404,
  skill_route_invalid_conditions: 400,
  skill_route_skill_unknown: 400,
};

/** 新建自定义路由行（服务端分配 id）。同键同优先级冲突在保存期即被 409 拒绝。 */
export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = SkillRouteUpsertSchema.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  const { db } = serverContext();
  const result = saveSkillRoute(db, parsed.data);
  if ("error" in result) {
    return NextResponse.json(
      { error: result.error, message: result.message },
      { status: CONFIG_ERROR_STATUS[result.error] ?? 400 },
    );
  }
  return NextResponse.json({ route: result.row });
}
