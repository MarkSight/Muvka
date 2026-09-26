/**
 * 连续性素材编译器：把数据库里的连续性事实编译成 `PlanSlice` + `MaterialManifest`，另加只在本机使用的
 * 运行时位置表。
 *
 * 输入来源：`asset`/`derived_asset` 目标用 D-010 身份策略给出的 `AssetGenerationPlan`（本模块不重新解析
 * 资产闭包）；`storyboard`/`video_track` 目标用 `continuityResolver` 的权威事实。
 * 裁剪与优先级：本模块不按 provider 容量裁剪、也不重排顺序——`order` 就是传入顺序（资产计划按计划里的
 * 次序，解析结果已按解析层的 role 优先序排好）；容量裁剪由 `planContinuityCarriers` 负责。
 * 降级：required 素材缺内容 hash 或缺位置时返回 `reference_unavailable`（fail-closed，不静默丢素材）；
 * optional 素材缺位置时仍留在 manifest 里，只是没有 `locations` 条目，由下游按 optional 处理。
 * 边界：只读，不写库、不建任务、不发 provider 调用；位置不是身份的一部分。
 * 不变量：`materialId` 只由 sourceKind/sourceId/revision/contentHash/semanticRole 决定，不含 `order` 与
 * `label`，所以重排或改名不会换身份；`continuityStaleness.continuityMaterialId` 是同一投影的副本，
 * 改这里必须同步改那边，否则冻结快照里的 id 对不上。
 */
import { createHash } from "node:crypto";
import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  mediaCandidates,
  storyboards,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import {
  type MaterialManifest,
  type MaterialRef,
  type PlanSlice,
  type ProductionResult,
  canonicalJsonStringify,
  productionError,
  productionOk,
  validateMaterialManifest,
} from "@markartland/shared";
import { and, asc, eq } from "drizzle-orm";
import type { AssetGenerationPlan } from "./assetGenerationPolicy";
import {
  type ContinuityReferenceFact,
  type ContinuityResolutionDiagnostic,
  resolveStoryboardContinuityReferences,
  resolveVideoTrackContinuityReferences,
} from "./continuityResolver";
import { resolveTrustedLocalFile } from "./localRefPolicy";

/** 编译目标：资产类目标必须自带身份计划；分镜/轨道目标只给 id，闭包由解析层补。 */
export type ContinuityMaterialTarget =
  | { kind: "asset" | "derived_asset"; id: string; generationPlan: AssetGenerationPlan }
  | { kind: "storyboard"; id: string }
  | { kind: "video_track"; id: string };

/** `compileContinuityMaterials` 的输入：项目隔离键 + 一个目标。 */
export interface CompileContinuityMaterialInput {
  /** 隔离边界：目标行、候选行与位置都必须属于该项目，跨项目行按不存在处理。 */
  projectId: string;
  target: ContinuityMaterialTarget;
}

/** 编译产物：provider/审计用的计划与清单，加上只在本机使用的位置表与诊断。 */
export interface CompiledContinuityMaterials {
  slice: PlanSlice;
  manifest: MaterialManifest;
  /** 按 materialId 索引的运行时读取位置（Data Root 内路径或 http(s) URL），不是身份。 */
  locations: Record<string, string>;
  diagnostics: ContinuityResolutionDiagnostic[];
}

/** 按 canonical JSON 求稳定 id：sha256 的 hex 前 40 位，前缀区分 id 用途（同内容必得同 id）。 */
function stableId(prefix: string, value: unknown): string {
  return `${prefix}_${createHash("sha256")
    .update(canonicalJsonStringify(value), "utf8")
    .digest("hex")
    .slice(0, 40)}`;
}

/**
 * 素材身份投影：只取 5 个语义字段，字段顺序由 `canonicalJsonStringify` 固定。
 * 与 `continuityStaleness.continuityMaterialId` 必须一致，否则与冻结快照里的 id 比不出来。
 */
