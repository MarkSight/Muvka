import { z } from "zod";
import {
  CameraMovement,
  GenerationState,
  ProductionWorkspaceKind,
  ScriptWorkspaceKind,
  ShotSize,
} from "./enums.js";
import { PromoPurposeSchema, getPromoPurposePolicy } from "./project.js";

export const PROMO_CLIP_PLAN_MIN_COUNT = 1;
export const PROMO_CLIP_PLAN_MAX_COUNT = 50;

/**
 * One of the project-level script planning workspaces (skeleton / strategy /
 * clip_plan). `content` is the canonical markdown document the agent and user
 * co-edit; `structured` holds machine-readable extractions used downstream.
 */
export const ScriptWorkspaceSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  kind: ScriptWorkspaceKind,
  content: z.string().default(""),
  structured: z.record(z.unknown()).default({}),
  version: z.number().int().nonnegative().default(0),
  updatedAt: z.number(),
});
export type ScriptWorkspace = z.infer<typeof ScriptWorkspaceSchema>;

/**
 * One generated episode script (Project 1:N ScriptEpisode). Each
 * `<scriptItem name="…">…</scriptItem>` produced by the script-content skill
 * becomes (or updates) one durable row; `content` is the full episode
 * markdown. `extractState` tracks downstream asset extraction for this EP.
 */
export const ScriptEpisodeSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  /** display/order number — relations key on `id`, never on this */
  episode: z.number().int().positive().default(1),
  name: z.string().default(""),
  content: z.string().default(""),
  structured: z.record(z.unknown()).default({}),
  extractState: GenerationState.default("idle"),
  errorReason: z.string().nullable().default(null),
  version: z.number().int().nonnegative().default(0),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type ScriptEpisode = z.infer<typeof ScriptEpisodeSchema>;

/**
 * One production workspace document for one script episode
 * (unique per projectId + scriptEpisodeId + kind).
 */
export const EpisodeProductionWorkspaceSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  scriptEpisodeId: z.string(),
  kind: ProductionWorkspaceKind,
  content: z.string().default(""),
  structured: z.record(z.unknown()).default({}),
  version: z.number().int().nonnegative().default(0),
  updatedAt: z.number(),
});
export type EpisodeProductionWorkspace = z.infer<typeof EpisodeProductionWorkspaceSchema>;

/** ScriptEpisode N:N Asset usage join (replaces assets.relatedScriptIds JSON). */
export const ScriptEpisodeAssetSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  scriptEpisodeId: z.string(),
  assetId: z.string(),
  /** base asset or derived asset */
  assetKind: z.enum(["asset", "derived_asset"]).default("asset"),
  createdAt: z.number(),
});
export type ScriptEpisodeAsset = z.infer<typeof ScriptEpisodeAssetSchema>;

export const CharacterBioSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  gender: z.string().default(""),
  age: z.string().default(""),
  identity: z.string().default(""),
  personality: z.string().default(""),
  appearance: z.string().default(""),
  arc: z.string().default(""),
  speechStyle: z.string().default(""),
  bio: z.string().default(""),
});
export type CharacterBio = z.infer<typeof CharacterBioSchema>;

export const WorldbuildingSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  category: z.string().default("general"),
  content: z.string(),
  updatedAt: z.number(),
});
export type Worldbuilding = z.infer<typeof WorldbuildingSchema>;

export const GamePromoWorldBibleSchema = z
  .object({
    worldPremise: z.string().min(1),
    factions: z.array(z.string().min(1)).default([]),
    toneKeywords: z.array(z.string().min(1)).default([]),
    visualAnchors: z.array(z.string().min(1)).default([]),
    forbidden: z.array(z.string().min(1)).default([]),
    signatureMoments: z.array(z.string().min(1)).default([]),
  })
  .strict();
export type GamePromoWorldBible = z.infer<typeof GamePromoWorldBibleSchema>;

const GamePromoAspectSchema = z.enum(["16:9", "9:16", "1:1", "4:3", "3:4"]);

export const GamePromoStrategySchema = z
  .object({
    audience: z.string().min(1),
    platforms: z.array(z.string().min(1)).default([]),
    durationTiers: z
      .array(z.union([z.number().int().positive(), z.string().min(1)]))
      .default([15, 30, 45, 60]),
    aspectSet: z.array(GamePromoAspectSchema).min(1).default(["16:9", "9:16"]),
    narrativeStyles: z.array(z.string().min(1)).default([]),
    hookTypes: z.array(z.string().min(1)).default([]),
    ctaRules: z.record(z.unknown()).default({}),
    mutePolicy: z.string().min(1).default("readable"),
  })
  .strict();
export type GamePromoStrategy = z.infer<typeof GamePromoStrategySchema>;

