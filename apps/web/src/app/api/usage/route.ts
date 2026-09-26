/**
 * 用量看板的数据源：项目、当前用户与全局三种口径共用一次聚合。
 *
 * 数据通道：`usage_records`（智能体对话、任务 worker、图片/视频/TTS 作业各落一行）→ `usageSummary`
 * → 本路由 → 用量看板。
 * 鉴权与隔离：三种口径各自判定——带 `projectId` 时按项目 owner（`requireProject`，他人的项目报 404
 * 而不是 403，不暴露存在性）；`scope=system` 只给系统管理员；两个都没给时是当前用户自己跨项目的
 * 汇总。没有「管理员顺带看某个用户明细」的口径。
 * 计量口径：token 是整数计数，`promptTokens` 已含 cache-read，`cacheWriteTokens` 是额外部分；`units`
 * 按服务计（image 张、video 秒、tts 字符）；`costUsd` 单位 USD，由价目表估算，估不出时计 0 但
 * `unknownCosts` 会计数——展示层必须按「未知」而不是 $0 处理（D-029）。
 * @see docs/designs/2026-09-11-api-billing-roles.md（D-007 全媒体账本、D-009 隔离与预留）
 */

import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { usageSummary } from "@/lib/server/usage";
import { NextResponse } from "next/server";

/**
 * 读一份用量汇总。
 *
 * 鉴权与隔离：`?projectId=` 要求当前用户是该项目的 owner（不可见报 404 `not_found`）；
 * `?scope=system` 要求系统管理员（未登录 401 `unauthorized`，非管理员 403 `forbidden`）；
 * 两个参数都没给时读当前用户自己的汇总（未登录 401 `unauthorized`）。
 * 输入：query `days` 非数字或 0 时按 90 天，其余夹到 1..365；`projectId` 与 `scope` 见上。
 * 成功三种口径都返回 `{ summary }`（`totals`/`daily`/`byService`/`byModel`）。
 * 聚合口径：带 owner 的汇总只统计该用户名下未删除项目里的用量行，`projectId` 为 null 的私域与系统级
 * 调用不在其中；全局口径没有任何过滤。`daily` 按 UTC 日切桶，`days` 也按 UTC 日往前推。
 * 无副作用。
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const projectId = url.searchParams.get("projectId") ?? undefined;
  const scope = url.searchParams.get("scope") ?? undefined;
  const days = Math.min(365, Math.max(1, Number(url.searchParams.get("days")) || 90));

  if (projectId) {
    const userId = await currentUserId();
    if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    const project = await requireProject(projectId);
    // 别人的项目连「存在」都不能暴露，所以归属检查失败映射成 404 而不是 403。
    if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
    const { db } = serverContext();
    return NextResponse.json({ summary: usageSummary(db, { projectId, days }) });
  }

  if (scope === "system") {
    const admin = await requireSystemAdmin();
    if (!admin.ok) return admin.response;
    const { db } = serverContext();
    return NextResponse.json({ summary: usageSummary(db, { days }) });
  }

  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { db } = serverContext();
  return NextResponse.json({ summary: usageSummary(db, { ownerId: userId, days }) });
}
