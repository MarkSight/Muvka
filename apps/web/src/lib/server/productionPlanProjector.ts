/**
 * 把校验过的创作计划投影成剧集、分镜、视频轨三层业务行，并登记每个计划在本剧集的投影索引。
 *
 * 数据通道：计划命令 → 本模块 → 业务行与剧集工作区的结构化索引。只返回 `operations`
 * 依赖描述，不入队；真正执行由调用方决定（D-03，
 * docs/backlogs/2026-09-06-unified-creation/D-backlog.md）。
 * 输入事实来源：调用方传的 `plan` 和可选的 `previousPlan`。库里已有行只用来保留生成产物
 * （图片、音频、评审状态）和判断这次是否真的写了；`invalidated` 来自 `computeInvalidation`
 * 对两份计划 JSON 的对比，与库里行的状态无关。
 * 幂等：业务行 ID 是 `planId + 类型 + 计划内对象 id` 的 sha256 前缀，同一计划重复投影不会增行；
 * 同一 revision 重放且行齐全时走无写入快路径，返回 `reused: true`。
 * 并发：写之前用 `context.expectedVersion` 校验剧集修订号，不一致返回 `version_conflict`，
 * 事务整体回滚。
 * 边界：不生成候选、不删候选；计划移除的行只断成员与引用关系。计划 schema 的 owner 是
 * `@markartland/shared`。
 * 隔离：业务行查询都带 `projectId`（有一处只按主键读版本号，见 findings）；稳定 ID 撞上别的项目
 * 的同 ID 行时按 `invalid_relation` 失败。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：注释里不得
 * 出现表写入的调用形态。
 */
import { createHash } from "node:crypto";
import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  episodeProductionWorkspaces,
  scriptEpisodes,
  storyboards,
  videoTracks,
} from "@markartland/db";
import {
  type CreativePlan,
  type PlanPatch,
  validateCreativePlan,
  validatePlanPatch,
} from "@markartland/shared";
import { newId, now } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";
import { applyPlanPatchOps } from "./dataObjects/creativePlanCommands";
import {
  createProjectedScriptEpisode,
  saveProductionProjectionIndex,
} from "./dataObjects/scriptEpisodeCommands";
import {
  detachProjectedStoryboards,
  replaceProjectedStoryboardAssets,
  upsertProjectedStoryboard,
} from "./dataObjects/storyboardCommands";
import {
  detachProjectedStoryboardMemberships,
  detachProjectedTracks,
  replaceProjectedTrackReferences,
  replaceProjectedTrackStoryboards,
  upsertProjectedTrack,
} from "./dataObjects/trackCommands";
import {
  checkEpisodeRevisionVersion,
  snapshotEpisodeBeforeMutation,
} from "./episodeRevisionSnapshot";

/** 投影模式；`patch` 表示在既有计划上做增量修改，会改变修订存档点记录的 reason。 */
export type PlanProjectionMode = "initial" | "patch";

/**
 * `projectPlan` 的输入。计划用 `unknown` 是因为调用方（agent 工具、生产任务）拿到的是任意 JSON，
 * 由本模块的校验决定收不收。
 */
export interface ProjectPlanInput {
  /** 待投影的计划；经 `validateCreativePlan` 校验，不通过按 `invalid_input` 拒绝。 */
  plan: unknown;
  /** 改动前的计划。给出来才算得出移除闭包并跳过重放快路径；解析不了按 `invalid_input` 拒绝。 */
  previousPlan?: unknown;
  /** 目标剧集；给了就必须属于本项目，否则 `invalid_relation`。缺省时按集号查找或新建。 */
  episodeId?: string;
  /** 目标集号；只在查找/新建剧集时使用，缺省取计划 deliverable 上的 episode，再退回 1。 */
  episodeNumber?: number;
  /** 投影模式；缺省按 `initial` 处理。 */
  mode?: PlanProjectionMode;
}

/** 计划替换后各层的失效闭包；数组里是计划内的对象 id，空数组表示该层没变。 */
export interface PlanInvalidation {
  /** 简报文本变了；会连带把全部镜头标失效。 */
  brief: boolean;
  /** 故事正文变了（漫剧整块比较，其他场景不看 CTA 文本）；同样连带全部镜头。 */
  story: boolean;
  /** 事实 id 列表。 */
  facts: string[];
  /** 锚点 id 列表。 */
  anchors: string[];
  /** 镜头 id 列表。 */
  shots: string[];
  /** 生成组 id 列表。 */
  groups: string[];
  /** 交付物 id 列表。 */
  deliverables: string[];
  /** 需要重做的合成图层 id 列表；目前只有 `cta_overlay`。 */
  layers: string[];
  /** 是否需要重做合成，CTA 文本变化时为 true。 */
  composition: boolean;
}

/** 投影产出的 operation 描述；本模块不入队，只交给调用方做依赖登记。 */
export interface ProjectionOperationSpec {
  /** 形如 `${planId}:${kind}:${id}`，同一计划的同一对象重跑时不变。 */
  operationKey: string;
  operationType: "plan_projection";
  /** 被投影的计划内对象 id（镜头 id 或生成组 id），不是数据库行 id。 */
  targetId: string;
  /** 计划全文 + 类型 + 对象 id 的 sha256；计划任一字段变化都会变。 */
  inputHash: string;
  /** 依赖的锚点/镜头，前缀 `anchor:`、`shot:`。 */
  dependsOn: string[];
}

