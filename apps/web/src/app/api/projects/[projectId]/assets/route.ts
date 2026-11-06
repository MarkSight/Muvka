/**
 * 项目资产库入口：资产、衍生资产、分集关联与媒体候选的聚合读取，以及新建资产。
 *
 * 数据通道：`assets` / `derivedAssets` / `scriptEpisodeAssets` / `mediaCandidates` 四张表 → 本路由
 * → 资产库与画布；新建走 `assetCommands.createAsset`。
 * 隔离：`requireProject`；所有查询都带 `projectId`。
 * 边界：这里不调维护修复——`maintenanceAdapters.test.ts` 按源码文本断言普通项目路由里不得出现
 * 维护入口，修复由任务与启动期流程负责。
 * 不变量：`?view=summary` 只省掉 mediaCandidates，资产与关联行照常返回。
 */

import { serverContext } from "@/lib/server/context";
import { createAsset, linkEpisodeAsset } from "@/lib/server/dataObjects/assetCommands";
import { requireProject } from "@/lib/server/guard";
import {
  listCandidateDerivations,
  withMediaCandidateGateStatus,
} from "@/lib/server/mediaCandidates";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import {
  assets,
  derivedAssets,
  mediaCandidates,
  scriptEpisodeAssets,
  scriptEpisodes,
} from "@muvka/db";
import { newId } from "@muvka/shared";
import { AssetType } from "@muvka/shared";
import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 读资产库：默认返回整个项目的资产、衍生资产与媒体候选；带 `?scriptEpisodeId=` 时收窄到该分集。
 *
 * 鉴权与隔离：`requireProject`；每张表的查询都带 `projectId`。
 * 输入：query 三个开关——`scriptEpisodeId`（分集作用域）、`projectLibrary=1`（作用域扩成
 * 「显式挂载 ∪ 项目库默认可见」）、`view=summary`（省掉媒体候选）。
 * 成功：`{assets, derivedAssets, links, mediaCandidates}`（候选带 `gateStatus`，衍生候选另带 `derivation`）；`links` 始终只含显式挂载行，调用方据此把
 * 并集拆成「本集在用」与「项目库」两组。分集作用域下，`derivedAssets` 是显式挂载的衍生行加上本集基础
 * 资产的派生行。
 * 错误：项目不可见 404 `not_found`。
 * 副作用：无。不带 `projectLibrary` 时仍是旧的精确挂载语义（EpisodeAssetsPanel 行为不变）。
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const search = new URL(req.url).searchParams;
  const scriptEpisodeId = search.get("scriptEpisodeId");
  const projectLibrary = search.get("projectLibrary") === "1";
  const summary = search.get("view") === "summary";

  const { db } = serverContext();
  if (!scriptEpisodeId) {
    const baseAssets = db.select().from(assets).where(eq(assets.projectId, projectId)).all();
    const derived = db
      .select()
      .from(derivedAssets)
      .where(eq(derivedAssets.projectId, projectId))
      .all();
    const candidates = summary
      ? []
      : withCandidateDerivations(
          db,
          projectId,
          withMediaCandidateGateStatus(
            db,
            projectId,
            db.select().from(mediaCandidates).where(eq(mediaCandidates.projectId, projectId)).all(),
          ),
        );
    return NextResponse.json({
      assets: baseAssets,
      derivedAssets: derived,
      links: [],
      mediaCandidates: candidates,
    });
  }

  const links = db
    .select()
    .from(scriptEpisodeAssets)
    .where(
      and(
        eq(scriptEpisodeAssets.projectId, projectId),
        eq(scriptEpisodeAssets.scriptEpisodeId, scriptEpisodeId),
      ),
    )
    .all();
  const explicitBaseIds = links.filter((l) => l.assetKind === "asset").map((l) => l.assetId);
  const explicitDerivedIds = links
    .filter((l) => l.assetKind === "derived_asset")
    .map((l) => l.assetId);

  const baseIds = projectLibrary
    ? [
        ...new Set([
          ...explicitBaseIds,
          ...db
            .select({ id: assets.id })
            .from(assets)
            .where(and(eq(assets.projectId, projectId), eq(assets.projectDefaultVisible, true)))
            .all()
            .map((row) => row.id),
        ]),
      ]
    : explicitBaseIds;

  const baseAssets =
    baseIds.length > 0
      ? db
          .select()
          .from(assets)
          .where(and(eq(assets.projectId, projectId), inArray(assets.id, baseIds)))
          .all()
      : [];
  // 分集关联的衍生资产，加上本集基础资产派生出来的那些。
  const derived = db
    .select()
    .from(derivedAssets)
    .where(eq(derivedAssets.projectId, projectId))
    .all()
    .filter((d) => explicitDerivedIds.includes(d.id) || baseIds.includes(d.baseAssetId));
  const targetIds = [...baseAssets.map((asset) => asset.id), ...derived.map((asset) => asset.id)];
  const candidates =
    targetIds.length > 0
      ? withCandidateDerivations(
          db,
          projectId,
          withMediaCandidateGateStatus(
            db,
            projectId,
            db
              .select()
              .from(mediaCandidates)
              .where(
                and(
                  eq(mediaCandidates.projectId, projectId),
                  inArray(mediaCandidates.targetId, targetIds),
                ),
              )
              .all(),
          ),
        )
      : [];

  return NextResponse.json({
    assets: baseAssets,
    derivedAssets: derived,
    links,
    mediaCandidates: candidates,
  });
}

