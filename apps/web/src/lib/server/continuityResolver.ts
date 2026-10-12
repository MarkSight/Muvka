/**
 * 连续性引用的唯一解析入口：把分镜与视频轨的关联资产解析成带语义角色的权威事实
 * （`ContinuityReferenceFact`）。
 *
 * 数据通道：`storyboard_assets`、`episode_character_bindings`、`video_track_references` 与 legacy JSON 字段
 * → 本模块 → `continuityMaterialCompiler`、`continuityGenerationAdmission`、`continuityStaleness` 与入口准入。
 * 解析优先级（D-001）：规范化 join 表优先，legacy JSON（`storyboards.relatedAssetIds`、
 * `video_tracks.referenceAssetIds`、首尾帧路径列）只作读取回落；人物一律走 effective binding
 * （derived override > episode binding > base asset）。
 * 冲突裁决：只有唯一匹配才采用，人物绑定多候选返回 `ambiguous_binding`（不自动选）；同一素材按
 * (semanticRole, contentHash | location | sourceKind:sourceId) 去重并合并 subjectIds。
 * 降级：命中 legacy 数据一律标 `legacy_unverifiable` 并记诊断，绝不伪造 verified；required 素材缺位置或缺
 * hash 会追加诊断，状态由 `resolutionStatus` 收成 `unavailable`。
 * 边界：只读，不修数据、不建任务、不发 provider 调用；每个查询都带 `projectId`，跨项目行按不存在处理。
 * 不变量：`status` 为 `unavailable` 时调用方不得当成通过；同一输入重复解析结果相同（排序与诊断去重都是
 * 确定性的）。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：注释里不得出现表写入的
 * 调用形态。
 */
import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  mediaAssetVersions,
  storyboardAssets,
  storyboards,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import {
  type IntentMaterial,
  type MaterialModality,
  type MaterialSemanticRole,
  isCharacterSheetUnconfirmed,
} from "@markartland/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import { selectRequiredVisualReferences } from "../storyboardVisualReferences";
import { resolveEffectiveCharacterBinding } from "./dataObjects/continuityCommands";
import { contentHashForLocation } from "./mediaContentHash";

/** 资产族来源：基础资产与衍生资产。 */
type AssetKind = "asset" | "derived_asset";
/** 事实的来源种类：资产族、分镜图（首/尾帧）与 legacy 路径列。 */
export type ContinuityReferenceSourceKind = AssetKind | "storyboard_image" | "legacy_path";

/** 一条权威引用事实；身份由 (semanticRole, contentHash/location/sourceId) 决定，不是行 id。 */
export interface ContinuityReferenceFact {
  sourceKind: ContinuityReferenceSourceKind;
  sourceId: string;
  /** 挂到的 base 资产 id；分镜图与 legacy 路径没有 base 资产时省略。 */
  assetId?: string;
  assetKind?: AssetKind;
  /** 来源行的修订标识：资产取 `updatedAt`、衍生资产取 `createdAt`，单位 epoch ms（见 `assetCatalog`）。 */
  revision: number;
  semanticRole: MaterialSemanticRole;
  modality: MaterialModality;
  /** 这条素材代表的主体（对资产族是 base 资产 id）；同一素材被多处引用时会合并去重。 */
  subjectIds: string[];
  /** 生成是否必须有它；required 缺位置或缺 hash 会让整次解析变成 `unavailable`。 */
  required: boolean;
  /** 在最终清单里的次序，由 `finish` 按角色与来源顺序重排后覆盖。 */
  order: number;
  /** 本机可读位置（Data Root 内路径或 http(s) URL）；没有可用媒体时为 null。 */
  location: string | null;
  /** 内容的 sha256；位置查不到唯一 hash 时为 null。 */
  contentHash: string | null;
  /** 内容校验结论：`verified` / hash 查不到 / legacy 不可验证 / 位置缺失。 */
  verification: "verified" | "hash_unavailable" | "legacy_unverifiable" | "missing";
  /** 用户可见名称（资产名），只用于展示与 legacy 投影。 */
  label?: string;
}

/** 诊断码：定位失败与「读了 legacy 回落」都显式记码，调用方据此决定状态。 */
export type ContinuityResolutionDiagnosticCode =
  | "not_found"
  | "legacy_storyboard_assets"
  | "legacy_track_references"
  | "reference_unavailable"
  | "character_sheet_unconfirmed"
  | "ambiguous_binding"
  | "unsupported_reference";