/** 投影结果。 */
export interface PlanProjectionResult {
  planId: string;
  planRevision: number;
  episodeId: string;
  /** 投影后的剧集修订号：新建剧集为 0，重放未写时为当前值，写入时为旧值 +1。 */
  episodeRevision: number;
  /** 与计划 shots 一一对应的稳定分镜行 id。 */
  storyboardIds: string[];
  /** 与生成组一一对应的稳定轨道行 id。 */
  trackIds: string[];
  invalidated: PlanInvalidation;
  /** 每个 shot/group 一条，顺序与 `storyboardIds`/`trackIds` 的遍历顺序一致。 */
  operations: ProjectionOperationSpec[];
  /** true 表示库里已有行与目标一致，本次没有写业务行。 */
  reused: boolean;
}

/** 用 JSON 序列化做深比较；只用于计划 JSON，键顺序不同会判为不同。 */
function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** 校验计划；返回 null 表示校验不通过（不是「没有计划」），调用方必须区分。 */
function asPlan(input: unknown): CreativePlan | null {
  const parsed = validateCreativePlan(input);
  return parsed.ok ? parsed.value : null;
}

/** 按 id 对齐两份集合，返回新增、删除或内容不同的 id（只看 id 之外的字段）。 */
function idsChanged<T extends { id: string }>(before: T[], after: T[]): string[] {
  const oldById = new Map(before.map((item) => [item.id, item]));
  const nextById = new Map(after.map((item) => [item.id, item]));
  const ids = [...new Set([...before.map((item) => item.id), ...after.map((item) => item.id)])];
  return ids.filter((id) => !sameJson(oldById.get(id), nextById.get(id)));
}

/** 追加去重，保留先出现的顺序。 */
function addUnique(target: string[], values: Iterable<string>): void {
  for (const value of values) if (!target.includes(value)) target.push(value);
}

/** 取计划的 CTA 文本；漫剧不投 CTA，返回 null 表示这个场景没有 CTA 层。 */
function storyCta(plan: CreativePlan): string | null {
  if (plan.scenario === "comic_drama") return null;
  return plan.story.cta.text;
}

/**
 * 计算计划替换后的失效闭包，顺序是 facts 与 anchors → shots → groups → deliverables 与 layers。
 * CTA 文本单独处理：只标 `cta_overlay` 与 composition，不动 shots/groups，因为它是确定性合成层。
 * 任一侧计划解析失败时走保守分支：brief/story/composition 一律标失效，shots/groups/deliverables
 * 取 after 能列出的全集（after 也解析不出来时为空）。
 */
export function computeInvalidation(
  beforeInput: CreativePlan | unknown,
  afterInput: CreativePlan | unknown,
): PlanInvalidation {
  const before = asPlan(beforeInput);
  const after = asPlan(afterInput);
  const empty = (): PlanInvalidation => ({
    brief: false,
    story: false,
    facts: [],
    anchors: [],
    shots: [],
    groups: [],
    deliverables: [],
    layers: [],
    composition: false,
  });
  // 旧计划缺失或校验不过（首次导入、schema 升级后重放），保守起见整份失效。
  if (!before || !after) {
    return {
      brief: true,
      story: true,
      facts: [],
      anchors: [],
      shots: after?.shots.map((shot) => shot.id) ?? [],
      groups: after?.groups.map((group) => group.id) ?? [],
      deliverables: after?.deliverables.map((item) => item.id) ?? [],
      layers: [],
      composition: true,
    };
  }

  const result = empty();
  result.brief = !sameJson(before.brief, after.brief);
  const beforeCta = storyCta(before);
  const afterCta = storyCta(after);
  const storyWithoutCta = (plan: CreativePlan) => {
    if (plan.scenario === "comic_drama") return plan.story;
    const { cta: _cta, ...rest } = plan.story;
    return rest;
  };
  const storyBodyChanged = !sameJson(storyWithoutCta(before), storyWithoutCta(after));
  result.story = storyBodyChanged;
  if (beforeCta !== afterCta) {
    result.layers.push("cta_overlay");
    result.composition = true;
  }

  addUnique(result.facts, idsChanged(before.facts, after.facts));
  addUnique(result.anchors, idsChanged(before.anchors, after.anchors));
  addUnique(result.shots, idsChanged(before.shots, after.shots));
  addUnique(result.groups, idsChanged(before.groups, after.groups));
  addUnique(result.deliverables, idsChanged(before.deliverables, after.deliverables));

  const oldScenes = new Map(before.story.scenes.map((scene) => [scene.id, scene]));
  const newScenes = new Map(after.story.scenes.map((scene) => [scene.id, scene]));
  const factIds = new Set(result.facts);
  const changedSceneIds = [...new Set([...oldScenes.keys(), ...newScenes.keys()])].filter(
    (id) => !sameJson(oldScenes.get(id), newScenes.get(id)),
  );
  // 所在场景改过、或引用到失效 fact 的镜头都要重做——画面提示词由场景摘要与事实拼出来。
  for (const shot of after.shots) {
    const scene = newScenes.get(shot.sceneId);
    if (
      changedSceneIds.includes(shot.sceneId) ||
      (scene && sceneFactIds(scene).some((id) => factIds.has(id)))
    ) {
      addUnique(result.shots, [shot.id]);
    }
  }

  // 简报或故事正文变了，全部镜头重做。
  if (result.brief || result.story) {
    addUnique(
      result.shots,
      after.shots.map((shot) => shot.id),
    );
  }
  const changedShotIds = new Set(result.shots);
  // 组内任一镜头重做、或用到的锚点变了，整组重做。
  for (const group of after.groups) {
    if (
      group.shotIds.some((id) => changedShotIds.has(id)) ||
      result.anchors.some((id) => group.anchorIds.includes(id))
    ) {
      addUnique(result.groups, [group.id]);
    }
  }
  const changedGroupIds = new Set(result.groups);
  for (const group of after.groups) {
    if (changedGroupIds.has(group.id)) addUnique(result.shots, group.shotIds);
  }
  for (const deliverable of after.deliverables) {
    if (deliverable.requiredShotIds.some((id) => changedShotIds.has(id))) {
      addUnique(result.deliverables, [deliverable.id]);
    }
  }
  // 交付物清单变了就把它们的必需图层一并标失效；上面 CTA 已标过图层时不重复处理。
  if (result.deliverables.length > 0 && result.layers.length === 0) {
    for (const deliverable of after.deliverables) {
      if (result.deliverables.includes(deliverable.id))
        addUnique(result.layers, deliverable.requiredLayers);
    }
  }
  return result;
}

