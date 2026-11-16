/**
 * 分集无限画布的空间布局：读（GET）与覆盖写（PUT）节点坐标和视口。
 *
 * 数据通道：画布页面 → 本路由 → `episodeProductionWorkspaces`（`kind` 为 `infinite_canvas`，
 * 一个分集一行）。
 * 边界：画布是资产/分镜/轨道等业务行之上的图视图，真正的业务行不在这里；拖拽建节点时业务行、join 行
 * 与画布坐标在画布命令层的事务里一起写，本文件只存空间布局。
 * 隔离：`requireProject`；再按项目校验分集存在，分集不可见一律 404。
 * 不变量：布局行按「项目 + 分集 + kind」定位，PUT 整体覆盖，不做差量合并；服务端专属键
 * （`SERVER_OWNED_LAYOUT_KEYS`，目前是备注 `notes`）除外：它们由备注命令写入，PUT 一律取当前行的值，
 * 客户端读到的旧快照不会把读取之后新建的备注冲掉。
 */

import { mergeServerOwnedLayout } from "@/lib/server/canvasNodes";
import { serverContext } from "@/lib/server/context";
import { saveEpisodeWorkspace } from "@/lib/server/dataObjects/documentCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { episodeProductionWorkspaces, scriptEpisodes } from "@muvka/db";
import { newId, now } from "@muvka/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/** 布局行在 `episodeProductionWorkspaces.kind` 上的取值。 */
const KIND = "infinite_canvas";

/**
 * 解析项目与分集：任一不可见返回 null，调用方一律回 404。
 *
 * 分集行必须存在且属于当前项目——布局不允许挂到别的项目的分集上。
 */
async function resolve(projectId: string, episodeId: string) {
  const project = await requireProject(projectId);
  if (!project) return null;
  const { db } = serverContext();
  const episode = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
    .get();
  return episode ? db : null;
}

/**
 * 读一个分集的画布布局。
 *
 * 鉴权与隔离：`requireProject` 加 `resolve` 的分集归属校验，两者任一不过都是 404。
 * 输入：无 query。
 * 成功：`{layout}`；从未保存过时是空对象，与「保存过但内容为空」不区分。
 * 错误：项目或分集不可见 404 `not_found`。
 * 副作用：无。
 */
export async function GET(
  _req: Request,
  ctx: { params: Promise<{ projectId: string; episodeId: string }> },
) {
  const { projectId, episodeId } = await ctx.params;
  const db = await resolve(projectId, episodeId);
  if (!db) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const row = db
    .select()
    .from(episodeProductionWorkspaces)
    .where(
      and(
        eq(episodeProductionWorkspaces.projectId, projectId),
        eq(episodeProductionWorkspaces.scriptEpisodeId, episodeId),
        eq(episodeProductionWorkspaces.kind, KIND),
      ),
    )
    .get();
  return NextResponse.json({ layout: (row?.structured as Record<string, unknown>) ?? {} });
}

/** 覆盖写的请求体：`layout` 是任意键值对象，内容由画布前端定义。 */
const PutBody = z.object({ layout: z.record(z.string(), z.unknown()) });

/**
 * 覆盖写一个分集的画布布局。
 *
 * 鉴权与隔离：与 GET 同一条 `resolve`，项目或分集不可见都是 404。
 * 输入：body 由 `PutBody` 校验。
 * 成功：`{ok: true}`。
 * 错误：body 不合法 400 `invalid_input`（带 `fields`）；owner 报并发冲突 409 `version_conflict`，
 * 其余 400 `{error: code}`。
 * 副作用与幂等：写一行 `episodeProductionWorkspaces`，整体覆盖布局（服务端专属键保留当前行的值），
 * 重复提交同一份布局是幂等的。`expectedVersion` 传的是同一请求里刚读到的版本，在同步 SQLite 上等于自比自，
 * 409 分支实际到不了；多实例/多进程下的并发语义未核实（见 findings）。
 */
export async function PUT(
  req: Request,
  ctx: { params: Promise<{ projectId: string; episodeId: string }> },
) {
  const { projectId, episodeId } = await ctx.params;
  const db = await resolve(projectId, episodeId);
  if (!db) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PutBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const current = db
    .select()
    .from(episodeProductionWorkspaces)
    .where(
      and(
        eq(episodeProductionWorkspaces.projectId, projectId),
        eq(episodeProductionWorkspaces.scriptEpisodeId, episodeId),
        eq(episodeProductionWorkspaces.kind, KIND),
      ),
    )
    .get();

  const result = saveEpisodeWorkspace(
    db,
    {
      projectId,
      actor: "user",
      source: "api",
      operationId: newId("op"),
      expectedVersion: current?.version,
    },
    {
      scriptEpisodeId: episodeId,
      kind: KIND,
      content: current?.content ?? "",
      structured: mergeServerOwnedLayout(
        current?.structured as Record<string, unknown> | undefined,
        parsed.data.layout,
      ),
    },
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.code },
      { status: result.code === "version_conflict" ? 409 : 400 },
    );
  return NextResponse.json({ ok: true });
}
