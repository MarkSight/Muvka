/**
 * 画布连线的建立、断开与重排：分镜↔资产、视频轨↔分镜两类关联边。
 *
 * 数据通道：无限画布连线/断开/拖动排序 → 本路由 → `dataObjects` 的 storyboardCommands 与 trackCommands。
 * 写的是生产流程同款的 join 行（`storyboardAssets`、`videoTrackStoryboards`），不是只画在画布上的线；
 * 去重、顺序与反范式投影（`relatedAssetIds`）由命令层维护。
 * 边界：本路由不建业务行、不产任务、不写画布位置；资产是否存在由命令层校验。
 * 不变量：所有查询与写入都带 `projectId`；POST 追加在既有顺序末尾，改顺序只能走 PATCH。
 */
import { serverContext } from "@/lib/server/context";
import {
  linkStoryboardAsset,
  replaceStoryboardAssetRefs,
  unlinkStoryboardAsset,
} from "@/lib/server/dataObjects/storyboardCommands";
import { replaceTrackStoryboards } from "@/lib/server/dataObjects/trackCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import {
  assets,
  derivedAssets,
  storyboardAssets,
  storyboards,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 建边请求体：`storyboard_asset` 把资产挂到分镜，`track_storyboard` 把分镜挂到视频轨尾部。
 * `assetKind` 区分基础资产与衍生资产，决定查哪张表。
 */
const Body = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("storyboard_asset"),
    storyboardId: z.string(),
    assetId: z.string(),
    assetKind: z.enum(["asset", "derived_asset"]).default("asset"),
  }),
  z.object({
    type: z.literal("track_storyboard"),
    videoTrackId: z.string(),
    storyboardId: z.string(),
  }),
]);

/** 断边请求体；形状与 {@link Body} 相同，分镜↔资产或轨↔分镜。 */
const DeleteBody = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("storyboard_asset"),
    storyboardId: z.string(),
    assetId: z.string(),
    assetKind: z.enum(["asset", "derived_asset"]).default("asset"),
  }),
  z.object({
    type: z.literal("track_storyboard"),
    videoTrackId: z.string(),
    storyboardId: z.string(),
  }),
]);

/** 覆盖分镜的资产引用与顺序；`refs` 的数组顺序就是新的参考图顺序。 */
const PatchBody = z.object({
  type: z.literal("storyboard_asset_order"),
  storyboardId: z.string(),
  refs: z.array(
    z.object({
      assetId: z.string(),
      assetKind: z.enum(["asset", "derived_asset"]).default("asset"),
    }),
  ),
});

/** 资产 id 是否属于本项目；只读校验，本文件已无调用方。 */
function hasAsset(db: ReturnType<typeof serverContext>["db"], projectId: string, assetId: string) {
  return Boolean(
    db
      .select({ id: assets.id })
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.id, assetId)))
      .get(),
  );
}

/** 衍生资产 id 是否属于本项目；只读校验，本文件已无调用方。 */
function hasDerivedAsset(
  db: ReturnType<typeof serverContext>["db"],
  projectId: string,
  assetId: string,
) {
  return Boolean(
    db
      .select({ id: derivedAssets.id })
      .from(derivedAssets)
      .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, assetId)))
      .get(),
  );
}

/** 按 `assetKind` 分派到基础资产或衍生资产的归属校验。 */
function hasReferencedAsset(
  db: ReturnType<typeof serverContext>["db"],
  projectId: string,
  assetId: string,
  assetKind: "asset" | "derived_asset",
) {
  return assetKind === "derived_asset"
    ? hasDerivedAsset(db, projectId, assetId)
    : hasAsset(db, projectId, assetId);
}

