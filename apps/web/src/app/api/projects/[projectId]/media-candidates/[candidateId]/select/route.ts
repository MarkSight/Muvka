/**
 * 媒体候选的显式确认选中入口（POST）：把用户对「门没过」候选的决定带回服务端。
 *
 * `selectMediaCandidate` 只接受带严格确认的 `warn`/`unavailable` 候选；同级的 PATCH 路由不带确认，
 * 所以需要用这条路由承载人工决定（严格布尔 + 记录 actor/reason），并提供替换既有选中项时的乐观并发
 * 守卫。本路由自己不做判断——选中 owner 会重新核对门指纹。
 *
 * 鉴权：`requireProject`；候选与目标行都按 `projectId` 收窄。
 * 输出：`{ candidate, gate, provenance }`；错误：404 `candidate_not_found`，409
 * `selected_candidate_conflict`/`visual_gate_confirmation_required`/`candidate_visual_mismatch`，
 * 其余选中失败 400。冲突类错误一并回 `code` 与 `gate`，前端据此提示是门的问题还是并发替换。
 * @see docs/designs/2026-09-21-小说到连续剧视觉一致性闭环.md（D-010 乐观并发守卫）
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { selectMediaCandidate } from "@/lib/server/mediaCandidates";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 确认请求体（`strict`）。`confirmed` 必须是严格布尔——字符串 `true` 不算确认；
 * `actor`/`reason` 是人工决定的留痕（各 200/500 字符上限）；`expectedSelectedCandidateId` 是乐观并发
 * 守卫，只在该值等于当前选中候选（含 null）时才允许替换。
 */
const Body = z
  .object({
    // 严格布尔：字符串 "true" 不算确认。
    confirmed: z.boolean(),
    actor: z.string().trim().min(1).max(200),
    reason: z.string().trim().min(1).max(500),
    expectedSelectedCandidateId: z.string().trim().min(1).nullable().optional(),
  })
  .strict();

type Params = { params: Promise<{ projectId: string; candidateId: string }> };

/**
 * 带人工确认地选中一个候选。
 *
 * 鉴权：`requireProject`，不可见即 404。
 * 输入：`Body`。
 * 输出：`{ candidate, gate, provenance }`——`provenance` 说明这次选中凭什么成立。
 * 错误：404 `candidate_not_found`；409 门需确认/视觉不一致/并发替换冲突；400 其余（候选不可选、
 * 请求体不合法）。
 * 副作用：与 PATCH 相同（取消同目标其它选中、写选中、投影路径），另外把这次确认写进选中依据。
 * 幂等：当前已选中同一候选时直接按 `already_selected` 返回，不改状态。
 */
export async function POST(req: Request, ctx: Params) {
  const { projectId, candidateId } = await ctx.params;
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
  const result = selectMediaCandidate(db, {
    projectId,
    candidateId,
    confirmation: {
      confirmed: parsed.data.confirmed,
      actor: parsed.data.actor,
      reason: parsed.data.reason,
    },
    ...(parsed.data.expectedSelectedCandidateId !== undefined
      ? { expectedSelectedCandidateId: parsed.data.expectedSelectedCandidateId }
      : {}),
  });
  if ("error" in result) {
    const status =
      result.error === "candidate_not_found"
        ? 404
        : result.error === "selected_candidate_conflict" ||
            result.error === "visual_gate_confirmation_required" ||
            result.error === "candidate_visual_mismatch"
          ? 409
          : 400;
    return NextResponse.json(
      { error: result.error, code: result.error, gate: result.gate },
      { status },
    );
  }
  return NextResponse.json({
    candidate: result.candidate,
    gate: result.gate,
    provenance: result.provenance,
  });
}
