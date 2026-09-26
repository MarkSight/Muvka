/**
 * 推广批次入口：列批次（可带单批次的阶段矩阵与对账读数），以及校验配方、创建批次。
 *
 * 数据通道：批次控制台 → 本路由 → `promoBatchCommands`（批次行）、`promoBatchView`（只读推导）、
 * `creativeDocumentTasks`（生成模式入队片段计划）、`casting`（选角序列）。
 * 隔离：`requireProject`；批次行按 `projectId` 过滤，视图与对账对不属于项目的批次返回 null。
 * 不变量：
 *   1. 不带 `mode` 的请求仍走旧的配方校验器，只做校验的调用方契约不变；
 *   2. 配方与选角计划在建批次时解析一次并冻结进批次行，同一个 seed 才能重放出同样的阵容；
 *   3. 片段进度没有第二份副本，`view` / `reconciliation` 每次都从任务行现算。
 * 边界：批次的执行编排在 `promoBatchOrchestrator`，本文件只创建与读取。
 */

import { CastingRuleError, generateCastingSequence } from "@/lib/server/casting";
import { serverContext } from "@/lib/server/context";
import { enqueueClipPlanGeneration } from "@/lib/server/creativeDocumentTasks";
import { createPromoBatchRun } from "@/lib/server/dataObjects/promoBatchCommands";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { validateLoopRecipeVariants } from "@/lib/server/promoBatchValidation";
import { loopReconciliation, readPromoBatchView } from "@/lib/server/promoBatchView";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { promoBatchRuns } from "@markartland/db";
import { desc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string }> };

/** 批次参数：画幅列表、模型档位、每轨候选数、最大重试次数、并发度。 */
const BatchParamsSchema = z.object({
  aspects: z.array(z.string().min(1)).min(1),
  modelTier: z.string().min(1),
  candidatesPerTrack: z.number().int().positive(),
  maxRetries: z.number().int().nonnegative(),
  concurrency: z.number().int().positive(),
});

/**
 * 创建批次的入参：`mode` 决定用已有剧集还是新建片段，各自的必填项由 `.superRefine` 补判。
 *
 * `recipe` 可选；`confirmation` 是连续性确认（要 `confirmed: true` 加理由），确认人取项目所有者。
 */
const CreateBatchSchema = z
  .object({
    /** 批次名，可选，最多 200 字符。 */
    name: z.string().trim().max(200).optional(),
    /** `existing` 用已有剧集，`generate` 先生成片段计划。 */
    mode: z.enum(["existing", "generate"]),
    /** `mode=existing` 时的目标分集，至少一个。 */
    episodeIds: z.array(z.string().min(1)).min(1).optional(),
    /** `mode=generate` 时生成的片段数，1～50（上限在本文件是字面量，见 findings）。 */
    generateCount: z.number().int().min(1).max(50).optional(),
    /** 批次参数。 */
    params: BatchParamsSchema,
    /**
     * 可选的完整循环配方。给了就走与「只校验」路径同一个单轴 owner 校验，并把选角计划只解析一次、
     * 随批次冻结（D-131/D-133/D-134），保证同一个 seed 重放出同一套阵容。
     */
    recipe: z.unknown().optional(),
    /** 连续性确认；理由会写进审计，确认人是项目所有者而不是调用方。 */
    confirmation: z
      .object({ confirmed: z.literal(true), reason: z.string().trim().min(1).max(500) })
      .optional(),
  })
  .superRefine((input, ctx) => {
    if (input.mode === "existing" && !input.episodeIds) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["episodeIds"], message: "required" });
    }
    if (input.mode === "generate" && input.generateCount === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["generateCount"], message: "required" });
    }
  });

/** 批次命令失败的统一响应：`not_found` 404、`invalid_input` 400，其余 409。 */
function responseForBatchFailure(result: { code: string; message: string }) {
  const status = result.code === "not_found" ? 404 : result.code === "invalid_input" ? 400 : 409;
  return NextResponse.json({ error: result.code, message: result.message }, { status });
}

