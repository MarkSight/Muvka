import { z } from "zod";
import {
  type CreativeObjectCapability,
  CreativeObjectCapabilitySchema,
  EMPTY_SCENARIO_OBJECT_GRAPH,
  EMPTY_SCENARIO_STAGE_GRAPH,
  ScenarioCapabilityBindingSchema,
  ScenarioObjectGraphSchema,
  ScenarioReviewGateSchema,
  ScenarioStageGraphSchema,
} from "./workflowObject.js";

/**
 * Scenario configuration — the admin-editable composition of atomic stage
 * capabilities (menus, docked panel, injected skills, entry page, agent role
 * prompt) plus the publish switch that controls the project-creation entry.
 *
 * Stage ids reference the code-owned capability catalog
 * (apps/web/src/lib/scenarios/catalog.ts); a config never invents new stage
 * pages, it only composes the ones that exist.
 */

export const SCENARIO_ID_RE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;

/** Guardrail: a runaway role prompt would bloat the frozen agent prompt. */
export const SCENARIO_ROLE_PROMPT_MAX = 8000;

/**
 * Where a scenario's creative work starts from.
 *
 * - `novel`: an imported/authored source novel drives chapters → chapter events
 *   → planning documents. This is comic_drama and stays the default so every
 *   existing config keeps its current prerequisites.
 * - `brief`: there is no source novel; the project brief (`projects.intro`) is
 *   the seed the first planning document is generated from.
 *
 * Consumed by the creative-document prerequisites owner
 * (`creativeDocumentTasks`) and the per-turn project context, so a non-novel
 * scenario never asks the user for chapter events it has no way to produce.
 *
 * Deliberately *derived* from the object graph rather than stored as its own
 * column: "this scenario has a novel object" and "this scenario is seeded by a
 * novel" are the same statement, and a second stored field could only ever
 * disagree with the graph the rest of the workflow model is validated against.
 */
export const SCENARIO_SOURCE_KINDS = ["novel", "brief"] as const;
export const ScenarioSourceKindSchema = z.enum(SCENARIO_SOURCE_KINDS);
export type ScenarioSourceKind = z.infer<typeof ScenarioSourceKindSchema>;

export function scenarioSourceKind(scenario: {
  objectGraph: { objects: string[] };
}): ScenarioSourceKind {
  // An empty graph is a pre-objectization config, not a declaration that the
  // scenario has no novel — those keep the legacy novel-sourced prerequisites.
  if (scenario.objectGraph.objects.length === 0) return "novel";
  return scenario.objectGraph.objects.includes("novel") ? "novel" : "brief";
}

/**
 * Explicit source kinds carried by unified creative plans
 * (`creative_plan_v1.brief.source`). Unlike the legacy graph inference above,
 * these are stated by the plan itself: an original ("idea") plan needs no
 * novel object and no chapter_events, and a "mixed" plan keeps its novel
 * material. Legacy scenarios continue deriving their source from the graph.
 */
export const UNIFIED_SOURCE_KINDS = ["idea", "novel", "mixed"] as const;
export const UnifiedSourceKindSchema = z.enum(UNIFIED_SOURCE_KINDS);
export type UnifiedSourceKind = z.infer<typeof UnifiedSourceKindSchema>;

/**
 * Map an explicit plan source onto the legacy prerequisites view. Never
 * consults an object graph — the same scenario must yield different
 * prerequisites for an idea plan and a novel plan.
 */
export function scenarioSourceKindForPlanSource(source: UnifiedSourceKind): ScenarioSourceKind {
  return source === "idea" ? "brief" : "novel";
}

export const ScenarioStageConfigSchema = z.object({
  /** Stage capability id — must exist in the capability catalog. */
  id: z.string().min(1),
  /** Whether the docked AgentChatPanel appears on this stage. */
  panel: z.boolean().default(false),
});
export type ScenarioStageConfig = z.infer<typeof ScenarioStageConfigSchema>;

/**
 * Scenario parameter definition for parameterized scenarios (Phase 3.1).
 * Parameters allow scenarios to be customized at instantiation time.
 */
export const ScenarioParameterSchema = z.object({
  /** Parameter key used in context and condition evaluation. */
  key: z.string().min(1).max(80),
  /** Parameter value type. */
  type: z.enum(["boolean", "number", "string", "enum"]),
  /** Default value when not specified at instantiation. */
  default: z.unknown(),
  /** Allowed values for enum type parameters. */
  options: z.array(z.string()).optional(),
  /** Human-readable label for UI display. */
  label: z.string().max(120).default(""),
});
export type ScenarioParameter = z.infer<typeof ScenarioParameterSchema>;

