import { z } from "zod";

export const PromptTargetKind = z.enum([
  "asset",
  "derived_asset",
  "storyboard",
  "video_track",
  "image_flow",
]);
export type PromptTargetKind = z.infer<typeof PromptTargetKind>;

export const PromptGenerationMode = z.enum(["generate", "regenerate"]);
export type PromptGenerationMode = z.infer<typeof PromptGenerationMode>;

export const PromptDependencyRequirement = z.enum([
  "required",
  "conditional",
  "optional",
  "forbidden",
]);
export type PromptDependencyRequirement = z.infer<typeof PromptDependencyRequirement>;

export const PromptDependencyConsumption = z.enum([
  "emit",
  "constrain",
  "format",
  "reference",
  "validate",
  "bind",
  "audit",
  "omit",
]);
export type PromptDependencyConsumption = z.infer<typeof PromptDependencyConsumption>;

export const PromptDependencyNodeSchema = z.object({
  id: z.string(),
  source: z.string(),
  requirement: PromptDependencyRequirement,
  order: z.number().int().nonnegative(),
  fingerprint: z.string(),
  summary: z.string(),
  /**
   * Optional un-truncated, human-readable rendering of this node's fact — set
   * only where a plain-text form exists (e.g. the blocking node's projected
   * spatial description). `summary` stays a truncated JSON audit snippet for
   * every node; `detail` is what a basis-preview UI should show first when
   * present, falling back to `summary` otherwise.
   */
  detail: z.string().optional(),
});
export type PromptDependencyNode = z.infer<typeof PromptDependencyNodeSchema>;

export const PromptDependencyReceiptSchema = z.object({
  nodeId: z.string(),
  consumption: z.array(PromptDependencyConsumption).min(1),
  evidence: z.string(),
});
export type PromptDependencyReceipt = z.infer<typeof PromptDependencyReceiptSchema>;

export const PromptDependencyManifestSchema = z.object({
  version: z.literal(1),
  target: z.object({
    kind: PromptTargetKind,
    id: z.string(),
  }),
  nodes: z.array(PromptDependencyNodeSchema),
  receipts: z.array(PromptDependencyReceiptSchema),
  closed: z.boolean(),
  fingerprint: z.string(),
});
export type PromptDependencyManifest = z.infer<typeof PromptDependencyManifestSchema>;

export const GenerateObjectPromptInputSchema = z.object({
  target: z.object({
    kind: PromptTargetKind,
    id: z.string(),
  }),
  mode: PromptGenerationMode.default("generate"),
  expectedPromptFingerprint: z.string().nullable().default(null),
  authoringModel: z.string().nullable().default(null),
  /**
   * D-005: `true` skips the DB write and delivers the candidate text via the
   * generation stream instead, so the caller can diff before committing.
   */
  reviewMode: z.boolean().default(false),
  /**
   * D-023: when set, the assembled system prompt appends a "rewrite the output
   * in {translateTo}, preserving meaning and style" instruction. Used by the
   * translation-preview entry in the generation bar.
   */
  translateTo: z.enum(["en", "zh"]).nullable().default(null),
});
export type GenerateObjectPromptInput = z.infer<typeof GenerateObjectPromptInputSchema>;
