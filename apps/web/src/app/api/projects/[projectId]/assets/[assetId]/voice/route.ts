/**
 * 角色音色绑定：绑定 / 解绑 / 锁定 / 解锁（D-406），人工选定覆盖自动匹配的结果。
 *
 * 数据通道：资产页音色分区 → 本路由 → `assetCommands` 的四个音色命令；唯一性与锁定规则都在 owner 里
 * （一个音色只能属于项目内一个角色，且不能同时是旁白；锁定后换绑 / 解绑先要解锁）。
 * 隔离：`requireProject`；角色与音色都按 `projectId` 定位，别的项目的一律 404。
 * 输入：JSON `{action: "bind", profileId}` | `{action: "unbind"}` | `{action: "lock"}` | `{action: "unlock"}`。
 * 成功：`{asset: {id, voiceProfileId, locked, voiceBindState}}`；动作与现状一致时同样成功（幂等）。
 * 错误：404 `not_found`；400 `invalid_input`（含非角色资产）；409 `voice_profile_in_use` /
 * `voice_profile_not_ready` / `voice_locked` / `voice_not_bound`。
 * 副作用：只改角色资产的音色绑定列；解锁 / 换绑会让该角色已合成的台词按指纹过期，不在本路由里删除任何音频。
 */
import { serverContext } from "@/lib/server/context";
import {
  bindAssetVoiceProfile,
  setAssetVoiceLock,
  unbindAssetVoice,
} from "@/lib/server/dataObjects/assetCommands";
import { domainFailureResponse } from "@/lib/server/domainFailureResponse";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { newId } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; assetId: string }> };

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("bind"), profileId: z.string().min(1) }),
  z.object({ action: z.literal("unbind") }),
  z.object({ action: z.literal("lock") }),
  z.object({ action: z.literal("unlock") }),
]);

export async function PUT(req: Request, ctx: Params) {
  const { projectId, assetId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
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
  const body = parsed.data;
  const result =
    body.action === "bind"
      ? bindAssetVoiceProfile(db, context, assetId, body.profileId)
      : body.action === "unbind"
        ? unbindAssetVoice(db, context, assetId)
        : setAssetVoiceLock(db, context, assetId, body.action === "lock");
  if (!result.ok) return domainFailureResponse(result);
  const asset = result.value;
  return NextResponse.json({
    asset: {
      id: asset.id,
      voiceProfileId: asset.voiceProfileId,
      locked: asset.voiceLockedAt !== null,
      voiceBindState: asset.voiceBindState,
    },
  });
}
