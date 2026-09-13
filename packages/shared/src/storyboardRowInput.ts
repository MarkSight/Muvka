import { z } from "zod";
import { CameraMovement, ShotSize } from "./enums.js";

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
 * Backward-compatible field: accepts the old misspelling `associateAssetsIds`
 * and normalises it to `associatedAssetsIds` (the canonical name). Both are
 * accepted at parse time; the output always uses `associatedAssetsIds`.
 */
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
    /** ids of assets referenced in this shot (assets or derived assets) */
    associatedAssetsIds: z.array(z.string()).default([]),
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
  });

/**
 * Pre-process step that normalises the old misspelled field name
 * `associateAssetsIds` to the canonical `associatedAssetsIds` so the base
 * schema only needs to know about the canonical name.
 */
export const StoryboardRowInputSchema = z.preprocess(
  (input) => {
    if (typeof input === "object" && input !== null) {
      const data = { ...(input as Record<string, unknown>) };
      if ("associateAssetsIds" in data && !("associatedAssetsIds" in data)) {
        data.associatedAssetsIds = data.associateAssetsIds;
        delete data.associateAssetsIds;
      }
      return data;
    }
    return input;
  },
  StoryboardRowInputSchemaBase,
);

export type StoryboardRowInput = z.infer<typeof StoryboardRowInputSchemaBase>;

/**
 * Convert a validated structured row into the loose shape the storyboards write
 * pipeline (`normalizeStoryboardInput`) consumes. Enum fields (`shotSize`,
 * `cameraMovement`) and `soundEffects`/`emotion` are placed INSIDE `videoDesc`
 * so the lossy Chinese/English string normalizers are bypassed — a validated
 * `medium_close` must survive intact, not be re-classified to `close_up`.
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
    videoDesc: {
      ...(row.videoDescription ? { visual: row.videoDescription } : {}),
      ...(row.shotSize ? { shotSize: row.shotSize } : {}),
      ...(row.cameraMovement ? { cameraMovement: row.cameraMovement } : {}),
      ...(row.dialogue && row.dialogue.length > 0 ? { dialogue: row.dialogue } : {}),
      soundEffects: row.soundEffects,
      emotion: row.emotion,
    },
  };
}
