/**
 * 清空一个存储分类目录，并把因此变成指向空文件的资产行重置为未生成。
 *
 * 数据通道：设置页「存储」区 → 本路由 → `clearCategory` 删文件 + `reconcileAllAssets` 对账。
 * 边界：只删文件、只重置资产与衍生资产行；分镜图、视频候选等引用不在对账范围内，会留在指向缺失
 * 文件的状态（`storage.ts` 的 `clearCategory` 已注明这一限制）。
 * 不变量：
 *   1. 服务端不接受确认参数——二次确认由前端 `ConfirmDialog` 负责，`files === 0` 时按钮禁用；
 *   2. 删除不可撤销，且对账不是全量修复，只覆盖 `assets`/`derivedAssets`；
 *   3. 分类取值只认 `STORAGE_CATEGORIES`，防路径拼接越界。
 */

import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { reconcileAllAssets } from "@/lib/server/assetReconcile";
import { serverContext } from "@/lib/server/context";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { STORAGE_CATEGORIES, clearCategory, storageStats } from "@/lib/server/storage";
import { NextResponse } from "next/server";
import { z } from "zod";

/** body 只带分类名；取值域来自 `STORAGE_CATEGORIES`，其他值由 schema 挡成 400。 */
const Body = z.object({ category: z.enum(STORAGE_CATEGORIES) });

/**
 * 清空一个存储分类并返回清理后的占用统计。
 *
 * 鉴权与隔离：系统管理员；存储是全局的，没有项目/用户维度。
 * 输入：body 为 `Body`；非法分类名 400 `invalid_input` 带 `fields`。
 * 成功返回 `storageStats(db)` 的结果（`root` + 各分类的 `files`/`bytes`），即清理后的状态。
 * 错误：未登录 401；非管理员 403；非法输入 400。
 * 副作用：递归删除该分类目录下的条目（目录本身保留），并对账重置资产行；不可撤销。
 */
export async function POST(req: Request) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { db } = serverContext();
  clearCategory(db, parsed.data.category);
  reconcileAllAssets(db);
  return NextResponse.json(storageStats(db));
}
