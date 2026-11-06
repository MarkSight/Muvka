/**
 * 资产与衍生资产的命令口：`assets`、`derivedAssets`、剧集-资产关联与角色配音绑定。
 *
 * 隔离：每个命令先取 `context.projectId`，缺失返回 `invalid_input`；所有读写都带
 * `projectId` 条件，基础资产、剧集、角色等父行也逐个按项目校验，再允许建立关联。
 * 幂等：先按业务键（项目+类型+名字，或显式 id）查一次，命中即返回既有行且不落库，
 * 调用方可以安全重放。写入成功时返回 `changes` 供版本投影消费。
 * 事务：{@link enrichAssetVisualSpec} 与 {@link replaceEpisodeAssets} 的多步写入在同一个
 * SQLite 事务内，中途失败整体回滚，不留半成品。
 * 不变量：本文件是上述四张表的写 owner 之一（见 `dataObjects/ownership.ts`）。被
 * `apps/web/src/lib/server/mediaMutationArchitecture.test.ts` 按源码文本扫描，要求文件里
 * 出现 `deleteAssetRows` 与 `deleteDerivedAssetRows`；被
 * `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 扫描时，注释里不得出现
 * 调用形态的表写入。
 */

import {
  type DbTransaction,
  type MuvkaDb,
  assets,
  derivedAssets,
  projects,
  scriptEpisodeAssets,
  scriptEpisodes,
  voiceProfiles,
} from "@muvka/db";
import { assignProjectVoices } from "@muvka/providers";
import {
  type AssetVisualSourceRef,
  AssetVisualSourceRefSchema,
  type AssetVisualSpec,
  AssetVisualSpecSchema,
  type LightingSpec,
  LightingSpecSchema,
  type ProjectChange,
  type ViewAngleSpec,
  ViewAngleSpecSchema,
  canonicalJsonStringify,
  characterSheetLocation,
  isCharacterSheetUnconfirmed,
  mergeAssetVisualSourceRefs,
  newId,
  now,
  projectChange,
  readAssetVisualSpec,
  withAssetProvenance,
  writeAssetVisualSpec,
} from "@muvka/shared";
import type { TaskCenter } from "@muvka/tasks";
import { and, eq } from "drizzle-orm";
import {
  type AssetIdentityCandidate,
  type VisualAssetType,
  resolveAssetIdentity,
} from "../assetIdentityResolver";
import { canonicalizeMentionFields, mentionIssueDetails } from "../assetMentionCatalog";
import { THREE_VIEW_POSE_NAMES } from "../assetPrompt";
import { deleteAssetRows, deleteDerivedAssetRows, hasPatchChanges } from "../mediaMutations";
import {
  type DomainErrorCode,
  type DomainFailure,
  type DomainSuccess,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";

/** 新建资产入参：`assets` 的列都可覆盖，`type`/`name` 必填。 */
type AssetInput = Partial<typeof assets.$inferInsert> & {
  type: string;
  name: string;
  /** 已校验的 version-1 视觉规格，落库到 `structured.visualSpec`。 */
  visualSpec?: AssetVisualSpec;
};
/** 新建衍生资产入参：必须挂在一个基础资产上。 */
type DerivedInput = Partial<typeof derivedAssets.$inferInsert> & {
  baseAssetId: string;
  kind: string;
  name: string;
};
/** 命令用到的 db 能力子集，事务句柄（`tx`）也能满足，因此同一套函数在事务内外都能用。 */
type AssetWriteDb = Pick<MuvkaDb, "select" | "insert" | "update" | "delete">;

/** 取上下文里的项目 id；缺失或空白返回 null，由各命令转成 `invalid_input`。 */
function projectIdFrom(context: OperationContext) {
  return context.projectId?.trim() || null;
}

/**
 * 归一化标签数组（`docs/designs/2026-08-12-资产柜与引用反查.md` D-016）：只留非空字符串，
 * 去重保序。脏值一律丢掉，不抛错也不静默写入，调用方拿到的结果可直接落库。
 */
function cleanTags(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") continue;
    const tag = raw.trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

/**
 * 在项目内给同类资产取一个未被占用的名字：`base` 空闲就用 `base`，否则依次追加 ` 2`、` 3`……
 *
 * `createAsset` 对同名同类即复用，批量落地新资产（粘贴、导入）必须先取到唯一名字，否则第二次会静默
 * 复用第一行。必须与随后的 `createAsset` 在同一事务内调用，并发写入才不会拿到同一个名字。
 */
export function uniqueAssetName(
  db: AssetWriteDb,
  projectId: string,
  type: string,
  base: string,
): string {
  const taken = (name: string) =>
    Boolean(
      db
        .select({ id: assets.id })
        .from(assets)
        .where(and(eq(assets.projectId, projectId), eq(assets.type, type), eq(assets.name, name)))
        .get(),
    );
  if (!taken(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base} ${suffix}`;
    if (!taken(candidate)) return candidate;
  }
}

/**
 * 新建一行资产，或复用已有的同名同类资产。
 *
 * 幂等键分两级：显式 `input.id` 先命中——若该 id 已被别的项目占用返回 `not_found`
 * （不暴露它的项目归属）；否则按 `项目 + type + name` 查重，命中即 `reused: true`。
 * `visualSpec` 会先过 schema，再要求 `kind` 与 `type` 一致：两者错配会让后续的身份
 * 解析和引用读取拿到错误类型的事实，因此直接拒绝。
 * `structured` 由 {@link withAssetProvenance} 补记来源：有生成图记 `synthesized`，否则
 * `imported`。副作用：写一行 `assets`。
 */
export function createAsset(
  db: MuvkaDb | DbTransaction,
  context: OperationContext,
  input: AssetInput,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const parsedVisualSpec = input.visualSpec
    ? AssetVisualSpecSchema.safeParse(input.visualSpec)
    : null;
  if (parsedVisualSpec && !parsedVisualSpec.success)
    return domainFailure("invalid_input", "visualSpec is not a valid version-1 specification");
  // 视觉规格是按实体类型定义的；kind 与资产类型错配会让后续的身份判定和引用读取
  // 拿到另一种类型的事实。
  if (parsedVisualSpec?.success && parsedVisualSpec.data.kind !== input.type)
    return domainFailure("invalid_input", "visualSpec.kind must match the asset type");
  const idOwner = input.id
    ? db.select().from(assets).where(eq(assets.id, input.id)).get()
    : undefined;
  if (idOwner && idOwner.projectId !== projectId)
    return domainFailure("not_found", "Asset id belongs to another project");
  const current =
    idOwner ??
    db
      .select()
      .from(assets)
      .where(
        and(
          eq(assets.projectId, projectId),
          eq(assets.type, input.type),
          eq(assets.name, input.name),
        ),
      )
      .get();
  if (current) return domainSuccess(current, [], { reused: true });
  // 写入边界：名称 token 在这里落成 id；无法唯一确定的原样保留，经 details 带出
  const mention = canonicalizeMentionFields(db, projectId, {
    description: input.description,
    prompt: input.prompt,
  });
  const timestamp = now();
  const structured = parsedVisualSpec?.success
    ? writeAssetVisualSpec(input.structured, parsedVisualSpec.data)
    : input.structured;
  const row = {
    id: input.id ?? newId("ast"),
    projectId,
    type: input.type,
    name: input.name,
    description: mention.fields.description ?? "",
    prompt: mention.fields.prompt ?? "",
    promptStatus: input.promptStatus ?? "unauthored",
    referenceImagePath: input.referenceImagePath ?? null,
    generatedImagePath: input.generatedImagePath ?? null,
    generationState: input.generationState ?? "idle",
    errorReason: input.errorReason ?? null,
    relatedScriptIds: input.relatedScriptIds ?? [],
    relatedStoryboardIds: input.relatedStoryboardIds ?? [],
    voiceProfileId: input.voiceProfileId ?? null,
    voiceLockedAt: input.voiceLockedAt ?? null,
    voiceBindState: input.voiceBindState ?? "idle",
    filePath: input.filePath ?? null,
    sheetKind: input.sheetKind ?? null,
    sheetConfirmedImagePath: input.sheetConfirmedImagePath ?? null,
    tags: cleanTags(input.tags),
    projectDefaultVisible: input.projectDefaultVisible ?? true,
    lightingBaseline: null,
    structured: withAssetProvenance(
      structured,
      input.generatedImagePath ? "synthesized" : "imported",
    ),
    createdAt: input.createdAt ?? timestamp,
    updatedAt: input.updatedAt ?? timestamp,
  };
  db.insert(assets).values(row).run();
  return domainSuccess(row, [projectChange("assets", { projectId, objectId: row.id })], {
    details: mentionIssueDetails(mention.issues),
  });
}

/**
 * 局部更新一行资产。
 *
 * `id`/`projectId`/`createdAt` 从 patch 里剔除，改不掉行的身份与归属。patch 与现值完全
 * 相同时 `reused: true` 且不写库。更新后重新读一次，读不到按 `operation_failed` 报错
 * （并发删除），而不是返回过期快照。
 */
export function updateAsset(
  db: MuvkaDb | DbTransaction,
  context: OperationContext,
  id: string,
  patch: Omit<Partial<typeof assets.$inferInsert>, "lightingBaseline">,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
    .get();
  if (!current) return domainFailure("not_found", "Asset not found");
  const { id: _id, projectId: _project, createdAt: _created, ...values } = patch;
  if (values.tags !== undefined) values.tags = cleanTags(values.tags);
  const mention = canonicalizeMentionFields(db, projectId, {
    description: values.description,
    prompt: values.prompt,
  });
  if (values.description !== undefined) values.description = mention.fields.description ?? "";
  if (values.prompt !== undefined) values.prompt = mention.fields.prompt ?? "";
  // 凡是写 `prompt` 又没显式带 `promptStatus` 的调用，都绕过了标准的提示词生成服务
  // （agent 草稿、手工 PATCH、抽取 worker），所以把状态重置为 `unauthored`，
  // 避免 UI 和调度层把它当成已校验的标准提示词。只有
  // `promptGeneration.ts::authorObjectPrompt` 自己会显式传 `promptStatus`，
  // 因此这里不会覆盖真正的授权结果。
  if (values.prompt !== undefined && values.promptStatus === undefined) {
    values.promptStatus = "unauthored";
  }
  if (!hasPatchChanges(current, values)) return domainSuccess(current, [], { reused: true });
  db.update(assets)
    .set({ ...values, updatedAt: now() })
    .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
    .run();
  const value = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
    .get();
  if (!value) return domainFailure("operation_failed", "Asset disappeared after update");
  return domainSuccess(value, [projectChange("assets", { projectId, objectId: id })], {
    details: mentionIssueDetails(mention.issues),
  });
}

/** 角色设定板确认状态：`confirmed` 只在确认记录等于当前设定板图时为真。 */
export type CharacterSheetStatus = { confirmed: boolean; imagePath: string | null };

function sheetStatus(row: typeof assets.$inferSelect): CharacterSheetStatus {
  return {
    confirmed: !isCharacterSheetUnconfirmed(row),
    imagePath: characterSheetLocation(row),
  };
}

function characterInProject(db: MuvkaDb, projectId: string, id: string) {
  return db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
    .get();
}

/**
 * 读取角色设定板的确认状态。
 *
 * 资产不属于当前项目 → `not_found`；非角色资产 → `invalid_input`。只读。
 */
export function readCharacterSheetStatus(db: MuvkaDb, context: OperationContext, id: string) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const row = characterInProject(db, projectId, id);
  if (!row) return domainFailure("not_found", "Asset not found");
  if (row.type !== "character")
    return domainFailure("invalid_input", "Only character assets have a sheet confirmation");
  return domainSuccess(sheetStatus(row), []);
}

/**
 * 人工确认角色设定板：把当前设定板图记为已确认，之后分镜才能引用这个角色。
 *
 * 当前没有设定图（生成图与参考图都为空）→ `invalid_input`；已是确认状态时 `reused: true` 不写库。
 * 重新生成设定板会改变当前图，确认随之自动失效，用户需重新确认。
 */
export function confirmCharacterSheet(db: MuvkaDb, context: OperationContext, id: string) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const row = characterInProject(db, projectId, id);
  if (!row) return domainFailure("not_found", "Asset not found");
  if (row.type !== "character")
    return domainFailure("invalid_input", "Only character assets have a sheet confirmation");
  const location = characterSheetLocation(row);
  if (location === null)
    return domainFailure("invalid_input", "Character sheet has no image to confirm");
  if (row.sheetConfirmedImagePath === location)
    return domainSuccess(sheetStatus(row), [], { reused: true });
  db.update(assets)
    .set({ sheetConfirmedImagePath: location, updatedAt: now() })
    .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
    .run();
  return domainSuccess({ confirmed: true, imagePath: location }, [
    projectChange("assets", { projectId, objectId: id }),
  ]);
}

/**
 * 撤销角色设定板确认：清空确认记录，该角色重新变回不可被分镜引用。
 *
 * 本来就未记录确认时 `reused: true` 不写库。
 */
export function resetCharacterSheetConfirmation(
  db: MuvkaDb,
  context: OperationContext,
  id: string,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const row = characterInProject(db, projectId, id);
  if (!row) return domainFailure("not_found", "Asset not found");
  if (row.type !== "character")
    return domainFailure("invalid_input", "Only character assets have a sheet confirmation");
  if (row.sheetConfirmedImagePath === null)
    return domainSuccess(sheetStatus(row), [], { reused: true });
  db.update(assets)
    .set({ sheetConfirmedImagePath: null, updatedAt: now() })
    .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
    .run();
  return domainSuccess({ confirmed: false, imagePath: characterSheetLocation(row) }, [
    projectChange("assets", { projectId, objectId: id }),
  ]);
}

/**
 * 把一个资产行复制成当前项目的新资产（用于跨项目导入）。
 *
 * 复制时换新 id、清空 `relatedScriptIds`/`relatedStoryboardIds`（旧项目的关联在新项目
 * 里无意义），来源标记改写为 `imported`。不做去重：每次调用都新建一行。
 */
export function importAsset(
  db: MuvkaDb,
  context: OperationContext,
  source: typeof assets.$inferSelect,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  // 来源项目里的名称 token 按目标项目的目录重新落成 id；来源 id 在目标项目不存在，会作为未解析保留
  const mention = canonicalizeMentionFields(db, projectId, {
    description: source.description,
    prompt: source.prompt,
  });
  const timestamp = now();
  const row = {
    ...source,
    description: mention.fields.description ?? source.description,
    prompt: mention.fields.prompt ?? source.prompt,
    id: newId("ast"),
    projectId,
    relatedScriptIds: [],
    relatedStoryboardIds: [],
    structured: { ...source.structured, provenance: "imported" },
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  db.insert(assets).values(row).run();
  return domainSuccess(row, [projectChange("assets", { projectId, objectId: row.id })], {
    details: mentionIssueDetails(mention.issues),
  });
}

/**
 * 在基础资产下创建或复用一行衍生资产。
 *
 * 基础资产必须属于当前项目，否则 `invalid_relation`。幂等键：给 `input.id` 时按 id 查；
 * 否则按 `项目 + baseAssetId + kind + name` 查，命中即复用。新建行时 `prompt` 与
 * `referenceImagePath` 缺省回落到基础资产的值（提示词留空则沿用基础资产的）。
 */
export function deriveAsset(db: AssetWriteDb, context: OperationContext, input: DerivedInput) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const base = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, input.baseAssetId)))
    .get();
  if (!base) return domainFailure("invalid_relation", "Base asset does not belong to project");
  const current = input.id
    ? db
        .select()
        .from(derivedAssets)
        .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, input.id)))
        .get()
    : db
        .select()
        .from(derivedAssets)
        .where(
          and(
            eq(derivedAssets.projectId, projectId),
            eq(derivedAssets.baseAssetId, input.baseAssetId),
            eq(derivedAssets.kind, input.kind),
            eq(derivedAssets.name, input.name),
          ),
        )
        .get();
  if (current) return domainSuccess(current, [], { reused: true });
  const mention = canonicalizeMentionFields(db, projectId, { prompt: input.prompt || base.prompt });
  const row = {
    id: input.id ?? newId("das"),
    projectId,
    baseAssetId: input.baseAssetId,
    kind: input.kind,
    name: input.name,
    prompt: mention.fields.prompt ?? "",
    referenceImagePath:
      input.referenceImagePath ?? base.generatedImagePath ?? base.referenceImagePath,
    generatedImagePath: input.generatedImagePath ?? null,
    generationState: input.generationState ?? "idle",
    errorReason: input.errorReason ?? null,
    usageScenario: input.usageScenario ?? "",
    tags: cleanTags(input.tags),
    createdAt: input.createdAt ?? now(),
  };
  db.insert(derivedAssets).values(row).run();
  return domainSuccess(row, [projectChange("derived_assets", { projectId, objectId: row.id })], {
    details: mentionIssueDetails(mention.issues),
  });
}

/**
 * 为角色三视图创建（或覆盖）三行固定姿势衍生资产。
 *
 * 前置条件：基础资产是当前项目的 `character` 且 `sheetKind === "three_view"`，并且已有
 * 参考图；任一不满足分别返回 `invalid_relation` / `invalid_transition`。
 * 已存在的姿势行会被重置：参考图指向基础资产当前参考图，生成图清空、状态回 `idle`、
 * 错误清空——即重新生成三视图必须显式重置旧结果，不能沿用上一次的产物。
 * 只有全部姿势行都已存在时 `reused` 才为 `true`。
 */
export function deriveThreeViewPoses(
  db: AssetWriteDb,
  context: OperationContext,
  baseAssetId: string,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const base = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, baseAssetId)))
    .get();
  if (!base) return domainFailure("invalid_relation", "Base asset does not belong to project");
  if (base.type !== "character" || base.sheetKind !== "three_view") {
    return domainFailure(
      "invalid_transition",
      "Only a character asset marked three_view can derive poses",
    );
  }
  if (!base.referenceImagePath) {
    return domainFailure("invalid_transition", "A three-view asset needs a reference image");
  }

  const rows: (typeof derivedAssets.$inferSelect)[] = [];
  let reused = true;
  for (const name of THREE_VIEW_POSE_NAMES) {
    // 不再预填 buildThreeViewPosePrompt：真实提示词由统一生成服务
    //（enqueueObjectPromptGeneration 的 derived_asset 分支）按行生成。
    // 这里只以基础资产既有 prompt 作种子，与 deriveAsset 的回退语义一致。
    const prompt = base.prompt;
    const current = db
      .select()
      .from(derivedAssets)
      .where(
        and(
          eq(derivedAssets.projectId, projectId),
          eq(derivedAssets.baseAssetId, base.id),
          eq(derivedAssets.kind, "pose"),
          eq(derivedAssets.name, name),
        ),
      )
      .get();
    if (current) {
      db.update(derivedAssets)
        .set({
          prompt,
          referenceImagePath: base.referenceImagePath,
          generatedImagePath: null,
          generationState: "idle",
          errorReason: null,
        })
        .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, current.id)))
        .run();
      const updated = db
        .select()
        .from(derivedAssets)
        .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, current.id)))
        .get();
      if (!updated)
        return domainFailure("operation_failed", "Derived pose disappeared after update");
      rows.push(updated);
      continue;
    }

    reused = false;
    const row = {
      id: newId("das"),
      projectId,
      baseAssetId: base.id,
      kind: "pose",
      name,
      prompt,
      referenceImagePath: base.referenceImagePath,
      generatedImagePath: null,
      generationState: "idle",
      errorReason: null,
      usageScenario: "",
      createdAt: now(),
    };
    db.insert(derivedAssets).values(row).run();
    rows.push(row as typeof derivedAssets.$inferSelect);
  }

  return domainSuccess(rows, [projectChange("derived_assets", { projectId, objectId: base.id })], {
    reused,
  });
}

/** 允许派生任意视角的基础资产类型。 */
const VIEW_POSE_BASE_TYPES = new Set(["character", "scene", "prop"]);

/**
 * 为基础资产创建（或复用）一行任意视角的 `pose` 衍生行，视角以规范 JSON 存入 `viewSpec`。
 *
 * 前置条件：视角过 `ViewAngleSpecSchema`（否则 `invalid_input`）；基础资产属于本项目且类型
 * 为角色 / 场景 / 道具（否则 `invalid_relation`）；基础资产有生成图或参考图（否则
 * `invalid_transition`）。
 * 幂等：同基础资产下 `kind = pose` 且规范 JSON 相同的行直接复用，不重置已有生成图
 * （新生成只追加候选），也不改名；与三视图的固定姿势行靠 `viewSpec` 是否为空区分。
 */
export function deriveViewPose(
  db: AssetWriteDb,
  context: OperationContext,
  input: { baseAssetId: string; view: ViewAngleSpec; name: string },
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const parsedView = ViewAngleSpecSchema.safeParse(input.view);
  if (!parsedView.success) return domainFailure("invalid_input", "view is not a valid view spec");
  const name = input.name.trim();
  if (!name) return domainFailure("invalid_input", "name is required");
  const base = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, input.baseAssetId)))
    .get();
  if (!base || !VIEW_POSE_BASE_TYPES.has(base.type)) {
    return domainFailure(
      "invalid_relation",
      "Base asset must be a character, scene or prop of this project",
    );
  }
  const source = base.generatedImagePath ?? base.referenceImagePath;
  if (!source) {
    return domainFailure(
      "invalid_transition",
      "The base asset needs a reference or generated image",
    );
  }

  const viewSpec = canonicalJsonStringify(parsedView.data);
  const current = db
    .select()
    .from(derivedAssets)
    .where(
      and(
        eq(derivedAssets.projectId, projectId),
        eq(derivedAssets.baseAssetId, base.id),
        eq(derivedAssets.kind, "pose"),
        eq(derivedAssets.viewSpec, viewSpec),
      ),
    )
    .get();
  if (current) return domainSuccess(current, [], { reused: true });

  const row = {
    id: newId("das"),
    projectId,
    baseAssetId: base.id,
    kind: "pose",
    name,
    // 与 deriveAsset 的回退一致：以基础资产既有 prompt 作种子，真实提示词由统一生成服务产出
    prompt: base.prompt,
    referenceImagePath: source,
    generatedImagePath: null,
    generationState: "idle",
    errorReason: null,
    usageScenario: "",
    viewSpec,
    createdAt: now(),
  };
  db.insert(derivedAssets).values(row).run();
  return domainSuccess(
    row as typeof derivedAssets.$inferSelect,
    [projectChange("derived_assets", { projectId, objectId: row.id })],
    {},
  );
}

/**
 * 设置或清除场景资产的光影基准（`assets.lightingBaseline`，规范 JSON），它是该列的唯一写者
 * （`updateAsset` 的 patch 类型已排除它）。
 *
 * 非场景资产返回 `invalid_transition`（路由对外说 `asset_not_scene`）；值与现值相同返回
 * `reused: true` 且不写库；清除传 `null`。
 */
export function setSceneLightingBaseline(
  db: AssetWriteDb,
  context: OperationContext,
  assetId: string,
  lighting: LightingSpec | null,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const parsed = lighting === null ? null : LightingSpecSchema.safeParse(lighting);
  if (parsed && !parsed.success) {
    return domainFailure("invalid_input", "lighting is not a valid lighting spec");
  }
  const current = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, assetId)))
    .get();
  if (!current) return domainFailure("not_found", "Asset not found");
  if (current.type !== "scene") {
    return domainFailure("invalid_transition", "Only a scene asset can hold a lighting baseline");
  }
  const next = parsed?.success ? canonicalJsonStringify(parsed.data) : null;
  if (current.lightingBaseline === next) return domainSuccess(current, [], { reused: true });
  db.update(assets)
    .set({ lightingBaseline: next, updatedAt: now() })
    .where(and(eq(assets.projectId, projectId), eq(assets.id, assetId)))
    .run();
  const value = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, assetId)))
    .get();
  if (!value) return domainFailure("operation_failed", "Asset disappeared after update");
  return domainSuccess(value, [projectChange("assets", { projectId, objectId: assetId })]);
}

/**
 * 一键表情网格模板的固定行名；查重与复用都靠它，不能改。
 * @see docs/designs/2026-08-12-资产柜与引用反查.md（D-015、L5）
 */
export const EXPRESSION_GRID_NAME = "表情网格";
/**
 * 一键服装道具表模板的固定行名；同上，改名会让已存在的模板行被当成新行重复创建。
 * @see docs/designs/2026-08-12-资产柜与引用反查.md（D-015、L5）
 */
export const COSTUME_PROP_SHEET_NAME = "服装道具表";

/** 一键模板的两条衍生行类型，与 `derivedAssets.kind` 的取值对应。 */
type TemplateKind = "expression_grid" | "costume_prop_sheet";

/**
 * 创建或复用一行固定模板衍生资产（表情网格 / 服装道具表）。
 *
 * 前置条件：基础资产属于当前项目，且 `referenceImagePath` 与 `generatedImagePath` 至少有
 * 一个，否则 `invalid_transition`。已存在的行会被重置（参考图更新、生成图清空、状态回
 * `idle`、错误清空）。行内的 `prompt` 只是种子，真实提示词由统一生成服务按行生成。
 */
function deriveSingleTemplate(
  db: AssetWriteDb,
  context: OperationContext,
  baseAssetId: string,
  kind: TemplateKind,
  name: string,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const base = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, baseAssetId)))
    .get();
  if (!base) return domainFailure("invalid_relation", "Base asset does not belong to project");
  const referenceImagePath = base.referenceImagePath ?? base.generatedImagePath;
  if (!referenceImagePath) {
    return domainFailure("invalid_transition", "Template derivation needs a reference image");
  }

  const current = db
    .select()
    .from(derivedAssets)
    .where(
      and(
        eq(derivedAssets.projectId, projectId),
        eq(derivedAssets.baseAssetId, base.id),
        eq(derivedAssets.kind, kind),
        eq(derivedAssets.name, name),
      ),
    )
    .get();
  if (current) {
    db.update(derivedAssets)
      .set({
        referenceImagePath,
        generatedImagePath: null,
        generationState: "idle",
        errorReason: null,
      })
      .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, current.id)))
      .run();
    const updated = db
      .select()
      .from(derivedAssets)
      .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, current.id)))
      .get();
    if (!updated)
      return domainFailure("operation_failed", "Derived template disappeared after update");
    return domainSuccess(updated, [], { reused: true });
  }

  const row = {
    id: newId("das"),
    projectId,
    baseAssetId: base.id,
    kind,
    name,
    prompt: base.prompt,
    referenceImagePath,
    generatedImagePath: null,
    generationState: "idle",
    errorReason: null,
    usageScenario: "",
    createdAt: now(),
  };
  db.insert(derivedAssets).values(row).run();
  return domainSuccess(
    row as typeof derivedAssets.$inferSelect,
    [projectChange("derived_assets", { projectId, objectId: base.id })],
    { reused: false },
  );
}

/** 一键生成角色表情网格衍生行（`kind = expression_grid`，行名见 {@link EXPRESSION_GRID_NAME}）。 */
export function deriveExpressionGrid(
  db: AssetWriteDb,
  context: OperationContext,
  baseAssetId: string,
) {
  return deriveSingleTemplate(db, context, baseAssetId, "expression_grid", EXPRESSION_GRID_NAME);
}

/** 一键生成角色服装道具表衍生行（`kind = costume_prop_sheet`）。 */
export function deriveCostumePropSheet(
  db: AssetWriteDb,
  context: OperationContext,
  baseAssetId: string,
) {
  return deriveSingleTemplate(
    db,
    context,
    baseAssetId,
    "costume_prop_sheet",
    COSTUME_PROP_SHEET_NAME,
  );
}

/**
 * 局部更新一行衍生资产。身份字段（`id`/`projectId`/`baseAssetId`/`createdAt`）改不掉。
 * patch 与现值相同时 `reused: true` 且不写库；更新后重新读一次，读不到按
 * `operation_failed` 报错（并发删除）。注意与 {@link updateAsset} 的差别：衍生行不加
 * `updatedAt`，因为这张表没有该列。
 */
export function updateDerivedAsset(
  db: MuvkaDb | DbTransaction,
  context: OperationContext,
  id: string,
  patch: Partial<typeof derivedAssets.$inferInsert>,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, id)))
    .get();
  if (!current) return domainFailure("not_found", "Derived asset not found");
  const {
    id: _id,
    projectId: _project,
    baseAssetId: _base,
    createdAt: _created,
    ...values
  } = patch;
  if (values.tags !== undefined) values.tags = cleanTags(values.tags);
  const mention = canonicalizeMentionFields(db, projectId, { prompt: values.prompt });
  if (values.prompt !== undefined) values.prompt = mention.fields.prompt ?? "";
  // 与 updateAsset 同一条规则：写 `prompt` 又没显式带 `promptStatus` 的调用
  // 绕过了标准提示词生成，不能让它继续挂着旧的「已生成」状态。
  if (values.prompt !== undefined && values.promptStatus === undefined) {
    values.promptStatus = "unauthored";
  }
  if (!hasPatchChanges(current, values)) return domainSuccess(current, [], { reused: true });
  db.update(derivedAssets)
    .set(values)
    .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, id)))
    .run();
  const value = db
    .select()
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, id)))
    .get();
  if (!value) return domainFailure("operation_failed", "Derived asset disappeared after update");
  return domainSuccess(value, [projectChange("derived_assets", { projectId, objectId: id })], {
    details: mentionIssueDetails(mention.issues),
  });
}

/**
 * 把衍生资产的生成图提升为基础资产的当前生成图。
 *
 * 衍生行没有生成图时 `invalid_transition`。复用 {@link updateAsset} 落基础资产，
 * 因此同图重复提升是幂等的；基础资产不存在或更新后读不到时会原样返回它的失败。
 */
export function promoteDerivedAsset(db: MuvkaDb, context: OperationContext, derivedId: string) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const variation = db
    .select()
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, derivedId)))
    .get();
  if (!variation) return domainFailure("not_found", "Derived asset not found");
  if (!variation.generatedImagePath)
    return domainFailure("invalid_transition", "Derived asset has no generated image");
  const updated = updateAsset(db, context, variation.baseAssetId, {
    generatedImagePath: variation.generatedImagePath,
    generationState: "succeeded",
    errorReason: null,
  });
  if (!updated.ok) return updated;
  return domainSuccess(
    { baseAssetId: variation.baseAssetId, asset: updated.value },
    updated.changes,
    { reused: updated.reused },
  );
}

/**
 * 建立剧集与资产（或衍生资产）的关联行。
 *
 * 剧集和资产都必须属于当前项目，否则 `invalid_relation`；`assetKind` 决定查哪张表。
 * 幂等键 `剧集 + 资产 + 种类`：已存在直接复用。副作用：写一行 `scriptEpisodeAssets`。
 */
export function linkEpisodeAsset(
  db: MuvkaDb | DbTransaction,
  context: OperationContext,
  input: { scriptEpisodeId: string; assetId: string; assetKind: "asset" | "derived_asset" },
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const episode = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(
      and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, input.scriptEpisodeId)),
    )
    .get();
  const table = input.assetKind === "asset" ? assets : derivedAssets;
  const asset = db
    .select({ id: table.id })
    .from(table)
    .where(and(eq(table.projectId, projectId), eq(table.id, input.assetId)))
    .get();
  if (!episode || !asset)
    return domainFailure("invalid_relation", "Episode or asset does not belong to project");
  const current = db
    .select()
    .from(scriptEpisodeAssets)
    .where(
      and(
        eq(scriptEpisodeAssets.scriptEpisodeId, input.scriptEpisodeId),
        eq(scriptEpisodeAssets.assetId, input.assetId),
        eq(scriptEpisodeAssets.assetKind, input.assetKind),
      ),
    )
    .get();
  if (current) return domainSuccess(current, [], { reused: true });
  const row = { id: newId("sea"), projectId, ...input, createdAt: now() };
  db.insert(scriptEpisodeAssets).values(row).run();
  return domainSuccess(row, [
    projectChange("assets", { projectId, scriptEpisodeId: input.scriptEpisodeId }),
  ]);
}

/**
 * 解除剧集下的资产关联。
 *
 * `refs` 省略或为空数组时清空该剧集的全部关联，否则只删给出的这几条（按资产+种类逐个删）。
 * 返回实际删除的行数；没有任何行被删也算成功。剧集必须属于当前项目（`invalid_relation`）。
 */
export function unlinkEpisodeAssets(
  db: MuvkaDb,
  context: OperationContext,
  scriptEpisodeId: string,
  refs?: { assetId: string; assetKind: "asset" | "derived_asset" }[],
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const episode = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, scriptEpisodeId)))
    .get();
  if (!episode) return domainFailure("invalid_relation", "Episode does not belong to project");
  let count = 0;
  if (!refs || refs.length === 0)
    count = db
      .delete(scriptEpisodeAssets)
      .where(
        and(
          eq(scriptEpisodeAssets.projectId, projectId),
          eq(scriptEpisodeAssets.scriptEpisodeId, scriptEpisodeId),
        ),
      )
      .run().changes;
  else
    for (const ref of refs)
      count += db
        .delete(scriptEpisodeAssets)
        .where(
          and(
            eq(scriptEpisodeAssets.projectId, projectId),
            eq(scriptEpisodeAssets.scriptEpisodeId, scriptEpisodeId),
            eq(scriptEpisodeAssets.assetId, ref.assetId),
            eq(scriptEpisodeAssets.assetKind, ref.assetKind),
          ),
        )
        .run().changes;
  return domainSuccess({ count }, [projectChange("assets", { projectId, scriptEpisodeId })]);
}

/**
 * 用给定的引用集合整体替换一个剧集的资产关联。
 *
 * 先逐个校验引用都指向本项目的资产（任一不合法就整体拒绝，`invalid_relation`），
 * 再在同一个事务里先删光该剧集的关联、再按 `refs` 顺序逐条插入。删除必须在前：
 * 中途失败会回滚，不会留下「旧的没了、新的没写全」的中间态。
 */
export function replaceEpisodeAssets(
  db: MuvkaDb,
  context: OperationContext,
  scriptEpisodeId: string,
  refs: { assetId: string; assetKind: "asset" | "derived_asset" }[],
) {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const episode = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, scriptEpisodeId)))
    .get();
  if (!episode) return domainFailure("invalid_relation", "Episode does not belong to project");
  for (const ref of refs) {
    const table = ref.assetKind === "asset" ? assets : derivedAssets;
    const row = db
      .select({ id: table.id })
      .from(table)
      .where(and(eq(table.projectId, projectId), eq(table.id, ref.assetId)))
      .get();
    if (!row) return domainFailure("invalid_relation", `Invalid ${ref.assetKind} reference`);
  }
  const result = db.transaction((tx) => {
    tx.delete(scriptEpisodeAssets)
      .where(
        and(
          eq(scriptEpisodeAssets.projectId, projectId),
          eq(scriptEpisodeAssets.scriptEpisodeId, scriptEpisodeId),
        ),
      )
      .run();
    for (const ref of refs) {
      tx.insert(scriptEpisodeAssets)
        .values({
          id: newId("sea"),
          projectId,
          scriptEpisodeId,
          assetId: ref.assetId,
          assetKind: ref.assetKind,
          createdAt: now(),
        })
        .run();
    }
    return { count: refs.length };
  });
  return domainSuccess(result, [projectChange("assets", { projectId, scriptEpisodeId })]);
}

/**
 * 批量删除资产及其从属数据；UI、画布与 agent 的删除都走这里
 * （见 `mediaMutationArchitecture.test.ts` 的断言）。
 * 具体规则在 {@link deleteAssetRows}（`mediaMutations.ts`）：级联清理派生行、关联行与
 * 活动任务都由它负责，这里只补项目边界并回报删除行数。
 */
export function deleteAssets(
  db: MuvkaDb,
  context: OperationContext,
  ids: string[],
  taskCenter?: TaskCenter,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const count = deleteAssetRows(db, projectId, ids, taskCenter);
  return domainSuccess({ count }, [projectChange("assets", { projectId })]);
}

/** 批量删除衍生资产；规则同 {@link deleteAssets}，由 `deleteDerivedAssetRows` 落地。 */
export function deleteDerivedAssets(
  db: MuvkaDb,
  context: OperationContext,
  ids: string[],
  taskCenter?: TaskCenter,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const count = deleteDerivedAssetRows(db, projectId, ids, taskCenter);
  return domainSuccess({ count }, [projectChange("derived_assets", { projectId })]);
}

// ── 锁感知的视觉信息富化 ─────────────────────────────────────────────────────────────

/**
 * 一次确定性抽取的载荷：只带某个资产身份的视觉事实。
 *
 * 媒体路径刻意不在这个结构里：富化不能覆盖已选定的图或候选选择指针，也不能改
 * `filePath`；`name`、`sheetKind`、`audio*` 同理，它们不属于「视觉事实合并」的范围。
 */
export interface AssetVisualSpecEnrichmentInput {
  /** 资产类型；必须等于 `visualSpec.kind`。 */
  type: VisualAssetType;
  /** 已校验的 version-1 规格，携带要合并的事实。 */
  visualSpec: AssetVisualSpec;
  /**
   * 本次载荷的抽取来源；每个 `contentHash` 都会记进已应用哈希台账。
   * 只有在 `visualSpec.sourceRefs` 自身带着同样证据时才可省略。
   */
  sourceRefs?: AssetVisualSourceRef[];
  /** 直接指定目标资产；省略则交给精确/别名解析决定用哪个或新建。 */
  assetId?: string;
  /** 只填写为空的描述。 */
  description?: string;
  /** 只填写为空的提示词；已有提示词绝不覆盖。 */
  prompt?: string;
  /** 需要为该资产补齐的剧集关联（项目内、幂等）。 */
  scriptEpisodeIds?: string[];
}

/** 富化结果：哪些字段被写入、哪些因锁定或已有内容被跳过。 */
export interface AssetVisualSpecEnrichment {
  assetId: string;
  asset: typeof assets.$inferSelect;
  /** 本次调用新建了资产行。 */
  created: boolean;
  /** 本次调用改写了资产行。 */
  changed: boolean;
  /** 本次新记录的内容哈希；重放同一载荷时为空数组。 */
  appliedSourceHashes: string[];
  /** 本次填充或扩展的规格字段路径。 */
  appliedFields: string[];
  /** 因锁定或已有内容而保持原样的字段路径。 */
  skippedFields: string[];
  /** 本次确保存在的剧集关联（本来就在的不重复计）。 */
  linkedEpisodeIds: string[];
}

/**
 * `DomainErrorCode` 表达不了身份契约里的这两个准入错误（模糊身份、与既有规范身份冲突），
 * 所以这个命令额外扩了两个 code，由路由/agent 层分支处理。
 */
export type AssetEnrichmentFailureCode =
  | DomainErrorCode
  | "ambiguous_identity"
  | "identity_conflict";

/** 富化失败：`code` 换成上面那个更宽的联合。 */
export type AssetEnrichmentFailure = Omit<DomainFailure, "code"> & {
  code: AssetEnrichmentFailureCode;
};

/** 富化结果：成功带 {@link AssetVisualSpecEnrichment}，失败带扩宽后的 code。 */
export type AssetEnrichmentResult =
  | DomainSuccess<AssetVisualSpecEnrichment>
  | AssetEnrichmentFailure;

/** 所有实体类型共有的事实字段：标量只填空，列表做并集。 */
const COMMON_SCALAR_FIELDS = ["canonicalName"];
const COMMON_LIST_FIELDS = ["aliases", "negativeTraits"];
/** 每种实体类型自己的可合并事实字段；字段名必须与 version-1 规格一致。 */
const VISUAL_SPEC_FACT_FIELDS: Record<VisualAssetType, { scalars: string[]; lists: string[] }> = {
  character: {
    scalars: ["silhouette", "face", "bodyProportions"],
    lists: ["immutableTraits", "defaultCostume", "signatureMarks"],
  },
  scene: {
    scalars: ["topology", "defaultTimeOfDay", "defaultWeather"],
    lists: ["anchors", "zones", "entrances", "cameraAxes"],
  },
  prop: {
    scalars: ["geometry", "material", "scale"],
    lists: ["palette", "ownerCharacterIds", "interactionConstraints"],
  },
};

/** 按码位比较（不是 locale 比较），保证合并后的列表顺序与宿主语言环境无关。 */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** 只接受字符串并去空白，其他类型一律当空值；避免 `undefined`/数字混进事实字段。 */
function textOrEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** 从未知值里取出字符串数组，非字符串元素丢弃；不回落到「整个值不是数组就报错」。 */
function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/** 去空白、去重、按码位升序；结果稳定，可作为落库前的规范化。 */
function sortedStrings(values: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed) unique.add(trimmed);
  }
  return [...unique].sort(compareText);
}

/** 把已排序的 `extra` 追加到 `base` 之后，丢掉空串与重复项；`base` 的顺序保持不变。 */
function appendUnique(base: string[], extra: string[]): string[] {
  const seen = new Set(base);
  const merged = [...base];
  for (const item of extra) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    merged.push(item);
  }
  return merged;
}

/**
 * 一条抽取来源的稳定去重键：四个字段用 NUL 连接，与共享层的去重口径一致。
 * `episodeNumber` 缺省当空串，因此「无集号」和「集号为空串」视为同一条。
 */
function sourceRefKey(ref: AssetVisualSourceRef): string {
  return [ref.sourceType, ref.sourceId, ref.contentHash, ref.episodeNumber ?? ""].join("\u0000");
}

/** 按 {@link sourceRefKey} 去重后按键升序排序，保证同一批来源每次写入顺序一致。 */
function sortedSourceRefs(refs: readonly AssetVisualSourceRef[]): AssetVisualSourceRef[] {
  const unique = new Map<string, AssetVisualSourceRef>();
  for (const ref of refs) {
    const key = sourceRefKey(ref);
    if (!unique.has(key)) unique.set(key, ref);
  }
  return [...unique.values()].sort((left, right) =>
    compareText(sourceRefKey(left), sourceRefKey(right)),
  );
}

/** 还没有可读规格时的基线：没有任何事实、也没有任何锁定字段。 */
function emptyVisualSpecBaseline(kind: VisualAssetType): AssetVisualSpec {
  const common = {
    version: 1 as const,
    canonicalName: "",
    aliases: [],
    sourceRefs: [],
    lockedFields: [],
    negativeTraits: [],
  };
  if (kind === "character")
    return { ...common, kind, immutableTraits: [], defaultCostume: [], signatureMarks: [] };
  if (kind === "scene")
    return { ...common, kind, anchors: [], zones: [], entrances: [], cameraAxes: [] };
  return {
    ...common,
    kind: "prop",
    palette: [],
    ownerCharacterIds: [],
    interactionConstraints: [],
  };
}

/**
 * 把抽取到的事实并进已有规格：不覆盖锁定字段、不覆盖已有内容、不丢已记录的来源。
 * 列表做并集（`base` 顺序在前，追加部分已排序），标量只填空。
 * 前置条件 `existing.kind === incoming.kind`，由 {@link enrichAssetVisualSpec} 先校验。
 * 返回的三个数组用于回报「写了什么、跳过了什么、记下了哪些哈希」，字段名是规格里的路径。
 * 结果会再过一次 `AssetVisualSpecSchema`，因此合并出来的 draft 必须仍是合法规格。
 */
export function mergeAssetVisualSpec(
  existing: AssetVisualSpec,
  incoming: AssetVisualSpec,
  incomingSourceRefs: readonly AssetVisualSourceRef[],
): {
  spec: AssetVisualSpec;
  appliedFields: string[];
  skippedFields: string[];
  appliedSourceHashes: string[];
} {
  const locked = new Set(existing.lockedFields);
  const draft: Record<string, unknown> = { ...existing };
  const incomingRecord = incoming as unknown as Record<string, unknown>;
  const factFields = VISUAL_SPEC_FACT_FIELDS[existing.kind];
  const appliedFields: string[] = [];
  const skippedFields: string[] = [];

  for (const field of [...COMMON_SCALAR_FIELDS, ...factFields.scalars]) {
    const next = textOrEmpty(incomingRecord[field]);
    if (!next) continue;
    if (locked.has(field) || textOrEmpty(draft[field])) {
      skippedFields.push(field);
      continue;
    }
    draft[field] = next;
    appliedFields.push(field);
  }
  for (const field of [...COMMON_LIST_FIELDS, ...factFields.lists]) {
    const next = stringList(incomingRecord[field]);
    if (next.length === 0) continue;
    if (locked.has(field)) {
      skippedFields.push(field);
      continue;
    }
    const current = stringList(draft[field]);
    const merged = appendUnique(current, sortedStrings(next));
    if (merged.length === current.length) continue;
    draft[field] = merged;
    appliedFields.push(field);
  }
  // 锁定字段是用户意图，因此只允许从「一个都没锁」开始引入，且不覆盖已有锁定。
  if (existing.lockedFields.length === 0 && incoming.lockedFields.length > 0) {
    draft.lockedFields = sortedStrings(incoming.lockedFields);
    appliedFields.push("lockedFields");
  } else if (incoming.lockedFields.length > 0) {
    skippedFields.push("lockedFields");
  }

  const orderedRefs = sortedSourceRefs(incomingSourceRefs);
  const knownRefKeys = new Set(existing.sourceRefs.map(sourceRefKey));
  const mergedRefs = mergeAssetVisualSourceRefs(existing.sourceRefs, orderedRefs);
  if (mergedRefs.length !== existing.sourceRefs.length) {
    draft.sourceRefs = mergedRefs;
    appliedFields.push("sourceRefs");
  }
  const appliedSourceHashes = sortedStrings(
    orderedRefs.filter((ref) => !knownRefKeys.has(sourceRefKey(ref))).map((ref) => ref.contentHash),
  );

  return {
    spec: AssetVisualSpecSchema.parse(draft),
    appliedFields,
    skippedFields,
    appliedSourceHashes,
  };
}

/**
 * 富化事务内部的回滚信号：中途发现身份冲突时抛它，把这次调用已经写下的东西
 * （包括刚新建的资产行）一起回滚。`enrichAssetVisualSpec` 在事务外把它还原成失败结果。
 */
class EnrichmentSignal extends Error {
  constructor(public readonly failure: AssetEnrichmentFailure) {
    super(`asset enrichment aborted: ${failure.code}`);
    this.name = "EnrichmentSignal";
  }
}

/** 造一个富化失败结果；`retryable` 缺省 false，只有调用方明确要求才可重试。 */
function enrichmentFailure(
  code: AssetEnrichmentFailureCode,
  message: string,
  options: { retryable?: boolean; details?: unknown } = {},
): AssetEnrichmentFailure {
  return {
    ok: false,
    code,
    message,
    retryable: options.retryable ?? false,
    ...(options.details === undefined ? {} : { details: options.details }),
  };
}

/** 失败结果的抛出版本，只能在富化事务内部使用；`details` 原样带给调用方。 */
function enrichmentSignal(
  code: AssetEnrichmentFailureCode,
  message: string,
  details?: unknown,
): EnrichmentSignal {
  return new EnrichmentSignal(
    enrichmentFailure(code, message, details === undefined ? {} : { details }),
  );
}

/**
 * 判定一份富化载荷落到哪个已有资产上，或需要新建一个。
 *
 * 三类身份问题都抛回滚信号，绝不把认不出身份的载荷悄悄写到别的资产上：
 * `ambiguous_identity`（名字命中多个）、`identity_conflict`（显式 id 与载荷自称的规范身份
 * 不一致，或载荷声称的名字已属于另一个资产）、`not_found`（显式 id 或解析结果不在本项目）。
 * 只在该项目、该类型（`incoming.kind`）的资产里检索，不会把跨项目或跨类型的同名资产
 * 拿来做身份判定。
 */
function locateEnrichmentTarget(
  db: AssetWriteDb,
  projectId: string,
  assetId: string | undefined,
  incoming: AssetVisualSpec,
): { create: true; row: null } | { create: false; row: typeof assets.$inferSelect } {
  const candidates: AssetIdentityCandidate[] = db
    .select({
      id: assets.id,
      type: assets.type,
      name: assets.name,
      structured: assets.structured,
    })
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.type, incoming.kind)))
    .all();

  let row: typeof assets.$inferSelect | null = null;
  if (assetId) {
    const explicit = db
      .select()
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.id, assetId)))
      .get();
    if (!explicit) throw enrichmentSignal("not_found", "Asset does not belong to this project");
    if (explicit.type !== incoming.kind)
      throw enrichmentSignal(
        "invalid_relation",
        `Asset type ${explicit.type} cannot hold a ${incoming.kind} visual specification`,
      );
    row = explicit;
  }

  const resolution = resolveAssetIdentity({
    type: incoming.kind,
    name: incoming.canonicalName,
    candidates,
  });
  if (resolution.decision === "ambiguous")
    throw enrichmentSignal(
      "ambiguous_identity",
      `Canonical name ${incoming.canonicalName} matches several assets`,
      { candidateAssetIds: resolution.candidates.map((candidate) => candidate.assetId) },
    );
  if (resolution.decision === "create") {
    if (row)
      throw enrichmentSignal(
        "identity_conflict",
        `Asset ${row.id} does not carry the canonical identity ${incoming.canonicalName}`,
      );
  } else if (row && row.id !== resolution.assetId) {
    throw enrichmentSignal(
      "identity_conflict",
      `Canonical name ${incoming.canonicalName} already identifies asset ${resolution.assetId}`,
    );
  } else if (!row) {
    row =
      db
        .select()
        .from(assets)
        .where(and(eq(assets.projectId, projectId), eq(assets.id, resolution.assetId)))
        .get() ?? null;
    if (!row) throw enrichmentSignal("not_found", "Resolved asset is no longer available");
  }

  // 载荷声称的名字不能命中同类型的另一个资产：合并过去会造成无法消解的别名冲突。
  const otherCandidates = candidates.filter((candidate) => candidate.id !== row?.id);
  for (const name of [incoming.canonicalName, ...incoming.aliases]) {
    const claim = resolveAssetIdentity({ type: incoming.kind, name, candidates: otherCandidates });
    if (claim.decision === "ambiguous")
      throw enrichmentSignal("ambiguous_identity", `Name ${name} matches several other assets`, {
        candidateAssetIds: claim.candidates.map((candidate) => candidate.assetId),
      });
    if (claim.decision !== "create")
      throw enrichmentSignal(
        "identity_conflict",
        `Name ${name} already identifies asset ${claim.assetId}`,
      );
  }

  return row ? { create: false, row } : { create: true, row: null };
}

/**
 * 幂等、尊重锁定字段的视觉信息富化。
 *
 * 一次调用 = 一个 SQLite 事务：先定位身份（必要时新建资产），只合并未锁定且仍为空的
 * 规格字段，按确定顺序求别名与 `sourceRefs` 的并集，把本次用到的来源哈希记进
 * `structured.visualSpec.sourceRefs`，最后补齐请求里的剧集关联。
 * 重放同一个来源哈希不产生任何变化：不新建资产、不重复关联、不动 `updatedAt`。
 * 冲突以稳定 code 失败，且事务回滚，不留部分写入。
 * 前置条件：`visualSpec` 必须合 version-1 规格、`kind` 与 `type` 一致，且至少带一条
 * 来源引用（幂等靠它定位）。
 */
export function enrichAssetVisualSpec(
  db: MuvkaDb,
  context: OperationContext,
  input: AssetVisualSpecEnrichmentInput,
): AssetEnrichmentResult {
  const projectId = projectIdFrom(context);
  if (!projectId) return enrichmentFailure("invalid_input", "projectId is required");

  const parsedSpec = AssetVisualSpecSchema.safeParse(input.visualSpec);
  if (!parsedSpec.success)
    return enrichmentFailure("invalid_input", "visualSpec is not a valid version-1 specification", {
      details: parsedSpec.error.issues,
    });
  const incomingSpec = parsedSpec.data;
  if (incomingSpec.kind !== input.type)
    return enrichmentFailure("invalid_input", "visualSpec.kind must match the asset type");

  const incomingRefs: AssetVisualSourceRef[] = [];
  for (const raw of [...(input.sourceRefs ?? []), ...incomingSpec.sourceRefs]) {
    const parsed = AssetVisualSourceRefSchema.safeParse(raw);
    if (!parsed.success)
      return enrichmentFailure("invalid_input", "sourceRefs must be valid extraction references");
    incomingRefs.push(parsed.data);
  }
  const refs = sortedSourceRefs(incomingRefs);
  if (refs.length === 0)
    return enrichmentFailure(
      "invalid_input",
      "enrichment needs at least one source reference to key its idempotence",
    );

  const scriptEpisodeIds = sortedStrings(input.scriptEpisodeIds ?? []);
  const nextDescription = input.description?.trim() ?? "";
  const nextPrompt = input.prompt?.trim() ?? "";

  try {
    return db.transaction((tx) => {
      const writeDb = tx;
      const located = locateEnrichmentTarget(writeDb, projectId, input.assetId, incomingSpec);
      const read = readAssetVisualSpec(located.create ? undefined : located.row.structured);
      // 已有规格存在但读不出来（版本不符、结构损坏）时直接失败：此时合并会以空规格为底，
      // 等于把用户手上那份规格整体覆盖。
      if (!located.create && read.status === "unavailable" && read.reason !== "missing")
        throw enrichmentSignal(
          "invalid_transition",
          `Stored visual specification is ${read.reason}; refusing to rewrite it`,
        );
      const merged = mergeAssetVisualSpec(
        read.status === "available" ? read.value : emptyVisualSpecBaseline(incomingSpec.kind),
        incomingSpec,
        refs,
      );

      let asset: typeof assets.$inferSelect;
      let created = false;
      let changed = false;
      if (located.create) {
        const inserted = createAsset(writeDb, context, {
          type: incomingSpec.kind,
          name: incomingSpec.canonicalName,
          description: nextDescription,
          prompt: nextPrompt,
          visualSpec: merged.spec,
        });
        if (!inserted.ok) throw new EnrichmentSignal(inserted);
        asset = inserted.value;
        created = true;
      } else {
        const existing = located.row;
        const patch: Partial<typeof assets.$inferInsert> = {};
        const structured = writeAssetVisualSpec(existing.structured, merged.spec);
        if (
          canonicalJsonStringify(structured) !== canonicalJsonStringify(existing.structured ?? {})
        )
          patch.structured = structured;
        if (!existing.description.trim() && nextDescription) patch.description = nextDescription;
        // 非空提示词视为已授权（人工锁定或标准生成）；富化只填空的。
        if (!existing.prompt.trim() && nextPrompt) patch.prompt = nextPrompt;
        if (Object.keys(patch).length === 0) {
          asset = existing;
        } else {
          const updated = updateAsset(writeDb, context, existing.id, patch);
          if (!updated.ok) throw new EnrichmentSignal(updated);
          asset = updated.value;
          changed = updated.reused !== true;
        }
      }

      const changes: ProjectChange[] = [projectChange("assets", { projectId, objectId: asset.id })];
      const linkedEpisodeIds: string[] = [];
      let joinsCreated = false;
      for (const scriptEpisodeId of scriptEpisodeIds) {
        const link = linkEpisodeAsset(writeDb, context, {
          scriptEpisodeId,
          assetId: asset.id,
          assetKind: "asset",
        });
        if (!link.ok) throw new EnrichmentSignal(link);
        linkedEpisodeIds.push(scriptEpisodeId);
        if (link.reused !== true) joinsCreated = true;
        changes.push(...link.changes);
      }

      return domainSuccess(
        {
          assetId: asset.id,
          asset,
          created,
          changed,
          appliedSourceHashes: merged.appliedSourceHashes,
          appliedFields: merged.appliedFields,
          skippedFields: merged.skippedFields,
          linkedEpisodeIds,
        },
        changes,
        { reused: !created && !changed && !joinsCreated },
      );
    });
  } catch (error) {
    if (error instanceof EnrichmentSignal) return error.failure;
    throw error;
  }
}

// ── 角色音色绑定（D-406）──────────────────────────────────────────────────────

/** 唯一性判定只看「谁占了哪个音色」，不需要角色画像，所以用空画像。 */
const NO_VOICE_PROFILE = {
  name: "",
  gender: "",
  age: "",
  personality: "",
  identity: "",
  description: "",
};

function characterForVoice(db: AssetWriteDb, projectId: string, id: string) {
  const row = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
    .get();
  if (!row) return domainFailure("not_found", "Asset not found");
  if (row.type !== "character")
    return domainFailure("invalid_input", "Only a character asset can carry a voice");
  return domainSuccess(row, []);
}

const VOICE_LOCKED = "voice_locked: unlock the voice before changing it";

/**
 * 把一个就绪的音色 profile 绑给角色（人工选定，覆盖自动匹配的结果）。
 *
 * 失败码在 message 开头：角色已锁定 `voice_locked`；profile 不是 `ready` `voice_profile_not_ready`；
 * 音色已被别的角色或旁白占用 `voice_profile_in_use`（占用判定复用 `assignProjectVoices` 的锁定规则：
 * 先占者保留，后到者冲突）。profile 不属于本项目按 `not_found` 处理。
 */
export function bindAssetVoiceProfile(
  db: MuvkaDb,
  context: OperationContext,
  assetId: string,
  profileId: string,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const character = characterForVoice(db, projectId, assetId);
  if (!character.ok) return character;
  if (character.value.voiceLockedAt !== null)
    return domainFailure("invalid_transition", VOICE_LOCKED);
  const profile = db
    .select({ state: voiceProfiles.state })
    .from(voiceProfiles)
    .where(and(eq(voiceProfiles.projectId, projectId), eq(voiceProfiles.id, profileId)))
    .get();
  if (!profile) return domainFailure("not_found", "Voice profile not found");
  if (profile.state !== "ready")
    return domainFailure(
      "invalid_transition",
      "voice_profile_not_ready: only a ready voice can be bound",
    );
  const occupants = db
    .select({ id: assets.id, voiceProfileId: assets.voiceProfileId })
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.type, "character")))
    .all()
    .filter((other) => other.id !== assetId && other.voiceProfileId);
  const narratorProfileId = db
    .select({ id: projects.narratorVoiceProfileId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get()?.id;
  const assignment = assignProjectVoices(
    [
      ...occupants.map((other) => ({
        key: other.id,
        profile: NO_VOICE_PROFILE,
        lockedVoiceId: other.voiceProfileId,
      })),
      ...(narratorProfileId
        ? [{ key: "narrator", profile: NO_VOICE_PROFILE, lockedVoiceId: narratorProfileId }]
        : []),
      { key: assetId, profile: NO_VOICE_PROFILE, lockedVoiceId: profileId },
    ],
    [],
  )[assetId];
  if (assignment?.kind !== "locked")
    return domainFailure(
      "already_exists",
      "voice_profile_in_use: this voice already belongs to another character or the narrator",
    );
  return updateAsset(db, context, assetId, {
    voiceProfileId: profileId,
    voiceBindState: "succeeded",
  });
}

/** 解绑角色音色；已锁定 `voice_locked`。本来就没绑时 `reused: true`。 */
export function unbindAssetVoice(db: MuvkaDb, context: OperationContext, assetId: string) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const character = characterForVoice(db, projectId, assetId);
  if (!character.ok) return character;
  if (character.value.voiceLockedAt !== null)
    return domainFailure("invalid_transition", VOICE_LOCKED);
  return updateAsset(db, context, assetId, { voiceProfileId: null, voiceBindState: "idle" });
}

/**
 * 锁定 / 解锁角色音色。锁定要求已绑定（否则 `voice_not_bound`）；锁定后自动匹配跳过该角色，
 * 换绑与解绑都先要解锁。已处于目标状态时 `reused: true`。
 */
export function setAssetVoiceLock(
  db: MuvkaDb,
  context: OperationContext,
  assetId: string,
  locked: boolean,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const character = characterForVoice(db, projectId, assetId);
  if (!character.ok) return character;
  if (locked && !character.value.voiceProfileId)
    return domainFailure("invalid_transition", "voice_not_bound: bind a voice before locking it");
  if (locked && character.value.voiceLockedAt !== null)
    return domainSuccess(character.value, [], { reused: true });
  return updateAsset(db, context, assetId, { voiceLockedAt: locked ? now() : null });
}
