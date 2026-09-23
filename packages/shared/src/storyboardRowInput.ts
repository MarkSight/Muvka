import { z } from "zod";
import { CameraMovement, ShotSize } from "./enums.js";
import { ShotContinuityStateSchema, StoryboardBlockingSchema } from "./storyboard.js";

/**
 * The structured input contract for ONE storyboard shot the model writes via the
 * `write_storyboard_rows` tool — Phase 2 of the structured-output migration.
 *
 * This is the schema the provider constrains the model against (replacing the
 * Markdown-table / `<storyboardItem>` capture path). It is deliberately a clean,
 * typed surface: `shotSize`/`cameraMovement` are enums (no more fuzzy 景别/运镜
 * strings), identity fields are required, and lighting/colour are intentionally
 * absent (those come from the referenced scene asset, never the shot).
 *
 * `videoDesc` sub-structure is assembled server-side from these flat fields via
 * {@link storyboardRowInputToWriteRow}; the row then flows through the same
 * normalize + asset-resolve + upsert pipeline as the legacy capture path.
 *
 * ## Strongly typed asset references (D-006)
 *
 * A row describes its references structurally instead of listing opaque ids:
 * `sceneAssetId` (the location asset), `characterBindings` (which concrete asset
 * plays each character, see {@link StoryboardCharacterBindingSchema}),
 * `propAssetIds` (props that physically appear), `blocking` (the spatial layout,
 * reusing {@link StoryboardBlockingSchema}) and `continuityState` (durable
 * continuity facts, reusing {@link ShotContinuityStateSchema}).
 *
 * `associatedAssetsIds` is therefore CANONICAL-PROJECTED, never authored:
 * {@link projectStoryboardRowAssociatedAssetIds} derives it deterministically as
 * scene → characters (binding order) → props (list order), deduped by first
 * occurrence. An explicit `associatedAssetsIds` is still accepted — legacy rows
 * keep working — but when the row also carries structured references it must be
 * exactly the projected list (same ids, same order); anything else is a
 * deterministic Zod issue rather than a silently ignored duplicate.
 *
 * The schema never queries the database: it can prove structure (duplicate
 * character/prop ids, derived-vs-base contradictions, projection agreement) but
 * NOT project ownership — project scope, asset type and the real derived/base
 * relation are validated by the write path (T-E03-F02-015).
 *
 * Backward-compatible field: accepts the old misspelling `associateAssetsIds`
 * and normalises it to `associatedAssetsIds` (the canonical name). Both are
 * accepted at parse time; the output always uses `associatedAssetsIds`.
 */

/** A referenced asset id: non-empty, trimmed, bounded (the DB validates existence). */
const StoryboardRowAssetIdSchema = z.string().trim().min(1).max(200);

/**
 * One character's cast binding for a single shot: the character it plays
 * (`characterAssetId`) and the concrete asset used for it in this shot
 * (`effectiveAssetId`). An absent `effectiveAssetId` means the character's own
 * base asset plays it, so `effectiveAssetKind` must then be `"asset"`; a
 * `"derived_asset"` binding (costume/expression variant) must name the derived
 * id explicitly. Whether that derived asset really belongs to this character is
 * a write-path (database) check.
 */
export const StoryboardCharacterBindingSchema = z
  .object({
    characterAssetId: StoryboardRowAssetIdSchema,
    effectiveAssetId: StoryboardRowAssetIdSchema.optional(),
    effectiveAssetKind: z.enum(["asset", "derived_asset"], {
      required_error:
        'effectiveAssetKind is required on every characterBinding ("asset" for the base asset, "derived_asset" for a variant)',
      invalid_type_error: 'effectiveAssetKind must be "asset" or "derived_asset"',
    }),
    /** free-text state of this character in this shot (costume/injury/held item note) */
    stateNote: z.string().trim().max(1_000).default(""),
  })
  .strict();
export type StoryboardCharacterBinding = z.infer<typeof StoryboardCharacterBindingSchema>;

/** The structured reference fields {@link projectStoryboardRowAssociatedAssetIds} projects. */
export interface StoryboardRowStructuredAssetRefs {
  sceneAssetId?: string | undefined;
  characterBindings?: readonly StoryboardCharacterBinding[] | undefined;
  propAssetIds?: readonly string[] | undefined;
}

/**
 * The canonical projected id order for a row's structured references:
 * `sceneAssetId` → each binding's EFFECTIVE id (`effectiveAssetId`, falling back
 * to `characterAssetId`) in binding order → `propAssetIds` in list order.
 *
 * Deduped by first occurrence, so the same asset named twice yields exactly one
 * entry at its earliest position. Pure and deterministic — no DB, no sorting.
 */
