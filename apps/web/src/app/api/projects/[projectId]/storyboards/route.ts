/**
 * 分镜行集合入口：按分集读取分镜（含资产链接与媒体候选），或新增一行分镜。
 *
 * 数据通道：分镜表页 → 本路由 → `dataObjects/storyboardCommands.createStoryboard` 落行，然后由
 * `buildEpisodeTracks` 把新镜投到视频轨；读取侧直接查分镜、资产链接与候选三张表。
 * 边界：本层不做素材与生成状态修复，也没有任何维护性写库调用。
 * 不变量：新建分镜必须挂在本项目某个剧本分集上；轨投影在行落库后立刻跑一次，没有手动建轨步骤。
 * 鉴权与隔离：`requireProject`，三个查询都带 `projectId`。
 * 被 `apps/web/src/lib/server/dataObjects/maintenanceAdapters.test.ts` 按源码文本扫描：本文件不得出现
 * 维护适配器的调用（那些修复入口不属于普通项目路由）。
 */
import { serverContext } from "@/lib/server/context";
import { createStoryboard } from "@/lib/server/dataObjects/storyboardCommands";
import { requireProject } from "@/lib/server/guard";
import {
  listCandidateDerivations,
  withMediaCandidateGateStatus,
} from "@/lib/server/mediaCandidates";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { staleDialogueAudioIds } from "@/lib/server/storyboardDialogueAudio";
import { collectStoryboardPlanFindings } from "@/lib/server/storyboardPlanFindings";
import { buildEpisodeTracks } from "@/lib/server/trackBuild";
import { mediaCandidates, scriptEpisodes, storyboardAssets, storyboards } from "@muvka/db";
import { newId, now } from "@muvka/shared";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 读分镜行。
 *
 * 输入：query `scriptEpisodeId` 限定某一分集（不给则返回项目全部）；`view=summary` 只返回分镜行本身，
 * 跳过资产链接与媒体候选两个附加查询——无限画布页用它取每个镜头的缩略图路径，不需要附加表。
 * 输出：`{storyboards, storyboardAssets, mediaCandidates}`（候选带 `gateStatus`，衍生候选另带 `derivation`）；按集且非 summary 时另带 `planFindings`（规划警示，现算只读不落库）；summary 模式下后两个是空数组，不是省略字段。
 * 排序：分镜按 `episode`、`sceneNo`、`order` 升序；资产链接按自身 `order` 升序，媒体候选没有显式排序。
 * 错误：404 `not_found`。
 * 副作用：无。
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const url = new URL(req.url);
  const scriptEpisodeId = url.searchParams.get("scriptEpisodeId");
  const summary = url.searchParams.get("view") === "summary";

  const { db } = serverContext();
  const rows = db
    .select()
    .from(storyboards)
    .where(
      scriptEpisodeId
        ? and(
            eq(storyboards.projectId, projectId),
            eq(storyboards.scriptEpisodeId, scriptEpisodeId),
          )
        : eq(storyboards.projectId, projectId),
    )
    .orderBy(asc(storyboards.episode), asc(storyboards.sceneNo), asc(storyboards.order))
    .all();

  const assetLinks = summary
    ? []
    : rows.length > 0
      ? db
          .select()
          .from(storyboardAssets)
          .where(
            inArray(
              storyboardAssets.storyboardId,
              rows.map((r) => r.id),
            ),
          )
          .orderBy(asc(storyboardAssets.order))
          .all()
      : [];
  const gated =
    summary || rows.length === 0
      ? []
      : withMediaCandidateGateStatus(
          db,
          projectId,
          db
            .select()
            .from(mediaCandidates)
            .where(
              and(
                eq(mediaCandidates.projectId, projectId),
                eq(mediaCandidates.targetKind, "storyboard"),
                inArray(
                  mediaCandidates.targetId,
                  rows.map((r) => r.id),
                ),
              ),
            )
            .all(),
        );
  // 衍生候选（精修、宫格）附血缘读模型；原生候选保持原样。一次批量读取。
  const derivations = listCandidateDerivations(
    db,
    projectId,
    gated.map((row) => row.id),
  );
  const candidates = gated.map((row) => {
    const derivation = derivations.get(row.id);
    return derivation ? { ...row, derivation } : row;
  });

  const staleAudio = staleDialogueAudioIds(db, projectId, rows);
  return NextResponse.json({
    storyboards: rows.map((row) => ({ ...row, dialogueAudioStale: staleAudio.has(row.id) })),
    storyboardAssets: assetLinks,
    mediaCandidates: candidates,
    ...(scriptEpisodeId && !summary
      ? { planFindings: collectStoryboardPlanFindings(db, projectId, scriptEpisodeId) }
      : {}),
  });
}

/** 新建分镜体；`durationSec` 单位秒，缺省 3，`sceneNo` 缺省沿用同集最后一行的场号。 */
const CreateBody = z.object({
  scriptEpisodeId: z.string(),
  visualPrompt: z.string().default(""),
  durationSec: z.number().positive().default(3),
  sceneNo: z.number().int().nonnegative().optional(),
});

/**
 * 在某个分集末尾追加一行分镜。
 *
 * 鉴权与隔离：`requireProject`，并确认 `scriptEpisodeId` 属于本项目；分集不存在或跨项目返回 404
 * `episode_not_found`。
 * 输入：body 为上方 `CreateBody`（`durationSec` 单位秒）。
 * 输出：`{storyboard}`，新插入的整行。
 * 错误：404 `not_found`（项目不可见）、404 `episode_not_found`、400 `invalid_input`、400 `createStoryboard`
 * 的领域错误码。
 * 副作用：插入分镜行；随后立刻跑一次 `buildEpisodeTracks` 把新镜投影成视频轨（该调用可能同时建轨行），
 * 所以响应回来时轨道已是可用状态。
 * 幂等：没有幂等键，重复提交会各加一行——顺序取「当前同集最大 order 加一」。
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
  const { scriptEpisodeId, visualPrompt, durationSec, sceneNo } = parsed.data;

  const { db } = serverContext();
  const episode = db
    .select({ id: scriptEpisodes.id, episode: scriptEpisodes.episode })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, scriptEpisodeId)))
    .get();
  if (!episode) return NextResponse.json({ error: "episode_not_found" }, { status: 404 });

  const last = db
    .select({ order: storyboards.order, sceneNo: storyboards.sceneNo })
    .from(storyboards)
    .where(
      and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, scriptEpisodeId)),
    )
    .orderBy(desc(storyboards.order))
    .get();

  const timestamp = now();
  const created = createStoryboard(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    {
      id: newId("stb"),
      projectId,
      scriptEpisodeId,
      episode: episode.episode,
      sceneNo: sceneNo ?? last?.sceneNo ?? 1,
      order: (last?.order ?? -1) + 1,
      durationSec,
      visualPrompt,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  );
  if (!created.ok) return NextResponse.json({ error: created.code }, { status: 400 });
  // 新镜头立刻投影成视频轨，没有手动的「建轨」步骤。
  buildEpisodeTracks(db, projectId, scriptEpisodeId);
  return NextResponse.json({ storyboard: created.value });
}
