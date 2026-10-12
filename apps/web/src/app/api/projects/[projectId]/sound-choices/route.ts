/**
 * 素材选择：场景「换一张床」、单集「换一首 / 不要配乐」，以及回到自动挑选。
 *
 * 数据通道：制作页音轨面板 → 本路由 → `projectSoundChoiceCommands`（`project_sound_choices` 的唯一写 owner）。
 * 隔离：`requireProject`；所选条目必须是本项目的 active 条目，且层与目标相符
 * （`scene_bed` ↔ ambient，`episode_music` ↔ music），别的项目的条目 404。
 * 输入：JSON，`action` 三选一，目标都带 `targetKind`、`targetKey`（场景键或剧集 id）与可选 `category`：
 * `set` 带 `entryId` 选定；`off` 显式关闭（只有配乐可以，场景床是混音下限，不允许）；`clear` 回到自动挑选。
 * 成功：`set` / `off` 返回 `{choice}`，`clear` 返回 `{cleared}`（本来就没有选择时为 false，同样成功）。
 * 错误：404 `not_found`；400 `invalid_input` / `invalid_relation`（条目已停用或层不符）/
 * `scene_bed_cannot_be_disabled`。
 */
import { serverContext } from "@/lib/server/context";
import {
  clearProjectSoundChoice,
  setProjectSoundChoice,
} from "@/lib/server/dataObjects/projectSoundChoiceCommands";
import { domainFailureResponse } from "@/lib/server/domainFailureResponse";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { ProjectSoundChoiceTarget, newId } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

const Target = z.object({
  targetKind: ProjectSoundChoiceTarget,
  targetKey: z.string().trim().min(1),
  category: z.string().optional(),
});

const Body = z.discriminatedUnion("action", [
  Target.extend({ action: z.literal("set"), entryId: z.string().min(1) }),
  Target.extend({ action: z.literal("off") }),
  Target.extend({ action: z.literal("clear") }),
]);

export async function PUT(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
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
  const context = {
    projectId,
    actor: "user" as const,
    source: "api" as const,
    operationId: newId("op"),
  };
  const body = parsed.data;
  const target = {
    targetKind: body.targetKind,
    targetKey: body.targetKey,
    ...(body.category !== undefined ? { category: body.category } : {}),
  };
  if (body.action === "clear") {
    const cleared = clearProjectSoundChoice(db, context, target);
    if (!cleared.ok) return domainFailureResponse(cleared);
    return NextResponse.json({ cleared: cleared.reused !== true });
  }
  if (body.action === "off" && body.targetKind === "scene_bed")
    return NextResponse.json({ error: "scene_bed_cannot_be_disabled" }, { status: 400 });
  const result = setProjectSoundChoice(db, context, {
    ...target,
    entryId: body.action === "set" ? body.entryId : null,
  });
  if (!result.ok) return domainFailureResponse(result);
  return NextResponse.json({ choice: result.value });
}
