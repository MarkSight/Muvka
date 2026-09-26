/**
 * 全局 agent 设置的读写入口（`settings` 表里的一行 JSON）。
 *
 * 数据通道：设置页「Agent」区 → 本路由 → `agentSettings` → `settings` 表 `agent_settings` 行。
 * 边界：不是项目级配置，所有项目共用一份；本路由不做字段级业务校验，交给 schema 与缺失默认值。
 * 不变量：读的默认值由 `AgentSettingsSchema` 补，坏 JSON 直接抛而不是静默用默认值；
 * 写入是「读旧值 + 覆盖补丁」，同一进程内的写入是同步的，没有并发保护。
 */

import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { readAgentSettings, writeAgentSettings } from "@/lib/server/agentSettings";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { AgentSettingsSchema } from "@markartland/shared";
import { NextResponse } from "next/server";

/**
 * 读取全局 agent 设置。
 *
 * 鉴权与隔离：系统管理员；设置是全局单例，没有用户维度。
 * 成功返回 `{ settings }`，缺字段由 schema 补默认值。
 * 错误：未登录 401 `unauthorized`；非管理员、预览态或本地/试用发行 403 `forbidden`；
 * 存量值不是合法 JSON 时原样抛错（500），不返回默认值掩盖数据损坏。
 * 副作用：无。
 */
export async function GET() {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  return NextResponse.json({ settings: readAgentSettings() });
}

/**
 * 局部更新全局 agent 设置。
 *
 * 鉴权与隔离：系统管理员；全局单例。
 * 输入：body 为 `AgentSettingsSchema.partial()`；非法输入 400 `invalid_input` 带 `fields`。
 * 成功返回 `{ settings }`：合并后的完整设置。
 * 错误：未登录 401；非管理员 403；非法输入 400。
 * 副作用：按 key upsert `settings` 行；传 `undefined` 的字段会被展开覆盖成 `undefined`，
 * 所以补丁要给完整字段值。重复提交同一补丁幂等。
 */
export async function PUT(req: Request) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const parsed = AgentSettingsSchema.partial().safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  return NextResponse.json({ settings: writeAgentSettings(parsed.data) });
}
