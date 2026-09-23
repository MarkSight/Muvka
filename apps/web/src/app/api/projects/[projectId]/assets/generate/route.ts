import type { AssetGenerationPlan } from "@/lib/server/assetGenerationPolicy";
import { serverContext } from "@/lib/server/context";
import { admitGenerationConsumer } from "@/lib/server/continuityGenerationConsumers";
import { transitionAssetGeneration } from "@/lib/server/dataObjects/generationStateTransitions";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { assets, derivedAssets } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z
  .object({
    assetIds: z.array(z.string()).default([]),
    derivedAssetIds: z.array(z.string()).default([]),
    model: z.string().nullable().default(null),
    // "regenerate": author a fresh, standard-service-validated prompt before
    // dispatch (see docs/designs/2026-09-05-提示词生成与媒体生成原子化.md).
    // Defaults to "reuse" (today's behavior — dispatch whatever prompt text is
    // currently stored) so any caller not yet updated to pass this explicitly
    // keeps working unchanged.
    promptMode: z.enum(["reuse", "regenerate"]).default("reuse"),
    generationMode: z.enum(["preserve_identity", "replace_identity"]).optional(),
    expectedSelectedCandidateId: z.string().trim().min(1).nullable().optional(),
    confirmed: z.boolean().optional(),
  })
  .strict();

type GenerationTarget = {
  kind: "asset" | "derived_asset";
  id: string;
  name: string;
  type: "character" | "scene" | "prop";
};
type AdmittedTarget = GenerationTarget & { plan: AssetGenerationPlan };

function admissionResponse(code: string, message: string, targetId?: string) {
  const status = code === "invalid_asset_type" ? 400 : 409;
  return NextResponse.json(
    { error: code, code, message, ...(targetId ? { targetId } : {}) },
    { status },
  );
}

