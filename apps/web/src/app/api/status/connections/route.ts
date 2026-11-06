/**
 * 侧栏连接指示灯的数据源：按分类报告服务该分类的那条已启用连接的状态。
 *
 * 数据通道：`providerConfigResolution`（分层凭证行）+ `providerDefinitions`（按用户解析定义）
 * + `defaultModels`（默认绑定）+ `healthCache`/`connectionStatus`（本机服务真发一次探测）
 * → 本路由 → 侧栏指示灯。
 * 隔离：只看当前用户那一层（个人连接优先，系统连接兜底），他人的连接不会反映到指示灯上。
 * 降级：本机服务发真实 HTTP 探测，结果进共享健康缓存；远端 provider 不消耗额度，在真实调用证明
 * 之前按有无 key 归 `unknown`（琥珀色的「未验证」）。
 * @see docs/designs/2026-08-20-用户绑定LLM连接隔离.md（默认绑定保持全局单层、凭证按 owner 分层）
 */

import { currentUserId } from "@/lib/server/auth";
import { type ConnectionModelKind, providerForModelRef } from "@/lib/server/connectionStatus";
import { serverContext } from "@/lib/server/context";
import { defaultModelRefForKind, defaultModelRefForOwner } from "@/lib/server/defaultModels";
import { cachedConnectionSnapshot } from "@/lib/server/healthCache";
import { enabledProviderConfigsForOwner } from "@/lib/server/providerConfigResolution";
import { visibleProviderDefinitions } from "@/lib/server/providerDefinitions";
import { hydrateProviderConfig } from "@/lib/server/secrets";
import type { ConnectionStatus } from "@muvka/providers";
import type { ModelKind } from "@muvka/shared";
import { NextResponse } from "next/server";

/**
 * 读四类模型的连接状态快照。
 *
 * 鉴权与隔离：当前用户；未登录 401 `unauthorized`。凭证与定义都按这个用户解析，探针因此打不通
 * 别人那一层。
 * 输入：query `projectId`（可选）。给了就用它推导默认绑定的 owner；没给（创作首页）按用户自己解析，
 * 免得回落到任意「第一个已启用 provider」。
 * 成功返回 `{ connections }`：键是 `text`/`image`/`video`/`tts`，值是 `ConnectionStatus` 或 null——
 * null 表示这一类未配置（灰灯），包括系统兜底行但存的连接测试结论是失败的情况。
 * 副作用：只读；未命中健康缓存时同步返回占位或旧值，探测在后台刷新，页面渲染不被拖住。
 */
export async function GET(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { db } = serverContext();
  // 密码类输入在 provider_configs 里存的是 `secret://provider/<configId>/<key>` 引用，只在出线时由
  // vault 解引用。探针真的要发这个凭证，所以必须先 hydrate——否则发出去的是引用原文，每次探测都
  // 401，一条本来正常的连接会被报成「已断开」（红灯）。
  // 存的测试结论要在下面剥掉之前先取出来：它是远端 transport（从不真探测）唯一能说明凭证是否
  // 曾经可用的证据。
  const tieredConfigs = enabledProviderConfigsForOwner(db, userId);
  const originByProvider = new Map(
    tieredConfigs.map((entry) => [
      entry.config.providerId,
      { tier: entry.tier, storedTestOk: entry.config.lastTestOk ?? null },
    ]),
  );
  const configs = tieredConfigs.map((entry) => {
    const config = hydrateProviderConfig(entry.config);
    return { ...config, lastTestAt: null, lastTestOk: null };
  });
  // 指示灯要反映真正会被调用的那条连接，所以定义按这个用户解析（D-005）：个人的视频连接显示自己
  // 的状态，而不是官方那条的。
  const definitions = visibleProviderDefinitions(db, userId);

  const projectId = new URL(req.url).searchParams.get("projectId");
  const kinds: ModelKind[] = ["text", "image", "video", "tts", "transcription"];
  const result: Record<string, ConnectionStatus | null> = {};

  for (const kind of kinds) {
    // 默认绑定是全局的，不随项目变（2026-08-20 范围收缩；见 docs/designs/2026-08-20-用户绑定LLM连接隔离.md）：
    // 没有项目可传的调用方（创作首页）也要拿到真正的默认值，而不是随便挑一个。
    const modelRef = projectId
      ? defaultModelRefForKind(db, projectId, kind)
      : defaultModelRefForOwner(db, userId, kind);
    const provider = providerForModelRef(
      kind as ConnectionModelKind,
      modelRef,
      configs,
      definitions,
    );
    if (!provider) {
      result[kind] = null;
      continue;
    }
    // 走到这里、且是系统层的行，说明这是用户从没配过的官方兜底——面板的个人视图里这一类就是空的。
    // 若这条兜底存的连接测试结论是失败，它对用户来说不是一条可用连接：报「未配置」（灰灯），而不是
    // 琥珀色「未验证」，否则会把一条用户既看不见也修不了的连接展示成只是待验证。官方的 admin 页
    // 仍然照常显示那条失败的结论。
    const origin = originByProvider.get(provider.config.providerId);
    if (origin?.tier === "system" && origin.storedTestOk === false) {
      result[kind] = null;
      continue;
    }
    result[kind] = cachedConnectionSnapshot(provider.def, {
      ...provider.config,
      lastTestAt: null,
      lastTestOk: null,
    });
  }

  return NextResponse.json({ connections: result });
}