/**
 * 宽松读取场景上的 `factIds`；字段缺失或不是字符串数组时返回 []（计划 JSON 的场景还带可选的
 * `lines` 等字段，不能假定形状）。
 */
function sceneFactIds(scene: unknown): string[] {
  if (!scene || typeof scene !== "object" || !("factIds" in scene)) return [];
  const factIds = (scene as { factIds?: unknown }).factIds;
  return Array.isArray(factIds) ? factIds.filter((id): id is string => typeof id === "string") : [];
}

/**
 * 比较基线是 patch 时的便利入口：第二参数同时带 `ops` 与 `baseRevision` 才当作 patch，先把它套用到
 * `before` 上再比较，否则按整份计划比较。
 */
export function computePlanInvalidation(
  beforeInput: CreativePlan | unknown,
  afterOrPatch: CreativePlan | PlanPatch | unknown,
): PlanInvalidation {
  const before = asPlan(beforeInput);
  // 只认同时带这两个字段的对象为 patch；缺一个就按整份计划走，避免误判普通计划。
  if (
    before &&
    afterOrPatch &&
    typeof afterOrPatch === "object" &&
    "ops" in afterOrPatch &&
    "baseRevision" in afterOrPatch
  ) {
    const parsed = validatePlanPatch(afterOrPatch);
    if (parsed.ok) return computeInvalidation(before, applyPlanPatchOps(before, parsed.value));
  }
  return computeInvalidation(beforeInput, afterOrPatch);
}

/**
 * 稳定投影 ID：`planId`、类型、计划内对象 id 三者哈希后取前 32 个 hex 字符（128 位），
 * 形如 `pp_sb_…` / `pp_trk_…`。同一计划重跑永远得到同一 ID，投影因此幂等；32 个 hex 字符
 * （128 位）足够避免碰撞，长度也和其他 id 接近。注意 ID 不含 `projectId`，写入前必须确认该行
 * 不属于别的项目。
 */
function stableProjectionId(
  planId: string,
  kind: "storyboard" | "track",
  objectId: string,
): string {
  const digest = createHash("sha256")
    .update(`${planId}\u0000${kind}\u0000${objectId}`)
    .digest("hex");
  return `pp_${kind === "storyboard" ? "sb" : "trk"}_${digest.slice(0, 32)}`;
}

/** operation 的输入指纹：计划全文 + 类型 + 对象 id 的 sha256，计划任一字段变化都会变。 */
function inputHash(plan: CreativePlan, kind: string, id: string): string {
  return createHash("sha256").update(JSON.stringify({ plan, kind, id })).digest("hex");
}

/** 按 id 找故事场景；找不到返回 undefined。返回宽松对象类型是因为计划 JSON 的场景还带附加字段。 */
function storyScene(plan: CreativePlan, sceneId: string): Record<string, unknown> | undefined {
  return plan.story.scenes.find((scene) => scene.id === sceneId) as
    | Record<string, unknown>
    | undefined;
}

/** 场景摘要文本：优先 `summary`，退回 `description`，都没有返回空串。 */
function sceneText(scene: Record<string, unknown> | undefined): string {
  if (!scene) return "";
  return typeof scene.summary === "string"
    ? scene.summary
    : typeof scene.description === "string"
      ? scene.description
      : "";
}

/** 把指定的台词行拼成字幕文本，用空格连接并丢掉空串。 */
function sceneLines(plan: CreativePlan, sceneId: string, lineIds: string[]): string {
  const scene = storyScene(plan, sceneId);
  if (!scene || !Array.isArray(scene.lines)) return "";
  const lines = scene.lines as Array<Record<string, unknown>>;
  return lines
    .filter((line) => lineIds.includes(String(line.id)))
    .map((line) => (typeof line.text === "string" ? line.text : ""))
    .filter(Boolean)
    .join(" ");
}

