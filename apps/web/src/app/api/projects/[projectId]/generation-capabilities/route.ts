import { serverContext } from "@/lib/server/context";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { resolveOwnerIdForProject } from "@/lib/server/providerConfigResolution";
import { visibleProviderDefinitions } from "@/lib/server/providerDefinitions";
import { PromptTargetKind } from "@markartland/shared";
import type { ModelDef, ProviderDef } from "@markartland/shared";
import { NextResponse } from "next/server";

/**
 * D-021: read-only projection of the effective model's declared capabilities.
 * The bar gates the negative-prompt input, translation-preview entry and
 * reference-strength control on this. It never re-derives anything - it reads
 * the resolved `ModelDef`'s own declaration fields and returns them verbatim.
 *
 * `modelRef` is optional; when omitted the current two-layer resolution result
 * for the target's model kind is used. When provided (a "switch model and see
 * capabilities change" preview) it is NOT filtered by enabled state, so the
 * user can inspect a candidate model they have not enabled yet.
 */

const TARGET_MODEL_KIND: Record<PromptTargetKind, "image" | "video"> = {
  asset: "image",
  derived_asset: "image",
  storyboard: "image",
  video_track: "video",
  image_flow: "image",
};

type ModelKind = "image" | "video";
type CapabilityModel = Extract<ModelDef, { kind: "image" | "video" }>;

function findDeclaredModel(
  defs: readonly ProviderDef[],
  modelRef: string,
  kind: ModelKind,
): CapabilityModel | null {
  const [providerHint, modelName] = modelRef.includes("::")
    ? modelRef.split("::", 2)
    : [null, modelRef];
  for (const provider of defs) {
    if (providerHint && provider.id !== providerHint) continue;
    const model = provider.models.find(
      (candidate) => candidate.kind === kind && candidate.modelName === modelName,
    );
    if (model) return model as CapabilityModel;
  }
  return null;
}

/** D-001 wiring: the generation bar's model dropdown for this target kind. */
function modelsForKind(
  defs: readonly ProviderDef[],
  kind: ModelKind,
): { ref: string; name: string }[] {
  const options: { ref: string; name: string }[] = [];
  for (const provider of defs) {
    for (const model of provider.models) {
      if (model.kind !== kind) continue;
      options.push({ ref: `${provider.id}::${model.modelName}`, name: model.name });
    }
  }
  return options;
}

export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const url = new URL(req.url);
  const kind = url.searchParams.get("kind");
  const id = url.searchParams.get("id");
  const candidateModelRef = url.searchParams.get("modelRef");
  if (!kind || !id || !PromptTargetKind.safeParse(kind).success) {
    return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  }
  const { db } = serverContext();
  const targetKind = PromptTargetKind.parse(kind);
  const modelKind = TARGET_MODEL_KIND[targetKind];

  // Definitions are resolved per the project's owner (D-005), so this project's
  // own model dropdown offers the connections that user actually has.
  const ownerId = resolveOwnerIdForProject(db, projectId);
  const definitions = visibleProviderDefinitions(db, ownerId);

  const effectiveRef = candidateModelRef ?? defaultModelRefForKind(db, projectId, modelKind);
  const model = effectiveRef ? findDeclaredModel(definitions, effectiveRef, modelKind) : null;

  return NextResponse.json({
    supportsNegativePrompt: model?.supportsNegativePrompt === true,
    promptLanguage: model?.promptLanguage ?? "auto",
    referenceStrengthSupported: model?.referenceStrengthSupported === true,
    videoModels: modelKind === "video" ? modelsForKind(definitions, "video") : [],
  });
}