function materialIdFor(reference: ContinuityReferenceFact): string {
  return stableId("mat", {
    sourceKind: reference.sourceKind,
    sourceId: reference.sourceId,
    revision: reference.revision,
    contentHash: reference.contentHash,
    semanticRole: reference.semanticRole,
  });
}

/**
 * 把素材位置解析成进程能读的运行时位置：http(s) 原样返回，本地路径必须是 Data Root 内的可信文件。
 * 越界、不存在或读取失败返回 `reference_unavailable`（不可恢复），details 带底层原因。
 */
function runtimeLocation(location: string): ProductionResult<string> {
  if (/^https?:\/\//i.test(location)) return productionOk(location);
  try {
    return productionOk(resolveTrustedLocalFile(location));
  } catch (error) {
    return productionError("reference_unavailable", "continuity media is not a trusted file", {
      recoverable: false,
      details: {
        reason: error instanceof Error ? error.message : String(error),
      },
    });
  }
}

/**
 * 把解析出来的连续性事实转成 `MaterialRef` 并登记运行时位置。
 *
 * required 但缺内容 hash 或缺位置的事实直接失败（`reference_unavailable`），不会退化成 optional。
 * `order` 取数组下标，调用方负责先排好序；`revision` 为 0 时省略该字段，表示「没有修订信息」而不是修订号 0。
 */
function compileReferences(
  references: readonly ContinuityReferenceFact[],
): ProductionResult<{ materials: MaterialRef[]; locations: Record<string, string> }> {
  const materials: MaterialRef[] = [];
  const locations: Record<string, string> = {};
  for (const [order, reference] of references.entries()) {
    if (reference.required && (!reference.contentHash || !reference.location)) {
      return productionError(
        "reference_unavailable",
        "required continuity reference is unavailable",
        {
          recoverable: false,
          details: { sourceKind: reference.sourceKind, sourceId: reference.sourceId },
        },
      );
    }
    const materialId = materialIdFor(reference);
    // 资产类事实的 `assetId` 就是它自己；storyboard_image/legacy_path 只在有 base 资产时才带 `assetId`。
    const material: MaterialRef = {
      materialId,
      ...(reference.sourceKind === "asset" || reference.sourceKind === "derived_asset"
        ? { assetId: reference.sourceId }
        : reference.assetId
          ? { assetId: reference.assetId }
          : {}),
      ...(reference.revision > 0 ? { revision: reference.revision } : {}),
      ...(reference.contentHash ? { contentHash: reference.contentHash } : {}),
      modality: reference.modality,
      semanticRole: reference.semanticRole,
      subjectIds: reference.subjectIds,
      required: reference.required,
      order,
    };
    if (reference.location) {
      const resolved = runtimeLocation(reference.location);
      if (!resolved.ok) return resolved;
      locations[materialId] = resolved.value;
    }
    materials.push(material);
  }
  return productionOk({ materials, locations });
}

/**
 * 过一遍共享层的 manifest 校验并组装结果。
 *
 * `manifestId` 只哈希身份字段（materialId、contentHash、semanticRole、subjectIds、required、order），
 * 不含 location 与 label：同一批素材换个读取位置不该换 manifest 身份。校验失败原样返回共享层的失败。
 */
function validateCompiled(
  slice: PlanSlice,
  materials: MaterialRef[],
  locations: Record<string, string>,
  diagnostics: ContinuityResolutionDiagnostic[],
): ProductionResult<CompiledContinuityMaterials> {
  const manifestResult = validateMaterialManifest({
    manifestId: stableId(
      "manifest",
      materials.map(({ materialId, contentHash, semanticRole, subjectIds, required, order }) => ({
        materialId,
        contentHash,
        semanticRole,
        subjectIds,
        required,
        order,
      })),
    ),
    materials,
  });
  if (!manifestResult.ok) return manifestResult;
  return productionOk({ slice, manifest: manifestResult.value, locations, diagnostics });
}

/**
 * 按候选行 → 资产行的顺序取这张图片的读取位置。
 *
 * 有 candidateId 时先查该候选（同一目标可能已生成多次，候选图与资产当前图不一定相同），命中就返回；
 * 否则资产按生成图 → 参考图 → 上传原图的顺序取第一个非空，衍生资产只有生成图与参考图。
 * 位置为空返回 `null`，由调用方按「素材不可用」处理。查询都带 `projectId`，跨项目行查不到。
 */
function assetTargetLocation(
  db: MarkArtLandDb,
  projectId: string,
  target: Extract<ContinuityMaterialTarget, { kind: "asset" | "derived_asset" }>,
  candidateId: string | undefined,
): string | null {
  if (candidateId) {
    const candidate = db
      .select({ filePath: mediaCandidates.filePath })
      .from(mediaCandidates)
      .where(
        and(
          eq(mediaCandidates.projectId, projectId),
          eq(mediaCandidates.id, candidateId),
          eq(mediaCandidates.targetKind, target.kind),
          eq(mediaCandidates.targetId, target.id),
        ),
      )
      .get();
    if (candidate?.filePath) return candidate.filePath;
  }
  if (target.kind === "asset") {
    const row = db
      .select({
        generatedImagePath: assets.generatedImagePath,
        referenceImagePath: assets.referenceImagePath,
        filePath: assets.filePath,
      })
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.id, target.id)))
      .get();
    return row?.generatedImagePath ?? row?.referenceImagePath ?? row?.filePath ?? null;
  }
  const row = db
    .select({
      generatedImagePath: derivedAssets.generatedImagePath,
      referenceImagePath: derivedAssets.referenceImagePath,
    })
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, target.id)))
    .get();
  return row?.generatedImagePath ?? row?.referenceImagePath ?? null;
}