/** 一条解析诊断：定位失败、legacy 回落或角色不支持。 */
export interface ContinuityResolutionDiagnostic {
  code: ContinuityResolutionDiagnosticCode;
  /** 出问题的对象 id（资产、分镜或轨道）；分镜整体缺失时给的是传入的 projectId。 */
  sourceId: string;
  message: string;
}

/** 解析结果：`ready` 表示全部 required 素材有位置与 hash；`unavailable` 表示证明不完整，不可当成通过。 */
export interface ContinuityReferenceResolution {
  status: "ready" | "unavailable" | "unverifiable";
  references: ContinuityReferenceFact[];
  diagnostics: ContinuityResolutionDiagnostic[];
}

/** 分镜目标的解析输入；`projectId` 是隔离边界，跨项目分镜按不存在处理。 */
export type ResolveStoryboardContinuityInput = { projectId: string; storyboardId: string };
/** 视频轨目标的解析输入；`projectId` 是隔离边界，跨项目轨道按不存在处理。 */
export type ResolveVideoTrackContinuityInput = { projectId: string; videoTrackId: string };

/** 资产目录里的一行：基础资产与衍生资产被抹平成同一种记录。 */
type AssetRecord = {
  id: string;
  /** 基础资产 id：衍生资产指回 base，基础资产就是自己。 */
  baseAssetId: string;
  assetKind: AssetKind;
  name: string;
  /** 资产类型（`character`/`scene`/`prop`…），决定语义角色。 */
  type: string;
  location: string | null;
  /** 修订标识，单位 epoch ms；来源行的时间戳列。 */
  revision: number;
  /** 角色设定板尚未人工确认（衍生资产随基础资产）；为真时事实按缺失处理。 */
  sheetUnconfirmed: boolean;
};

/** 解析分镜引用时需要的列；`videoDesc.visual` 与 `relatedAssetIds` 都是 legacy 回落来源。 */
type StoryboardRow = Pick<
  typeof storyboards.$inferSelect,
  "id" | "scriptEpisodeId" | "relatedAssetIds" | "imagePath" | "updatedAt"
>;

/**
 * 语义角色的固定顺序（D-008）：style → scene → identity → prop → first_frame → last_frame →
 * motion_reference/video_reference → 音频族。同一数值的角色保持同序，实际次序再按原始 `order` 与
 * sourceId 决定；未列出的角色排在最后。
 */
const ROLE_ORDER: Partial<Record<MaterialSemanticRole, number>> = {
  style: 0,
  scene: 1,
  identity: 2,
  prop: 3,
  first_frame: 4,
  last_frame: 5,
  motion_reference: 6,
  video_reference: 6,
  audio_follow: 7,
  audio_reference: 7,
  voice: 7,
  narration: 7,
  sfx: 7,
};

/**
 * 由去重后的引用与诊断收出总状态：required 素材缺位置或缺 hash，或出现
 * `reference_unavailable`/`ambiguous_binding`/`not_found` 诊断 → `unavailable`；只出现 legacy 回落诊断 →
 * `unverifiable`；否则 `ready`。单独的 `unsupported_reference` 不足以判 `unavailable`——被跳过的素材不影响
 * 其余事实的完整性。
 */
function resolutionStatus(
  references: readonly ContinuityReferenceFact[],
  diagnostics: readonly ContinuityResolutionDiagnostic[],
): ContinuityReferenceResolution["status"] {
  if (
    references.some(
      (reference) =>
        reference.required && (reference.location === null || reference.contentHash === null),
    ) ||
    diagnostics.some((diagnostic) =>
      [
        "reference_unavailable",
        "character_sheet_unconfirmed",
        "ambiguous_binding",
        "not_found",
      ].includes(diagnostic.code),
    )
  ) {
    return "unavailable";
  }
  return diagnostics.some((diagnostic) => diagnostic.code.startsWith("legacy_"))
    ? "unverifiable"
    : "ready";
}

/**
 * 收尾：去重 → 按角色顺序重排 → 重编 `order`（就地覆盖每条事实的原值）→ 诊断去重并排序 → 定状态。
 *
 * 去重保留最早的 `order` 与合并后的 subjectIds，所以重排是稳定的；诊断按 (code, sourceId, message) 去重、
 * 按 sourceId + code 排序，保证同一输入得到同一份输出。
 */