/** Normalizes legacy strategy JSON without changing an explicitly configured aspect set. */
export function normalizeGamePromoStrategy(
  value: unknown,
  projectVideoRatio: string,
): GamePromoStrategy {
  const parsed = GamePromoStrategySchema.parse(value);
  const hasAspectSet =
    value !== null && typeof value === "object" && Object.hasOwn(value, "aspectSet");
  if (hasAspectSet) return parsed;
  const fallback = GamePromoAspectSchema.safeParse(projectVideoRatio);
  const configuredDefaultAspect = parsed.aspectSet[0];
  if (!configuredDefaultAspect) {
    throw new Error("game promo strategy default aspectSet is empty");
  }
  return {
    ...parsed,
    aspectSet: [fallback.success ? fallback.data : configuredDefaultAspect],
  };
}

export const ClipBriefSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1),
    narrativeStyleId: z.string().min(1),
    sceneStyleId: z.string().min(1),
    hookType: z.string().min(1),
    durationSec: z.number().int().positive(),
    aspects: z.array(GamePromoAspectSchema).min(1),
    castAssetIds: z.array(z.string().min(1)).default([]),
    sceneAssetIds: z.array(z.string().min(1)).default([]),
    newSettingNote: z.string().default(""),
    cta: z.string().min(1),
    status: z.enum(["draft", "committed"]).default("draft"),
    scriptEpisodeId: z.string().min(1).optional(),
    purpose: PromoPurposeSchema.optional(),
    gameplayProofAssetId: z.string().min(1).optional(),
    gameplayProofAtSec: z.number().finite().nonnegative().optional(),
    gameplayProofProvenance: z.enum(["imported", "synthesized"]).optional(),
    gameplayProofExemptionReason: z.string().trim().min(1).optional(),
    batchId: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((brief, ctx) => {
    const purpose = brief.purpose;
    const hasProof = Boolean(brief.gameplayProofAssetId);

    if (purpose) {
      const { gameplayProofRequired } = getPromoPurposePolicy(purpose);
      if (gameplayProofRequired && !hasProof) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["gameplayProofAssetId"],
          message: "gameplay_proof_required",
        });
      } else if (!gameplayProofRequired && !hasProof && !brief.gameplayProofExemptionReason) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["gameplayProofExemptionReason"],
          message: "gameplay_proof_exemption_reason_required",
        });
      }
    }

    if (hasProof && brief.gameplayProofAtSec === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["gameplayProofAtSec"],
        message: "gameplay_proof_timing_required",
      });
    }
    if (brief.gameplayProofAtSec !== undefined && brief.gameplayProofAtSec > 3) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["gameplayProofAtSec"],
        message: "gameplay_proof_too_late",
      });
    }
    if (hasProof && brief.gameplayProofProvenance === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["gameplayProofProvenance"],
        message: "gameplay_proof_provenance_required",
      });
    }
    if (purpose === "official_trailer" && brief.gameplayProofProvenance === "synthesized") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["gameplayProofProvenance"],
        message: "synthesized_proof_not_allowed",
      });
    }
  });
export type ClipBrief = z.infer<typeof ClipBriefSchema>;

export const EpisodeOutlineSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  episode: z.number().int().positive(),
  title: z.string().default(""),
  summary: z.string().default(""),
  hook: z.string().default(""),
  paywallPoint: z.boolean().default(false),
  coveredEventIds: z.array(z.string()).default([]),
  durationSec: z.number().int().nonnegative().default(0),
});
export type EpisodeOutline = z.infer<typeof EpisodeOutlineSchema>;

export const LoopRecipeVariantAxisSchema = z.enum(["hook", "style", "cast", "cta", "duration"]);
export type LoopRecipeVariantAxis = z.infer<typeof LoopRecipeVariantAxisSchema>;

export const LoopRecipeCastingSchema = z
  .object({
    total: z.number().int().positive(),
    leadCount: z.number().int().positive(),
    supportCount: z.number().int().nonnegative(),
    pool: z.array(z.string().min(1)).default([]),
    rotation: z.enum(["round_robin", "random", "weighted"]).default("round_robin"),
    seed: z.string().min(1).default("default"),
    noRepeatWithinN: z.number().int().nonnegative().default(0),
  })
  .superRefine((casting, ctx) => {
    if (casting.leadCount + casting.supportCount !== casting.total) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["total"],
        message: "casting.total must equal leadCount + supportCount",
      });
    }
  });
export type LoopRecipeCasting = z.infer<typeof LoopRecipeCastingSchema>;

const LoopRecipeAudioSchema = z
  .object({
    source: z.literal("ltx_sync").default("ltx_sync"),
    narration: z.boolean().default(false),
    music: z.literal(false).default(false),
  })
  .catchall(z.unknown());

const LoopRecipeOverlaySchema = z
  .object({
    subtitles: z.boolean().default(true),
    gameName: z.boolean().default(true),
    cta: z.boolean().default(true),
  })
  .catchall(z.unknown());

