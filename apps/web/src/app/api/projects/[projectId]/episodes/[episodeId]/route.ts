/**
 * 单集剧本的读、改、删：正文与集号的保存走版本化文档命令，删除走剧集命令。
 *
 * 数据通道：剧本页与剧集列表 → 本路由 → `saveScriptEpisode` / `deleteScriptEpisodes`；
 * 保存前把被覆盖的旧版本追加进 `versionSnapshots`。
 * 边界：本路由只做鉴权、schema 校验与错误码翻译；版本比较、连续性默认值、删除级联都在命令层。
 * 不变量：改已有集必须带 `expectedVersion`，内容没变按幂等复用返回；删除只删本项目的行。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 *   脚本剧集的写入必须留在 `documentCommands`，本文件不得直接写表。
 */
import { serverContext } from "@/lib/server/context";
import { saveScriptEpisode } from "@/lib/server/dataObjects/documentCommands";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { deleteScriptEpisodes } from "@/lib/server/dataObjects/scriptEpisodeCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { scriptEpisodes } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; episodeId: string }> };

/** 按项目 + 集 id 读剧集行；查询带 `projectId`，别人的项目 id 查不到。 */
function getEpisode(projectId: string, episodeId: string) {
  const { db } = serverContext();
  return db
    .select()
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
    .get();
}

/**
 * 读一集的完整行（含正文与 `structured`）。
 *
 * 鉴权：`requireProject`，项目不可见 404；剧集不属于本项目同样 404。
 * 输出：`{ episode }`，直接给整行，不做投影。只读。
 */
export async function GET(_req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const episode = getEpisode(projectId, episodeId);
  if (!episode) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({ episode });
}

/**
 * 保存请求体：`episode`/`name`/`content` 缺省表示保持原值，`structured` 不接受从这里改（沿用库里的值）。
 * `expectedVersion` 必填，是乐观并发守卫。
 */
const PutBody = z.object({
  episode: z.number().int().positive().optional(),
  name: z.string().optional(),
  content: z.string().optional(),
  note: z.string().default(""),
  expectedVersion: z.number().int().nonnegative(),
});

/**
 * 保存一集剧本的正文与集号。
 *
 * 鉴权：`requireProject` 与剧集归属都先查一遍，任一不过 404。
 * 输入：`PutBody`；未给的字段用库里当前值补齐，`structured` 原样保留。
 * 输出：`{ episode }`，保存后的行。
 * 错误：按 `domainErrorStatus` 映射——400 `invalid_input`、404 `not_found`、409 `version_conflict`。
 * 副作用：写 `scriptEpisodes` 并在覆盖前把旧内容追加进 `versionSnapshots`；内容与结构化字段都没变时
 * 按幂等复用返回，不涨版本也不写快照。这里只写文档自己的版本快照，不推进单集修订头——修订头由
 * `snapshotEpisodeBeforeMutation` 的调用方（revisions 路由、分镜/轨道写入）推进。
 */
export async function PUT(req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const current = getEpisode(projectId, episodeId);
  if (!current) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PutBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const result = saveScriptEpisode(
    db,
    {
      projectId,
      actor: "user",
      source: "api",
      operationId: newId("op"),
      expectedVersion: parsed.data.expectedVersion,
    },
    {
      id: current.id,
      episode: parsed.data.episode ?? current.episode,
      name: parsed.data.name ?? current.name,
      content: parsed.data.content ?? current.content,
      structured: current.structured,
      note: parsed.data.note,
    },
  );
  if (!result.ok) {
    return NextResponse.json({ error: result.code }, { status: domainErrorStatus(result.code) });
  }
  return NextResponse.json({ episode: result.value });
}

/**
 * 删除一集剧本及其从属数据。
 *
 * 鉴权：`requireProject` 与剧集归属都先查一遍，任一不过 404。
 * 输出：`{ ok: true }`；错误按 `domainErrorStatus` 映射。
 * 副作用：该集的制作工作区与资产关联行一并删除；分镜与视频轨只是被摘掉 `scriptEpisodeId`
 * （detach 而不是销毁），它们生成的媒体不跟着这一集消失。
 */
export async function DELETE(_req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const current = getEpisode(projectId, episodeId);
  if (!current) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db } = serverContext();
  const result = deleteScriptEpisodes(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    [episodeId],
  );
  if (!result.ok) {
    return NextResponse.json({ error: result.code }, { status: domainErrorStatus(result.code) });
  }
  return NextResponse.json({ ok: true });
}