function finish(
  references: ContinuityReferenceFact[],
  diagnostics: ContinuityResolutionDiagnostic[],
): ContinuityReferenceResolution {
  const deduplicated = deduplicateReferences(references);
  deduplicated.sort(
    (left, right) =>
      (ROLE_ORDER[left.semanticRole] ?? 99) - (ROLE_ORDER[right.semanticRole] ?? 99) ||
      left.order - right.order ||
      left.sourceId.localeCompare(right.sourceId),
  );
  deduplicated.forEach((reference, order) => {
    reference.order = order;
  });
  const uniqueDiagnostics = [
    ...new Map(
      diagnostics.map((diagnostic) => [
        `${diagnostic.code}\u0000${diagnostic.sourceId}\u0000${diagnostic.message}`,
        diagnostic,
      ]),
    ).values(),
  ].sort(
    (left, right) =>
      left.sourceId.localeCompare(right.sourceId) || left.code.localeCompare(right.code),
  );
  return {
    status: resolutionStatus(deduplicated, uniqueDiagnostics),
    references: deduplicated,
    diagnostics: uniqueDiagnostics,
  };
}

/**
 * 建项目内的资产目录：基础资产 + 衍生资产，键是行 id。
 *
 * 两个查询都带 `projectId`，跨项目行进不来。`revision` 基础资产取 `updatedAt`、衍生资产取 `createdAt`，
 * 单位 epoch ms；`location` 按生成图 → 参考图 → 上传原图取第一个非空；衍生资产的 name/type 缺失时回落到
 * base 资产。目录在单次解析里复用，避免逐条素材查库。
 */
function assetCatalog(db: MarkArtLandDb, projectId: string): Map<string, AssetRecord> {
  const base = db.select().from(assets).where(eq(assets.projectId, projectId)).all();
  const baseById = new Map(base.map((row) => [row.id, row]));
  const catalog = new Map<string, AssetRecord>();
  for (const row of base) {
    catalog.set(row.id, {
      id: row.id,
      baseAssetId: row.id,
      assetKind: "asset",
      name: row.name,
      type: row.type,
      location: row.generatedImagePath ?? row.referenceImagePath ?? row.filePath,
      revision: row.updatedAt,
      sheetUnconfirmed: isCharacterSheetUnconfirmed(row),
    });
  }
  for (const row of db
    .select()
    .from(derivedAssets)
    .where(eq(derivedAssets.projectId, projectId))
    .all()) {
    const baseRow = baseById.get(row.baseAssetId);
    catalog.set(row.id, {
      id: row.id,
      baseAssetId: row.baseAssetId,
      assetKind: "derived_asset",
      name: row.name || baseRow?.name || "",
      type: baseRow?.type ?? "",
      location: row.generatedImagePath ?? row.referenceImagePath,
      revision: row.createdAt,
      sheetUnconfirmed: baseRow ? isCharacterSheetUnconfirmed(baseRow) : false,
    });
  }
  return catalog;
}

/** 资产类型 → 视觉语义角色：只有 character/scene/prop 是连续性角色，其余返回 `null` 并记 `unsupported_reference`。 */
function semanticRoleForAsset(type: string): "identity" | "scene" | "prop" | null {
  if (type === "character") return "identity";
  if (type === "scene") return "scene";
  if (type === "prop") return "prop";
  return null;
}

/**
 * 把一条资产记录折成引用事实：`required` 恒为 true（资产图是硬引用），`subjectIds` 用 baseAssetId
 * （同一资产的多个衍生版本算同一个主体），位置缺失或查不到唯一 hash 时把 `verification` 降级而不是丢字段。
 * 传了 `legacy_unverifiable` 时即使有 hash 也保持该标记：数据来自 legacy 字段，不能声称已验证。
 */
function assetFact(
  db: MarkArtLandDb,
  record: AssetRecord,
  role: "identity" | "scene" | "prop" | "style",
  order: number,
  verification: ContinuityReferenceFact["verification"] = "verified",
): ContinuityReferenceFact {
  // 未确认设定板的角色不能被引用：位置与 hash 都置空，让 required 事实按缺失处理，
  // 诊断码由 `addRequiredDiagnostics` 给出 `character_sheet_unconfirmed`。
  const location = record.sheetUnconfirmed ? null : record.location;
  const contentHash = contentHashForLocation(db, location);
  return {
    sourceKind: record.assetKind,
    sourceId: record.id,
    assetId: record.baseAssetId,
    assetKind: record.assetKind,
    revision: record.revision,
    semanticRole: role,
    modality: "image",
    subjectIds: [record.baseAssetId],
    required: true,
    order,
    location,
    contentHash,
    verification:
      location === null
        ? "missing"
        : contentHash === null
          ? verification === "legacy_unverifiable"
            ? verification
            : "hash_unavailable"
          : verification,
    ...(record.name ? { label: record.name } : {}),
  };
}

