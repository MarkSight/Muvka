/**
 * 分镜台词配音入口：给一批分镜排队逐句 TTS 任务。
 *
 * 数据通道：分镜表/生成表单 → 本路由 → `TaskCenter.createOrReuseActive` → `tts_generation` worker；
 * 音频资产与轨道音频引用都由 worker 产出，本层不写行。
 * 边界：本层不做连续性准入（图片生成那条路才有），只校验项目归属、模型可用与入口门禁。
 * 被 `apps/web/src/lib/server/taskCreationPolicy.test.ts` 按源码文本扫描：任务创建必须仍过入口门禁
 * `assertTaskEntrypoint` 与去重闸门 `createOrReuseActive`。
 */
import { serverContext } from "@/lib/server/context";
import { transitionStoryboardAudio } from "@/lib/server/dataObjects/generationStateTransitions";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { storyboards } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  storyboardIds: z.array(z.string()).min(1),
  /** null = 用项目的默认 TTS 模型；解析不出模型时返回 409 `model_not_configured`。 */
  model: z.string().nullable().default(null),
});

/**
 * 为一批分镜入队台词配音任务，每行一条任务。
 *
 * 鉴权与隔离：`requireProject`，分镜按 `projectId` + id 一次查出；不存在或不属于本项目的 id 静默忽略。
 * 输入：body 为上方 `Body`；只给 `storyboardIds` 也能工作。
 * 输出：标准任务提交结构（`taskIds` / `createdTaskIds` / `reusedTaskIds` / `deduped`）。
 * 错误：404 `not_found`；400 `invalid_input`；409 `model_not_configured`（带 `kind: "tts"`）。
 * 副作用：逐行建任务，并在新建时把该行音频状态置 `queue`；复用时不改状态。任务只带分镜 id，
 * 读哪些台词与音色解析都在 worker 里（按句取该行 `video_desc.dialogue[]`）；本层不查台词，所以没有台词的行
 * 走完入队后在 worker 里失败（`storyboard_no_dialogue`）。
 * 幂等：去重由 `createOrReuseActive` 按 type、model、关联分镜与 payload 判定，同一行不会重复下单。
 */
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
  const model = parsed.data.model ?? defaultModelRefForKind(db, projectId, "tts");
  if (!model) {
    return NextResponse.json({ error: "model_not_configured", kind: "tts" }, { status: 409 });
  }
  const rows = db
    .select({ id: storyboards.id, sceneNo: storyboards.sceneNo, order: storyboards.order })
    .from(storyboards)
    .where(
      and(eq(storyboards.projectId, projectId), inArray(storyboards.id, parsed.data.storyboardIds)),
    )
    .all();

  const submission = emptyTaskSubmission();
  assertTaskEntrypoint("tts_generation", "page_route");
  for (const row of rows) {
    const result = taskCenter.createOrReuseActive({
      projectId,
      type: "tts_generation",
      relatedObject: { kind: "storyboard", id: row.id },
      model,
      description: `Generate dialogue audio: ${row.sceneNo}-${row.order + 1}`,
    });
    if (!result.reused) {
      transitionStoryboardAudio(
        db,
        { projectId, actor: "user", source: "api", operationId: newId("op") },
        row.id,
        "queue",
      );
    }
    addTaskSubmission(submission, result);
  }

  return NextResponse.json(submission);
}