export const ScenarioConfigSchema = z.object({
  /** Stored into projects.projectType; snake_case slug. */
  id: z.string().regex(SCENARIO_ID_RE),
  /** Plain display name (admin input). Builtin scenarios localize via i18n instead. */
  name: z.string().min(1).max(120),
  description: z.string().max(500).default(""),
  /** Icon name from the shared stage icon map; unknown names fall back in the UI layer. */
  icon: z.string().default("boxes"),
  /** 放出 — published scenarios appear at the project-creation entry. */
  published: z.boolean().default(false),
  /** Landing stage after project creation; must be one of `stages`. */
  entryStageId: z.string().nullable().default(null),
  stages: z.array(ScenarioStageConfigSchema).default([]),
  /** Skill names injected for this scenario's agent; empty = all enabled skills. */
  skills: z.array(z.string().min(1)).default([]),
  /** Optional agent role prompt override; null = engine default. */
  rolePrompt: z.string().max(SCENARIO_ROLE_PROMPT_MAX).nullable().default(null),
  /**
   * Objectized workflow model. Stages still decide the visible workspace
   * containers, while objectGraph/stageGraph describe the creative objects and
   * intra-scenario flow those containers operate on.
   */
  objectGraph: ScenarioObjectGraphSchema.default(EMPTY_SCENARIO_OBJECT_GRAPH),
  stageGraph: ScenarioStageGraphSchema.default(EMPTY_SCENARIO_STAGE_GRAPH),
  capabilityBindings: z.array(ScenarioCapabilityBindingSchema).default([]),
  reviewGates: z.array(ScenarioReviewGateSchema).default([]),
  /**
   * Scenario-specific custom object capabilities (Phase 1.4).
   * These extend the builtin CREATIVE_OBJECT_CAPABILITIES for this scenario only.
   * Objects defined here are valid within this scenario's objectGraph.
   */
  customObjects: z.array(CreativeObjectCapabilitySchema).default([]),
  /**
   * Inheritance: this scenario extends another scenario (Phase 3.1).
   * The base scenario's config is merged with this overlay.
   * Null means no inheritance (standalone scenario).
   */
  extends: z.string().regex(SCENARIO_ID_RE).nullable().default(null),
  /**
   * Parameterized scenario definitions (Phase 3.1).
   * Parameters allow scenarios to be customized at instantiation time.
   */
  parameters: z.array(ScenarioParameterSchema).default([]),
  /**
   * Provider prerequisites (Phase 4.1).
   * Lists provider kinds required for this scenario to function fully.
   * Missing providers produce warnings (not blocking) at project creation.
   */
  requiredProviders: z.array(z.enum(["text", "image", "video", "tts"])).default([]),
  //
  // There is deliberately no `customTaskTypes` here. A scenario-registered task
  // type had no execution path at any layer: `TaskCenter.create` parses
  // `input.type` against the builtin `TaskType` enum and throws for anything
  // else, workers are registered per builtin type, and `scenario_configs` never
  // had a column for it — `saveScenarioConfig` validated against the field and
  // then dropped it, so it silently vanished on reload. Its only real effect was
  // to exempt a capability binding from `findUnknownBindingTaskTypes`, i.e. to
  // permit exactly the silently-dead workflow node that check exists to prevent.
  // Registering a new task type means adding it to the `TaskType` enum, giving
  // it a capability entry and registering a worker.
});
export type ScenarioConfig = z.infer<typeof ScenarioConfigSchema>;
/**
 * Input type for scenario configs — allows omitting fields with defaults.
 * Use this for builtin scenario definitions in registry.ts.
 */
export type ScenarioConfigInput = z.input<typeof ScenarioConfigSchema>;

/** Payload accepted by PUT /api/scenarios/:id (id comes from the route). */
export const ScenarioConfigUpdateSchema = ScenarioConfigSchema.omit({ id: true });
export type ScenarioConfigUpdate = z.infer<typeof ScenarioConfigUpdateSchema>;

/**
 * Duplicate stage ids would render duplicate nav entries and break per-stage
 * keys; reject at the write boundary (D9).
 */
export function findDuplicateStageIds(stages: ScenarioStageConfig[]): string[] {
  const seen = new Set<string>();
  const dupes = new Set<string>();
  for (const stage of stages) {
    if (seen.has(stage.id)) dupes.add(stage.id);
    seen.add(stage.id);
  }
  return [...dupes];
}
