/**
 * 视频候选的采用入口（POST）：人工把某条成功的视频候选设为这条轨的当前成片。
 *
 * 为什么单独一条路由：`updateTrack` 对非任务 / 恢复来源换 `selectedCandidateId` 一律 `invalid_transition`
 * （守卫有意保留：人直接选候选没跑过连续性视觉门），页面 PATCH 因此必然失败，多候选轨道永远没有选中、
 * 导出会跳过。本路由沿用 D-066「人工批准」口径补上这条合法通道，不放开守卫：
 * 门已通过（`pass` / 人工批准过）直接采用；否则（含无冻结快照、无证据可查的旧候选）要求
 * `{confirmed: true, reason}`：有指纹的候选先把人工批准记进门运行，旧候选建不出门运行，
 * 只以 manual 依据（审核人 + 理由）经 `adoptTrackCandidate` 采用。
 *
 * 鉴权与隔离：`requireProject`；候选按 `projectId` + `trackId` 双重收窄，他项目 / 他轨的候选一律 404。
 * 审核人取会话用户，不读请求体。
 * 输入：body 为 `{confirmed?: boolean, reason?: string}`，`confirmed: true` 必须带非空 `reason`。
 * 输出：`{ track, gate, basis }`；错误：404 `not_found` / `candidate_not_found`；409
 * `visual_gate_confirmation_required`（门没过且没确认，附 `gate`）/ `candidate_visual_mismatch`（门判不一致，
 * 不能靠确认放行）/ `gate_decision_conflict`；400 `invalid_input` / `candidate_not_selectable` /
 * `candidate_not_decidable`；500 其余写入失败。
 * 副作用：确认时写一条人工批准的门决定；采用时写轨道的 `selectedCandidateId`，并把未成功的轨道推到成功。
 * 幂等：已是当前选中候选时直接 200，不再写任何记录。
 * @see docs/designs/2026-10-05-e2e-20集漫剧测试 D-066（人工批准）
 */
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import {
  createOrReuseDeliveryGateRun,
  recordManualDeliveryGateDecision,
} from "@/lib/server/dataObjects/deliveryGateCommands";
import {
  type TrackAdoptionBasis,
  adoptTrackCandidate,
} from "@/lib/server/dataObjects/trackCommands";
import { requireProject } from "@/lib/server/guard";
import { resolveMediaCandidateGateEvidence } from "@/lib/server/mediaCandidates";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { videoCandidates, videoTracks } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/** 请求体（`strict`）：确认与理由；`confirmed` 必须是严格布尔，理由留痕（500 字符上限）。 */
const Body = z
  .object({
    confirmed: z.boolean().optional(),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

type Params = { params: Promise<{ projectId: string; trackId: string; candidateId: string }> };

/** 采用一条视频候选；见文件头。 */
export async function POST(req: Request, ctx: Params) {
  const { projectId, trackId, candidateId } = await ctx.params;
  const project = await requireProject(projectId);
  const userId = project ? await currentUserId() : null;
  if (!project || !userId) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse((await readJsonBodyOrNull(req)) ?? {});
  if (!parsed.success || (parsed.data.confirmed === true && !parsed.data.reason)) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.success ? undefined : parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { db } = serverContext();
  const candidate = db
    .select()
    .from(videoCandidates)
    .where(
      and(
        eq(videoCandidates.projectId, projectId),
        eq(videoCandidates.trackId, trackId),
        eq(videoCandidates.id, candidateId),
      ),
    )
    .get();
  if (!candidate) return NextResponse.json({ error: "candidate_not_found" }, { status: 404 });
  if (candidate.state !== "succeeded" || !candidate.filePath)
    return NextResponse.json({ error: "candidate_not_selectable" }, { status: 400 });

  const track = db
    .select({ selectedCandidateId: videoTracks.selectedCandidateId })
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, trackId)))
    .get();
  if (track?.selectedCandidateId === candidate.id)
    return NextResponse.json({ track, gate: null, basis: { kind: "already_selected" } });

  const evidenceInput = {
    projectId,
    candidateKind: "video_candidate" as const,
    candidateId: candidate.id,
    filePath: candidate.filePath,
    generationSnapshotRef: candidate.generationSnapshotRef,
    inputFingerprint: candidate.inputFingerprint,
    legacyErrorReason: candidate.errorReason,
  };
  let gate = resolveMediaCandidateGateEvidence(db, evidenceInput);
  if (gate.status === "fail")
    return NextResponse.json(
      { error: "candidate_visual_mismatch", code: "candidate_visual_mismatch", gate },
      { status: 409 },
    );

  let basis: TrackAdoptionBasis;
  if (gate.status === "pass") {
    basis = { kind: "gate_pass" };
  } else if (gate.status === "manual" && gate.manual?.decision === "approve") {
    basis = {
      kind: "manual_gate_decision",
      reviewerId: gate.manual.reviewerId,
      reason: gate.manual.reason,
    };
  } else if (gate.status === "legacy_unverifiable" && gate.runId === null && !gate.stale) {
    // 旧候选没有冻结快照，建不出门运行（缺指纹）；与门未通过同样必须人工确认，
    // 人工依据（审核人 + 理由）经 adoptTrackCandidate 的 manual 依据带回响应，不伪造门运行。
    if (parsed.data.confirmed !== true)
      return NextResponse.json(
        {
          error: "visual_gate_confirmation_required",
          code: "visual_gate_confirmation_required",
          gate,
        },
        { status: 409 },
      );
    basis = {
      kind: "manual_gate_decision",
      reviewerId: userId,
      reason: parsed.data.reason as string,
    };
  } else {
    // 门没过：必须人工确认；确认就是对这份字节的人工批准，记进门运行后再采用。
    if (parsed.data.confirmed !== true)
      return NextResponse.json(
        {
          error: "visual_gate_confirmation_required",
          code: "visual_gate_confirmation_required",
          gate,
        },
        { status: 409 },
      );
    if (!gate.expectedFingerprint)
      return NextResponse.json({ error: "candidate_not_decidable", gate }, { status: 400 });
    const context = {
      projectId,
      actor: "user" as const,
      source: "api" as const,
      operationId: newId("op"),
    };
    let runId = gate.stale ? null : gate.runId;
    if (!runId) {
      const run = createOrReuseDeliveryGateRun(db, context, {
        candidateKind: "video_candidate",
        candidateId: candidate.id,
        policyVersion: gate.policyVersion,
        sourceFingerprint: gate.expectedFingerprint,
      });
      if (!run.ok)
        return NextResponse.json({ error: "gate_decision_failed", gate }, { status: 500 });
      runId = run.value.id;
    }
    const reason = parsed.data.reason as string;
    const decided = recordManualDeliveryGateDecision(db, context, runId, {
      decision: "approve",
      reviewerId: userId,
      reason,
    });
    if (!decided.ok)
      return NextResponse.json(
        {
          error:
            decided.code === "already_exists" ? "gate_decision_conflict" : "gate_decision_failed",
          gate,
        },
        { status: decided.code === "already_exists" ? 409 : 500 },
      );
    gate = resolveMediaCandidateGateEvidence(db, evidenceInput);
    basis = { kind: "manual_gate_decision", reviewerId: userId, reason };
  }

  const adopted = adoptTrackCandidate(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    trackId,
    candidate.id,
    basis,
  );
  if (!adopted.ok)
    return NextResponse.json(
      { error: adopted.code },
      { status: adopted.code === "not_found" ? 404 : 400 },
    );
  return NextResponse.json({ track: adopted.value, gate, basis });
}
