/**
 * 系统层 provider 连接的只读总览：内置定义 + 系统行配置（脱敏后下发）。
 *
 * 鉴权与隔离：`requireSystemAdmin`；查询固定带 `userId IS NULL`，管理员看不到任何人的个人连接行（D-024）。
 * 边界：只读；写入在 `providers/[providerId]` 与 `me/providers/*`，都经 `upsertProviderConfig`。
 * 被 `scripts/security-policy.test.mjs` 按源码文本扫描：不得出现凭证形态字面量（`sk-` 前缀或带长
 * token 的 `Bearer` 头）。
 */

import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { serverContext } from "@/lib/server/context";
import { maskedProviderInputValues, providerSetKeys } from "@/lib/server/secrets";
import { isNull, providerConfigs } from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import { NextResponse } from "next/server";

/**
 * 列出内置 provider 定义与系统层配置行。
 *
 * 鉴权与隔离：系统管理员；只取 `userId IS NULL` 的系统行，管理员没有触达他人个人行的旁路。
 * 成功返回 `{ providers, configs }`：`configs` 每行带脱敏后的 `inputValues`（密码字段换成已保存标记，
 * 非敏感声明字段回显）与 `setKeys`（已设置值的声明键）。库里已有定义之外 providerId 的历史行也会返回，
 * 它们取不到定义，`inputValues`/`setKeys` 都是空。
 * 错误：未登录 401 `unauthorized`；非管理员、预览态或本地/试用发行 403 `forbidden`。
 * 副作用：无，只读。
 */
export async function GET() {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { db } = serverContext();
  // 只看系统层——管理员永远看不到任何人的个人连接行。
  const configs = db.select().from(providerConfigs).where(isNull(providerConfigs.userId)).all();
  // 声明过的非敏感输入回显已存值；密钥收敛成一个「已保存」标记，明文不出服务端。
  const safeConfigs = configs.map((c) => {
    const def = BUILTIN_PROVIDERS.find((p) => p.id === c.providerId);
    return {
      ...c,
      inputValues: maskedProviderInputValues(c, def),
      setKeys: providerSetKeys(c, def),
    };
  });
  return NextResponse.json({ providers: BUILTIN_PROVIDERS, configs: safeConfigs });
}