export function projectStoryboardRowAssociatedAssetIds(
  row: StoryboardRowStructuredAssetRefs,
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const push = (assetId: string | undefined): void => {
    if (!assetId || seen.has(assetId)) return;
    seen.add(assetId);
    ids.push(assetId);
  };
  push(row.sceneAssetId);
  for (const binding of row.characterBindings ?? []) {
    push(binding.effectiveAssetId ?? binding.characterAssetId);
  }
  for (const propAssetId of row.propAssetIds ?? []) push(propAssetId);
  return ids;
}

function sameAssetIdList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

const StoryboardRowInputSchemaBase = z
  .object({
    /** scene number this shot belongs to */
    sceneNo: z.number().int().nonnegative(),
    /** zero-based shot order within the scene */
    order: z.number().int().nonnegative(),
    durationSec: z.number().positive().default(3),
    /** which video track this shot groups into; null = ungrouped */
    trackId: z.string().nullable().default(null),
    /**
     * The keyframe image-generation prompt. May be "" in text-only modes where no
     * still is produced; distinct from `videoDescription` (the motion text).
     */
    visualPrompt: z.string().default(""),
    /**
     * The video motion/action description fed to video generation (maps to
     * `videoDesc.visual`). Physical, no lighting/colour words.
     */
    videoDescription: z.string().default(""),
    /** spoken/subtitle line shown over the shot, "" if none */
    subtitle: z.string().default(""),
    shotSize: ShotSize.optional(),
    cameraMovement: CameraMovement.optional(),
    /** scene / location name */
    scene: z.string().default(""),
    /** continuous physical action chain for the shot */
    characterAction: z.string().default(""),
    /** concrete diegetic sounds (environment + action); no music */
    soundEffects: z.array(z.string()).default([]),
    emotion: z.string().default(""),
    /**
     * Structured dialogue lines. Optional: when omitted the line is derived from
     * `subtitle`. Provide it to attribute a speaker or a character asset.
     */
    dialogue: z
      .array(
        z.object({
          characterAssetId: z.string().nullable().default(null),
          speaker: z.string().default(""),
          line: z.string(),
          /** dialogue | narration | inner_voice */
          kind: z.string().default("dialogue"),
        }),
      )
      .optional(),
    /**
     * Canonical list of asset ids referenced in this shot. Projected from the
     * structured fields below (see the file header); an explicit value is only
     * accepted when it equals that projection, or when the row carries no
     * structured references at all (legacy rows).
     */
    associatedAssetsIds: z.array(z.string()).optional(),
    /** the scene/location asset this shot plays in */
    sceneAssetId: StoryboardRowAssetIdSchema.optional(),
    /** which concrete asset plays each character, in cast order */
    characterBindings: z.array(StoryboardCharacterBindingSchema).max(32).default([]),
    /** prop assets that physically appear in this shot, in appearance order */
    propAssetIds: z.array(StoryboardRowAssetIdSchema).max(32).default([]),
    /**
     * Spatial blocking layout. Reuses the storyboard-blocking contract verbatim;
     * `{}` is the legal "no blocking data" value. Actor→asset correspondence is
     * validated by the write path, not here.
     */
    blocking: StoryboardBlockingSchema.optional(),
    /**
     * Durable continuity facts for this shot (time/weather, per-character
     * costume/injury/held props, predecessor shot, allowed changes). Reuses the
     * versioned {@link ShotContinuityStateSchema}; `{}` means "unavailable"
     * (legacy rows), never a pass.
     */
    continuityState: ShotContinuityStateSchema.optional(),
  })
  .superRefine((row, ctx) => {
    const hasShotContent = [
      row.visualPrompt,
      row.videoDescription,
      row.characterAction,
      row.subtitle,
      row.scene,
    ].some((value) => value.trim().length > 0);
    if (!hasShotContent) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Storyboard row must include shot content in visualPrompt, videoDescription, characterAction, subtitle, or scene",
      });
    }
  })
  .superRefine((row, ctx) => {
    const seenCharacters = new Set<string>();
    row.characterBindings.forEach((binding, index) => {
      if (seenCharacters.has(binding.characterAssetId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["characterBindings", index, "characterAssetId"],
          message: `duplicate characterBindings[].characterAssetId: ${binding.characterAssetId}`,
        });
      }
      seenCharacters.add(binding.characterAssetId);
      if (binding.effectiveAssetId === undefined && binding.effectiveAssetKind !== "asset") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["characterBindings", index, "effectiveAssetKind"],
          message: `characterBindings[${index}].effectiveAssetKind must be "asset" when effectiveAssetId is absent: the binding then resolves to characterAssetId itself`,
        });
      } else if (
        binding.effectiveAssetId === binding.characterAssetId &&
        binding.effectiveAssetKind !== "asset"
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["characterBindings", index, "effectiveAssetKind"],
          message: `characterBindings[${index}] names characterAssetId as its effectiveAssetId, so effectiveAssetKind must be "asset"`,
        });
      }
    });

    const seenProps = new Set<string>();
    row.propAssetIds.forEach((propAssetId, index) => {
      if (seenProps.has(propAssetId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["propAssetIds", index],
          message: `duplicate propAssetIds: ${propAssetId}`,
        });
      }
      seenProps.add(propAssetId);
    });

    const projectedIds = projectStoryboardRowAssociatedAssetIds(row);
    if (
      row.associatedAssetsIds !== undefined &&
      projectedIds.length > 0 &&
      !sameAssetIdList(row.associatedAssetsIds, projectedIds)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["associatedAssetsIds"],
        message: `associatedAssetsIds conflicts with the structured references; it must be exactly [${projectedIds.join(", ")}] (order: scene, characters, props)`,
      });
    }
  })
  .transform((row) => {
    // Canonical projection: structured references win and are deduped; a row
    // without structured references keeps its own (legacy) list untouched.
    const projectedIds = projectStoryboardRowAssociatedAssetIds(row);
    return {
      ...row,
      associatedAssetsIds: projectedIds.length > 0 ? projectedIds : (row.associatedAssetsIds ?? []),
    };
  });

