import { serverContext } from "@/lib/server/context";
import { admitGenerationConsumer } from "@/lib/server/continuityGenerationConsumers";
import { transitionStoryboardGeneration } from "@/lib/server/dataObjects/generationStateTransitions";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
/**
 * 分镜图片生成入口：给一批分镜行排队图片重生成。
 *
 * 数据通道：分镜表/生成表单 → 本路由 → 连续性准入 → `TaskCenter.createOrReuseActive` → workers 的
 * `storyboard_image_generation` worker（与分镜图片 target 走的是同一个任务类型）。
 * 边界：本层不跑连续性判定，也不写分镜行；判定在 `admitGenerationConsumer`，状态推进在
 * `transitionStoryboardGeneration`。
 * 被 `apps/web/src/lib/server/taskCreationPolicy.test.ts` 按源码文本扫描：任务创建必须仍过入口门禁
 * `assertTaskEntrypoint` 与去重闸门 `createOrReuseActive`。
 */
import { ensureProjectProductionMediaVersions } from "@/lib/server/projectMediaSync";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import {
  countStoryboardImageReferences,
  routeStoryboardImageModel,
} from "@/lib/server/storyboardImageModelRouting";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { imageModelReferenceLimit } from "@/lib/server/workers";
import { storyboards } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  storyboardIds: z.array(z.string()).min(1),
  /**
   * null = 用项目的默认图片模型；解析不出模型时返回 409 `model_not_configured`。默认模型属于 studio
   * 图片家族时按每个镜头的引用数自动选档（见 `routeStoryboardImageModel`）。
   */
  model: z.string().nullable().default(null),
  // regenerate：派发前先走标准提示词服务写一版新提示词（见
  // docs/designs/2026-09-05-提示词生成与媒体生成原子化.md）。默认 reuse 是旧行为，
  // 还没传这个字段的调用方保持原样。
  promptMode: z.enum(["reuse", "regenerate"]).default("reuse"),
  /** 用户在连续性确认弹窗上点过确认后传 true；没传时准入可能要求确认。 */
  confirmed: z.boolean().optional(),
});