/**
 * 写进 `storyboards.videoDesc` 的投影元数据。`productionPlanId`、`productionPlanRevision`、
 * `projectionKind`、`projectionId` 是「这行属于哪个计划的哪个对象」的识别键，重放判定与移除闭包
 * 都靠它，改动字段名等于让历史行失去归属。
 */
function projectionMeta(
  plan: CreativePlan,
  kind: string,
  id: string,
  extra: Record<string, unknown>,
) {
  return {
    productionPlanId: plan.planId,
    productionPlanRevision: plan.revision,
    projectionKind: kind,
    projectionId: id,
    ...extra,
  };
}

/** 安全读 `videoDesc`；不是普通对象（含数组、null）就返回空对象。 */
function metadataOf(row: { videoDesc: unknown }): Record<string, unknown> {
  return row.videoDesc && typeof row.videoDesc === "object" && !Array.isArray(row.videoDesc)
    ? (row.videoDesc as Record<string, unknown>)
    : {};
}

/** 读本项目的 `video_tracks` 工作区行（带 projectId 隔离）；投影索引存在它的 structured 里。 */
function episodeWorkspace(db: Pick<MarkArtLandDb, "select">, projectId: string) {
  return db
    .select()
    .from(episodeProductionWorkspaces)
    .where(
      and(
        eq(episodeProductionWorkspaces.projectId, projectId),
        eq(episodeProductionWorkspaces.kind, "video_tracks"),
      ),
    )
    .get();
}

/** 读某个计划上次投影写下的索引；null 表示从没投影过或存的结构不是对象。 */
function oldProjectionIndex(
  workspace: { structured: Record<string, unknown> } | undefined,
  planId: string,
) {
  const index = workspace?.structured?.productionPlans;
  if (!index || typeof index !== "object" || Array.isArray(index)) return null;
  const entry = (index as Record<string, unknown>)[planId];
  return entry && typeof entry === "object" && !Array.isArray(entry)
    ? (entry as Record<string, unknown>)
    : null;
}

/** 只保留数组里的字符串元素；非数组返回 []。 */
function textArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/**
 * 把没被 `ProjectionAbort` 包装的异常（多为数据库层错误）统一转成失败结果。
 * 事务已回滚，重试是安全的，所以标 `retryable: true`。
 */
function resultError(error: unknown): DomainResult<never> {
  return domainFailure(
    "operation_failed",
    error instanceof Error ? error.message : "Plan projection failed",
    {
      retryable: true,
    },
  );
}

/**
 * 在事务回调里抛出业务失败的载体：外层 catch 捕获后原样返回 `failure`，事务随之回滚。
 * `message` 只是给错误栈用的摘要，调用方判断失败要读 `failure.code`。
 */
class ProjectionAbort extends Error {
  /** `failure` 是子命令返回的失败结果，原样带回给 `projectPlan` 的调用方。 */
  constructor(
    readonly failure: {
      ok: false;
      code: string;
      message: string;
      retryable: boolean;
      details?: unknown;
    },
  ) {
    super(failure.message);
  }
}

/** 子写入失败就抛 `ProjectionAbort` 终止事务，成功则解包出 value 继续。 */
function abortIfFailure<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new ProjectionAbort(result);
  return result.value;
}

/** 投影用的生成组：计划里的显式组，或给没被任何组覆盖的镜头补出来的隐式组（一组一镜）。 */
interface ProjectionGroup {
  id: string;
  shotIds: string[];
  /** 生成模式，透传计划的组模式（如 `reference`）。 */
  mode: CreativePlan["groups"][number]["mode"];
  /** 组目标时长，单位 ms；隐式组取镜头自身时长，缺省 3000ms。 */
  targetDurationMs: number;
  anchorIds: string[];
  notes: string;
  /** true 表示自动补出来的组，不是计划里写死的。 */
  implicit: boolean;
}

/**
 * 把计划分组整理成投影用列表。一个镜头只能属于一个显式组，重复归属按 `invalid_input` 拒绝；
 * 没被任何组覆盖的镜头各补一个单镜组，保证每个镜头都有轨道。
 */
function groupsForPlan(plan: CreativePlan): DomainResult<ProjectionGroup[]> {
  const covered = new Set<string>();
  const groups: ProjectionGroup[] = [];
  for (const group of plan.groups) {
    // 重复归属会让同一镜头落到两条轨道，直接拒绝而不是静默合并。
    if (group.shotIds.some((shotId) => covered.has(shotId))) {
      return domainFailure(
        "invalid_input",
        "A shot cannot belong to more than one generation group",
        {
          details: { groupId: group.id },
        },
      );
    }
    for (const shotId of group.shotIds) covered.add(shotId);
    groups.push({ ...group, implicit: false });
  }
  // 计划允许只列部分组，剩下的镜头单独成组，否则它们没有轨道可挂。
  for (const shot of plan.shots) {
    if (!covered.has(shot.id)) {
      groups.push({
        id: `implicit:${shot.id}`,
        shotIds: [shot.id],
        mode: "reference",
        // 镜头没写时长时按 3 秒兜底，与投影循环里的默认值保持一致。
        targetDurationMs: shot.timing.durationMs ?? 3000,
        anchorIds: [],
        notes: "",
        implicit: true,
      });
    }
  }
  return domainSuccess(groups);
}

