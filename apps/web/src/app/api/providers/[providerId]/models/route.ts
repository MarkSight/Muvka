/**
 * 系统层 provider 的可用模型清单发现（设置页「拉取模型」）。
 *
 * 数据通道：设置页 → 本路由 → `modelDiscoveryCache`（15 分钟 TTL，key 绑定系统范围与凭证指纹）
 * → `discoverProviderModels`，远端结果落 `settings` 表一行。
 * 边界：只发现，不保存选择；写绑定在 `settings/bindings`，保存配置在 `providers/[providerId]`。
 * 不变量：缓存 key 含范围与凭证指纹，凭证一改自然落到冷 key；只缓存含远端结果的清单，
 * 纯静态结果与失败都不落库。本路由只下发发现到的清单，不下发能力结论。
 */

import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { serverContext } from "@/lib/server/context";
import {
  cachedModelDiscovery,
  discoveryFailureResponse,
  modelDiscoveryCacheKey,
} from "@/lib/server/modelDiscoveryCache";
import { providerPolicyFetch } from "@/lib/server/outboundPolicy";
import { configRowForScope } from "@/lib/server/providerConfigResolution";
import { hydrateProviderConfig } from "@/lib/server/secrets";
import { BUILTIN_PROVIDERS, discoverProviderModels } from "@markartland/providers";
import { ModelKind } from "@markartland/shared";
import { NextResponse } from "next/server";

/**
 * 拉取一个系统层 provider 在某类模型下的清单。
 *
 * 鉴权与隔离：系统管理员；配置取 `configRowForScope(…, null)`，只读系统行，不看个人连接。
 * 输入：query `kind`（默认 `text`，非法值 400 `invalid_kind`）与 `refresh=1`（跳过缓存但仍回写）。
 * 成功返回 `{ models }`；发现失败返回 502 与 provider 的稳定错误码 + `detail`，其他异常原样抛。
 * 错误：未登录 401；非管理员 403；`providerId` 未知 404 `unknown_provider`。
 * 副作用：仅缓存回写；发现失败不写缓存，避免把临时故障固化 15 分钟。
 */
export async function GET(req: Request, ctx: { params: Promise<{ providerId: string }> }) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;

  const { providerId } = await ctx.params;
  const def = BUILTIN_PROVIDERS.find((provider) => provider.id === providerId);
  if (!def) return NextResponse.json({ error: "unknown_provider" }, { status: 404 });

  const url = new URL(req.url);
  const kind = ModelKind.safeParse(url.searchParams.get("kind") ?? "text");
  if (!kind.success) return NextResponse.json({ error: "invalid_kind" }, { status: 400 });
  const forceRefresh = url.searchParams.get("refresh") === "1";

  const { db } = serverContext();
  const config = configRowForScope(db, providerId, null);
  // `lastTest*` 与发现无关（发现只用 baseUrl 与鉴权头），这里显式置空。
  const providerConfig = config
    ? { ...hydrateProviderConfig(config), lastTestAt: null, lastTestOk: null }
    : null;
  try {
    const models = await cachedModelDiscovery(
      db,
      modelDiscoveryCacheKey(def, providerConfig, kind.data, "system"),
      () => discoverProviderModels(def, providerConfig, kind.data, providerPolicyFetch),
      { forceRefresh },
    );
    return NextResponse.json({ models });
  } catch (error) {
    return discoveryFailureResponse(error);
  }
}