/**
 * 给衍生候选（精修、宫格、视角光影）附上血缘读模型 `derivation`；原生生成 / 上传的候选保持原样、不带该字段。
 * 一次批量读取，不逐候选往返。
 */
function withCandidateDerivations<Row extends { id: string }>(
  db: ReturnType<typeof serverContext>["db"],
  projectId: string,
  rows: readonly Row[],
) {
  const derivations = listCandidateDerivations(
    db,
    projectId,
    rows.map((row) => row.id),
  );
  return rows.map((row) => {
    const derivation = derivations.get(row.id);
    return derivation ? { ...row, derivation } : row;
  });
}

const CreateBody = z.object({
  type: AssetType,
  name: z.string().min(1),
  description: z.string().default(""),
  prompt: z.string().default(""),
  /** 可选：把新资产挂到这个分集上（画布建节点时用）。 */
  scriptEpisodeId: z.string().optional(),
});

/**
 * 新建一行资产，可选地挂到某个分集。
 *
 * 鉴权与隔离：`requireProject`；分集按 `projectId` 校验，查不到就跳过挂载，但新建本身照样成功。
 * 输入：body 由 `CreateBody` 校验：`type` 取 `AssetType`，`name` 非空，`scriptEpisodeId` 可选。
 * 成功：`{asset}`——本路由固定 200，不用 201。
 * 错误：body 不合法 400 `invalid_input`（带 `fields`）；owner 失败 400 `{error: code}`。
 * 副作用与幂等：写一行 `assets`；去重键是「项目 + type + name」，同名同类型复用已有行（响应里看不出
 * 新建还是复用）；分集挂载由 `linkEpisodeAsset` 按「分集 + 资产 + 种类」去重。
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
  const { scriptEpisodeId, ...fields } = parsed.data;
  const created = createAsset(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    fields,
  );
  if (!created.ok) return NextResponse.json({ error: created.code }, { status: 400 });
  const asset = created.value;

  if (scriptEpisodeId) {
    const episode = db
      .select({ id: scriptEpisodes.id })
      .from(scriptEpisodes)
      .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, scriptEpisodeId)))
      .get();
    if (episode) {
      linkEpisodeAsset(
        db,
        { projectId, actor: "user", source: "api", operationId: newId("op") },
        { scriptEpisodeId, assetId: asset.id, assetKind: "asset" },
      );
    }
  }
  return NextResponse.json({ asset });
}
