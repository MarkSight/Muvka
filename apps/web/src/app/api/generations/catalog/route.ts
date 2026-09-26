/**
 * 创作首页的模型目录：注册表能力投影按模型族分组，附当前用户自己的可用性与各族推荐默认值。
 *
 * 鉴权与隔离：当前用户；可用性按用户解析（个人连接与系统连接同一口径，D-005）。
 * 边界：只读且不探测 provider（能力与可用性都来自本地注册表与配置行）。
 * 用途：作曲器在首次输入之前就以它起手，保证默认配方是用户真能跑的组合，
 * 而不是等校验驳回后才回落的字面兜底。
 */

import type { CreationModelCatalogResponse } from "@/lib/creationModelCatalog";
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { buildCreationModelCatalog } from "@/lib/server/creationGenerationRegistry";
import { NextResponse } from "next/server";

/**
 * 读当前用户的创作模型目录。
 *
 * 鉴权与隔离：当前用户；未登录 401 `unauthorized`。
 * 成功返回 `CreationModelCatalogResponse` 形状的 `{ models }`；除 401 外没有稳定错误码，
 * 只读、无副作用。
 * 薄适配：{@link buildCreationModelCatalog} 的薄适配层，本路由不做任何投影或过滤。
 */
export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { db } = serverContext();
  const body: CreationModelCatalogResponse = { models: buildCreationModelCatalog(db, userId) };
  return NextResponse.json(body);
}