/**
 * 「提及」事实：挂接了但不占参考图位的资产，只以名称进入文字，不要求图片位置与 hash（`required: false`），
 * 所以它缺图不会让解析变成 `unavailable`。`modality: "text"` 让下游不会把它当图片参考计数或传输。
 */
function mentionFact(
  record: AssetRecord,
  role: "identity" | "scene" | "prop",
  order: number,
  verification: ContinuityReferenceFact["verification"],
): ContinuityReferenceFact {
  return {
    sourceKind: record.assetKind,
    sourceId: record.id,
    assetId: record.baseAssetId,
    assetKind: record.assetKind,
    revision: record.revision,
    semanticRole: role,
    modality: "text",
    subjectIds: [record.baseAssetId],
    required: false,
    order,
    location: null,
    contentHash: null,
    verification,
    ...(record.name ? { label: record.name } : {}),
  };
}

/** `reference_unavailable` 诊断的统一构造。 */
function missingDiagnostic(sourceId: string, message: string): ContinuityResolutionDiagnostic {
  return { code: "reference_unavailable", sourceId, message };
}

/**
 * 按给定 id 读分镜行：查询带 `projectId`（跨项目行查不到），返回顺序与传入 id 一致，查不到的 id 直接跳过、
 * 不抛错（调用方按缺行处理）。空数组直接返回，不查库。
 */
function loadStoryboardRows(
  db: MarkArtLandDb,
  projectId: string,
  storyboardIds: readonly string[],
): StoryboardRow[] {
  if (storyboardIds.length === 0) return [];
  const byId = new Map(
    db
      .select({
        id: storyboards.id,
        scriptEpisodeId: storyboards.scriptEpisodeId,
        relatedAssetIds: storyboards.relatedAssetIds,
        imagePath: storyboards.imagePath,
        updatedAt: storyboards.updatedAt,
      })
      .from(storyboards)
      .where(and(eq(storyboards.projectId, projectId), inArray(storyboards.id, [...storyboardIds])))
      .all()
      .map((row) => [row.id, row]),
  );
  return storyboardIds.flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
}

/**
 * 分镜引用的核心解析：逐行先取规范化 join，只有完全没有 join 时才回落 legacy `relatedAssetIds`。
 *
 * 规范化 join 按 `storyboard_assets.order` 排序；回落数据带一条 `legacy_storyboard_assets` 诊断，且所有事实
 * 标 `legacy_unverifiable`。人物（character）先按 baseAssetId 去重，再走
 * `resolveEffectiveCharacterBinding` 求 effective 绑定；绑定失败时记 `ambiguous_binding` 等诊断并尽量回落到
 * base 资产，避免一个绑定问题让整条链空掉。场景/道具直接成事实，类型不受支持的记
 * `unsupported_reference`。空行集合返回 `not_found` 诊断。查询都带 `projectId`。
 */
