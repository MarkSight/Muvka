/**
 * Data Root 的查看与切换：设置页「存储」面板读占用、改数据目录。
 *
 * 数据通道：设置页 → 本路由 → `storageStats`（占用统计）/ `setStorageRoot`（写引导配置）。
 * 鉴权与隔离：`requireSystemAdmin`——未登录 401 `unauthorized`，非管理员、管理员预览态或本地发行版
 * 403 `forbidden`。Data Root 整机只有一份，没有按用户隔离的口径。
 * 边界：这里不搬文件。切换只把新目录写进引导配置，既有文件留在原处；生效值的唯一 owner 是
 * `packages/db/src/dataRoot.ts`，环境变量优先于引导配置，所以写入后当前生效目录未必随之改变。
 * @see docs/designs/2026-09-25-编码注释规范.md（D-026 路径与存储）
 */

import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { serverContext } from "@/lib/server/context";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { setStorageRoot, storageStats } from "@/lib/server/storage";
import { defaultDataDir } from "@markartland/db";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 读当前 Data Root 与五个分类目录的占用。
 *
 * 鉴权与隔离：只允许系统管理员（`requireSystemAdmin`）。
 * 成功返回 `{ root, categories, default }`：`root` 是当前生效的 Data Root，`categories` 每项是
 * `{ category, files, bytes }`（`bytes` 单位是宿主文件系统的字节数，符号链接不计入），`default`
 * 是内置默认目录，供界面显示「恢复默认」。
 * 无副作用。
 */
export async function GET() {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { db } = serverContext();
  return NextResponse.json({ ...storageStats(db), default: defaultDataDir() });
}

/** 切换 Data Root 的 body；`root` 是宿主路径（绝对或相对均可，服务端 `resolve` 成绝对路径）。 */
const Body = z.object({ root: z.string() });

/**
 * 切换 Data Root：校验候选目录后写进引导配置。
 *
 * 鉴权与隔离：只允许系统管理员（`requireSystemAdmin`）。
 * 输入：body 为 `Body`；`root` 为空串时回落到当前 Data Root，等于不改。
 * 成功返回 `{ root, categories, default }`（与 GET 同形状），其中 `root` 是这次写进引导配置的目录；
 * 若 `MARKARTLAND_DATA_DIR` 已设置，生效目录仍是环境变量指定的那个。
 * 错误：body 非法 400 `invalid_input`（带 `fields`）；候选目录不可用 400，`error` 为稳定 code
 * `inaccessible`/`not_directory`/`missing_database`（非 Error 时兜底 `invalid_storage_root`）。
 * 副作用：覆盖写引导配置文件，不写数据库、不搬既有文件、不影响已建立的连接。
 */
export async function PUT(req: Request) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { db } = serverContext();
  try {
    // 候选目录有文件但不是 MarkArtLand 库时按 `missing_database` 拒掉，免得把用户的普通目录
    // 当成数据目录写进去。
    const root = setStorageRoot(db, parsed.data.root);
    return NextResponse.json({ ...storageStats(db), root, default: defaultDataDir() });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "invalid_storage_root" },
      { status: 400 },
    );
  }
}
