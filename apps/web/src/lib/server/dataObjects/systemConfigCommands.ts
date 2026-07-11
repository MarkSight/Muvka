import { type MarkArtLandDb, comfyApiFiles, modelBindings, providerConfigs } from "@markartland/db";
import type { BUILTIN_PROVIDERS } from "@markartland/providers";
import { newId, now } from "@markartland/shared";
import { and, eq, isNull } from "drizzle-orm";
import { repairInvalidDefaultModelBindings } from "../defaultModels";
import { sealProviderInputValues } from "../secrets";

export function upsertProviderConfig(
  db: MarkArtLandDb,
  def: (typeof BUILTIN_PROVIDERS)[number],
  patch: {
    enabled?: boolean;
    inputValues?: Record<string, string>;
    enabledModels?: string[];
    concurrency?: number | null;
    rateLimitPerMin?: number | null;
  },
) {
  const existing = db
    .select()
    .from(providerConfigs)
    .where(eq(providerConfigs.providerId, def.id))
    .get();
  if (existing) {
    const inputValues = patch.inputValues
      ? sealProviderInputValues({
          configId: existing.id,
          def,
          existing: existing.inputValues,
          submitted: patch.inputValues,
        })
      : undefined;
    db.update(providerConfigs)
      .set({
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(inputValues ? { inputValues } : {}),
        ...(patch.enabledModels ? { enabledModels: patch.enabledModels } : {}),
        ...(patch.concurrency !== undefined ? { concurrency: patch.concurrency } : {}),
        ...(patch.rateLimitPerMin !== undefined ? { rateLimitPerMin: patch.rateLimitPerMin } : {}),
      })
      .where(eq(providerConfigs.id, existing.id))
      .run();
  } else {
    const id = newId("pcf");
    db.insert(providerConfigs)
      .values({
        id,
        providerId: def.id,
        enabled: patch.enabled ?? false,
        inputValues: patch.inputValues
          ? sealProviderInputValues({ configId: id, def, submitted: patch.inputValues })
          : {},
        enabledModels: patch.enabledModels ?? [],
        concurrency: patch.concurrency ?? null,
        rateLimitPerMin: patch.rateLimitPerMin ?? null,
      })
      .run();
  }
  repairInvalidDefaultModelBindings(db);
}

export function upsertGlobalModelBinding(
  db: MarkArtLandDb,
  input: {
    kind: "text" | "image" | "video" | "tts";
    slot: string;
    providerId: string;
    modelName: string;
  },
) {
  const existing = db
    .select()
    .from(modelBindings)
    .where(
      and(
        isNull(modelBindings.projectId),
        eq(modelBindings.kind, input.kind),
        eq(modelBindings.slot, input.slot),
      ),
    )
    .get();
  if (existing)
    db.update(modelBindings)
      .set({ providerId: input.providerId, modelName: input.modelName })
      .where(eq(modelBindings.id, existing.id))
      .run();
  else
    db.insert(modelBindings)
      .values({ id: newId("bnd"), projectId: null, ...input })
      .run();
}

export function createComfyWorkflowFile(
  db: MarkArtLandDb,
  input: { name: string; kind: "image" | "video"; json: string },
) {
  const row = { id: newId("cwf"), ...input, status: "adapting", createdAt: now() };
  db.insert(comfyApiFiles).values(row).run();
  return row;
}
export function failComfyWorkflowFile(db: MarkArtLandDb, id: string, reason: string) {
  db.update(comfyApiFiles)
    .set({ status: "failed", errorReason: reason })
    .where(eq(comfyApiFiles.id, id))
    .run();
}
export function deleteComfyWorkflowFile(db: MarkArtLandDb, id: string) {
  return db.delete(comfyApiFiles).where(eq(comfyApiFiles.id, id)).run().changes;
}
