/**
 * 项目集合的读入口与新建入口，项目首页（`/projects`）消费它。
 *
 * 数据通道：`projects` 表 → `projectCommands.listUserProjects` / `createProject` → 本模块。
 * 隔离：两个 handler 都按当前登录用户过滤，不接受客户端传入的 userId。
 * 「建项目 + 首版计划」的一步创建在 `projects/create-with-plan/route.ts`，不在本模块。
 */
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { createProject, listUserProjects } from "@/lib/server/dataObjects/projectCommands";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { ProjectCreateSchema, newId } from "@markartland/shared";
import { NextResponse } from "next/server";

/**
 * 列出当前用户的项目，已删的与在回收站的分开回。
 *
 * 鉴权与隔离：`currentUserId`；未登录 401。
 * 输入：无。
 * 输出：`{ projects, trashedProjects }`——按 `deletedAt` 是否为 0 拆开；本项目域不提供分页。
 * 错误：401 `unauthorized`。
 * 副作用：无。
 */
export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { db } = serverContext();
  return NextResponse.json(listUserProjects(db, userId));
}

/**
 * 新建一个空项目（不带初始计划）。
 *
 * 鉴权与隔离：`currentUserId`，项目归属当前用户；未登录 401。
 * 输入：body 为 `ProjectCreateSchema`（`packages/shared`），`input` 里的 `userId` 由本层覆盖。
 * 输出：`{ project }`（HTTP 200），项目行为命令层补全默认值后的结果。
 * 错误：401 `unauthorized`；400 `invalid_input`（附 `fields`）；400 `invalid_project_type`
 * （`invalid_relation` 的对外说法：项目类型不在可创建场景里）。
 * 副作用：插入一行 `projects` 与骨架/策略两个脚本工作区；不建任务。
 */
export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = ProjectCreateSchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const result = createProject(
    db,
    { actor: "user", source: "api", operationId: newId("op") },
    { ...parsed.data, userId },
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.code === "invalid_relation" ? "invalid_project_type" : result.code },
      { status: 400 },
    );
  return NextResponse.json({ project: result.value });
}
