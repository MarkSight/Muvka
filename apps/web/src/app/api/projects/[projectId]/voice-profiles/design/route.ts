/**
 * 音色设计入口：给一个角色排队 `voice_design` 任务，由 worker 合成若干试听候选。
 *
 * 数据通道：设计对话框 → 本路由 → `TaskCenter.createOrReuseActive` → `runVoiceDesign`；候选 profile、
 * 试听字节都由 worker 产出，本层不写行。用户听完后走 `confirm-anchor` 选定。
 * 隔离：`requireProject`；角色资产按 `projectId + assetId` 定位，别的项目的资产 404，非角色资产 400。
 * 模型：`model` 由对话框显式给出（只列支持 `design` 模式的已启用模型），这里不套任何隐式默认；
 * 模型是否支持 `design` 在 worker 内请求前校验（`tts_mode_unsupported`）。
 * 成功：标准任务提交结构（`taskIds` / `createdTaskIds` / `reusedTaskIds` / `deduped`）。
 * 错误：404 `not_found`；400 `invalid_input`。
 * 幂等：去重由 `createOrReuseActive` 按 type、model、关联角色与 payload 判定。
 * 被 `taskCreationPolicy.test.ts` 按源码文本扫描：任务创建必须过 `assertTaskEntrypoint` 与 `createOrReuseActive`。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { assets } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/** 音色描述长度上限（字符）：设计稿描述为一段话，2000 足够，防止超长文本进任务 payload。 */
const INSTRUCTIONS_MAX_CHARS = 2000;

const Body = z.object({
  assetId: z.string().min(1),
  model: z.string().min(1),
  /** 用户确认 / 改写后的音色描述；缺省时由 worker 按角色设定生成。 */
  instructions: z.string().trim().max(INSTRUCTIONS_MAX_CHARS).optional(),
  /** 候选数量，1～4（D-404）；缺省由 worker 取 3。 */
  candidateCount: z.number().int().min(1).max(4).optional(),
});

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

  const { db, taskCenter } = serverContext();
  const asset = db
    .select({ id: assets.id, name: assets.name, type: assets.type })
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, parsed.data.assetId)))
    .get();
  if (!asset) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (asset.type !== "character")
    return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  assertTaskEntrypoint("voice_design", "page_route");
  const submission = emptyTaskSubmission();
  addTaskSubmission(
    submission,
    taskCenter.createOrReuseActive({
      projectId,
      type: "voice_design",
      relatedObject: { kind: "asset", id: asset.id },
      model: parsed.data.model,
      description: `Design a voice: ${asset.name}`,
      payload: {
        ...(parsed.data.instructions ? { instructions: parsed.data.instructions } : {}),
        ...(parsed.data.candidateCount ? { candidateCount: parsed.data.candidateCount } : {}),
      },
    }),
  );
  return NextResponse.json(submission);
}