function resolveStoryboardRows(
  db: MarkArtLandDb,
  projectId: string,
  rows: readonly StoryboardRow[],
): ContinuityReferenceResolution {
  const diagnostics: ContinuityResolutionDiagnostic[] = [];
  const references: ContinuityReferenceFact[] = [];
  const catalog = assetCatalog(db, projectId);
  if (rows.length === 0) {
    return finish(
      [],
      [{ code: "not_found", sourceId: projectId, message: "storyboard not found" }],
    );
  }
  const normalized = db
    .select()
    .from(storyboardAssets)
    .where(
      and(
        eq(storyboardAssets.projectId, projectId),
        inArray(
          storyboardAssets.storyboardId,
          rows.map((row) => row.id),
        ),
      ),
    )
    .orderBy(asc(storyboardAssets.order))
    .all();
  const normalizedByStoryboard = new Map<string, typeof normalized>();
  for (const join of normalized) {
    const list = normalizedByStoryboard.get(join.storyboardId) ?? [];
    list.push(join);
    normalizedByStoryboard.set(join.storyboardId, list);
  }

  let sourceOrder = 0;
  for (const row of rows) {
    const normalizedJoins = normalizedByStoryboard.get(row.id);
    const legacy = normalizedJoins === undefined;
    const joins =
      normalizedJoins ??
      row.relatedAssetIds.map((assetId, order) => ({
        id: `legacy:${row.id}:${assetId}`,
        projectId,
        storyboardId: row.id,
        assetId,
        assetKind: catalog.get(assetId)?.assetKind ?? "asset",
        order,
      }));
    if (legacy) {
      diagnostics.push({
        code: "legacy_storyboard_assets",
        sourceId: row.id,
        message: "storyboard uses relatedAssetIds fallback; normalized roles are unverifiable",
      });
    }

    // 必需视觉参考按类型优先级选（场景 + 主角色，共 2 个）；其余可识别类型的挂接只做提及。
    // 悬空 / 不支持类型的挂接不参与选择，仍走下面原有的诊断分支。
    const selectable = joins.flatMap((join) => {
      const record = catalog.get(join.assetId);
      return record && semanticRoleForAsset(record.type)
        ? [{ assetId: join.assetId, type: record.type, ord: join.order }]
        : [];
    });
    const mentionIds = new Set(
      selectRequiredVisualReferences(selectable).mentions.map((item) => item.assetId),
    );
    const seenCharacters = new Set<string>();
    for (const join of joins) {
      const record = catalog.get(join.assetId);
      if (!record) {
        diagnostics.push(missingDiagnostic(join.assetId, "storyboard asset reference is dangling"));
        continue;
      }
      const role = semanticRoleForAsset(record.type);
      if (!role) {
        diagnostics.push({
          code: "unsupported_reference",
          sourceId: record.id,
          message: `asset type ${record.type} is not a visual continuity role`,
        });
        continue;
      }
      if (mentionIds.has(join.assetId)) {
        references.push(
          mentionFact(record, role, sourceOrder++, legacy ? "legacy_unverifiable" : "verified"),
        );
        continue;
      }
      if (role !== "identity") {
        references.push(
          assetFact(db, record, role, sourceOrder++, legacy ? "legacy_unverifiable" : "verified"),
        );
        continue;
      }
      if (seenCharacters.has(record.baseAssetId)) continue;
      seenCharacters.add(record.baseAssetId);
      if (!row.scriptEpisodeId) {
        references.push(
          assetFact(
            db,
            catalog.get(record.baseAssetId) ?? record,
            "identity",
            sourceOrder++,
            "legacy_unverifiable",
          ),
        );
        continue;
      }
      const effective = resolveEffectiveCharacterBinding(
        db,
        { projectId, actor: "system", source: "maintenance", operationId: `resolve:${row.id}` },
        {
          scriptEpisodeId: row.scriptEpisodeId,
          characterAssetId: record.baseAssetId,
          storyboardId: row.id,
        },
      );
      if (!effective.ok) {
        diagnostics.push({
          code: effective.code,
          sourceId: record.baseAssetId,
          message: effective.message,
        });
        const effectiveId =
          typeof effective.details?.effectiveAssetId === "string"
            ? effective.details.effectiveAssetId
            : record.baseAssetId;
        const missing = catalog.get(effectiveId) ?? catalog.get(record.baseAssetId);
        if (missing) references.push(assetFact(db, missing, "identity", sourceOrder++));
        continue;
      }
      const selected = catalog.get(effective.value.effectiveAssetId);
      if (!selected) {
        diagnostics.push(
          missingDiagnostic(effective.value.effectiveAssetId, "effective target is missing"),
        );
        continue;
      }
      references.push(
        assetFact(
          db,
          selected,
          "identity",
          sourceOrder++,
          legacy ? "legacy_unverifiable" : "verified",
        ),
      );
    }
  }
  addRequiredDiagnostics(references, diagnostics, "continuity image", catalog);
  return finish(references, diagnostics);
}

/** 给 required 但缺位置或缺 hash 的事实补 `reference_unavailable` 诊断；`label` 只进消息措辞（如「track reference」）。 */
function addRequiredDiagnostics(
  references: readonly ContinuityReferenceFact[],
  diagnostics: ContinuityResolutionDiagnostic[],
  label: string,
  catalog: ReadonlyMap<string, AssetRecord>,
): void {
  for (const reference of references) {
    if (reference.required && catalog.get(reference.sourceId)?.sheetUnconfirmed) {
      diagnostics.push({
        code: "character_sheet_unconfirmed",
        sourceId: reference.sourceId,
        message: `character sheet is not confirmed; confirm it before it can be used as a ${label}`,
      });
    } else if (reference.required && reference.location === null) {
      diagnostics.push(missingDiagnostic(reference.sourceId, `required ${label} is missing`));
    } else if (reference.required && reference.contentHash === null) {
      diagnostics.push(
        missingDiagnostic(reference.sourceId, `required ${label} has no immutable hash`),
      );
    }
  }
}