/**
 * 分配组内每个镜头的时长（ms）：镜头自己写了 `durationMs` 就用它，剩下没写的镜头均分组目标时长的
 * 余额，每个至少 1ms；除不尽的余数按镜头顺序每个补 1ms，保证分镜时长合计与组时长一致、时间线不漂移。
 */
function durationsForGroup(plan: CreativePlan, group: ProjectionGroup): Map<string, number> {
  const result = new Map<string, number>();
  const missing: string[] = [];
  let used = 0;
  for (const shotId of group.shotIds) {
    const shot = plan.shots.find((candidate) => candidate.id === shotId);
    if (shot?.timing.durationMs !== undefined) {
      result.set(shotId, shot.timing.durationMs);
      used += shot.timing.durationMs;
    } else {
      missing.push(shotId);
    }
  }
  const remaining = Math.max(1, group.targetDurationMs - used);
  const base = missing.length > 0 ? Math.max(1, Math.floor(remaining / missing.length)) : 0;
  let remainder = missing.length > 0 ? remaining - base * missing.length : 0;
  for (const shotId of missing) {
    result.set(shotId, base + (remainder-- > 0 ? 1 : 0));
  }
  return result;
}

/**
 * 按 projectId 找资产在哪张表：先 `assets` 再 `derivedAssets`。
 * 返回 null 表示两项都不属于本项目（不是「查询失败」）。两张表的 id 前缀不同（`ast_` / `das_`），
 * 顺序只影响查询次数。
 */
function assetKind(
  db: Pick<MarkArtLandDb, "select">,
  projectId: string,
  assetId: string,
): "asset" | "derived_asset" | null {
  if (
    db
      .select({ id: assets.id })
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.id, assetId)))
      .get()
  )
    return "asset";
  if (
    db
      .select({ id: derivedAssets.id })
      .from(derivedAssets)
      .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, assetId)))
      .get()
  )
    return "derived_asset";
  return null;
}

/**
 * 把计划锚点解析成可挂接的资产引用；锚点在计划里找不到、或资产不属于本项目时跳过而不是报错。
 * 入口处已经校验过一遍锚点，这里是事务内的第二次检查，跳过等于让引用少挂一个。
 */
function referencesForAnchors(
  db: Pick<MarkArtLandDb, "select">,
  projectId: string,
  plan: CreativePlan,
  anchorIds: string[],
) {
  return anchorIds.flatMap((anchorId) => {
    const anchor = plan.anchors.find((candidate) => candidate.id === anchorId);
    const kind = anchor ? assetKind(db, projectId, anchor.assetId) : null;
    return anchor && kind
      ? [{ assetId: anchor.assetId, anchorId, kind: anchor.kind, assetKind: kind }]
      : [];
  });
}

/** 构造一条 operation 描述；`dependsOn` 用 `anchor:` / `shot:` 前缀标明依赖对象类型。 */
function projectionOperation(
  plan: CreativePlan,
  kind: "storyboard" | "track",
  id: string,
  dependsOn: string[],
): ProjectionOperationSpec {
  return {
    operationKey: `${plan.planId}:${kind}:${id}`,
    operationType: "plan_projection",
    targetId: id,
    inputHash: inputHash(plan, kind, id),
    dependsOn,
  };
}

/**
 * 把一个计划投影进单个剧集聚合：一个生成组对应一条轨道，组内每个镜头一条分镜。
 *
 * 前置：`context.projectId` 必填；`plan` 要过 `validateCreativePlan`；计划里的锚点资产必须属于
 * 本项目；给了 `previousPlan` 就必须能解析。任何一条不满足都直接失败，不写库。
 * 副作用：写入剧集、分镜、轨道及它们的关系行，更新剧集工作区里的投影索引，并在改写分镜前留一个
 * 剧集修订快照。全部写在一个事务里，中途失败整体回滚。
 * 并发：写前按 `context.expectedVersion` 校验剧集修订号（CAS），过期返回 `version_conflict`。
 * 幂等：业务行 ID 由计划身份哈希得到，同一计划重复投影不增行；同一 revision 且索引与行都在时直接
 * 返回 `reused: true`，不写业务行。
 * 移除语义：上次投影有、这次计划里没有的镜头与组只断关系和引用，不删候选、不删媒体。
 */
