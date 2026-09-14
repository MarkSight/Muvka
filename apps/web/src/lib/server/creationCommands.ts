import { createHash } from "node:crypto";
import { type MarkArtLandDb, projects, scriptWorkspaces } from "@markartland/db";
import {
  type CreativePlan,
  type PlanScenario,
  newId,
  now,
  validateCreativePlan,
} from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { commitProductionPlanProposal } from "./creativeDocumentTasks";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";
import { createProject } from "./dataObjects/projectCommands";
import { validatePlanWithRegistry } from "./productionScenarioRegistry";

const DEFAULT_CONTENT_LOCALE = "zh-CN";
const PLAN_WORKSPACE_KIND = "clip_plan";

export interface InitialPlanInput {
  projectId: string;
  planId: string;
  scenario: PlanScenario;
  brief: string;
  title?: string;
  contentLocale?: string;
}

export interface InitialPlanResult {
  plan: CreativePlan;
  workspaceId: string;
  revision: number;
  reused: boolean;
}

/**
 * Build the smallest valid plan that can be reviewed and extended.
 *
 * This is a deterministic user-input scaffold. It deliberately does not
 * infer a product claim, gameplay capture, character identity, or generated
 * media. Those references must be supplied later through the relevant
 * scenario/asset command.
 */
export function buildInitialCreativePlan(input: InitialPlanInput): CreativePlan {
  const idea = input.brief.trim();
  const sceneId = newId("scene");
  const shotId = newId("shot");
  const groupId = newId("group");
  const deliverableId = newId("deliverable");
  const summary = `用户简介：${idea}`;
  const action = "待根据计划补充具体动作与镜头设计";
  const base = {
    format: "creative_plan_v1" as const,
    schemaVersion: 1 as const,
    projectId: input.projectId,
    planId: input.planId,
    revision: 0,
    brief: {
      idea,
      source: { kind: "idea" as const },
      goal: "根据用户简介完善创作计划并在确认后制作",
      contentLocale: input.contentLocale?.trim() || DEFAULT_CONTENT_LOCALE,
      constraints: [],
    },
    facts: [],
    anchors: [],
    shots: [
      {
        id: shotId,
        sceneId,
        goal: "待用户确认",
        action,
        lineIds: [],
        timing: { durationMs: 3000 },
        cameraIntent: "待用户确认",
      },
    ],
    groups: [
      {
        id: groupId,
        shotIds: [shotId],
        mode: "text" as const,
        targetDurationMs: 3000,
        anchorIds: [],
        notes: "计划草稿；尚未提交任何生成任务",
      },
    ],
    deliverables: [
      {
        id: deliverableId,
        kind: "main" as const,
        order: 0,
        requiredShotIds: [shotId],
        requiredLayers: [],
        audio: {
          dialogue: false,
          narration: false,
          music: false,
          sfx: false,
          subtitles: false,
        },
        spec: {
          widthPx: 1920,
          heightPx: 1080,
          container: "mp4" as const,
        },
        required: true,
      },
    ],
  };

  switch (input.scenario) {
    case "comic_drama":
      return {
        ...base,
        scenario: input.scenario,
        story: {
          scenes: [
            {
              id: sceneId,
              title: "待定场景",
              summary,
              characterIds: [],
              lines: [],
              location: "待定",
            },
          ],
        },
      };
    case "game_promo":
      return {
        ...base,
        scenario: input.scenario,
        story: {
          primaryGoal: "待用户确认",
          sellingPoint: "待用户确认",
          scenes: [{ id: sceneId, kind: "hook", description: summary }],
          cta: { text: "待用户确认" },
        },
      };
    case "ad_series":
      return {
        ...base,
        scenario: input.scenario,
        story: {
          productName: input.title?.trim() || "未命名产品",
          brandConstraints: [],
          scenes: [{ id: sceneId, kind: "situation", description: summary, factIds: [] }],
          cta: { text: "待用户确认" },
        },
      };
  }
}

function requestHash(input: {
  scenario: PlanScenario;
  brief: string;
  title?: string;
  contentLocale?: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        scenario: input.scenario,
        brief: input.brief.trim(),
        title: input.title?.trim() ?? "",
        contentLocale: input.contentLocale?.trim() || DEFAULT_CONTENT_LOCALE,
      }),
    )
    .digest("hex");
}

function readRequestRecord(
  db: MarkArtLandDb,
  projectId: string,
  requestId: string,
): { projectId: string; plan: CreativePlan; workspaceId: string } | null {
  const workspace = db
    .select()
    .from(scriptWorkspaces)
    .where(
      and(
        eq(scriptWorkspaces.projectId, projectId),
        eq(scriptWorkspaces.kind, PLAN_WORKSPACE_KIND),
      ),
    )
    .get();
  if (!workspace || typeof workspace.structured !== "object" || workspace.structured === null) {
    return null;
  }
  const structured = workspace.structured as { requestId?: unknown; plan?: unknown };
  if (structured.requestId !== requestId) return null;
  const parsed = validateCreativePlan(structured.plan);
  return parsed.ok ? { projectId, plan: parsed.value, workspaceId: workspace.id } : null;
}

function existingProjectForRequest(
  db: MarkArtLandDb,
  userId: string,
  requestId: string,
): { projectId: string; plan: CreativePlan; workspaceId: string } | null {
  const owned = db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.userId, userId), eq(projects.deletedAt, 0)))
    .all();
  for (const project of owned) {
    const match = readRequestRecord(db, project.id, requestId);
    if (match) return match;
  }
  return null;
}

function sourceCatalog() {
  return {
    trustedAssetIds: {},
    novelIds: [],
    verifiedFactIds: [],
    unknownFactIds: [],
  } as const;
}