/** 分镜的权威全语义事实：场景 → 人物 → 道具，角色由 `finish` 按 `ROLE_ORDER` 排序。只读、结果确定。 */
export function resolveStoryboardContinuityReferences(
  db: MarkArtLandDb,
  input: ResolveStoryboardContinuityInput,
): ContinuityReferenceResolution {
  return resolveStoryboardRows(
    db,
    input.projectId,
    loadStoryboardRows(db, input.projectId, [input.storyboardId]),
  );
}

/**
 * 分镜图（首/尾帧）事实：`subjectIds` 取该分镜引用闭包里的主体并排序去重，位置取 `imagePath`。
 * `revision` 用 `updatedAt`（epoch ms）；没有位置标 `missing`，没有唯一 hash 标 `hash_unavailable`。
 */
function frameFact(
  db: MarkArtLandDb,
  row: StoryboardRow,
  role: "first_frame" | "last_frame",
  order: number,
  subjectIds: string[],
): ContinuityReferenceFact {
  const contentHash = contentHashForLocation(db, row.imagePath);
  return {
    sourceKind: "storyboard_image",
    sourceId: row.id,
    revision: row.updatedAt,
    semanticRole: role,
    modality: "image",
    subjectIds: [...new Set(subjectIds)].sort(),
    required: true,
    order,
    location: row.imagePath,
    contentHash,
    verification:
      row.imagePath === null ? "missing" : contentHash ? "verified" : "hash_unavailable",
  };
}

/**
 * 视频轨的权威事实：合并全部成员分镜的引用与轨道自己的显式引用。
 *
 * 成员分镜按 `video_track_storyboards.order` 取，没有成员 join 时回落 legacy 的单分镜链接
 * （`videoTracks.storyboardId`）。`video_track_references` 有行就按行解释：首/尾帧只认 `storyboard_image`
 * 或资产；其余角色映射到 style/motion_reference，映射不到（含 `motion_video`）记 `unsupported_reference`。
 * 一条引用行都没有时按 legacy `referenceAssetIds` 与首尾帧路径列回落，并记 `legacy_track_references`。
 * 一个成员分镜都没解析到时只返回空结果，不把轨道判成 `not_found`；轨道自身不存在才返回 `not_found`。
 * 所有查询都带 `projectId`。
 */