/**
 * 建批次前的模型预检：返回缺少默认绑定的模型种类。
 *
 * 返回空数组表示可以继续；调用方据此 409 并列出缺哪些，避免建出一个跑不动的批次。
 * 批次既要用文本模型（片段计划）也要用视频模型，所以两个都要有默认绑定。
 */
function modelPreflight(db: Parameters<typeof defaultModelRefForKind>[0], projectId: string) {
  const missing = (["text", "video"] as const).filter(
    (kind) => !defaultModelRefForKind(db, projectId, kind),
  );
  return missing;
}

/**
 * 读批次控制台的数据。
 *
 * 鉴权与隔离：`requireProject`；批次按项目过滤，`batchId` 不属于项目时 404。
 * 输入：query `batchId` 可选。
 * 成功：不带 `batchId` 时 `{batches}`（按创建时间倒序）；带时再加 `view`（阶段矩阵）与
 * `reconciliation`（对账读数）。
 * 错误：项目不可见或批次不存在 404 `not_found`。
 * 副作用：无。阶段矩阵与对账都由 `promoBatchView` 从任务行现算，没有第二份进度副本会失真。
 */
export async function GET(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db } = serverContext();
  const rows = db
    .select({
      id: promoBatchRuns.id,
      name: promoBatchRuns.name,
      state: promoBatchRuns.state,
      stopRequested: promoBatchRuns.stopRequested,
      createdAt: promoBatchRuns.createdAt,
      updatedAt: promoBatchRuns.updatedAt,
    })
    .from(promoBatchRuns)
    .where(eq(promoBatchRuns.projectId, projectId))
    .orderBy(desc(promoBatchRuns.createdAt))
    .all();

  const batchId = new URL(req.url).searchParams.get("batchId");
  if (!batchId) return NextResponse.json({ batches: rows });

  const view = readPromoBatchView(db, projectId, batchId);
  if (!view) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({
    batches: rows,
    view,
    reconciliation: loopReconciliation(db, projectId, batchId),
  });
}

/**
 * 校验配方，或创建一个批次。
 *
 * 鉴权与隔离：`requireProject`；连续性确认的确认人取 `project.userId`，不接受客户端传。
 * 输入：body 由 `CreateBatchSchema` 校验；不带 `mode` 的请求交给旧的 `validateLoopRecipeVariants`。
 * 成功：只校验时 `{valid, recipe, deliveryCount, deliveryDimensions}`；建批次时 `{batchId}`，
 * 状态 201。
 * 错误：400 `invalid_input`（附 `issues` 或 `fields`）、`variant_axis_conflict`（附
 * `conflictDimensions`）、`delivery_dimension_not_experimental`（附 `dimension`）、选角规则冲突
 * （附 `CastingRuleError.code`）；缺默认模型 409 `model_not_configured`（附 `missing`）；批次命令
 * 失败按 `responseForBatchFailure` 映射状态。
 * 副作用：写一行批次行；`mode=generate` 时另外入队片段计划生成任务。
 * 幂等：不幂等——每次 POST 都建一个新批次，重复提交要靠前端拦。
 */