function validateInitialPlan(plan: CreativePlan): DomainResult<CreativePlan> {
  const parsed = validateCreativePlan(plan);
  if (!parsed.ok) {
    return domainFailure("invalid_input", "initial creative plan failed schema validation", {
      details: parsed.details,
    });
  }
  const moduleResult = validatePlanWithRegistry(parsed.value, sourceCatalog());
  if (!moduleResult.ok) {
    return domainFailure("invalid_input", moduleResult.message, {
      details: moduleResult.details,
    });
  }
  if (!moduleResult.value.valid) {
    return domainFailure("invalid_input", "initial creative plan failed scenario validation", {
      details: moduleResult.value.errors,
    });
  }
  return domainSuccess(parsed.value);
}

export function createPlanForProject(
  db: MarkArtLandDb,
  context: OperationContext,
  input: {
    projectId: string;
    scenario: PlanScenario;
    brief: string;
    title?: string;
    contentLocale?: string;
    requestId: string;
  },
): DomainResult<InitialPlanResult> {
  if (!input.requestId.trim() || !input.brief.trim()) {
    return domainFailure("invalid_input", "requestId and brief are required");
  }
  if (context.projectId !== input.projectId) {
    return domainFailure("invalid_input", "projectId does not match the operation context");
  }

  const existing = readRequestRecord(db, input.projectId, input.requestId);
  if (existing) {
    const same =
      existing.plan.scenario === input.scenario &&
      existing.plan.brief.idea === input.brief.trim() &&
      existing.plan.story !== undefined &&
      (existing.plan.scenario !== "ad_series" ||
        ("productName" in existing.plan.story &&
          existing.plan.story.productName === (input.title?.trim() || "未命名产品")));
    if (!same) {
      return domainFailure("version_conflict", "same requestId was already used for another plan");
    }
    return domainSuccess(
      {
        plan: existing.plan,
        workspaceId: existing.workspaceId,
        revision: existing.plan.revision,
        reused: true,
      },
      [],
      { reused: true },
    );
  }

  const currentWorkspace = db
    .select({ structured: scriptWorkspaces.structured })
    .from(scriptWorkspaces)
    .where(
      and(
        eq(scriptWorkspaces.projectId, input.projectId),
        eq(scriptWorkspaces.kind, PLAN_WORKSPACE_KIND),
      ),
    )
    .get();
  if (currentWorkspace?.structured && typeof currentWorkspace.structured === "object") {
    return domainFailure("already_exists", "project already has a creative plan; use a revision");
  }

  const plan = buildInitialCreativePlan({
    projectId: input.projectId,
    planId: newId("plan"),
    scenario: input.scenario,
    brief: input.brief,
    title: input.title,
    contentLocale: input.contentLocale,
  });
  const valid = validateInitialPlan(plan);
  if (!valid.ok) return valid;
  const committed = commitProductionPlanProposal(db, context, {
    proposal: valid.value,
    requestId: input.requestId,
  });
  if (!committed.ok) return committed;
  return domainSuccess(
    {
      plan: committed.value.plan,
      workspaceId: committed.value.workspaceId,
      revision: committed.value.revision,
      reused: committed.reused ?? false,
    },
    committed.changes,
    { reused: committed.reused },
  );
}

export function createProjectWithPlan(
  db: MarkArtLandDb,
  context: OperationContext,
  input: {
    userId: string;
    scenario: PlanScenario;
    brief: string;
    title?: string;
    contentLocale?: string;
    requestId: string;
  },
): DomainResult<InitialPlanResult & { projectId: string; projectName: string }> {
  if (!input.requestId.trim() || !input.brief.trim()) {
    return domainFailure("invalid_input", "requestId and brief are required");
  }
  const replay = existingProjectForRequest(db, input.userId, input.requestId);
  if (replay) {
    const same =
      replay.plan.scenario === input.scenario && replay.plan.brief.idea === input.brief.trim();
    if (!same) {
      return domainFailure("version_conflict", "same requestId was already used for another plan");
    }
    const project = db.select().from(projects).where(eq(projects.id, replay.projectId)).get();
    if (!project) return domainFailure("not_found", "project disappeared after creation");
    return domainSuccess(
      {
        projectId: project.id,
        projectName: project.name,
        plan: replay.plan,
        workspaceId: replay.workspaceId,
        revision: replay.plan.revision,
        reused: true,
      },
      [],
      { reused: true },
    );
  }

  const name =
    input.title?.trim() ||
    input.brief.trim().split(/\r?\n/, 1)[0]?.slice(0, 80) ||
    "New Production";

  try {
    return db.transaction(() => {
      const projectResult = createProject(db, context, {
        userId: input.userId,
        name,
        projectType: input.scenario,
        intro: input.brief.trim(),
      });
      if (!projectResult.ok) throw projectResult;
      const planResult = createPlanForProject(
        db,
        { ...context, projectId: projectResult.value.id },
        {
          projectId: projectResult.value.id,
          scenario: input.scenario,
          brief: input.brief,
          title: input.title,
          contentLocale: input.contentLocale,
          requestId: input.requestId,
        },
      );
      if (!planResult.ok) throw planResult;
      return domainSuccess(
        {
          projectId: projectResult.value.id,
          projectName: projectResult.value.name,
          ...planResult.value,
        },
        [...projectResult.changes, ...planResult.changes],
        { reused: planResult.reused },
      );
    });
  } catch (error) {
    if (error && typeof error === "object" && "ok" in error) {
      return error as DomainResult<InitialPlanResult & { projectId: string; projectName: string }>;
    }
    throw error;
  }
}

export function creationRequestHash(input: {
  scenario: PlanScenario;
  brief: string;
  title?: string;
  contentLocale?: string;
}): string {
  return requestHash(input);
}