export function resolveVideoTrackContinuityReferences(
  db: MarkArtLandDb,
  input: ResolveVideoTrackContinuityInput,
): ContinuityReferenceResolution {
  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, input.projectId), eq(videoTracks.id, input.videoTrackId)))
    .get();
  if (!track) {
    return finish(
      [],
      [{ code: "not_found", sourceId: input.videoTrackId, message: "track not found" }],
    );
  }
  const memberships = db
    .select({ storyboardId: videoTrackStoryboards.storyboardId })
    .from(videoTrackStoryboards)
    .where(
      and(
        eq(videoTrackStoryboards.projectId, input.projectId),
        eq(videoTrackStoryboards.videoTrackId, input.videoTrackId),
      ),
    )
    .orderBy(asc(videoTrackStoryboards.order))
    .all();
  // 成员 join 为空时回落 legacy 的单分镜链接；两者都没有就是空成员集合。
  const storyboardIds =
    memberships.length > 0
      ? memberships.map((membership) => membership.storyboardId)
      : track.storyboardId
        ? [track.storyboardId]
        : [];
  const rows = loadStoryboardRows(db, input.projectId, storyboardIds);
  const storyboardResolution =
    rows.length > 0 ? resolveStoryboardRows(db, input.projectId, rows) : finish([], []);
  const references = [...storyboardResolution.references];
  const diagnostics = [...storyboardResolution.diagnostics];
  const catalog = assetCatalog(db, input.projectId);
  const trackRefs = db
    .select()
    .from(videoTrackReferences)
    .where(
      and(
        eq(videoTrackReferences.projectId, input.projectId),
        eq(videoTrackReferences.videoTrackId, input.videoTrackId),
      ),
    )
    .orderBy(asc(videoTrackReferences.order))
    .all();
  let sourceOrder = references.length;
  // 每个成员分镜都重跑一次完整解析（连资产目录一起），只为拿到「按分镜分组的主体」；总引用已经去重，
  // 还原不出分组，所以没有复用上面的 `storyboardResolution`。
  const subjectsByStoryboard = new Map<string, string[]>();
  for (const row of rows) {
    const shot = resolveStoryboardContinuityReferences(db, {
      projectId: input.projectId,
      storyboardId: row.id,
    });
    subjectsByStoryboard.set(
      row.id,
      [...new Set(shot.references.flatMap((reference) => reference.subjectIds))].sort(),
    );
  }

  if (trackRefs.length > 0) {
    const rowById = new Map(rows.map((row) => [row.id, row]));
    for (const trackRef of trackRefs) {
      if (trackRef.role === "first_frame" || trackRef.role === "last_frame") {
        // 首/尾帧只能由分镜图或资产承担：分镜图按 sourceId 补行（可能不在成员列表里），资产按类型定角色，
        // 再强制成 first_frame/last_frame。
        if (trackRef.sourceKind === "storyboard_image") {
          const row =
            rowById.get(trackRef.sourceId) ??
            loadStoryboardRows(db, input.projectId, [trackRef.sourceId])[0];
          if (row) {
            references.push(
              frameFact(
                db,
                row,
                trackRef.role,
                sourceOrder++,
                subjectsByStoryboard.get(row.id) ?? [],
              ),
            );
          } else {
            diagnostics.push(
              missingDiagnostic(trackRef.sourceId, "track frame storyboard is missing"),
            );
          }
          continue;
        }
        const record = catalog.get(trackRef.sourceId);
        if (!record) {
          diagnostics.push(missingDiagnostic(trackRef.sourceId, "track frame asset is missing"));
          continue;
        }
        const fact = assetFact(
          db,
          record,
          semanticRoleForAsset(record.type) ?? "style",
          sourceOrder++,
        );
        references.push({ ...fact, semanticRole: trackRef.role });
        continue;
      }
      const record = catalog.get(trackRef.sourceId);
      if (!record) {
        diagnostics.push(missingDiagnostic(trackRef.sourceId, "track reference asset is missing"));
        continue;
      }
      const semanticRole =
        trackRef.role === "style_ref"
          ? "style"
          : trackRef.role === "motion_video"
            ? "motion_reference"
            : semanticRoleForAsset(record.type);
      // `motion_video` 指的是视频而非图片，本解析只产出图片引用，所以与映射不到的角色一样记 unsupported。
      if (!semanticRole || semanticRole === "motion_reference") {
        diagnostics.push({
          code: "unsupported_reference",
          sourceId: trackRef.sourceId,
          message: `track role ${trackRef.role} is not an image continuity reference`,
        });
        continue;
      }
      references.push(assetFact(db, record, semanticRole, sourceOrder++));
    }
  } else {
    // 一条引用行都没有：按 legacy 的资产 id 数组与首尾帧路径列回落，事实全部标 legacy_unverifiable。
    diagnostics.push({
      code: "legacy_track_references",
      sourceId: track.id,
      message: "track uses legacy referenceAssetIds/frame paths fallback",
    });
    for (const assetId of track.referenceAssetIds) {
      const record = catalog.get(assetId);
      const role = record ? semanticRoleForAsset(record.type) : null;
      if (record && role)
        references.push(assetFact(db, record, role, sourceOrder++, "legacy_unverifiable"));
      else
        diagnostics.push(
          missingDiagnostic(assetId, "legacy track asset is missing or unsupported"),
        );
    }
    // 首/尾帧路径列本身就是 legacy 位置：不知道主体是谁，所以 subjectIds 留空。
    for (const [role, location] of [
      ["first_frame", track.storyboardImagePath],
      ["last_frame", track.lastFrameImagePath],
    ] as const) {
      if (!location) continue;
      references.push({
        sourceKind: "legacy_path",
        sourceId: `${track.id}:${role}`,
        revision: track.updatedAt,
        semanticRole: role,
        modality: "image",
        subjectIds: [],
        required: true,
        order: sourceOrder++,
        location,
        contentHash: contentHashForLocation(db, location),
        verification: "legacy_unverifiable",
      });
    }
  }
  addRequiredDiagnostics(references, diagnostics, "track reference", catalog);
  return finish(references, diagnostics);
}

/**
 * 按 (semanticRole, 内容身份) 去重：内容身份优先取 `contentHash`，没有就用 `location`，都没有才用
 * `sourceKind:sourceId`。命中重复时合并 subjectIds、把 `required` 取或、把 `order` 取较小值，并保留先出现的
 * 那条（sourceId/label 由先来的决定）。
 */
