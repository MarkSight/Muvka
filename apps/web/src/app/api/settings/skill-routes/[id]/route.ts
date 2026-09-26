/**
 * 单条技能路由的覆盖与删除；两个 handler 都只面向系统管理员。
 *
 * 数据通道：设置页「技能路由」→ 本路由 → `lib/server/skillRouting/config` → `skill_routes` 表。
 * 边界：不修改内置行定义——内置 id 写的是 shadow 行，删掉 shadow 行就回到内置默认。
 * 不变量：保存期三道校验（条件组可达、技能存在、同键同优先级不冲突）在命令层短路返回第一个错误码；
 * 传入 id 必须是已知行（内置或已存在），否则 `skill_route_not_found`。
 */

import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { serverContext } from "@/lib/server/context";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { deleteSkillRoute, saveSkillRoute } from "@/lib/server/skillRouting";
import { SkillRouteUpsertSchema } from "@markartland/shared";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ id: string }> };

/** 保存期错误码 → HTTP 状态；未列出的码按 400 处理。 */
const CONFIG_ERROR_STATUS: Record<string, number> = {
  skill_route_conflict: 409,
  skill_route_not_found: 404,
  skill_route_invalid_conditions: 400,
  skill_route_skill_unknown: 400,
};

/**
 * 按 id 保存一条技能路由：内置 id 写 shadow 行，自定义 id 就地更新。
 *
 * 鉴权与隔离：系统管理员；全局配置。
 * 输入：路径 `id` 不校验形态，由命令层判断是否是已知行；body 为 `SkillRouteUpsertSchema`，
 * 非法输入 400 `invalid_input` 带 `fields`。
 * 成功返回 `{ route }`（落库后的整行）。
 * 错误：未登录 401；非管理员 403；id 未知 404 `skill_route_not_found`；同键冲突 409；
 * 条件不可达 400；技能不存在 400。
 * 副作用：按 id upsert 一行；重复提交同一内容幂等。
 */
export async function PUT(req: Request, ctx: Params) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { id } = await ctx.params;
  const parsed = SkillRouteUpsertSchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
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

/**
 * 删除一条技能路由：内置 id 的 shadow 行 = 重置为内置默认，自定义 id = 移除。
 *
 * 鉴权与隔离：系统管理员；全局配置。
 * 成功返回 `{ ok: true, reset }`：`reset` 为真表示删的是内置 id 的 shadow 行（现在回落到内置定义）。
 * 错误：未登录 401；非管理员 403；id 既不是内置也不存在 404 `skill_route_not_found`。
 * 副作用：删一行；内置 id 但没有 shadow 行时是空操作。
 */
export async function DELETE(_req: Request, ctx: Params) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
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