export async function POST(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  let input: unknown;
  try {
    input = await readJsonBodyOrNull(req);
  } catch {
    return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  }

  // 不带 mode 的请求仍归旧的配方校验器：只校验配方的调用方拿到的对外契约一个字节都不变。
  if (
    typeof input !== "object" ||
    input === null ||
    ((input as Record<string, unknown>).mode !== "existing" &&
      (input as Record<string, unknown>).mode !== "generate")
  ) {
    const result = validateLoopRecipeVariants(input);
    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.code,
          ...(result.code === "variant_axis_conflict"
            ? { conflictDimensions: result.conflictDimensions }
            : {}),
          ...(result.code === "delivery_dimension_not_experimental"
            ? { dimension: result.dimension }
            : {}),
          ...(result.code === "invalid_input" ? { issues: result.issues } : {}),
        },
        { status: 400 },
      );
    }
    return NextResponse.json({
      valid: true,
      recipe: result.recipe,
      deliveryCount: result.deliveryCount,
      deliveryDimensions: {
        aspects: result.recipe.aspects,
        locales: result.recipe.locales,
      },
    });
  }

  const parsed = CreateBatchSchema.safeParse(input);
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db, taskCenter } = serverContext();
  const missing = modelPreflight(db, projectId);
  if (missing.length > 0) {
    return NextResponse.json({ error: "model_not_configured", missing }, { status: 409 });
  }

  const operationId = `op_${crypto.randomUUID()}`;
  const inputValue = parsed.data;

  // 完整配方走与「只校验」路径同一个单轴 owner，然后只解析一次选角计划。两者随批次冻结，运行
  // 才可复现：之后池子或全局配置再怎么变，同一个 seed 仍然重放出同一套阵容。
  let frozenRecipe: Record<string, unknown> | undefined;
  let castingPlan: ReturnType<typeof generateCastingSequence> | undefined;
  if (inputValue.recipe !== undefined) {
    const validated = validateLoopRecipeVariants(inputValue.recipe);
    if (!validated.ok) {
      return NextResponse.json(
        {
          error: validated.code,
          ...(validated.code === "variant_axis_conflict"
            ? { conflictDimensions: validated.conflictDimensions }
            : {}),
          ...(validated.code === "delivery_dimension_not_experimental"
            ? { dimension: validated.dimension }
            : {}),
          ...(validated.code === "invalid_input" ? { issues: validated.issues } : {}),
        },
        { status: 400 },
      );
    }
    frozenRecipe = validated.recipe as unknown as Record<string, unknown>;
    const { casting, count } = validated.recipe;
    if (casting.pool.length > 0) {
      try {
        castingPlan = generateCastingSequence({
          count,
          total: casting.total,
          leadCount: casting.leadCount,
          supportCount: casting.supportCount,
          pool: casting.pool,
          rotation: casting.rotation,
          seed: casting.seed,
          noRepeatWithinN: casting.noRepeatWithinN,
        });
      } catch (error) {
        if (error instanceof CastingRuleError) {
          return NextResponse.json({ error: error.code, message: error.message }, { status: 400 });
        }
        throw error;
      }
    }
  }

  const batchParams = {
    ...inputValue.params,
    mode: inputValue.mode,
    ...(inputValue.generateCount === undefined ? {} : { count: inputValue.generateCount }),
    ...(inputValue.episodeIds ? { episodeIds: inputValue.episodeIds } : {}),
    ...(inputValue.generateCount === undefined ? {} : { generateCount: inputValue.generateCount }),
    ...(frozenRecipe ? { recipe: frozenRecipe } : {}),
    ...(castingPlan ? { castingPlan } : {}),
    ...(inputValue.confirmation
      ? {
          continuityConfirmation: {
            confirmed: true,
            actor: project.userId,
            reason: inputValue.confirmation.reason,
          },
        }
      : {}),
  };
  const created = createPromoBatchRun(
    db,
    { projectId, actor: "user", source: "api", operationId },
    {
      name: inputValue.name,
      params: batchParams,
      confirmed: inputValue.confirmation?.confirmed === true,
    },
  );
  if (!created.ok) return responseForBatchFailure(created);

  if (inputValue.mode === "generate") {
    const generateCount = inputValue.generateCount;
    if (generateCount === undefined) {
      return NextResponse.json({ error: "invalid_input" }, { status: 400 });
    }
    enqueueClipPlanGeneration(db, taskCenter, projectId, {
      count: generateCount,
      batchId: created.value.id,
    });
  }

  return NextResponse.json({ batchId: created.value.id }, { status: 201 });
}
