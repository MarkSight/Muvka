/**
 * 单个生成候选的永久删除入口。
 *
 * 鉴权与隔离：当前用户；归属经线程 scope 判定（私有 scope 的 owner，或项目 owner），
 * 不可见（他人的、不存在的）候选读作 404，与首页其它读取同一可见性规则。
 * 边界：这里只把输出行推进 `deleted` 终态——字节由 GC 在没人再引用该版本后回收，不立即删文件
 * （D-015）；`placeholder`/`materializing`（还没出结果）不可删，取消是另一件尚未实现的事。
 */

import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { deleteGenerationOutput } from "@/lib/server/privateCreationDeletion";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ outputId: string }> };

/**
 * 永久删除一条已落定的生成候选。
 *
 * 鉴权与隔离：当前用户；不可见 404 `not_found`。
 * 成功返回 `{ deleted: true }`；已删除 409 `already_deleted`；还没出结果的候选 409 `not_deletable`。
 * 副作用：把输出行置为 `deleted` 并追加一条输出删除事件；不删媒体字节，界面上没有撤销入口。
 * 薄适配：{@link deleteGenerationOutput} 的薄适配层，只把失败 kind 映射成 HTTP 状态。
 */
export async function DELETE(_req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { outputId } = await ctx.params;
  const { db } = serverContext();
  const result = deleteGenerationOutput(db, userId, outputId);
  if (!result.ok) {
    const status = result.kind === "not_found" ? 404 : 409;
    return NextResponse.json({ error: result.kind }, { status });
  }

  return NextResponse.json({ deleted: true });
}
