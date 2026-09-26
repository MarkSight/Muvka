/**
 * 场景配置的集合入口：列出全部场景（内置 + 自建）、新建自建场景。
 *
 * 数据通道：项目创建页与管理区设置 → 本路由 → `lib/server/scenarios` → `scenario_configs`，
 * 定义兜底在 `lib/scenarios/registry` 的内置表。
 * 边界：只列定义与状态，不做场景解析的写操作；单个场景的覆盖与删除在 `scenarios/[id]`。
 * 不变量：列表一定同时含内置与自建（管理区要看到全部），是否放出由前端按 `published` 过滤；
 * 自建 id 由服务端分配，等于项目上的 `projectType` 取值，客户端不能自带。
 */

import { composeScenario } from "@/lib/scenarios/registry";
import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { listScenarioSummaries, saveScenarioConfig } from "@/lib/server/scenarios";
import { ScenarioConfigUpdateSchema, newId } from "@markartland/shared";
import { NextResponse } from "next/server";

/**
 * 列出全部场景及其状态。
 *
 * 鉴权与隔离：任意已登录用户；场景是全局配置，没有用户级过滤。
 * 成功返回 `{ scenarios }`，每项含内置/覆盖标记、`available`（配置的阶段里至少有一个能在当前代码的
 * 能力目录里找到，否则场景不可进入）与 `entryStage`（入口阶段：配置值 → 第一个阶段 → 回退 novel）。
 * 错误：未登录 401 `unauthorized`。
 * 副作用：无；`composeScenario` 只做解析与能力合并，不改数据。
 */
export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { db } = serverContext();
  const scenarios = listScenarioSummaries(db).map((summary) => {
    const composed = composeScenario(summary.config);
    return {
      ...summary.config,
      builtin: summary.builtin,
      overridden: summary.overridden,
      available: composed.available,
      /** 解析后的入口阶段（配置值 → 第一个阶段 → 回退 novel）。 */
      entryStage: composed.entryStageId,
    };
  });
  return NextResponse.json({ scenarios });
}

/**
 * 新建一个自建场景。
 *
 * 鉴权与隔离：系统管理员；场景是全局配置，不区分用户。
 * 输入：body 为 `ScenarioConfigUpdateSchema`；id 由服务端用 `newId("scn")` 分配，忽略客户端传值。
 * 成功返回 200 `{ scenario }`。
 * 错误：未登录 401；非管理员 403；schema 不过 400 `invalid_input` 带 `fields`；
 * 定义级校验不过 400，`error` 是 `ScenarioSaveError` 里的稳定码。
 * 副作用：按 id 写一行场景配置；重复提交同内容幂等。
 */
export async function POST(req: Request) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const parsed = ScenarioConfigUpdateSchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { db } = serverContext();
  const result = saveScenarioConfig(db, { ...parsed.data, id: newId("scn") });
  if ("error" in result) return NextResponse.json({ error: result.error }, { status: 400 });
  return NextResponse.json({ scenario: result.config });
}