/** The frozen, project-scoped instruction for one batch loop. */
export const LoopRecipeSchema = z.object({
  name: z.string().min(1),
  purpose: PromoPurposeSchema.default("ua_creative"),
  narrativeStyleIds: z.array(z.string().min(1)).default([]),
  sceneStyleIds: z.array(z.string().min(1)).default([]),
  formats: z.array(z.string().min(1)).default([]),
  casting: LoopRecipeCastingSchema,
  durationTiers: z
    .array(z.union([z.string().min(1), z.number().positive()]))
    .default([15, 30, 45, 60]),
  aspects: z
    .array(z.enum(["16:9", "9:16", "1:1", "4:3", "3:4"]))
    .min(1)
    .default(["16:9", "9:16"]),
  locales: z
    .array(z.enum(["zh", "en"]))
    .min(1)
    .default(["zh", "en"]),
  count: z.number().int().min(1).max(200),
  variantAxis: LoopRecipeVariantAxisSchema.default("hook"),
  variantsPerClip: z.number().int().positive().default(1),
  gameplayProof: z
    .object({
      required: z.boolean().default(true),
      poolAssetIds: z.array(z.string().min(1)).default([]),
    })
    .default({}),
  audio: LoopRecipeAudioSchema.default({}),
  overlay: LoopRecipeOverlaySchema.default({}),
  engineTier: z.string().min(1).default("preview"),
  maxRetries: z.number().int().nonnegative().default(2),
  concurrency: z.number().int().positive().default(1),
});
export type LoopRecipe = z.infer<typeof LoopRecipeSchema>;

/** Fixed attribution vector written by the generation pipeline for each deliverable. */
export const CreativeTagsSchema = z
  .object({
    purpose: PromoPurposeSchema,
    hookType: z.string().min(1),
    hookVariantId: z.string().min(1),
    narrativeStyleId: z.string().min(1),
    sceneStyleId: z.string().min(1),
    castRoles: z.array(z.string().min(1)).min(1),
    durationTier: z.union([z.string().min(1), z.number().positive()]),
    aspect: z.enum(["16:9", "9:16", "1:1", "4:3", "3:4"]),
    gameplayProofKind: z.enum(["clip", "card", "ui", "synth"]),
    gameplayProofProvenance: z.enum(["imported", "synthesized"]),
    ctaVariant: z.string().min(1),
    audioTone: z.string().min(1),
    engine: z.string().min(1),
    seed: z.string().min(1),
  })
  .strict();
export type CreativeTags = z.infer<typeof CreativeTagsSchema>;

/** One shootable beat in a game promotion clip. */
export const PromoClipShotSchema = z.object({
  shotSize: ShotSize,
  cameraMovement: CameraMovement,
  character: z.string().min(1),
  scene: z.string().min(1),
  action: z.string().min(1),
  soundEffect: z.string().min(1),
});
export type PromoClipShot = z.infer<typeof PromoClipShotSchema>;

export const PromoClipHookSchema = z.object({
  shot: PromoClipShotSchema,
  form: z.enum(["movement_first", "unexpected_visual", "tight_subject"]),
});
export type PromoClipHook = z.infer<typeof PromoClipHookSchema>;

export const PromoClipHookVariantSchema = z.object({
  id: z.string().min(1),
  summary: z.string().min(1),
  independent: z.literal(true),
});
export type PromoClipHookVariant = z.infer<typeof PromoClipHookVariantSchema>;

export const PromoClipGameplayProofBeatSchema = z.object({
  beat: z.string().min(1),
  assetId: z.string().min(1),
});
export type PromoClipGameplayProofBeat = z.infer<typeof PromoClipGameplayProofBeatSchema>;

export const PromoClipLocaleCopySchema = z
  .object({
    zh: z.string().min(1),
    en: z.string().min(1),
  })
  .strict();
export type PromoClipLocaleCopy = z.infer<typeof PromoClipLocaleCopySchema>;

export const PromoClipOverlayTextSchema = z
  .object({
    text: PromoClipLocaleCopySchema,
    startSec: z.number().nonnegative(),
    endSec: z.number().positive(),
  })
  .refine(({ startSec, endSec }) => endSec > startSec, {
    message: "overlayText.endSec must be greater than startSec",
  });
export type PromoClipOverlayText = z.infer<typeof PromoClipOverlayTextSchema>;

/**
 * Canonical structured output for one independent promotion clip.
 * Text is an overlay-layer input; the script never carries a visual-model
 * prompt or an instruction to render readable text in the generated frame.
 */
export const PromoClipScriptSchema = z
  .object({
    hook: PromoClipHookSchema,
    body: z.array(PromoClipShotSchema).min(2).max(5),
    payoff: z.array(PromoClipShotSchema).min(1).max(2),
    muteReadable: z.string().min(1),
    audioDirection: z.string().min(1),
    aspectNotes: z.object({
      "16:9": z.string().min(1),
      "9:16": z.string().min(1),
    }),
    hookVariants: z.array(PromoClipHookVariantSchema).min(1),
    gameplayProofBeat: PromoClipGameplayProofBeatSchema,
    hookPromise: z.string().min(1),
    promiseFulfilledAtSec: z.number().nonnegative(),
    overlayText: z.array(PromoClipOverlayTextSchema),
    cta: PromoClipLocaleCopySchema,
  })
  .strict();
export type PromoClipScript = z.infer<typeof PromoClipScriptSchema>;