/**
 * 资产类目标（asset / derived_asset）：只用调用方传来的 D-010 身份计划，不再查闭包或分辨率。
 *
 * 计划里 `modality !== "text"` 的素材必须有可读图片位置，任何一个取不到都整单失败；text 素材不需要位置。
 * `slice` 只承载目标身份与生成模式，是提供给 provider 的最小计划切片，不含 shot/fact 集合。
 */
function compileAssetTarget(
  db: MarkArtLandDb,
  input: CompileContinuityMaterialInput,
  target: Extract<ContinuityMaterialTarget, { kind: "asset" | "derived_asset" }>,
): ProductionResult<CompiledContinuityMaterials> {
  const materials: MaterialRef[] = [];
  const locations: Record<string, string> = {};
  for (const [order, source] of target.generationPlan.manifest.materials.entries()) {
    const materialId = stableId("mat", {
      sourceKind: target.kind,
      sourceId: target.id,
      revision: source.revision ?? 0,
      contentHash: source.contentHash ?? null,
      semanticRole: source.semanticRole,
    });
    const material: MaterialRef = { ...source, materialId, order };
    if (source.modality !== "text") {
      const location = assetTargetLocation(db, input.projectId, target, source.candidateId);
      if (!location) {
        return productionError("reference_unavailable", "asset continuity image is unavailable", {
          recoverable: false,
          details: { targetKind: target.kind, targetId: target.id },
        });
      }
      const resolved = runtimeLocation(location);
      if (!resolved.ok) return resolved;
      locations[materialId] = resolved.value;
    }
    materials.push(material);
  }
  return validateCompiled(
    {
      goal: `Generate ${target.kind.replace("_", " ")} ${target.id}`,
      shotIds: [],
      groupIds: [],
      anchorIds: [target.id],
      factIds: [],
      contextNotes: `generationMode=${target.generationPlan.mode}`,
    },
    materials,
    locations,
    [],
  );
}

/**
 * 分镜目标的计划切片：goal 取 `visualPrompt`，为空时回落 `videoDesc.visual`，再为空用行 id 兜底。
 * 行不属于本项目或不存在时返回 `null`（调用方按 `invalid_input` 处理），不抛错。
 */
