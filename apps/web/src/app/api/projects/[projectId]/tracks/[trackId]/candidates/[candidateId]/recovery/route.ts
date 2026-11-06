/**
 * 视频候选恢复动作入口（POST）：对「查询中断」的远端候选重查或放弃（D-1116）。
 *
 * 只有 `recoveryState = interrupted` 的候选允许动作：重查回到待轮询并清空失败计数，放弃落
 * `failed` / `abandoned`；供应商明确失败的终态不提供重查，重查也拿不到结果。
 * 鉴权与隔离：`requireProject`；候选按 `projectId` + `trackId` 双重收窄，他项目 / 他轨的候选一律 404。
 * 输入：`{ action: "recheck" | "abandon" }`（`strict`）。
 * 输出：200 `{ candidate }`；错误：404 `not_found` / `candidate_not_found`；400 `invalid_input`；
 * 409 `recovery_action_not_allowed`。
 * 副作用：写 `video_candidates`，并经 `publishProjectChanges` 推送轨道变更；不调用结算。
 * @see docs/designs/2026-11-05-画布与项目归档.md D-1116
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { publishProjectChanges } from "@/lib/server/projectChangeEvents";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import {
  abandonVideoCandidateRecovery,
  recheckVideoCandidateRecovery,
} from "@/lib/server/videoRemoteRecovery";
import { videoCandidates } from "@muvka/db";
import { projectChange } from "@muvka/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({ action: z.enum(["recheck", "abandon"]) }).strict();

type Params = { params: Promise<{ projectId: string; trackId: string; candidateId: string }> };

/** 重查或放弃一条中断的视频候选；见文件头。 */
export async function POST(req: Request, ctx: Params) {
  const { projectId, trackId, candidateId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { db } = serverContext();
  const owned = db
    .select({ id: videoCandidates.id })
    .from(videoCandidates)
    .where(
      and(
        eq(videoCandidates.projectId, projectId),
        eq(videoCandidates.trackId, trackId),
        eq(videoCandidates.id, candidateId),
      ),
    )
    .get();
  if (!owned) return NextResponse.json({ error: "candidate_not_found" }, { status: 404 });

  try {
    const candidate =
      parsed.data.action === "recheck"
        ? recheckVideoCandidateRecovery(db, { projectId, candidateId })
        : abandonVideoCandidateRecovery(db, { projectId, candidateId });
    publishProjectChanges({
      projectId,
      changes: [projectChange("video_tracks", { projectId, objectId: trackId })],
    });
    return NextResponse.json({ candidate });
  } catch (error) {
    if (error instanceof Error && error.message === "recovery_action_not_allowed") {
      return NextResponse.json({ error: "recovery_action_not_allowed" }, { status: 409 });
    }
    if (error instanceof Error && error.message === "candidate_not_found") {
      return NextResponse.json({ error: "candidate_not_found" }, { status: 404 });
    }
    throw error;
  }
}