function deduplicateReferences(
  references: readonly ContinuityReferenceFact[],
): ContinuityReferenceFact[] {
  const result = new Map<string, ContinuityReferenceFact>();
  for (const reference of references) {
    const bodyIdentity =
      reference.contentHash ??
      reference.location ??
      `${reference.sourceKind}:${reference.sourceId}`;
    const key = `${reference.semanticRole}\u0000${bodyIdentity}`;
    const current = result.get(key);
    if (!current) {
      result.set(key, { ...reference, subjectIds: [...new Set(reference.subjectIds)].sort() });
      continue;
    }
    current.subjectIds = [...new Set([...current.subjectIds, ...reference.subjectIds])].sort();
    current.required ||= reference.required;
    current.order = Math.min(current.order, reference.order);
  }
  return [...result.values()];
}

/**
 * 下面这个 legacy transport 投影的诊断形状。
 *
 * `IntentMaterial["role"]` 没有 scene/prop 词汇，这两类事实只能投影到 `identity_ref`——而且只在这个边界上
 * 投影。上面的权威解析保留 scene/prop，所以这里是一次被记录下来的边界适配，不是静默丢弃，也不是永久降级。
 */
export interface LegacyIntentProjectionDiagnostic {
  code: "semantic_role_projected";
  sourceId: string;
  semanticRole: MaterialSemanticRole;
  message: string;
}

/**
 * 唯一一套 legacy 角色词汇，镜像自 `promptInjectionPolicy`：scene 与 prop 没有对应角色，只能落
 * `identity_ref`；其余返回 `null`（该事实在 legacy 通道里没有位置）。
 */
function legacyIntentRole(role: MaterialSemanticRole): IntentMaterial["role"] | null {
  if (role === "identity") return "identity_ref";
  if (role === "style") return "style_ref";
  if (role === "first_frame") return "first_frame";
  if (role === "last_frame") return "last_frame";
  if (role === "scene" || role === "prop") return "identity_ref";
  return null;
}

/**
 * 只给 legacy transport 边界用的兼容投影。
 *
 * scene 与 prop 事实没有 legacy 角色，只能挤进 `identity_ref`，与 `promptInjectionPolicy` 的 `legacyRole` 同一
 * 口径——早先在这里静默丢掉这两类，导致所有 legacy 调用方都看不到分镜的场景与道具引用。投影会写进
 * `diagnostics`；权威解析结果不受影响。
 * 没有位置、或没有 legacy 角色的事实直接跳过，最后按 (role, value) 去重。
 */
function toLegacyIntent(
  resolution: ContinuityReferenceResolution,
  diagnostics: LegacyIntentProjectionDiagnostic[],
): IntentMaterial[] {
  const material = resolution.references.flatMap((reference): IntentMaterial[] => {
    if (!reference.location) return [];
    const role = legacyIntentRole(reference.semanticRole);
    if (!role) return [];
    if (reference.semanticRole === "scene" || reference.semanticRole === "prop") {
      diagnostics.push({
        code: "semantic_role_projected",
        sourceId: reference.sourceId,
        semanticRole: reference.semanticRole,
        message: `${reference.semanticRole} is projected to identity_ref only at the legacy transport boundary`,
      });
    }
    return [
      {
        role,
        value: reference.location,
        ...(reference.label ? { label: reference.label } : {}),
      },
    ];
  });
  const seen = new Set<string>();
  return material.filter((item) => {
    const key = `${item.role}\u0000${item.value}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * @deprecated 改用 {@link resolveStoryboardContinuityReferences} 取全语义事实；图片消费方迁移完成后删除
 * （backlog T023）。
 */
export function resolveStoryboardContinuityMaterial(
  db: MarkArtLandDb,
  input: ResolveStoryboardContinuityInput,
  diagnostics: LegacyIntentProjectionDiagnostic[] = [],
): IntentMaterial[] {
  return toLegacyIntent(resolveStoryboardContinuityReferences(db, input), diagnostics);
}

/**
 * @deprecated 改用 {@link resolveVideoTrackContinuityReferences} 取全语义事实；视频消费方迁移完成后删除
 * （backlog T026）。
 */
export function resolveVideoTrackContinuityMaterial(
  db: MarkArtLandDb,
  input: ResolveVideoTrackContinuityInput,
  diagnostics: LegacyIntentProjectionDiagnostic[] = [],
): IntentMaterial[] {
  return toLegacyIntent(resolveVideoTrackContinuityReferences(db, input), diagnostics);
}
