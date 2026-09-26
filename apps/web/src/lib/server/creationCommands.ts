/**
 * 创作首页的初始计划命令：为项目（或新项目）建一份可评审、可继续扩写的创作计划骨架。
 *
 * 数据通道：`projects/create-with-plan` 与 `plans` 路由 → 本模块 → 创作计划命令（写入 `clip_plan` 工作区）。
 * 边界：只建初始骨架，不排任何生成任务、不推断产品卖点/玩法素材/角色身份/媒体；这些引用后续由
 * 对应的场景或资产命令补上。计划一旦存在就只允许走修订，不在本模块覆盖。
 * 不变量：
 *   1. 被 `dataObjects/ownershipPolicy.test.ts` 按源码文本扫描（扫 `lib/server` 全目录）：
 *      注释里不得写出表写入调用形态。
 *   2. `requestId` 是幂等键：同一 requestId 换一份不同的计划返回 `version_conflict`，不得覆盖。
 *   3. 操作上下文里的 `projectId` 必须与入参一致，防止跨项目写计划。
 */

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

/** 计划里文案的默认语言；调用方没指定时用它。 */
const DEFAULT_CONTENT_LOCALE = "zh-CN";
/** 创作计划存放的工作区类型；每个项目只有一份。 */
const PLAN_WORKSPACE_KIND = "clip_plan";

/** 建初始计划的入参；`title` 只对广告系列等需要产品名的场景有意义。 */
export interface InitialPlanInput {
  projectId: string;
  planId: string;
  scenario: PlanScenario;
  brief: string;
  title?: string;
  contentLocale?: string;
}

/** 建计划结果：计划本身、工作区 id、修订号与是否复用既有计划。 */
export interface InitialPlanResult {
  plan: CreativePlan;
  workspaceId: string;
  revision: number;
  /** true 表示命中了同 requestId 的既有计划，本次没有新建。 */
  reused: boolean;
}

/**
 * 造出最小可评审、可扩写的计划骨架。
 *
 * 这是由用户输入拼出的确定性草稿，刻意不推断产品主张、玩法素材、角色身份或已生成媒体；
 * 这些引用必须由后续的场景/资产命令补。固定取值：默认语言见 {@link DEFAULT_CONTENT_LOCALE}，
 * 单镜头 3000 ms（`durationMs`，单位毫秒），主交付物为 1920×1080 的 mp4，音频开关全部关闭；
 * `facts`/`anchors` 为空，所以引用它们的校验会在后续步骤被拒。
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

/**
 * 请求指纹：对归一化后的场景、简介、标题与内容语言做 sha256（hex）。
 *
 * 简介与标题先 trim，语言缺省成默认语言——同样的输入必须得到同样的指纹，指纹变了就是不幂等。
 */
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

/**
 * 在指定项目里按 `requestId` 找已提交的初始计划。
 *
 * 判据：项目里唯一的 `clip_plan` 工作区、其 `structured.requestId` 与入参一致、且计划能通过
 * schema 校验。任一不满足返回 null（包括工作区存在但 requestId 不同）。不做项目归属检查，
 * 调用方负责隔离。
 */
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

/**
 * 在用户名下的未删除项目里按 `requestId` 找既有计划，用于「新建项目」路径的重放。
 *
 * 只扫本人未删除的项目（软删除的项目不参与重放），逐个查工作区，命中第一个就返回。
 * 没有命中返回 null，调用方据此真正新建。
 */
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

/**
 * 空的可信来源目录：初始骨架里没有任何可信资产、小说或已核实事实。
 *
 * 场景校验据此拒绝引用这些来源的计划——刚建的计划不该带悬空引用，引用要在后续命令里逐个落地。
 */
function sourceCatalog() {
  return {
    trustedAssetIds: {},
    novelIds: [],
    verifiedFactIds: [],
    unknownFactIds: [],
  } as const;
}

/**
 * 两段校验：先过共享 schema，再过场景注册表（用空来源目录）。
 *
 * 两种失败都归为 `invalid_input`，details 里带 zod issues 或场景错误，方便前端定位。
 */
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

/**
 * 为已有项目建初始计划，按 `requestId` 幂等。
 *
 * 分支与失败码：缺 requestId 或简介、上下文项目与入参不一致都返回 `invalid_input`；
 * 同 requestId 且场景/简介/故事关键字段一致 → 直接复用既有计划（`reused: true`，不重写）；
 * 同 requestId 但内容不同 → `version_conflict`；
 * 项目已有计划但 requestId 是新的 → `already_exists`（改计划要走修订）。
 * 真正新建时先生成骨架、校验通过后才提交，提交失败原样返回命令错误。
 */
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

/**
 * 建项目并同时建它的初始计划，按 `requestId` 幂等。
 *
 * 重放：同一 requestId 已有计划时直接返回原项目与计划（`reused: true`），不新建、不改名；
 * 但场景或简介不一致返回 `version_conflict`。
 * 新建走一个事务：项目与计划要么都成，要么都不成；命令错误（带 `ok` 字段的返回值）原样抛出
 * 后由外层捕获返回，其他异常继续向上抛。
 * 项目名取标题；没有标题就用简介首行的前 80 个字符，仍为空则用 `New Production`。
 */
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

/** 路由侧取幂等键用：与内部 {@link requestHash} 同一实现，避免两处算法漂移。 */
export function creationRequestHash(input: {
  scenario: PlanScenario;
  brief: string;
  title?: string;
  contentLocale?: string;
}): string {
  return requestHash(input);
}