function storyboardSlice(
  db: MarkArtLandDb,
  projectId: string,
  storyboardId: string,
): PlanSlice | null {
  const row = db
    .select({ visualPrompt: storyboards.visualPrompt, videoDesc: storyboards.videoDesc })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, storyboardId)))
    .get();
  if (!row) return null;
  const visual = typeof row.videoDesc?.visual === "string" ? row.videoDesc.visual : "";
  return {
    goal: row.visualPrompt || visual || `Generate storyboard ${storyboardId}`,
    shotIds: [storyboardId],
    groupIds: [],
    anchorIds: [],
    factIds: [],
    contextNotes: "",
  };
}

/**
 * 轨道目标的计划切片：goal 取轨道 prompt，`shotIds` 按 `video_track_storyboards.order` 收集成员分镜。
 * 行不属于本项目或不存在时返回 `null`，不抛错。
 */
function trackSlice(db: MarkArtLandDb, projectId: string, trackId: string): PlanSlice | null {
  const track = db
    .select({ prompt: videoTracks.prompt })
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, trackId)))
    .get();
  if (!track) return null;
  const shotIds = db
    .select({ storyboardId: videoTrackStoryboards.storyboardId })
    .from(videoTrackStoryboards)
    .where(
      and(
        eq(videoTrackStoryboards.projectId, projectId),
        eq(videoTrackStoryboards.videoTrackId, trackId),
      ),
    )
    .orderBy(asc(videoTrackStoryboards.order))
    .all()
    .map((row) => row.storyboardId);
  return {
    goal: track.prompt || `Generate video track ${trackId}`,
    shotIds,
    groupIds: [trackId],
    anchorIds: [],
    factIds: [],
    contextNotes: "",
  };
}

/**
 * 编译一个生成目标的连续性素材：返回身份（manifest）、本机读取位置与解析诊断。
 *
 * 资产类目标走 D-010 身份计划；分镜/轨道目标先解析引用闭包，解析状态为 `unavailable` 时整单失败
 * （`reference_unavailable`，details 带诊断），`unverifiable` 的 legacy 事实仍会编译，只是带着诊断。
 * 失败一律是 `ProductionResult` 的失败项，不抛异常；只读，可重复调用且结果稳定。
 */
export function compileContinuityMaterials(
  db: MarkArtLandDb,
  input: CompileContinuityMaterialInput,
): ProductionResult<CompiledContinuityMaterials> {
  const { target } = input;
  if (target.kind === "asset" || target.kind === "derived_asset") {
    return compileAssetTarget(db, input, target);
  }
  const resolution =
    target.kind === "storyboard"
      ? resolveStoryboardContinuityReferences(db, {
          projectId: input.projectId,
          storyboardId: target.id,
        })
      : resolveVideoTrackContinuityReferences(db, {
          projectId: input.projectId,
          videoTrackId: target.id,
        });
  if (resolution.status === "unavailable") {
    return productionError("reference_unavailable", "continuity references are unavailable", {
      recoverable: false,
      details: { diagnostics: resolution.diagnostics },
    });
  }
  const compiled = compileReferences(resolution.references);
  if (!compiled.ok) return compiled;
  const slice =
    target.kind === "storyboard"
      ? storyboardSlice(db, input.projectId, target.id)
      : trackSlice(db, input.projectId, target.id);
  if (!slice) {
    return productionError("invalid_input", `${target.kind} not found`, {
      recoverable: false,
      details: { targetId: target.id },
    });
  }
  // 覆盖切片自带的 anchorIds：锚点集合以引用闭包里的主体为准，去重后写回。
  slice.anchorIds = [
    ...new Set(resolution.references.flatMap((reference) => reference.subjectIds)),
  ];
  return validateCompiled(
    slice,
    compiled.value.materials,
    compiled.value.locations,
    resolution.diagnostics,
  );
}
