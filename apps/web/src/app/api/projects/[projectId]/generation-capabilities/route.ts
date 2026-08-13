import { serverContext } from "@/lib/server/context";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import { PromptTargetKind } from "@markartland/shared";
import type { ModelDef } from "@markartland/shared";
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

function findDeclaredModel(modelRef: string, kind: ModelKind): CapabilityModel | null {
  const [providerHint, modelName] = modelRef.includes("::")
    ? modelRef.split("::", 2)
    : [null, modelRef];
  for (const provider of BUILTIN_PROVIDERS) {
    if (providerHint && provider.id !== providerHint) continue;
    const model = provider.models.find(
      (candidate) => candidate.kind === kind && candidate.modelName === modelName,
    );
    if (model) return model as CapabilityModel;
  }
  return null;
}

/** D-001 wiring: the generation bar's model dropdown for this target kind. */
function modelsForKind(kind: ModelKind): { ref: string; name: string }[] {
  const options: { ref: string; name: string }[] = [];
  for (const provider of BUILTIN_PROVIDERS) {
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

  const effectiveRef = candidateModelRef ?? defaultModelRefForKind(db, projectId, modelKind);
  const model = effectiveRef ? findDeclaredModel(effectiveRef, modelKind) : null;

  return NextResponse.json({
    supportsNegativePrompt: model?.supportsNegativePrompt === true,
    promptLanguage: model?.promptLanguage ?? "auto",
    referenceStrengthSupported: model?.referenceStrengthSupported === true,
    videoModels: modelKind === "video" ? modelsForKind("video") : [],
  });
}
