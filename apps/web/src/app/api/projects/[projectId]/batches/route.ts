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

const BatchParamsSchema = z.object({
  aspects: z.array(z.string().min(1)).min(1),
  modelTier: z.string().min(1),
  candidatesPerTrack: z.number().int().positive(),
  maxRetries: z.number().int().nonnegative(),
  concurrency: z.number().int().positive(),
});

const CreateBatchSchema = z
  .object({
    name: z.string().trim().max(200).optional(),
    mode: z.enum(["existing", "generate"]),
    episodeIds: z.array(z.string().min(1)).min(1).optional(),
    generateCount: z.number().int().min(1).max(50).optional(),
    params: BatchParamsSchema,
    /**
     * Optional full loop recipe. When present it is validated by the same
     * single-axis owner the validate-only path uses, and its casting plan is
     * resolved once and frozen with the batch (D-131/D-133/D-134) so the same
     * seed replays the same lineups.
     */
    recipe: z.unknown().optional(),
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

function responseForBatchFailure(result: { code: string; message: string }) {
  const status = result.code === "not_found" ? 404 : result.code === "invalid_input" ? 400 : 409;
  return NextResponse.json({ error: result.code, message: result.message }, { status });
}

function modelPreflight(db: Parameters<typeof defaultModelRefForKind>[0], projectId: string) {
  const missing = (["text", "video"] as const).filter(
    (kind) => !defaultModelRefForKind(db, projectId, kind),
  );
  return missing;
}

/**
 * Read model for the promo batch console.
 *
 * Without `batchId` this lists the project's frozen batch rows (newest first).
 * With `batchId` it also returns the stage matrix and the loop reconciliation,
 * both derived on the fly by `promoBatchView` from the existing `tasks` rows —
 * there is deliberately no second per-clip status copy to fall out of sync.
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

/** Validate a loop before any batch row or task is created. */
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

  // The legacy loop recipe validator remains the owner for requests without
  // the batch API's explicit mode. This keeps the existing route contract
  // byte-for-byte for callers that only validate a recipe.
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

  // A full recipe goes through the same variant-axis owner as the validate-only
  // path, then its casting plan is resolved once. Freezing both with the batch
  // is what makes the run reproducible: the same seed replays the same lineups
  // even if the pool or the global config changes later.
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