export function projectPlan(
  db: MarkArtLandDb,
  context: OperationContext,
  input: ProjectPlanInput,
): DomainResult<PlanProjectionResult> {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const parsed = validateCreativePlan(input.plan);
  if (!parsed.ok) {
    return domainFailure("invalid_input", "creative plan failed schema validation", {
      details: parsed.details,
    });
  }
  const plan = parsed.value;
  // 锚点资产先确认属于本项目，否则后面写进去的引用会跨项目。
  for (const anchor of plan.anchors) {
    if (!assetKind(db, projectId, anchor.assetId)) {
      return domainFailure("invalid_relation", "Plan anchor asset does not belong to project", {
        details: { anchorId: anchor.id, assetId: anchor.assetId },
      });
    }
  }
  const previous = input.previousPlan === undefined ? null : asPlan(input.previousPlan);
  if (input.previousPlan !== undefined && !previous) {
    return domainFailure("invalid_input", "previousPlan failed schema validation");
  }
  const grouped = groupsForPlan(plan);
  if (!grouped.ok) return grouped;
  const groups = grouped.value;
  // 没有 previousPlan 时拿计划和自己比：失效闭包为空，等价于「这次只建行、不重做既有产物」。
  const invalidated = previous
    ? computeInvalidation(previous, plan)
    : computeInvalidation(plan, plan);
  const workspace = episodeWorkspace(db, projectId);
  const indexed = oldProjectionIndex(workspace, plan.planId);

  // 先按显式 episodeId 找，再按集号找，都没有就新建；episodeId 属于别项目按 invalid_relation 拒绝。
  let episode = input.episodeId
    ? db
        .select()
        .from(scriptEpisodes)
        .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, input.episodeId)))
        .get()
    : undefined;
  if (input.episodeId && !episode)
    return domainFailure("invalid_relation", "Episode does not belong to project");
  if (!episode) {
    const episodeNumber =
      input.episodeNumber ?? plan.deliverables.find((item) => item.episode)?.episode ?? 1;
    episode = db
      .select()
      .from(scriptEpisodes)
      .where(
        and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.episode, episodeNumber)),
      )
      .get();
  }
  const createEpisode = !episode;
  const episodeId = episode?.id ?? newId("sep");
  const episodeNumber =
    episode?.episode ??
    input.episodeNumber ??
    plan.deliverables.find((item) => item.episode)?.episode ??
    1;
  const storyboardIds = plan.shots.map((shot) =>
    stableProjectionId(plan.planId, "storyboard", shot.id),
  );
  const trackIds = groups.map((group) => stableProjectionId(plan.planId, "track", group.id));
  // 上次投影的行 = 索引里记的 ∪ 本集里 videoDesc 标明属于本计划的行。索引可能缺失（早期数据或被
  // 外部改过），所以还要按元数据扫一遍，否则移除闭包会漏行。
  const oldStoryboardIds = new Set([
    ...textArray(indexed?.storyboardIds),
    ...db
      .select({ id: storyboards.id })
      .from(storyboards)
      .where(and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, episodeId)))
      .all()
      .filter(
        (row) =>
          metadataOf(
            db
              .select({ videoDesc: storyboards.videoDesc })
              .from(storyboards)
              .where(eq(storyboards.id, row.id))
              .get() ?? { videoDesc: {} },
          ).productionPlanId === plan.planId,
      )
      .map((row) => row.id),
  ]);
  const oldTrackIds = new Set(textArray(indexed?.trackIds));
  const desiredStoryboardSet = new Set(storyboardIds);
  const desiredTrackSet = new Set(trackIds);
  // 事务外的初值；事务里按实际情况覆盖：新建剧集为 0，重放是当前版本，写入是旧版本 +1。
  // 这里只按主键读，没带 projectId（episodeId 的来源已经过项目校验，见 findings）。
  let episodeRevision = episode
    ? (db
        .select({ version: scriptEpisodes.version })
        .from(scriptEpisodes)
        .where(eq(scriptEpisodes.id, episodeId))
        .get()?.version ?? 0)
    : 0;
  let reused = false;
  const operations: ProjectionOperationSpec[] = [];

  try {
    db.transaction((tx) => {
      const targetEpisode = tx
        .select()
        .from(scriptEpisodes)
        .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
        .get();
      if (!targetEpisode && !createEpisode)
        throw new ProjectionAbort(domainFailure("not_found", "Episode not found"));
      const timestamp = now();
      if (createEpisode) {
        createProjectedScriptEpisode(tx, {
          id: episodeId,
          projectId,
          episode: episodeNumber,
          name: plan.brief.goal,
          content: "",
          structured: { productionPlanId: plan.planId, productionPlanRevision: plan.revision },
          extractState: "idle",
          errorReason: null,
          continuityPolicy: "manual",
          continuityEnforcement: "off",
          version: 0,
          createdAt: timestamp,
          updatedAt: timestamp,
        });
      }

      // 同一计划、同一 revision，且索引里记的分镜/轨道都还在，就是真正的空操作。返回前仍要过一遍
      // 剧集 CAS：调用方给了过期的 expectedVersion 时，重放也不能装作成功。
      if (!createEpisode && !previous && indexed?.revision === plan.revision) {
        const indexedBoards = textArray(indexed.storyboardIds);
        const indexedTracks = textArray(indexed.trackIds);
        if (
          sameJson(indexedBoards, storyboardIds) &&
          sameJson(indexedTracks, trackIds) &&
          storyboardIds.every((id) =>
            tx
              .select({ id: storyboards.id })
              .from(storyboards)
              .where(
                and(
                  eq(storyboards.projectId, projectId),
                  eq(storyboards.id, id),
                  eq(storyboards.scriptEpisodeId, episodeId),
                ),
              )
              .get(),
          ) &&
          trackIds.every((id) =>
            tx
              .select({ id: videoTracks.id })
              .from(videoTracks)
              .where(
                and(
                  eq(videoTracks.projectId, projectId),
                  eq(videoTracks.id, id),
                  eq(videoTracks.scriptEpisodeId, episodeId),
                ),
              )
              .get(),
          )
        ) {
          const checked = checkEpisodeRevisionVersion(
            tx,
            projectId,
            episodeId,
            context.expectedVersion,
          );
          abortIfFailure(checked);
          episodeRevision = targetEpisode?.version ?? 0;
          reused = true;
          return;
        }
      }

      // 改写业务行之前留修订快照：patch 记 bulk_edit，其他记 save_point。快照与版本号在同一事务里前进，
      // 后续任一步抛错都会一起回滚。
      if (!createEpisode) {
        const snapshot = snapshotEpisodeBeforeMutation(tx, projectId, episodeId, {
          reason: input.mode === "patch" ? "bulk_edit" : "save_point",
          expectedVersion: context.expectedVersion,
          note: `project ${plan.planId} r${plan.revision}`,
        });
        abortIfFailure(snapshot);
        episodeRevision = (targetEpisode?.version ?? 0) + 1;
      } else {
        episodeRevision = 0;
      }

      // 事务内重新读本集现有行，之后按 id 增量更新，不做清空重建。
      const currentBoards = tx
        .select()
        .from(storyboards)
        .where(
          and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, episodeId)),
        )
        .all();
      const currentTracks = tx
        .select()
        .from(videoTracks)
        .where(
          and(eq(videoTracks.projectId, projectId), eq(videoTracks.scriptEpisodeId, episodeId)),
        )
        .all();
      let wrote = createEpisode;
      const boardById = new Map(currentBoards.map((row) => [row.id, row]));
      const trackById = new Map(currentTracks.map((row) => [row.id, row]));
      const shotGroup = new Map<string, ProjectionGroup>();
      // 镜头 → 组反查表；groupsForPlan 已保证每个镜头恰好落在一个组里。
      for (const group of groups) for (const shotId of group.shotIds) shotGroup.set(shotId, group);
      for (const [shotIndex, shot] of plan.shots.entries()) {
        const group = shotGroup.get(shot.id);
        if (!group) continue;
        const refs = referencesForAnchors(tx, projectId, plan, group.anchorIds);
        const scene = storyScene(plan, shot.sceneId);
        const durationMs = durationsForGroup(plan, group).get(shot.id) ?? 3000;
        const storyboardId = stableProjectionId(plan.planId, "storyboard", shot.id);
        const existing = boardById.get(storyboardId);
        // 稳定 ID 不含 projectId：撞上别项目的同 ID 行说明计划 id 被复用，拒绝写入而不是覆盖。
        if (existing && existing.projectId !== projectId)
          throw new ProjectionAbort(
            domainFailure("invalid_relation", "Stable storyboard id belongs to another project"),
          );
        // 这一镜或它所属组被判失效时清掉生成产物让它重做；否则保留已有图片、音频与状态。
        const reset = invalidated.shots.includes(shot.id) || invalidated.groups.includes(group.id);
        const videoDesc = projectionMeta(plan, "shot", shot.id, {
          sceneId: shot.sceneId,
          groupId: group.id,
          durationMs,
          goal: shot.goal,
          cameraIntent: shot.cameraIntent,
          beforeState: shot.beforeState ?? null,
          afterState: shot.afterState ?? null,
        });
        const boardValues = {
          scriptEpisodeId: episodeId,
          episode: episodeNumber,
          // 场景在计划里的下标；计划校验保证 shot.sceneId 都能命中场景，所以不会是 -1。
          sceneNo: plan.story.scenes.findIndex((candidate) => candidate.id === shot.sceneId),
          order: shotIndex,
          // 库列是秒，计划给的是毫秒。
          durationSec: durationMs / 1000,
          trackId: stableProjectionId(plan.planId, "track", group.id),
          // 画面提示词 = 场景摘要 + 动作 + 镜头意图；CTA 等合成层文案不进这里。
          visualPrompt: [sceneText(scene), shot.action, shot.cameraIntent]
            .filter(Boolean)
            .join(" "),
          videoDesc,
          relatedAssetIds: refs.map((ref) => ref.assetId),
          subtitle: sceneLines(plan, shot.sceneId, shot.lineIds),
          updatedAt: timestamp,
          ...(reset
            ? {
                imagePath: null,
                generationState: "idle",
                failureReason: null,
                audioPath: null,
                audioState: "idle",
                audioError: null,
              }
            : {}),
        };
        // reset 的字段只在这里出现，其他生成产物字段从 existing 回落保持原样。
        const boardRow = {
          id: storyboardId,
          projectId,
          ...boardValues,
          promptStatus: existing?.promptStatus ?? "unauthored",
          imagePath: existing?.imagePath ?? null,
          needsImageGeneration: existing?.needsImageGeneration ?? true,
          generationState: existing?.generationState ?? "idle",
          failureReason: existing?.failureReason ?? null,
          retries: existing?.retries ?? [],
          audioPath: existing?.audioPath ?? null,
          audioState: existing?.audioState ?? "idle",
          audioError: existing?.audioError ?? null,
          blocking: existing?.blocking ?? {},
          createdAt: existing?.createdAt ?? timestamp,
        };
        const boardWrite = upsertProjectedStoryboard(tx, boardRow, reset);
        wrote = boardWrite.changed || wrote;
        // 引用行整体重建：内容一致时 replace 会返回「没变」，不会产生多余写入。
        const desiredRefs = refs.map((ref) => ({
          assetId: ref.assetId,
          assetKind: ref.assetKind,
        }));
        wrote = replaceProjectedStoryboardAssets(tx, projectId, storyboardId, desiredRefs) || wrote;
        operations.push(
          projectionOperation(
            plan,
            "storyboard",
            shot.id,
            refs.map((ref) => `anchor:${ref.anchorId}`),
          ),
        );
      }

      // 组内任一镜头失效则整组重做；轨道一行对应一组。
      for (const [groupIndex, group] of groups.entries()) {
        const trackId = stableProjectionId(plan.planId, "track", group.id);
        const existing = trackById.get(trackId);
        const refs = referencesForAnchors(tx, projectId, plan, group.anchorIds);
        const reset =
          invalidated.groups.includes(group.id) ||
          group.shotIds.some((id) => invalidated.shots.includes(id));
        const storyboardIdsForGroup = group.shotIds.map((shotId) =>
          stableProjectionId(plan.planId, "storyboard", shotId),
        );
        const trackValues = {
          scriptEpisodeId: episodeId,
          order: groupIndex,
          // 轨道的主分镜取组内第一条；组内成员关系由 replaceProjectedTrackStoryboards 写全量。
          storyboardId: storyboardIdsForGroup[0] ?? null,
          // 组备注优先，没有就拼组内镜头动作。
          prompt:
            group.notes ||
            group.shotIds
              .map((shotId) => plan.shots.find((shot) => shot.id === shotId)?.action ?? "")
              .filter(Boolean)
              .join(" "),
          referenceAssetIds: refs.map((ref) => ref.assetId),
          durationSec: group.targetDurationMs / 1000,
          updatedAt: timestamp,
          ...(reset
            ? {
                storyboardImagePath: null,
                lastFrameImagePath: null,
                selectedCandidateId: null,
                state: "idle",
                failureReason: null,
              }
            : {}),
        };
        const trackRow = {
          id: trackId,
          projectId,
          ...trackValues,
          storyboardImagePath: existing?.storyboardImagePath ?? null,
          lastFrameImagePath: existing?.lastFrameImagePath ?? null,
          model: existing?.model ?? null,
          aspectRatio: existing?.aspectRatio ?? null,
          resolution: existing?.resolution ?? null,
          selectedCandidateId: existing?.selectedCandidateId ?? null,
          state: existing?.state ?? "idle",
          failureReason: existing?.failureReason ?? null,
          audioAssetIds: existing?.audioAssetIds ?? [],
          createdAt: existing?.createdAt ?? timestamp,
        };
        const trackWrite = upsertProjectedTrack(tx, trackRow, reset);
        wrote = trackWrite.changed || wrote;
        wrote =
          replaceProjectedTrackStoryboards(tx, projectId, trackId, storyboardIdsForGroup) || wrote;
        const desiredTrackRefs = refs.map((ref) => ({
          sourceKind: ref.assetKind,
          sourceId: ref.assetId,
          role: ref.kind,
        }));
        wrote = replaceProjectedTrackReferences(tx, projectId, trackId, desiredTrackRefs) || wrote;
        operations.push(
          projectionOperation(
            plan,
            "track",
            group.id,
            group.shotIds.map((shotId) => `shot:${shotId}`),
          ),
        );
      }

      // 计划里已经没有的行：只断成员与引用关系，行本身、候选和媒体都保留。
      const removedBoards = [...oldStoryboardIds].filter((id) => !desiredStoryboardSet.has(id));
      const removedTracks = [...oldTrackIds].filter((id) => !desiredTrackSet.has(id));
      if (removedTracks.length > 0) {
        detachProjectedTracks(tx, projectId, removedTracks);
        wrote = true;
      }
      if (removedBoards.length > 0) {
        detachProjectedStoryboards(tx, projectId, removedBoards);
        detachProjectedStoryboardMemberships(tx, projectId, removedBoards);
        wrote = true;
      }

      // 索引只记计划身份与行 id，不存行内容。重放判定和下一次的移除闭包都读它。
      const indexValue = {
        episodeId,
        storyboardIds,
        trackIds,
        shotIds: plan.shots.map((shot) => shot.id),
        groupIds: groups.map((group) => group.id),
        revision: plan.revision,
      };
      const indexWrite = saveProductionProjectionIndex(tx, {
        projectId,
        scriptEpisodeId: episodeId,
        planId: plan.planId,
        indexValue,
        updatedAt: timestamp,
      });
      wrote = indexWrite.changed || wrote;
      // 所有写入都报「没变」时也算重放成功；新建剧集本身算写过，不算重放。
      if (!wrote && !createEpisode) reused = true;
    });
  } catch (error) {
    // ProjectionAbort 带回的是子写入的业务失败，原样返回；其他异常由 resultError 归类。
    if (error instanceof ProjectionAbort) return error.failure as DomainResult<never>;
    return resultError(error);
  }

  return domainSuccess(
    {
      planId: plan.planId,
      planRevision: plan.revision,
      episodeId,
      episodeRevision,
      storyboardIds,
      trackIds,
      invalidated,
      operations,
      reused,
    },
    [],
    { version: episodeRevision, reused },
  );
}

/** `projectPlan` 的别名，供按语义命名的调用方使用；当前仓库内没有调用点。 */
export const projectProductionPlan = projectPlan;
/** `projectPlan` 的同义别名；当前仓库内没有调用点。 */
export const projectCreativePlan = projectPlan;