/**
 * 为一批分镜入队图片生成任务。
 *
 * 鉴权与隔离：`requireProject`，分镜行按 `projectId` + id 一次查出；不在本项目（或不存在）的 id 会被
 * 静默忽略，不报错——批量入口按实际命中的行返回。
 * 输入：body 为上方 `Body`。
 * 输出：标准任务提交结构（`taskIds` / `createdTaskIds` / `reusedTaskIds` / `deduped`）。
 * 错误：404 `not_found`；400 `invalid_input`；409 `model_not_configured`（带 `kind: "image"`）、
 * `too_many_references`（studio 家族引用数超过 2）、`reference_count_mismatch`（显式 studio 模型的
 * 参考位容量与镜头引用数不符）、`reference_mode_not_declared`（目标模型定义里没有参考位——个人连接
 * 的图片模型恒为文生图——而该镜头必需参考图；带 `referenceCount`、`max: 0`）按镜头分流：可生成的
 * 镜头照常建任务，不可生成的进响应的 `failures`
 * （`code` + `referenceCount` / `max`，不带中文文案），所有镜头都不可生成时才整批 409；另有
 * 连续性准入的错误码（`continuity_confirmation_required` / `continuity_blocked` /
 * `continuity_unavailable`），准入失败体里 `failures` 逐行给出原因与待补确认。
 * 副作用：逐行建任务并在新建时把该行生成状态置 `queue`；复用时不改状态，避免把正在跑的行再推一版。
 * 不变量：整批一起准入——先把所有行过一遍连续性检查，只要有一行被拒就整批不建任务，不留下半批在跑。
 * 幂等：去重由 `createOrReuseActive` 按 type、model、关联分镜与 payload（含 `promptMode`）判定；
 * 同一个分镜不会因为重复提交而对 provider 下两次单。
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
  // 准入读的是媒体版本里的内容哈希：先把项目现有的资产图补登记（幂等），
  // 历史项目或出图时没登记的资产图也能当必需引用。
  try {
    ensureProjectProductionMediaVersions(db, projectId);
  } catch {
    // best-effort：补登记失败只会让准入按「无哈希」处理，不拦生成请求本身
  }
  const defaultModel = parsed.data.model ? null : defaultModelRefForKind(db, projectId, "image");
  if (!parsed.data.model && !defaultModel) {
    return NextResponse.json({ error: "model_not_configured", kind: "image" }, { status: 409 });
  }
  const rows = db
    .select({
      id: storyboards.id,
      sceneNo: storyboards.sceneNo,
      order: storyboards.order,
      scriptEpisodeId: storyboards.scriptEpisodeId,
    })
    .from(storyboards)
    .where(
      and(eq(storyboards.projectId, projectId), inArray(storyboards.id, parsed.data.storyboardIds)),
    )
    .all();

  const submission = emptyTaskSubmission();
  const denials = [];
  for (const row of rows) {
    const admission = admitGenerationConsumer(db, {
      projectId,
      target: { kind: "storyboard", storyboardId: row.id },
      confirmed: parsed.data.confirmed,
      actor: parsed.data.confirmed ? project.userId : undefined,
      reason: parsed.data.confirmed ? "Confirmed from the storyboard generation form." : undefined,
    });
    if (!admission.ok || admission.value.decision !== "ready") {
      denials.push({
        storyboardId: row.id,
        code: admission.ok
          ? (admission.value.errorCode ?? "continuity_unavailable")
          : admission.code,
        details: admission.ok ? admission.value.details : undefined,
        confirmation: admission.ok ? admission.value.confirmation : undefined,
      });
    }
  }
  if (denials.length > 0) {
    const code = denials[0]?.code ?? "continuity_unavailable";
    return NextResponse.json({ error: code, code, failures: denials }, { status: 409 });
  }
  // 按镜头引用数选模型（或校验显式模型的参考位容量）；不通过的镜头单独进 failures，
  // 其余镜头照常建任务，整批都不可生成时才 409。failures 只带 code 与数值参数，文案由客户端按语言组句。
  const routed = new Map<string, string>();
  const routeFailures: {
    storyboardId: string;
    code: string;
    referenceCount?: number;
    max?: number;
  }[] = [];
  for (const row of rows) {
    const route = routeStoryboardImageModel({
      requestedModel: parsed.data.model,
      defaultModel,
      refCount: countStoryboardImageReferences(db, projectId, row.id),
      declaredReferences: (modelRef) => imageModelReferenceLimit(db, projectId, modelRef),
    });
    if (route.ok) routed.set(row.id, route.model);
    else {
      routeFailures.push({
        storyboardId: row.id,
        code: route.code,
        ...(route.referenceCount === undefined ? {} : { referenceCount: route.referenceCount }),
        ...(route.max === undefined ? {} : { max: route.max }),
      });
    }
  }
  if (routeFailures.length > 0 && routed.size === 0) {
    const code = routeFailures[0]?.code ?? "model_not_configured";
    return NextResponse.json({ error: code, code, failures: routeFailures }, { status: 409 });
  }
  assertTaskEntrypoint("storyboard_image_generation", "page_route");
  for (const row of rows) {
    const model = routed.get(row.id);
    if (!model) continue;
    const result = taskCenter.createOrReuseActive({
      projectId,
      type: "storyboard_image_generation",
      relatedObject: { kind: "storyboard", id: row.id },
      model,
      description: `Generate storyboard image: ${row.sceneNo}-${row.order + 1}`,
      payload: {
        promptMode: parsed.data.promptMode,
        scriptEpisodeId: row.scriptEpisodeId,
        desc: { key: "storyboard_image", params: { scene: row.sceneNo, shot: row.order + 1 } },
      },
    });
    if (!result.reused) {
      transitionStoryboardGeneration(
        db,
        { projectId, actor: "user", source: "api", operationId: newId("op") },
        row.id,
        "queue",
      );
    }
    addTaskSubmission(submission, result);
  }
  return NextResponse.json(
    routeFailures.length > 0 ? { ...submission, failures: routeFailures } : submission,
  );
}
