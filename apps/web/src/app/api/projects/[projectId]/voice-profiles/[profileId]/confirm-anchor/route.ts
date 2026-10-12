/**
 * 选定音色：把草稿音色最近一条合格的待选锚点落成媒体版本并让它就绪，可同时绑到角色、停用同批其他草稿。
 *
 * 数据通道：试听卡「用这个」→ 本路由 → `confirmVoiceProfileAnchor`（定锚点）→ `bindAssetVoiceProfile`（绑定）
 * → `retireVoiceProfile`（同批其他草稿）。每一步写入都在各自的 owner 命令内，本层只编排顺序。
 * 隔离：`requireProject`；音色、角色都按 `projectId` 定位，别的项目的一律 404。
 * 输入：可选 JSON `{assetId?, retireSiblingIds?}`。`retireSiblingIds` 只对本项目内仍是草稿的音色生效，
 * 已就绪 / 已停用 / 不存在的 id 静默跳过（客户端不能借它停用已在用的音色）。
 * 顺序与失败：先预检目标角色（存在、是角色、未锁定），再定锚点，再绑定，最后停用同批；预检失败什么都不改。
 * 定锚点之后的失败（例如并发下音色被占用）返回对应错误，音色已就绪、仍可从音色库选用。
 * 成功：`{profile, asset?}`。错误：404 `not_found` / `voice_anchor_missing`；400 `invalid_input` 及锚点质检码
 * （`voice_sample_too_short` 等）；409 `voice_locked` / `voice_profile_in_use`。
 */
import { serverContext } from "@/lib/server/context";
import { bindAssetVoiceProfile } from "@/lib/server/dataObjects/assetCommands";
import { getVoiceProfile, retireVoiceProfile } from "@/lib/server/dataObjects/voiceProfileCommands";
import { domainFailureResponse } from "@/lib/server/domainFailureResponse";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { confirmVoiceProfileAnchor } from "@/lib/server/voiceProfileRuntime";
import { assets } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; profileId: string }> };

/** 单次最多停用的同批草稿数：设计稿候选数 1～4，留出余量。 */
const SIBLING_MAX = 16;

const Body = z.object({
  assetId: z.string().min(1).optional(),
  retireSiblingIds: z.array(z.string().min(1)).max(SIBLING_MAX).optional(),
});

export async function POST(req: Request, ctx: Params) {
  const { projectId, profileId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse((await readJsonBodyOrNull(req)) ?? {});
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const context = {
    projectId,
    actor: "user" as const,
    source: "api" as const,
    operationId: newId("op"),
  };
  const existing = getVoiceProfile(db, context, profileId);
  if (!existing.ok) return domainFailureResponse(existing);

  const { assetId, retireSiblingIds = [] } = parsed.data;
  if (assetId) {
    const asset = db
      .select({ type: assets.type, voiceLockedAt: assets.voiceLockedAt })
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.id, assetId)))
      .get();
    if (!asset) return NextResponse.json({ error: "not_found" }, { status: 404 });
    if (asset.type !== "character")
      return NextResponse.json({ error: "invalid_input" }, { status: 400 });
    if (asset.voiceLockedAt !== null)
      return NextResponse.json({ error: "voice_locked" }, { status: 409 });
  }

  const confirmed = confirmVoiceProfileAnchor(db, context, profileId);
  if (!confirmed.ok) return domainFailureResponse(confirmed);

  let boundAsset: unknown;
  if (assetId) {
    const bound = bindAssetVoiceProfile(db, context, assetId, profileId);
    if (!bound.ok) return domainFailureResponse(bound);
    boundAsset = bound.value;
  }
  for (const siblingId of new Set(retireSiblingIds)) {
    if (siblingId === profileId) continue;
    const sibling = getVoiceProfile(db, context, siblingId);
    if (sibling.ok && sibling.value.state === "draft") retireVoiceProfile(db, context, siblingId);
  }
  return NextResponse.json({
    profile: confirmed.value,
    ...(boundAsset ? { asset: boundAsset } : {}),
  });
}
