/**
 * 单条视频轨的编辑与删除入口，制作页的轨道面板用它保存提示词/时长和删除废轨。
 *
 * 边界：本层不直接写库，写入委托 `lib/server/dataObjects/trackCommands.ts` 的 `updateTrack` /
 * `deleteTracks`；删除会把该轨的候选、分镜归属与音频引用一并清掉。
 * 被 `apps/web/src/lib/server/mediaMutationArchitecture.test.ts` 按源码文本扫描：删除必须经
 * `deleteTracks`，不走其它删除路径。
 */
import { serverContext } from "@/lib/server/context";
import { deleteTracks, updateTrack } from "@/lib/server/dataObjects/trackCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { newId } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; trackId: string }> };

const PatchBody = z.object({
  prompt: z.string().optional(),
  /** 片段时长，单位秒，按 provider 计费口径（不是帧数）。 */
  durationSec: z.number().positive().optional(),
  /** null = 回落到项目视频默认模型。 */
  model: z.string().nullable().optional(),
  /** null = 没指定候选；下载时可能回退到唯一成功的那个。 */
  selectedCandidateId: z.string().nullable().optional(),
  order: z.number().int().nonnegative().optional(),
});

/**
 * 修改一条视频轨的提示词、时长、模型、选中候选或排序。
 *
 * 鉴权与隔离：`requireProject`，目标轨再由 `updateTrack` 按 `projectId` 复查，别家项目的 id 得到 404。
 * 输入：body 为 `PatchBody`（本文件内定义，不导出）。
 * 输出：`{ track }` 为更新后的整行。
 * 错误：404 `not_found`；400 `invalid_input`（body 不合法，附 `fields`）或 `updateTrack` 的领域错误
 * （含 `invalid_transition`：API 来源不得直接改选中候选，改选必须走连续性视觉闸门）。
 * 副作用：只改这一行；不建任务，也不取消任务。
 */
export async function PATCH(req: Request, ctx: Params) {
  const { projectId, trackId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PatchBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const result = updateTrack(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    trackId,
    parsed.data,
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.code },
      { status: result.code === "not_found" ? 404 : 400 },
    );
  return NextResponse.json({ track: result.value });
}

/**
 * 删除一条视频轨，连带它的候选、分镜归属、引用与音频引用。
 *
 * 鉴权与隔离：`requireProject`；`deleteTracks` 内部只按 `projectId` 命中行，并先取消该轨的活动任务
 * （走 `taskCenter`）。
 * 输出：`{ ok: true, count }`，`count` 是实际删掉的行数。
 * 幂等：轨不存在（或不属于本项目）时 `count` 为 0 且仍返回 200，重放安全。
 */
export async function DELETE(_req: Request, ctx: Params) {
  const { projectId, trackId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db, taskCenter } = serverContext();
  const result = deleteTracks(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    [trackId],
    taskCenter,
  );
  if (!result.ok) return NextResponse.json({ error: result.code }, { status: 400 });
  return NextResponse.json({ ok: true, count: result.value.count });
}
