/**
 * 媒体候选的人工门禁决定入口（POST）：用户亲眼看过图后批准或驳回它的视觉门禁。
 *
 * 为什么单独一条路由：缺视觉模型或评估不可用时，候选的门证据停在 `unavailable`/`unchecked`，
 * 关键帧准入与选中都认「自动通过」或「未过期的人工批准」；这里是产生人工批准的唯一入口。
 * 本路由不做判断——门运行的建立、指纹绑定与幂等都在 `recordMediaCandidateGateDecision`。
 * 不选中候选：选中仍走同级的 `select` 路由。
 *
 * 鉴权：`requireProject`；候选按 `projectId` 收窄，他项目的候选一律 404。审核人取会话用户，
 * 不读请求体。
 * 输出：`{ candidate, gate }`；错误：404 `candidate_not_found`，409 `gate_decision_conflict`
 *（该门运行已有不同的人工决定），400 `candidate_not_decidable`/请求体不合法，500 其余写入失败。
 * @see docs/designs/2026-09-21-小说到连续剧视觉一致性闭环.md
 */
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { recordMediaCandidateGateDecision } from "@/lib/server/mediaCandidates";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

/** 请求体（`strict`）：决定与理由（留痕，必填，500 字符上限）。 */
const Body = z
  .object({
    decision: z.enum(["approve", "reject"]),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();

type Params = { params: Promise<{ projectId: string; candidateId: string }> };

/** 记录人工批准或驳回；见文件头。 */
export async function POST(req: Request, ctx: Params) {
  const { projectId, candidateId } = await ctx.params;
  const project = await requireProject(projectId);
  const userId = project ? await currentUserId() : null;
  if (!project || !userId) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { db } = serverContext();
  const result = recordMediaCandidateGateDecision(db, {
    projectId,
    candidateId,
    decision: parsed.data.decision,
    reviewerId: userId,
    reason: parsed.data.reason,
  });
  if ("error" in result) {
    const status =
      result.error === "candidate_not_found"
        ? 404
        : result.error === "gate_decision_conflict"
          ? 409
          : result.error === "candidate_not_decidable"
            ? 400
            : 500;
    return NextResponse.json(
      { error: result.error, code: result.error, gate: result.gate },
      { status },
    );
  }
  return NextResponse.json({ candidate: result.candidate, gate: result.gate });
}
