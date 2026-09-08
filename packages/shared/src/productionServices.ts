import { z } from "zod";
import {
  type CreativePlan,
  type GenerationMode,
  NonNegativeIntSchema,
  PlanIdSchema,
  type PlanPatch,
  PlanPatchSchema,
  type ProductionResult,
  RationalFpsSchema,
} from "./creativePlan.js";
import {
  type CapabilityProfile,
  CapabilityProfileSchema,
  type GeneratedMediaSchema,
  type GenerationOutcomeSchema,
  type GenerationSnapshotSchema,
  type MaterialManifestSchema,
} from "./productionMedia.js";
import type { QualityEvidenceSchema, RepairProposalSchema } from "./productionQuality.js";
import type { BudgetViewSchema } from "./productionRun.js";

/**
 * PORTS — the six real service boundaries E's workers consume (contracts.md
 * §PORTS). A defines every input/output; each port has exactly one owning
 * module (C/D/F/B/G/H) and E is the only final wiring consumer.
 *
 * This is deliberately NOT a plugin registry: the port set is closed. There
 * is no always-succeed default — an unwired port fails loudly so E-06 can
 * never mistake a stub for a working production path.
 */

// ---------------------------------------------------------------------------
// Shared request pieces
// ---------------------------------------------------------------------------

export const PlanSliceSchema = z
  .object({
    goal: z.string().min(1).max(4000),
    shotIds: z.array(PlanIdSchema).max(500).default([]),
    groupIds: z.array(PlanIdSchema).max(500).default([]),
    anchorIds: z.array(PlanIdSchema).max(200).default([]),
    factIds: z.array(PlanIdSchema).max(200).default([]),
    /** Bounded surrounding context, e.g. adjacent scene summaries. */
    contextNotes: z.string().max(8000).default(""),
  })
  .strict();
export type PlanSlice = z.infer<typeof PlanSliceSchema>;

export const MaterialGapSchema = z
  .object({
    semanticRole: z.string().min(1).max(100),
    subjectId: PlanIdSchema.nullable(),
    reason: z.string().min(1).max(2000),
  })
  .strict();
export type MaterialGap = z.infer<typeof MaterialGapSchema>;

export const TimelineRefSchema = z
  .object({
    timelineId: PlanIdSchema,
    revision: NonNegativeIntSchema,
    /** Rational fps of the composed timeline. */
    fps: RationalFpsSchema,
    durationMs: z.number().int().positive(),
  })
  .strict();
export type TimelineRef = z.infer<typeof TimelineRefSchema>;

export const ArtifactRefSchema = z
  .object({
    artifactId: PlanIdSchema,
    kind: z.enum(["main", "episode", "variant", "attachment"]),
    candidateId: PlanIdSchema.nullable().default(null),
    timelineId: PlanIdSchema.nullable().default(null),
    planRevision: NonNegativeIntSchema,
    /** Hash of the persisted file; player and download must agree on it. */
    contentHash: z.string().min(1).max(256),
    location: z
      .object({ kind: z.enum(["local_path", "remote_url"]), value: z.string().min(1).max(2000) })
      .strict(),
    durationMs: z.number().int().nonnegative(),
    widthPx: z.number().int().positive().nullable().default(null),
    heightPx: z.number().int().positive().nullable().default(null),
    fps: RationalFpsSchema.nullable().default(null),
    tracks: z.array(z.string().min(1).max(100)).max(20).default([]),
    /** Quality gate record backing this artifact, when one exists. */
    gateRef: z.string().min(1).max(256).nullable().default(null),
    derivedFrom: z
      .object({ artifactId: PlanIdSchema, revision: NonNegativeIntSchema })
      .strict()
      .nullable()
      .default(null),
  })
  .strict();
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>;

// ---------------------------------------------------------------------------
// The closed port set
// ---------------------------------------------------------------------------

export const PRODUCTION_SERVICE_KEYS = [
  "planSkillRunner",
  "commitPlan",
  "prepareMaterials",
  "compileRequest",
  "submitGeneration",
  "assessQuality",
  "planRepair",
  "renderTimeline",
] as const;
export type ProductionServiceKey = (typeof PRODUCTION_SERVICE_KEYS)[number];

/** C — run the bounded planning/repair skill and return a validated proposal. */
export type PlanSkillRunnerPort = (input: {
  kind: "plan" | "repair";
  planRef: { planId: string; revision: number };
  slice: PlanSlice;
  allowedTools: readonly string[];
}) => Promise<
  ProductionResult<{ patch?: PlanPatch; repair?: z.infer<typeof RepairProposalSchema> }>
>;

/** D — CAS-commit a validated patch and return the invalidation closure. */
export type CommitPlanPort = (input: {
  patch: PlanPatch;
  actor: string;
}) => Promise<
  ProductionResult<{
    planId: string;
    revision: number;
    invalidated: {
      shots: string[];
      groups: string[];
      anchors: string[];
      deliverables: string[];
    };
  }>
>;

/** F — material planning/preparation for one generation group. */
export type PrepareMaterialsPort = (input: {
  planRef: { planId: string; revision: number };
  groupId: string;
  profile: CapabilityProfile | null;
}) => Promise<
  ProductionResult<
    | { status: "ready"; manifest: z.infer<typeof MaterialManifestSchema> }
    | { status: "gaps"; gaps: MaterialGap[] }
  >
>;

