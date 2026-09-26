/**
 * 单个场景配置的覆盖与删除；两个 handler 都只面向系统管理员。
 *
 * 数据通道：管理区设置 → 本路由 → `lib/server/scenarios` → `scenario_configs`。
 * 边界：不改内置定义本身——内置 id 写的是覆盖行，删掉覆盖行就回到代码默认。
 * 不变量：写入按 id upsert（重复提交幂等）；定义级校验在命令层短路返回第一个错误码，任一项不过都不写库。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 * 注释里不得出现调用形态的表写入。
 */

import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { serverContext } from "@/lib/server/context";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { deleteScenarioConfig, saveScenarioConfig } from "@/lib/server/scenarios";
import { SCENARIO_ID_RE, ScenarioConfigUpdateSchema } from "@markartland/shared";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ id: string }> };

/**
 * 覆盖一条场景配置：内置 id 写覆盖行遮住代码默认，自建 id 就地更新。
 *
 * 鉴权与隔离：系统管理员；全局配置，无用户过滤。
 * 输入：路径 `id` 必须匹配 `SCENARIO_ID_RE`（否则 400 `invalid_input`，不查库）；body 为
 * `ScenarioConfigUpdateSchema`。
 * 成功返回 `{ scenario }`。
 * 错误：未登录 401；非管理员 403；id 或 body 非法 400 `invalid_input`（body 失败时带 `fields`）；
 * 定义级校验失败 400，`error` 是 `ScenarioSaveError` 里的稳定码。
 * 副作用：按 id upsert 一行；同内容重复提交幂等。
 */
export async function PUT(req: Request, ctx: Params) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { id } = await ctx.params;
  if (!SCENARIO_ID_RE.test(id)) {
    return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  }
  const parsed = ScenarioConfigUpdateSchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { db } = serverContext();
  const result = saveScenarioConfig(db, { ...parsed.data, id });
  if ("error" in result) return NextResponse.json({ error: result.error }, { status: 400 });
  return NextResponse.json({ scenario: result.config });
}

/**
 * 删除一条自建场景，或删掉内置场景的覆盖行把它重置回代码默认。
 *
 * 鉴权与隔离：系统管理员；全局配置。id 不校验形态，直接查行。
 * 成功返回 `{ ok: true }`。
 * 错误：未登录 401；非管理员 403；没有对应行 404 `not_found`——内置场景本来就没有覆盖行时也是 404，
 * 表示「已经是默认」。
 * 副作用：删一行场景配置；行不存在时是空操作加上面的 404。
 */
export async function DELETE(_req: Request, ctx: Params) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { id } = await ctx.params;
  const { db } = serverContext();
  const deleted = deleteScenarioConfig(db, id);
  if (!deleted) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({ ok: true });
}
