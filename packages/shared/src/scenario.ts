import { z } from "zod";
import {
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

export const ScenarioStageConfigSchema = z.object({
  /** Stage capability id — must exist in the capability catalog. */
  id: z.string().min(1),
  /** Whether the docked AgentChatPanel appears on this stage. */
  panel: z.boolean().default(false),
});
export type ScenarioStageConfig = z.infer<typeof ScenarioStageConfigSchema>;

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
});
export type ScenarioConfig = z.infer<typeof ScenarioConfigSchema>;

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