/**
 * 建一条画布关联边。
 *
 * 鉴权：`requireProject`；分镜↔资产交给 `linkStoryboardAsset`（命令层校验分镜与资产同属本项目），
 * 轨↔分镜先按项目校验视频轨与分镜，再把分镜 id 追加到该轨已有顺序的末尾。
 * 输入：`Body`；输出：成功 `{ ok: true }`。
 * 错误：404 `not_found`（项目、轨或分镜不属于本项目）、400 命令层的领域错误 code。
 * 副作用：重写该分镜/轨的 join 行与反范式引用列表；轨属于某集时命令层会顺带打一个修订快照。
 * 幂等：是——重复的关系由命令层去重，结果仍是成功，不会写第二条 join 行。
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { db } = serverContext();
  const data = parsed.data;

  if (data.type === "storyboard_asset") {
    const result = linkStoryboardAsset(
      db,
      { projectId, actor: "user", source: "canvas", operationId: newId("op") },
      data.storyboardId,
      { assetId: data.assetId, assetKind: data.assetKind },
    );
    if (!result.ok)
      return NextResponse.json(
        { error: result.code },
        { status: result.code === "not_found" ? 404 : 400 },
      );
    return NextResponse.json({ ok: true });
  }

  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, data.videoTrackId)))
    .get();
  if (!track) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const board = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, data.storyboardId)))
    .get();
  if (!board) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const currentIds = db
    .select({ storyboardId: videoTrackStoryboards.storyboardId })
    .from(videoTrackStoryboards)
    .where(eq(videoTrackStoryboards.videoTrackId, data.videoTrackId))
    .orderBy(videoTrackStoryboards.order)
    .all()
    .map((row) => row.storyboardId);
  const result = replaceTrackStoryboards(
    db,
    { projectId, actor: "user", source: "canvas", operationId: newId("op") },
    data.videoTrackId,
    [...currentIds, data.storyboardId],
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.code },
      { status: result.code === "not_found" ? 404 : 400 },
    );
  return NextResponse.json({ ok: true });
}

/**
 * 断开一条画布关联边，连的什么就断什么。
 *
 * 鉴权与输入：同 {@link POST}，请求体用 `DeleteBody`。
 * 输出：成功 `{ ok: true }`；错误：404 `not_found`、400 领域错误 code。
 * 副作用：重写 join 行与反范式引用列表；边本来就不存在时按成功处理（命令层只是重写一遍）。
 */
export async function DELETE(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = DeleteBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { db } = serverContext();
  const data = parsed.data;

  if (data.type === "storyboard_asset") {
    const result = unlinkStoryboardAsset(
      db,
      { projectId, actor: "user", source: "canvas", operationId: newId("op") },
      data.storyboardId,
      { assetId: data.assetId, assetKind: data.assetKind },
    );
    if (!result.ok)
      return NextResponse.json(
        { error: result.code },
        { status: result.code === "not_found" ? 404 : 400 },
      );
    return NextResponse.json({ ok: true });
  }

  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, data.videoTrackId)))
    .get();
  if (!track) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const remaining = db
    .select({ storyboardId: videoTrackStoryboards.storyboardId })
    .from(videoTrackStoryboards)
    .where(eq(videoTrackStoryboards.videoTrackId, data.videoTrackId))
    .orderBy(videoTrackStoryboards.order)
    .all()
    .map((row) => row.storyboardId)
    .filter((id) => id !== data.storyboardId);
  const result = replaceTrackStoryboards(
    db,
    { projectId, actor: "user", source: "canvas", operationId: newId("op") },
    data.videoTrackId,
    remaining,
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.code },
      { status: result.code === "not_found" ? 404 : 400 },
    );
  return NextResponse.json({ ok: true });
}

/**
 * 整体替换分镜的资产引用，`refs` 的顺序即参考图顺序（画布拖动排序用）。
 *
 * 鉴权与隔离：`requireProject`；命令层对每个引用逐个校验资产与分镜的项目归属。
 * 输入：`PatchBody`；输出：成功 `{ ok: true }`。
 * 错误：404 `not_found`、400 `invalid_input`/`invalid_relation`（引用不合法）。
 * 副作用：删除并重建该分镜的 join 行，重写 `relatedAssetIds`。
 */
export async function PATCH(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PatchBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { db } = serverContext();
  const data = parsed.data;
  const result = replaceStoryboardAssetRefs(
    db,
    { projectId, actor: "user", source: "canvas", operationId: newId("op") },
    data.storyboardId,
    data.refs,
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.code },
      { status: result.code === "not_found" ? 404 : 400 },
    );
  return NextResponse.json({ ok: true });
}
