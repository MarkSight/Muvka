/**
 * 项目自身的读改删入口：读项目加导航场景、改可编辑字段、彻底删除。
 *
 * 数据通道：项目壳与设置页 → 本路由 → `dataObjects/projectCommands` → `projectDeletion` 的
 * 软删除与清除流程。
 * 边界：进回收站（软删除）不在本路由，走删除预览/移入回收站那组入口；这里只有不可逆的清除。
 * 不变量：写操作都要求已登录且项目属于当前用户；`requireProject` 的可见性判定与 owner 的归属判定
 * 是两道独立校验。
 */
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { purgeOwnedProject, updateProject } from "@/lib/server/dataObjects/projectCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { resolveProjectScenario } from "@/lib/server/scenarios";
import { newId } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string }> };

/**
 * 读项目行与它的导航场景。
 *
 * 输出：`{project, scenario}`。场景在服务端解析后一起返回，客户端导航直接用它，不重新实现
 * 「DB 覆盖 → 内置 → `comic_drama` 兜底」这段合并。
 * 错误：404 `not_found`（项目不可见）。
 * 副作用：无。
 */
export async function GET(_req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  // 场景由服务端解析好一起返回：DB 覆盖 → 内置 → comic_drama 兜底，客户端导航直接用。
  const scenario = resolveProjectScenario(serverContext().db, project.projectType);
  return NextResponse.json({ project, scenario });
}

/** 可编辑的项目字段；未给的键保持原值，`directorStyleId` 传 null 表示清空。 */
const PatchBody = z.object({
  name: z.string().min(1).optional(),
  intro: z.string().optional(),
  genre: z.string().optional(),
  artStyle: z.string().optional(),
  directorStyleId: z.string().nullable().optional(),
  episodeCount: z.number().int().positive().optional(),
  /** 单集时长，单位秒。 */
  episodeDurationSec: z.number().int().positive().optional(),
  videoRatio: z.string().optional(),
  imageQuality: z.string().optional(),
});

/**
 * 改项目的可编辑字段。
 *
 * 鉴权与隔离：`requireProject` 加当前登录用户；`updateProject` 按 `userId` + `deletedAt = 0` 复查，
 * 因此已进回收站的项目改不了。
 * 输入：body 为上方 `PatchBody`，字段全部可选。
 * 输出：`{project}`，更新后重新读出的整行。
 * 错误：401 `unauthorized`；404 `not_found`（项目不可见或不属于当前用户）；400 `invalid_input`。
 * 注意：`updateProject` 的 `operation_failed` 也被映射成 404，调用方拿到的状态码分不出这种情况。
 * 副作用：改项目行的可编辑列并刷新 `updatedAt`。
 * 幂等：所有字段都与现值相同时不写库，直接返回当前行。
 */
export async function PATCH(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PatchBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const result = updateProject(
    serverContext().db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    userId,
    projectId,
    parsed.data,
  );
  if (!result.ok) return NextResponse.json({ error: result.code }, { status: 404 });
  return NextResponse.json({ project: result.value });
}

/** 清除请求体；不给 `mediaKinds` 时按软删除时记下的种类清媒体文件。 */
const DeleteBody = z.object({
  mediaKinds: z.array(z.enum(["image", "video", "audio"])).optional(),
});

/**
 * 彻底清除项目：先取消任务与生产运行，再删业务行与本地媒体文件，不可逆。
 *
 * 鉴权与隔离：`requireProject` 传 `includeDeleted: true`（回收站里的项目也要能清除）加当前登录用户；
 * `purgeOwnedProject` 按 `userId` 复查归属，别人的项目返回 404。
 * 输入：body 为上方 `DeleteBody`，可以完全没有 body。
 * 输出：`{ok, releasedBytes, deletedFiles, failedFiles}`；字节单位为 bytes，远端 URL 与不存在的文件不计入。
 * 错误：401 `unauthorized`；404 `not_found`；400 `invalid_input`。
 * 副作用：取消项目任务、在事务里清生产运行与业务行，然后删本地文件；文件删除失败不回滚已删的业务行，
 * 失败清单在 `failedFiles` 里返回。
 * 幂等：重复调用是空操作（行与文件都不在了），仍返回 `ok: true`。
 */
export async function DELETE(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId, { includeDeleted: true });
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const body = await readJsonBodyOrNull(req);
  const parsed = DeleteBody.safeParse(body);
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db, taskCenter } = serverContext();
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const result = purgeOwnedProject(db, taskCenter, userId, projectId, parsed.data.mediaKinds);
  if (!result.ok) return NextResponse.json({ error: result.code }, { status: 404 });
  return NextResponse.json(result.value);
}
