/**
 * 剧本剧集列表与新建：列表只给摘要，正文走单集路由。
 *
 * 数据通道：剧本页与集数选择器 → 本路由 → `scriptEpisodes`（写入经 `saveScriptEpisode`）。
 * 边界：本路由不做版本控制（新建没有旧版本），也不管工作区内容与连续性——它们由命令层按项目场景补默认值。
 * 不变量：列表按集号升序、同集号按创建时间排；新建的集号解析顺序是显式 `episode` → 名称里的编号 →
 * 未使用的最小正集号。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 *   剧集写入必须留在 `documentCommands`。
 */
import { serverContext } from "@/lib/server/context";
import { saveScriptEpisode } from "@/lib/server/dataObjects/documentCommands";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { scriptEpisodes } from "@markartland/db";
import { newId, nextAvailableEpisode, parseEpisodeNumber } from "@markartland/shared";
import { asc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 列出本项目的剧本剧集（摘要，不含 `content`）。
 *
 * 鉴权：`requireProject`，不可见即 404；查询带 `projectId`。
 * 输出：`{ episodes }`，含集号、名称、抽取状态与版本号，按集号升序；只读。
 */
export async function GET(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db } = serverContext();
  const rows = db
    .select({
      id: scriptEpisodes.id,
      episode: scriptEpisodes.episode,
      name: scriptEpisodes.name,
      extractState: scriptEpisodes.extractState,
      errorReason: scriptEpisodes.errorReason,
      version: scriptEpisodes.version,
      createdAt: scriptEpisodes.createdAt,
      updatedAt: scriptEpisodes.updatedAt,
    })
    .from(scriptEpisodes)
    .where(eq(scriptEpisodes.projectId, projectId))
    .orderBy(asc(scriptEpisodes.episode), asc(scriptEpisodes.createdAt))
    .all();
  return NextResponse.json({ episodes: rows });
}

/** 新建剧集请求体：三个字段都可省略；`episode` 是期望集号，`name`/`content` 缺省为空。 */
const CreateBody = z.object({
  episode: z.number().int().positive().optional(),
  name: z.string().default(""),
  content: z.string().default(""),
});

/**
 * 新建一集剧本。
 *
 * 鉴权：`requireProject`；项目参数只用于隔离与场景默认值。
 * 输入：`CreateBody`。集号取 `episode`，没有就从 `name` 里解析，再没有就取未使用的最小正集号；
 * 名称为空时按 `EP` + 未使用的最小正集号（两位补零）生成，与上面解析出的集号不一定相同。
 * 输出：`{ episode }`，新建的整行。
 * 错误：400 `invalid_input`、404 `not_found`、409 `already_exists`（命令层唯一约束）。
 * 副作用：新增一集（版本从 0 起），连续性设置按项目场景的默认值写入。
 * 幂等：不幂等，每次调用都会新建一行。
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = CreateBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const siblings = db
    .select({ episode: scriptEpisodes.episode })
    .from(scriptEpisodes)
    .where(eq(scriptEpisodes.projectId, projectId))
    .all();
  const nextEpisode = nextAvailableEpisode(siblings.map((row) => row.episode));
  const result = saveScriptEpisode(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    {
      id: newId("sep"),
      episode: parsed.data.episode ?? parseEpisodeNumber(parsed.data.name) ?? nextEpisode,
      name: parsed.data.name || `EP${String(nextEpisode).padStart(2, "0")}`,
      content: parsed.data.content,
    },
  );
  if (!result.ok) {
    return NextResponse.json({ error: result.code }, { status: domainErrorStatus(result.code) });
  }
  return NextResponse.json({ episode: result.value });
}