/** B — compile a frozen generation request from slice + manifest + profile. */
export type CompileRequestPort = (input: {
  planRef: { planId: string; revision: number };
  groupId: string;
  manifest: z.infer<typeof MaterialManifestSchema>;
  profile: CapabilityProfile;
}) => Promise<ProductionResult<{ snapshot: z.infer<typeof GenerationSnapshotSchema> }>>;

/** B/E — submit a frozen snapshot and surface the explicit outcome branches. */
export type SubmitGenerationPort = (input: {
  snapshot: z.infer<typeof GenerationSnapshotSchema>;
}) => Promise<ProductionResult<{ outcome: z.infer<typeof GenerationOutcomeSchema> }>>;

/** G — real media assessment; may return uncertain, never fabricated pass. */
export type AssessQualityPort = (input: {
  snapshot: z.infer<typeof GenerationSnapshotSchema>;
  media: z.infer<typeof GeneratedMediaSchema>;
}) => Promise<ProductionResult<{ evidences: z.infer<typeof QualityEvidenceSchema>[] }>>;

/** G — one concrete bounded repair proposal for E to authorize. */
export type PlanRepairPort = (input: {
  snapshot: z.infer<typeof GenerationSnapshotSchema>;
  evidences: z.infer<typeof QualityEvidenceSchema>[];
  attempt: number;
  budgetView: z.infer<typeof BudgetViewSchema>;
}) => Promise<ProductionResult<{ proposal: z.infer<typeof RepairProposalSchema> }>>;

/** H — compose audio/timeline/layers into a persisted artifact. */
export type RenderTimelinePort = (input: {
  planRef: { planId: string; revision: number };
  timeline: TimelineRef;
}) => Promise<ProductionResult<{ artifact: ArtifactRef }>>;

export interface ProductionServices {
  planSkillRunner: PlanSkillRunnerPort;
  commitPlan: CommitPlanPort;
  prepareMaterials: PrepareMaterialsPort;
  compileRequest: CompileRequestPort;
  submitGeneration: SubmitGenerationPort;
  assessQuality: AssessQualityPort;
  planRepair: PlanRepairPort;
  renderTimeline: RenderTimelinePort;
}

const UNWIRED_FLAG = "__unwired_production_service";

function notWired(key: ProductionServiceKey): () => Promise<never> {
  const unwired = async () => {
    throw new Error(`production service "${key}" is not wired`);
  };
  Object.defineProperty(unwired, UNWIRED_FLAG, { value: key, enumerable: false });
  return unwired;
}

/**
 * Assemble the service bag for one worker process. Missing ports fail with a
 * named error on every call — production never gets a silent success stub.
 * Tests inject explicit fakes per port.
 */
export function createProductionServices(
  overrides: Partial<ProductionServices> = {},
): ProductionServices {
  const services = {} as Record<ProductionServiceKey, unknown>;
  for (const key of PRODUCTION_SERVICE_KEYS) {
    services[key] = overrides[key] ?? notWired(key);
  }
  return services as ProductionServices;
}

export function isServiceWired(services: ProductionServices, key: ProductionServiceKey): boolean {
  return (
    (services[key] as Partial<Record<typeof UNWIRED_FLAG, unknown>>)[UNWIRED_FLAG] === undefined
  );
}

// ---------------------------------------------------------------------------
// ScenarioProductionModule — the three professional scenario modules (J/K/L)
// ---------------------------------------------------------------------------

/** The trusted-media facts a module may validate against (asset/candidate ids
 * with verified content hashes). Persistence stays in the caller. */
export interface SourceCatalog {
  /** Asset ids whose media is verified/approved, with content hashes. */
  trustedAssetIds: Readonly<Record<string, string>>;
  /** Novel ids available as adaptation sources. */
  novelIds: readonly string[];
  /** Fact ids currently carrying status "verified". */
  verifiedFactIds: readonly string[];
  /** Facts deliberately marked unknown. */
  unknownFactIds: readonly string[];
}

export interface PlanValidationIssue {
  code: string;
  message: string;
  field?: string;
}

export interface PlanValidation {
  valid: boolean;
  errors: PlanValidationIssue[];
  warnings: PlanValidationIssue[];
}

export interface ProductionGroupRequirement {
  groupId: string;
  mode: GenerationMode;
  /** Trusted-capture requirement: this group must reuse real media, not AI-generate it. */
  requiresTrustedMedia: boolean;
  requiredAnchorIds: string[];
  notes: string[];
}

export interface ProductionRequirements {
  groups: ProductionGroupRequirement[];
  /** Global capability notes, e.g. "no image model → text-to-video only". */
  capabilityNotes: string[];
}

export interface QualityRequirement {
  /** Check family from the shared QualityCheckKind vocabulary. */
  kind: "technical" | "identity" | "fact" | "audio" | "timeline";
  /** Stable scenario-scoped requirement id. */
  requirementId: string;
  required: boolean;
  description: string;
  /** Scope the requirement applies to. */
  targetIds: string[];
}

/**
 * One scenario's professional semantics. Implementations are pure: they never
 * access queues, approve spend, write plans or touch the network (contracts.md
 * §ScenarioProductionModule). J/K/L own the implementations; D registers them.
 */
export interface ScenarioProductionModule {
  scenario: CreativePlan["scenario"];
  validate(plan: CreativePlan, sources: SourceCatalog): ProductionResult<PlanValidation>;
  planRequirements(
    plan: CreativePlan,
    capabilities: { imageModelAvailable: boolean; videoModes: readonly GenerationMode[] },
  ): ProductionResult<ProductionRequirements>;
  qualityRequirements(plan: CreativePlan): ProductionResult<QualityRequirement[]>;
}
