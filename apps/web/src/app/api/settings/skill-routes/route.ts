/**
 * 技能路由矩阵的集合入口：读取矩阵（含 slot 声明）与新建自定义路由行。
 *
 * 数据通道：设置页「技能路由」→ 本路由 → `lib/server/skillRouting` → `skill_routes` 表，
 * 内置行兜底在 `skillRouting/builtin`。
 * 边界：只列矩阵与新建；覆盖与删除在 `settings/skill-routes/[id]`。
 * 不变量：GET 必须同时下发 slot 声明与路由行——UI 渲染的层级来自声明，与实际查找层级同源
 * （UI 可见层数 == 实际查找层数）；自建 id 由服务端分配。矩阵设计见
 * docs/designs/2026-07-06-技能路由矩阵与可控调用体系.md。
 */

import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { serverContext } from "@/lib/server/context";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import {
  SKILL_ROUTE_SLOT_DECLARATIONS,
  listSkillRouteSummaries,
  saveSkillRoute,
} from "@/lib/server/skillRouting";
import { SkillRouteUpsertSchema } from "@markartland/shared";
import { NextResponse } from "next/server";

/**
 * 列出 slot 声明与全部生效路由。
 *
 * 鉴权与隔离：系统管理员；路由矩阵是全局配置。
 * 成功返回 `{ slots, routes }`：`slots` 是各 slot 的声明（含访问顺序与消费方），`routes` 每行带
 * 内置/覆盖标记，按 slot、id 排序。
 * 错误：未登录 401；非管理员 403。
 * 副作用：无，只读。
 */
export async function GET() {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { db } = serverContext();
  return NextResponse.json({
    slots: SKILL_ROUTE_SLOT_DECLARATIONS,
    routes: listSkillRouteSummaries(db),
  });
}

/** 保存期错误码 → HTTP 状态；未列出的码按 400 处理。 */
const CONFIG_ERROR_STATUS: Record<string, number> = {
  skill_route_conflict: 409,
  skill_route_not_found: 404,
  skill_route_invalid_conditions: 400,
  skill_route_skill_unknown: 400,
};

/**
 * 新建一条自定义技能路由，id 由服务端分配。
 *
 * 鉴权与隔离：系统管理员；全局配置。
 * 输入：body 为 `SkillRouteUpsertSchema`；非法输入 400 `invalid_input` 带 `fields`。
 * 成功返回 `{ route }`（落库后的整行）。
 * 错误：未登录 401；非管理员 403；同键同优先级冲突 409 `skill_route_conflict`；
 * 条件组不在 slot 梯级里 400 `skill_route_invalid_conditions`；技能不存在 400 `skill_route_skill_unknown`。
 * 副作用：按 id upsert 一行（id 由服务端用 `newId("srt")` 分配）；三道校验都不过则不写库，
 * 禁用行不参与冲突检查。
 */
export async function POST(req: Request) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const parsed = SkillRouteUpsertSchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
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
