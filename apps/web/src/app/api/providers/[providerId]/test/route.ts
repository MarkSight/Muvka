/**
 * 系统层 provider 的连通性探测入口（设置页「模型服务」的测试按钮）。
 *
 * 数据通道：设置页 → 本路由 → `checkConnection`（注入受策略约束的 `providerPolicyFetch`）
 * → 结论按凭证指纹比对后写回 `provider_configs` 的 `last_test_at`/`last_test_ok`。
 * 边界：只探测、不保存配置；配置写入在 `providers/[providerId]`。
 * 不变量：探测针对调用开始时的凭证快照，回写前要比一次指纹——期间凭证被改过就丢弃这次结论，
 * 免得用旧值的探测结果给新值背书。
 */

import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { serverContext } from "@/lib/server/context";
import { providerPolicyFetch } from "@/lib/server/outboundPolicy";
import { configRowForScope } from "@/lib/server/providerConfigResolution";
import { hydrateProviderConfig, providerInputValuesFingerprint } from "@/lib/server/secrets";
import { providerConfigs } from "@markartland/db";
import { BUILTIN_PROVIDERS, checkConnection, storedTestOkForState } from "@markartland/providers";
import { now } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * 探测系统层 provider 的连接状态并记录结论。
 *
 * 鉴权与隔离：系统管理员；配置取系统行（`scope` 为 null），不会拿个人连接去测。
 * 成功返回 `{ status }`：本次探测的实时结果，`state` 由 provider 层判定。
 * 错误：未登录 401；非管理员 403；`providerId` 未知 404 `unknown_provider`；
 * 系统层还没建过配置行 400 `not_configured`（先保存再测）。
 * 副作用：写回测试时间与结论（`connected` → true、`disconnected` → false、无法判定 → null）；
 * 凭证在探测期间被改动时不写。探测本身是只读外部调用。
 */
export async function POST(_req: Request, ctx: { params: Promise<{ providerId: string }> }) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { providerId } = await ctx.params;

  const def = BUILTIN_PROVIDERS.find((p) => p.id === providerId);
  if (!def) return NextResponse.json({ error: "unknown_provider" }, { status: 404 });

  const { db } = serverContext();
  const config = configRowForScope(db, providerId, null);
  if (!config) return NextResponse.json({ error: "not_configured" }, { status: 400 });

  // 探测针对这份已存快照；若探测期间这些值被改过，下面的结论就是过期的，不能落库。
  const testedFingerprint = providerInputValuesFingerprint(config.inputValues);
  const status = await checkConnection(
    def,
    { ...hydrateProviderConfig(config), lastTestAt: null, lastTestOk: null },
    providerPolicyFetch,
  );
  const current = configRowForScope(db, providerId, null);
  if (current && providerInputValuesFingerprint(current.inputValues) === testedFingerprint) {
    db.update(providerConfigs)
      .set({ lastTestAt: now(), lastTestOk: storedTestOkForState(status.state) })
      .where(eq(providerConfigs.id, current.id))
      .run();
  }
  return NextResponse.json({ status });
}
