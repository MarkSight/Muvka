/**
 * 单条连接的连通性测试按钮：对着已保存的凭证真发一次探针。
 *
 * 数据通道：连接抽屉 → 本路由 → `checkConnection`（经 `providerPolicyFetch` 出网）→ `provider_configs`
 * 的 `lastTestAt`/`lastTestOk`。
 * 鉴权与隔离：当前用户；`providerId` 不可见（他人的、不存在的）404 `unknown_provider`；可见但没有
 * 这个用户自己的凭证行时 400 `not_configured`——那是可诊断的状态，不是「找不到」。
 * 只测已保存的版本：拿未保存的值下结论等于给一条还不存在的连接背书，界面必须先提示保存。结论还绑定
 * 凭证指纹，保存与在途探针竞态时丢掉过期结论，而不是把它写进库。
 * @see docs/designs/2026-09-21-api-connections-design.md（D-007 缓存与状态更新、D-009 测试分支）
 */

import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { providerPolicyFetch } from "@/lib/server/outboundPolicy";
import { configRowForScope } from "@/lib/server/providerConfigResolution";
import { findVisibleProviderDefinition } from "@/lib/server/providerDefinitions";
import { hydrateProviderConfig, providerInputValuesFingerprint } from "@/lib/server/secrets";
import { providerConfigs } from "@markartland/db";
import { checkConnection, storedTestOkForState } from "@markartland/providers";
import { auditConnectionInputValues, now } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * 对已保存的凭证跑一次连接测试，并把结论记回连接行。
 *
 * 鉴权与隔离：当前用户；未登录 401 `unauthorized`。凭证取该用户自己那一行，不回落系统行。
 * 输入：无 body，`providerId` 取自路径。
 * 成功返回 `{ status }`（`ConnectionStatus`，覆盖成功、认证失败、超时与不支持探针四种结论）；
 * 不可见 404 `unknown_provider`；没有自己那一行凭证 400 `not_configured`。
 * 副作用：仅在凭证指纹未变时写自己那一行的 `lastTestAt`（epoch ms）与 `lastTestOk`
 * （`connected` → true、`disconnected` → false、其余状态保持 null）；测试失败不删配置，也不自动禁用连接。
 */
export async function POST(_req: Request, ctx: { params: Promise<{ providerId: string }> }) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { providerId } = await ctx.params;

  const { db } = serverContext();
  const def = findVisibleProviderDefinition(db, userId, providerId);
  if (!def) return NextResponse.json({ error: "unknown_provider" }, { status: 404 });

  const config = configRowForScope(db, providerId, userId);
  if (!config) return NextResponse.json({ error: "not_configured" }, { status: 400 });

  const testedFingerprint = providerInputValuesFingerprint(config.inputValues);
  const hydrated = hydrateProviderConfig(config);
  const status = await checkConnection(
    def,
    { ...hydrated, lastTestAt: null, lastTestOk: null },
    providerPolicyFetch,
  );
  // A probe that failed because a FIELD was mis-filled (a URL pasted into the
  // API key, or a base URL that already contains the submit path) must say so.
  // Without this the user sees only the vendor's uniform 401 and has no way to
  // learn that their key was never the problem.
  const inputAdvice =
    status.state === "connected"
      ? []
      : auditConnectionInputValues(
          { endpoints: { submitPath: def.endpoints.submitPath } },
          { baseUrl: def.endpoints.baseUrl, ...hydrated.inputValues },
        );
  const current = configRowForScope(db, providerId, userId);
  if (current && providerInputValuesFingerprint(current.inputValues) === testedFingerprint) {
    db.update(providerConfigs)
      .set({ lastTestAt: now(), lastTestOk: storedTestOkForState(status.state) })
      .where(eq(providerConfigs.id, current.id))
      .run();
  }
  return NextResponse.json({ status, ...(inputAdvice.length > 0 ? { inputAdvice } : {}) });
}