/**
 * Pre-process step that normalises the old misspelled field name
 * `associateAssetsIds` to the canonical `associatedAssetsIds` so the base
 * schema only needs to know about the canonical name. Renaming here also means a
 * legacy-spelled list takes part in the structured-reference agreement check.
 */
export const StoryboardRowInputSchema = z.preprocess((input) => {
  if (typeof input === "object" && input !== null) {
    const { associateAssetsIds, ...data } = input as Record<string, unknown>;
    if (associateAssetsIds !== undefined && !("associatedAssetsIds" in data)) {
      data.associatedAssetsIds = associateAssetsIds;
    }
    return data;
  }
  return input;
}, StoryboardRowInputSchemaBase);

export type StoryboardRowInput = z.infer<typeof StoryboardRowInputSchemaBase>;

/**
 * Convert a validated structured row into the loose shape the storyboards write
 * pipeline (`normalizeStoryboardInput`) consumes. Enum fields (`shotSize`,
 * `cameraMovement`) and `soundEffects`/`emotion` are placed INSIDE `videoDesc`
 * so the lossy Chinese/English string normalizers are bypassed — a validated
 * `medium_close` must survive intact, not be re-classified to `close_up`.
 *
 * `continuityState` likewise travels inside `videoDesc` (where
 * `VideoDescSchema` owns it, and where `normalizeStoryboardInput` preserves
 * unknown sub-keys). `sceneAssetId` / `characterBindings` / `propAssetIds` /
 * `blocking` stay top-level for the write path to validate and persist;
 * `associatedAssetsIds` is already the canonical projection, in join order.
 * Absent / empty structured fields are omitted so a legacy row stays
 * distinguishable from a structured row with nothing to project.
 */
export function storyboardRowInputToWriteRow(row: StoryboardRowInput): Record<string, unknown> {
  return {
    sceneNo: row.sceneNo,
    order: row.order,
    durationSec: row.durationSec,
    trackId: row.trackId,
    visualPrompt: row.visualPrompt,
    subtitle: row.subtitle,
    scene: row.scene,
    characterAction: row.characterAction,
    associatedAssetsIds: row.associatedAssetsIds,
    ...(row.sceneAssetId !== undefined ? { sceneAssetId: row.sceneAssetId } : {}),
    ...(row.characterBindings.length > 0 ? { characterBindings: row.characterBindings } : {}),
    ...(row.propAssetIds.length > 0 ? { propAssetIds: row.propAssetIds } : {}),
    ...(row.blocking !== undefined ? { blocking: row.blocking } : {}),
    videoDesc: {
      ...(row.videoDescription ? { visual: row.videoDescription } : {}),
      ...(row.shotSize ? { shotSize: row.shotSize } : {}),
      ...(row.cameraMovement ? { cameraMovement: row.cameraMovement } : {}),
      ...(row.dialogue && row.dialogue.length > 0 ? { dialogue: row.dialogue } : {}),
      ...(row.continuityState !== undefined ? { continuityState: row.continuityState } : {}),
      soundEffects: row.soundEffects,
      emotion: row.emotion,
    },
  };
}
