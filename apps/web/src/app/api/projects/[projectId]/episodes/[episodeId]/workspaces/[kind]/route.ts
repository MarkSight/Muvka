/**
 * 单集制作工作区：拍摄计划、资产清单、分镜表、分镜面板、视频轨五类文档，每「剧集 + kind」一行。
 *
 * 数据通道：制作页各面板 → 本路由 → `saveEpisodeWorkspace`（版本化文档命令）→
 * `episodeProductionWorkspaces`，覆盖前把旧内容追加进 `versionSnapshots`。
 * 边界：`kind` 用共享的 `ProductionWorkspaceKind` 校验；工作区内容的业务含义本路由不解释。
 * 不变量：唯一键是（项目, 剧集, kind）；覆盖已有内容必须带 `expectedVersion`。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 *   工作区写入必须留在 `documentCommands`。
 */
import { serverContext } from "@/lib/server/context";
import { type OperationContext, createOperationContext } from "@/lib/server/dataObjects/contracts";
import { saveEpisodeWorkspace } from "@/lib/server/dataObjects/documentCommands";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { episodeProductionWorkspaces, scriptEpisodes } from "@markartland/db";
import { ProductionWorkspaceKind } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; episodeId: string; kind: string }> };

/**
 * 读某集的某类制作工作区。
 *
 * 鉴权：`requireProject`；`kind` 不在共享枚举里返回 400 `unknown_workspace`；剧集不属于本项目
 * 返回 404 `not_found`。
 * 输出：`{ workspace }`；从未保存过时是 `null`，不是 404——「还没写过」和「不存在」在这里是两回事，
 * 前端按空态渲染。
 * 副作用：无；只读。
 */
export async function GET(_req: Request, ctx: Params) {
  const { projectId, episodeId, kind } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (!ProductionWorkspaceKind.safeParse(kind).success) {
    return NextResponse.json({ error: "unknown_workspace" }, { status: 400 });
  }

  const { db } = serverContext();
  const episode = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
    .get();
  if (!episode) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const row = db
    .select()
    .from(episodeProductionWorkspaces)
    .where(
      and(
        eq(episodeProductionWorkspaces.projectId, projectId),
        eq(episodeProductionWorkspaces.scriptEpisodeId, episodeId),
        eq(episodeProductionWorkspaces.kind, kind),
      ),
    )
    .get();
  return NextResponse.json({ workspace: row ?? null });
}

/**
 * 保存请求体：`content` 是工作区正文，`structured` 是可选的结构化载荷，`note` 随被覆盖的旧版本一起
 * 记进版本快照；`expectedVersion` 省略表示首次创建（或不做版本校验）。
 */
const PutBody = z.object({
  content: z.string(),
  structured: z.record(z.unknown()).optional(),
  note: z.string().default(""),
  expectedVersion: z.number().int().nonnegative().optional(),
});

/**
 * 保存某集的某类制作工作区。
 *
 * 鉴权：同 {@link GET}；命令层再校验剧集属于本项目。
 * 输入：`PutBody`。输出：`{ workspace, version, reused }`；内容没变化时 `reused: true`，
 * 不涨版本也不写快照。
 * 错误：400 `invalid_input`、404 `not_found`、409 `version_conflict`（`expectedVersion` 过期）、
 * 500 `operation_failed`。
 * 副作用：写工作区行；覆盖已有内容且旧内容非空时，先把旧版本追加进 `versionSnapshots`。
 */
export async function PUT(req: Request, ctx: Params) {
  const { projectId, episodeId, kind } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (!ProductionWorkspaceKind.safeParse(kind).success) {
    return NextResponse.json({ error: "unknown_workspace" }, { status: 400 });
  }

  const parsed = PutBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const context: OperationContext = createOperationContext({
    projectId,
    actor: "user",
    source: "api",
    operationId: `put-episode-workspace-${episodeId}-${kind}-${crypto.randomUUID()}`,
    ...(parsed.data.expectedVersion === undefined
      ? {}
      : { expectedVersion: parsed.data.expectedVersion }),
  });
  const result = saveEpisodeWorkspace(db, context, {
    scriptEpisodeId: episodeId,
    kind,
    content: parsed.data.content,
    ...(parsed.data.structured ? { structured: parsed.data.structured } : {}),
    note: parsed.data.note,
  });
  if (!result.ok) {
    return NextResponse.json(
      { error: result.code, message: result.message },
      { status: domainErrorStatus(result.code) },
    );
  }
  return NextResponse.json({
    workspace: result.value,
    version: result.version,
    reused: result.reused,
  });
}