/** Batch-queue image generation for assets and/or derived assets. */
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
  const requestedAssetIds = [...new Set(parsed.data.assetIds)];
  const requestedDerivedIds = [...new Set(parsed.data.derivedAssetIds)];
  const assetRows =
    requestedAssetIds.length === 0
      ? []
      : db
          .select()
          .from(assets)
          .where(and(eq(assets.projectId, projectId), inArray(assets.id, requestedAssetIds)))
          .all();
  const derivedRows =
    requestedDerivedIds.length === 0
      ? []
      : db
          .select()
          .from(derivedAssets)
          .where(
            and(
              eq(derivedAssets.projectId, projectId),
              inArray(derivedAssets.id, requestedDerivedIds),
            ),
          )
          .all();
  if (
    assetRows.length !== requestedAssetIds.length ||
    derivedRows.length !== requestedDerivedIds.length
  ) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const baseIds = [...new Set(derivedRows.map((row) => row.baseAssetId))];
  const derivedBases =
    baseIds.length === 0
      ? []
      : db
          .select()
          .from(assets)
          .where(and(eq(assets.projectId, projectId), inArray(assets.id, baseIds)))
          .all();
  const baseById = new Map(derivedBases.map((row) => [row.id, row]));
  const targets: GenerationTarget[] = [];
  for (const row of assetRows) {
    if (row.type !== "character" && row.type !== "scene" && row.type !== "prop") {
      return admissionResponse(
        "invalid_asset_type",
        `asset ${row.id} cannot generate an image`,
        row.id,
      );
    }
    targets.push({
      kind: "asset",
      id: row.id,
      name: row.name,
      type: row.type,
    });
  }
  for (const row of derivedRows) {
    const base = baseById.get(row.baseAssetId);
    if (!base || (base.type !== "character" && base.type !== "scene" && base.type !== "prop")) {
      return admissionResponse(
        "invalid_asset_type",
        `derived asset ${row.id} has no supported base asset`,
        row.id,
      );
    }
    targets.push({
      kind: "derived_asset",
      id: row.id,
      name: row.name,
      type: base.type,
    });
  }

  // Admit the complete batch before creating or transitioning any task. One
  // illegal target rejects the whole request with zero task-side effects.
  const admitted: AdmittedTarget[] = [];
  for (const target of targets) {
    const continuity = admitGenerationConsumer(db, {
      projectId,
      target:
        target.kind === "asset"
          ? {
              kind: "asset",
              assetId: target.id,
              requestedMode: parsed.data.generationMode,
              expectedSelectedCandidateId: parsed.data.expectedSelectedCandidateId,
            }
          : {
              kind: "derived_asset",
              derivedAssetId: target.id,
              requestedMode: parsed.data.generationMode,
              expectedSelectedCandidateId: parsed.data.expectedSelectedCandidateId,
            },
      confirmed: parsed.data.confirmed,
      actor: parsed.data.confirmed ? project.userId : undefined,
      reason: parsed.data.confirmed ? "Confirmed from the asset generation form." : undefined,
    });
    if (!continuity.ok || continuity.value.decision !== "ready") {
      const identityPolicyFailure =
        continuity.ok && typeof continuity.value.details.identityPolicyFailure === "string"
          ? continuity.value.details.identityPolicyFailure
          : null;
      const code = continuity.ok
        ? (identityPolicyFailure ?? continuity.value.errorCode ?? "continuity_unavailable")
        : continuity.code;
      return NextResponse.json(
        {
          error: code,
          code,
          message: continuity.ok ? code : continuity.message,
          targetId: target.id,
          ...(continuity.ok
            ? { details: continuity.value.details, confirmation: continuity.value.confirmation }
            : {}),
        },
        { status: 409 },
      );
    }
    if (!continuity.value.identityPlan) {
      return admissionResponse(
        "continuity_unavailable",
        "Identity plan was not admitted",
        target.id,
      );
    }
    admitted.push({ ...target, plan: continuity.value.identityPlan });
  }

  const model = parsed.data.model ?? defaultModelRefForKind(db, projectId, "image");
  // Preflight: no enabled image provider → don't create doomed tasks that spin
  // and fail. Tell the user to configure/connect a model service first.
  if (!model) {
    return NextResponse.json({ error: "model_not_configured", kind: "image" }, { status: 409 });
  }
  const submission = emptyTaskSubmission();

  const admittedAssets = admitted.filter((target) => target.kind === "asset");
  if (admittedAssets.length > 0) {
    assertTaskEntrypoint("asset_image_generation", "page_route");
    for (const row of admittedAssets) {
      const result = taskCenter.createOrReuseActive({
        projectId,
        type: "asset_image_generation",
        relatedObject: { kind: "asset", id: row.id },
        model,
        description: `Generate image: ${row.name}`,
        payload: {
          promptMode: parsed.data.promptMode,
          assetGenerationPlan: row.plan,
          desc: { key: "asset_image", params: { name: row.name } },
        },
      });
      if (!result.reused) {
        transitionAssetGeneration(
          db,
          { projectId, actor: "user", source: "api", operationId: newId("op") },
          { kind: "asset", id: row.id },
          "queue",
        );
      }
      addTaskSubmission(submission, result);
    }
  }

  const admittedDerived = admitted.filter((target) => target.kind === "derived_asset");
  if (admittedDerived.length > 0) {
    assertTaskEntrypoint("derived_asset_generation", "page_route");
    for (const row of admittedDerived) {
      const result = taskCenter.createOrReuseActive({
        projectId,
        type: "derived_asset_generation",
        relatedObject: { kind: "derived_asset", id: row.id },
        model,
        description: `Generate derived image: ${row.name}`,
        payload: {
          promptMode: parsed.data.promptMode,
          assetGenerationPlan: row.plan,
          desc: { key: "derived_image", params: { name: row.name } },
        },
      });
      if (!result.reused) {
        transitionAssetGeneration(
          db,
          { projectId, actor: "user", source: "api", operationId: newId("op") },
          { kind: "derived_asset", id: row.id },
          "queue",
        );
      }
      addTaskSubmission(submission, result);
    }
  }

  return NextResponse.json(submission);
}
