/**
 * 剧集连续性绑定（`episodeCharacterBindings`）与角色有效视觉绑定的命令与查询口。
 *
 * 数据通道：剧集行的连续性策略 + 故事板的显式关联行 → 本模块解析出「某角色在某集、
 * 某分镜用哪张图」→ 生成侧消费。
 * 解析顺序固定：故事板覆盖 → 剧集绑定 → 基础资产自身。只认规范化的关联行，不解析提示
 * 词文本，也不去挑「看起来像」的衍生资产。
 * 隔离：查询一律带 `projectId`，剧集、角色、衍生资产、故事板逐个按项目校验；查不到就是
 * 查不到，不区分「不存在」与「属于别的项目」。绑定写入失败用 `invalid_relation`，
 * 解析失败用 `reference_unavailable`。
 * 不变量：绑定是显式关联行——用量挂在关联行上，绝不在可复用资产内部自动选项目；
 * 剧集+角色只有一行绑定（唯一索引 `ecb_episode_character_unique`）。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：本文件是
 * `episodeCharacterBindings` 的唯一 command/query owner，注释里不得出现调用形态的表写入。
 */

import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  episodeCharacterBindings,
  mediaAssetVersions,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
} from "@markartland/db";
import {
  type ContinuityAck,
  ContinuityAckSchema,
  ContinuityEnforcement,
  ContinuityPolicy,
  newId,
  now,
  projectChange,
} from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { resolveAssetIdentity } from "../assetIdentityResolver";
import {
  type DomainFailure,
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";

/** 非空 id 字符串；zod 报错时由 {@link invalidInput} 转成 `invalid_input`。 */
const IdSchema = z.string().trim().min(1);

/** 更新剧集连续性设置的入参；`policy` 与 `enforcement` 至少要给一个。 */
export const UpdateEpisodeContinuityInputSchema = z
  .object({
    scriptEpisodeId: IdSchema,
    policy: ContinuityPolicy.optional(),
    enforcement: ContinuityEnforcement.optional(),
  })
  .strict()
  .refine((input) => input.policy !== undefined || input.enforcement !== undefined, {
    message: "policy or enforcement is required",
  });

/** 写入一条剧集角色绑定的入参；`boundAssetKind` 决定 `boundAssetId` 指向哪张表。 */
export const EpisodeCharacterBindingInputSchema = z
  .object({
    scriptEpisodeId: IdSchema,
    characterAssetId: IdSchema,
    boundAssetKind: z.enum(["asset", "derived_asset"]),
    boundAssetId: IdSchema,
  })
  .strict();

/** {@link updateEpisodeContinuity} 的入参类型。 */
export type UpdateEpisodeContinuityInput = z.infer<typeof UpdateEpisodeContinuityInputSchema>;
/** {@link upsertEpisodeCharacterBinding} 与删除命令共用的入参类型。 */
export type EpisodeCharacterBindingInput = z.infer<typeof EpisodeCharacterBindingInputSchema>;

/**
 * 兜底建绑定的入参：`characterAssetId` 与 `characterName` 必须且只能给一个
 * （给 id 直接绑定，给名字走别名解析）；两个都不给或都给都算非法输入。
 */
export const BootstrapEpisodeCharacterBindingInputSchema = z
  .object({
    scriptEpisodeId: IdSchema,
    characterAssetId: IdSchema.optional(),
    characterName: IdSchema.optional(),
  })
  .strict()
  .refine(
    (input) =>
      Number(input.characterAssetId !== undefined) + Number(input.characterName !== undefined) ===
      1,
    { message: "exactly one of characterAssetId or characterName is required" },
  );

/** 解析有效绑定的入参；`storyboardId` 给了才看分镜级覆盖。 */
export const ResolveEffectiveCharacterBindingInputSchema = z
  .object({
    scriptEpisodeId: IdSchema,
    characterAssetId: IdSchema,
    storyboardId: IdSchema.optional(),
  })
  .strict();

/** 有效绑定来自哪一层：分镜覆盖 / 剧集绑定 / 基础资产自身。 */
export type EffectiveCharacterBindingSource =
  | "storyboard_override"
  | "episode_binding"
  | "base_asset";

/** 解析结果：用哪张图、来自哪一层，以及这张图有没有登记内容哈希。 */
export interface EffectiveCharacterBinding {
  scriptEpisodeId: string;
  characterAssetId: string;
  effectiveAssetKind: "asset" | "derived_asset";
  effectiveAssetId: string;
  source: EffectiveCharacterBindingSource;
  imagePath: string;
  /** 图片在不可变媒体版本里登记过时才有；null = 只有图、没有可校对的哈希。 */
  contentHash: string | null;
  /** `image_only` 表示没有哈希，下游不能拿它做内容比对。 */
  contentAvailability: "image_and_hash" | "image_only";
}

/**
 * 有效绑定的解析结果。刻意不走 `contracts.ts` 的 `DomainResult`：这两个 code
 * （`ambiguous_binding`、`reference_unavailable`）表达的是「解析不出来」，
 * 与命令流的写入失败不是一回事，而且这里的失败一律不可重试。
 */
export type EffectiveCharacterBindingResult =
  | {
      ok: true;
      value: EffectiveCharacterBinding;
      reused?: boolean;
    }
  | {
      ok: false;
      code: "ambiguous_binding" | "reference_unavailable";
      message: string;
      retryable: false;
      details?: Record<string, unknown>;
    };

/** 构造解析失败结果；`retryable` 恒为 false——重试同一份数据结果不会变。 */
function bindingFailure(
  code: "ambiguous_binding" | "reference_unavailable",
  message: string,
  details?: Record<string, unknown>,
): EffectiveCharacterBindingResult {
  return {
    ok: false,
    code,
    message,
    retryable: false,
    ...(details === undefined ? {} : { details }),
  };
}

/** 剧集连续性视图：策略、执行档位、行版本、确认记忆与该剧集的全部绑定行。 */
type EpisodeContinuityView = {
  scriptEpisodeId: string;
  policy: z.infer<typeof ContinuityPolicy>;
  enforcement: z.infer<typeof ContinuityEnforcement>;
  /** `scriptEpisodes.version`，乐观并发用。 */
  version: number;
  /** warn 级警告的确认记忆；null = 从未确认，或存量值过不了 shared 契约（按未确认处理）。 */
  ack: ContinuityAck | null;
  bindings: (typeof episodeCharacterBindings.$inferSelect)[];
};

/** 取上下文里的项目 id：缺失或空白返回 `invalid_input` 失败。 */
function projectIdFrom(context: OperationContext): DomainFailure | string {
  const parsed = IdSchema.safeParse(context.projectId);
  return parsed.success ? parsed.data : domainFailure("invalid_input", "projectId is required");
}

/** 把 zod 校验错误转成 `invalid_input`，`details` 带按字段展开的错误信息。 */
function invalidInput(error: z.ZodError) {
  return domainFailure("invalid_input", "Invalid continuity input", {
    details: error.flatten(),
  });
}

/** 按项目 + 剧集 id 查剧集；项目条件即隔离边界，跨项目的 id 查不到。 */
function findEpisode(db: MarkArtLandDb, projectId: string, scriptEpisodeId: string) {
  return db
    .select()
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, scriptEpisodeId)))
    .get();
}

/** 按项目 + 资产 id 查角色资产；额外要求 `type = 'character'`，避免拿别的资产当角色。 */
function findProjectCharacter(db: MarkArtLandDb, projectId: string, characterAssetId: string) {
  return db
    .select()
    .from(assets)
    .where(
      and(
        eq(assets.projectId, projectId),
        eq(assets.id, characterAssetId),
        eq(assets.type, "character"),
      ),
    )
    .get();
}

/**
 * 按图片路径查它的内容哈希。
 *
 * 同一路径可能落在多行媒体版本上（去重键是 owner + 内容指纹，不含路径；不同用户可以
 * 各自登记同一个文件），若这些行的 sha256 不一致就无法判断图到底是哪一份，返回 null 表示
 * 「拿不到可信哈希」；没登记过同样返回 null，调用方据此把 `contentAvailability` 标成
 * `image_only`。
 */
function imageHash(db: MarkArtLandDb, imagePath: string): string | null {
  const rows = db
    .select({ sha256: mediaAssetVersions.sha256 })
    .from(mediaAssetVersions)
    .where(eq(mediaAssetVersions.dataRef, imagePath))
    .all();
  const hashes = [...new Set(rows.map((row) => row.sha256))];
  return hashes.length === 1 ? (hashes[0] ?? null) : null;
}

/**
 * 组装解析成功结果；图片路径为空（去空白后）返回 `reference_unavailable`。
 * `details` 带上角色、生效资产与来源层级，供调用方定位是哪一层缺图。
 */
function effectiveBindingSuccess(
  db: MarkArtLandDb,
  input: {
    scriptEpisodeId: string;
    characterAssetId: string;
    effectiveAssetKind: "asset" | "derived_asset";
    effectiveAssetId: string;
    source: EffectiveCharacterBindingSource;
    imagePath: string | null;
  },
): EffectiveCharacterBindingResult {
  const imagePath = input.imagePath?.trim();
  if (!imagePath) {
    return bindingFailure(
      "reference_unavailable",
      `effective character binding ${input.effectiveAssetId} has no image reference`,
      {
        characterAssetId: input.characterAssetId,
        effectiveAssetId: input.effectiveAssetId,
        source: input.source,
      },
    );
  }
  const contentHash = imageHash(db, imagePath);
  return {
    ok: true,
    value: {
      scriptEpisodeId: input.scriptEpisodeId,
      characterAssetId: input.characterAssetId,
      effectiveAssetKind: input.effectiveAssetKind,
      effectiveAssetId: input.effectiveAssetId,
      source: input.source,
      imagePath,
      contentHash,
      contentAvailability: contentHash === null ? "image_only" : "image_and_hash",
    },
  };
}

/**
 * 读某剧集的连续性策略、执行档位与全部绑定行（只读）。
 *
 * 隔离：剧集与绑定行都按 `projectId` 过滤，跨项目的 id 返回 `not_found`。
 * 库里存的策略字符串过不了 zod 时返回 `operation_failed`，不猜默认值——
 * 说明数据被写坏了，需要人工处理。
 */
export function getEpisodeContinuity(
  db: MarkArtLandDb,
  context: OperationContext,
  scriptEpisodeId: string,
): DomainResult<EpisodeContinuityView> {
  const projectId = projectIdFrom(context);
  if (typeof projectId !== "string") return projectId;
  const parsedId = IdSchema.safeParse(scriptEpisodeId);
  if (!parsedId.success) return invalidInput(parsedId.error);
  const episode = findEpisode(db, projectId, parsedId.data);
  if (!episode) return domainFailure("not_found", "Script episode not found");
  const policy = ContinuityPolicy.safeParse(episode.continuityPolicy);
  const enforcement = ContinuityEnforcement.safeParse(episode.continuityEnforcement);
  if (!policy.success || !enforcement.success) {
    return domainFailure("operation_failed", "Episode continuity settings are invalid");
  }
  const bindings = db
    .select()
    .from(episodeCharacterBindings)
    .where(
      and(
        eq(episodeCharacterBindings.projectId, projectId),
        eq(episodeCharacterBindings.scriptEpisodeId, parsedId.data),
      ),
    )
    .all();
  const ack = ContinuityAckSchema.safeParse(episode.continuityAck);
  return domainSuccess({
    scriptEpisodeId: episode.id,
    policy: policy.data,
    enforcement: enforcement.data,
    version: episode.version,
    ack: ack.success ? ack.data : null,
    bindings,
  });
}

/**
 * 幂等更新剧集级连续性设置，带乐观并发。
 *
 * 必须显式给 `context.expectedVersion`（否则 `invalid_input`），且要与库里版本一致，
 * 否则 `version_conflict`（可重试，`details.currentVersion` 给出当前版本）。
 * 两个字段都没变时直接回读视图并标 `reused: true`，不写库也不涨版本。
 * 写时把版本号 +1 并在 `where` 里再比一次版本，挡住并发写入；更新失败同样返回
 * `version_conflict`。
 */
export function updateEpisodeContinuity(
  db: MarkArtLandDb,
  context: OperationContext,
  input: UpdateEpisodeContinuityInput,
): DomainResult<EpisodeContinuityView> {
  const projectId = projectIdFrom(context);
  if (typeof projectId !== "string") return projectId;
  const parsed = UpdateEpisodeContinuityInputSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const current = findEpisode(db, projectId, parsed.data.scriptEpisodeId);
  if (!current) return domainFailure("not_found", "Script episode not found");
  if (context.expectedVersion === undefined || !Number.isInteger(context.expectedVersion)) {
    return domainFailure("invalid_input", "expectedVersion is required");
  }
  if (context.expectedVersion !== current.version) {
    return domainFailure("version_conflict", "Episode version conflict", {
      retryable: true,
      details: { currentVersion: current.version },
    });
  }
  const policy = parsed.data.policy ?? current.continuityPolicy;
  const enforcement = parsed.data.enforcement ?? current.continuityEnforcement;
  if (policy === current.continuityPolicy && enforcement === current.continuityEnforcement) {
    const unchanged = getEpisodeContinuity(db, context, current.id);
    return unchanged.ok
      ? domainSuccess(unchanged.value, [], { version: current.version, reused: true })
      : unchanged;
  }
  const updated = db
    .update(scriptEpisodes)
    .set({
      continuityPolicy: policy,
      continuityEnforcement: enforcement,
      version: current.version + 1,
      updatedAt: now(),
    })
    .where(
      and(
        eq(scriptEpisodes.projectId, projectId),
        eq(scriptEpisodes.id, current.id),
        eq(scriptEpisodes.version, current.version),
      ),
    )
    .run();
  if (updated.changes === 0) {
    return domainFailure("version_conflict", "Episode version conflict", {
      retryable: true,
      details: { currentVersion: findEpisode(db, projectId, current.id)?.version },
    });
  }
  const value = getEpisodeContinuity(db, context, current.id);
  return value.ok
    ? domainSuccess(
        value.value,
        [projectChange("script_episodes", { projectId, objectId: current.id })],
        { version: value.value.version },
      )
    : value;
}

/**
 * 把一个基础角色绑定到它自己，或绑定到由它派生出来的某个衍生资产。
 *
 * 校验链：剧集、基础角色都必须属于当前项目；`boundAssetKind` 为 `asset` 时绑定的必须是
 * 角色自身，为 `derived_asset` 时该衍生资产的 `baseAssetId` 必须就是这个角色
 * （不允许跨角色借用衍生资产）。任一不满足返回 `invalid_relation`。
 * 幂等：重复同一条命令直接返回现有行；换目标时按「剧集+角色」唯一键原地更新，
 * 不新增第二行。
 */
export function upsertEpisodeCharacterBinding(
  db: MarkArtLandDb,
  context: OperationContext,
  input: EpisodeCharacterBindingInput,
): DomainResult<typeof episodeCharacterBindings.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (typeof projectId !== "string") return projectId;
  const parsed = EpisodeCharacterBindingInputSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const value = parsed.data;
  if (!findEpisode(db, projectId, value.scriptEpisodeId)) {
    return domainFailure("invalid_relation", "Episode does not belong to project");
  }
  const character = db
    .select({ id: assets.id })
    .from(assets)
    .where(
      and(
        eq(assets.projectId, projectId),
        eq(assets.id, value.characterAssetId),
        eq(assets.type, "character"),
      ),
    )
    .get();
  if (!character) {
    return domainFailure("invalid_relation", "Base character does not belong to project");
  }
  if (value.boundAssetKind === "asset") {
    if (value.boundAssetId !== character.id) {
      return domainFailure("invalid_relation", "Bound base asset must match the character");
    }
  } else {
    const derived = db
      .select({ id: derivedAssets.id, baseAssetId: derivedAssets.baseAssetId })
      .from(derivedAssets)
      .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, value.boundAssetId)))
      .get();
    if (!derived || derived.baseAssetId !== character.id) {
      return domainFailure(
        "invalid_relation",
        "Bound derived asset must belong to the base character and project",
      );
    }
  }
  const current = db
    .select()
    .from(episodeCharacterBindings)
    .where(
      and(
        eq(episodeCharacterBindings.projectId, projectId),
        eq(episodeCharacterBindings.scriptEpisodeId, value.scriptEpisodeId),
        eq(episodeCharacterBindings.characterAssetId, value.characterAssetId),
      ),
    )
    .get();
  if (
    current &&
    current.boundAssetKind === value.boundAssetKind &&
    current.boundAssetId === value.boundAssetId
  ) {
    return domainSuccess(current, [], { reused: true });
  }
  db.insert(episodeCharacterBindings)
    .values({ id: newId("ecb"), projectId, ...value })
    .onConflictDoUpdate({
      target: [episodeCharacterBindings.scriptEpisodeId, episodeCharacterBindings.characterAssetId],
      set: { boundAssetKind: value.boundAssetKind, boundAssetId: value.boundAssetId },
    })
    .run();
  const row = db
    .select()
    .from(episodeCharacterBindings)
    .where(
      and(
        eq(episodeCharacterBindings.projectId, projectId),
        eq(episodeCharacterBindings.scriptEpisodeId, value.scriptEpisodeId),
        eq(episodeCharacterBindings.characterAssetId, value.characterAssetId),
      ),
    )
    .get();
  if (!row) return domainFailure("operation_failed", "Continuity binding disappeared after write");
  return domainSuccess(row, [
    projectChange("script_episodes", {
      projectId,
      scriptEpisodeId: value.scriptEpisodeId,
      objectId: value.characterAssetId,
    }),
  ]);
}

/**
 * 解析某个角色在某集（可选某分镜）的实际用图，只读、不改任何绑定。
 *
 * 解析顺序：故事板的显式关联行（唯一的镜头级覆盖来源）→ 剧集绑定 → 基础资产自身。
 * 不解析提示词文本，也不去挑「视觉上相似」的衍生资产。
 * 失败语义：`ambiguous_binding` 表示同一角色匹配到多个覆盖/绑定（数据冲突，需要人工清理）；
 * `reference_unavailable` 表示前置条件不满足或目标层没有可用图片。
 */
export function resolveEffectiveCharacterBinding(
  db: MarkArtLandDb,
  context: OperationContext,
  input: z.input<typeof ResolveEffectiveCharacterBindingInputSchema>,
): EffectiveCharacterBindingResult {
  const projectId = projectIdFrom(context);
  if (typeof projectId !== "string") {
    return bindingFailure("reference_unavailable", "projectId is required");
  }
  const parsed = ResolveEffectiveCharacterBindingInputSchema.safeParse(input);
  if (!parsed.success) {
    return bindingFailure("reference_unavailable", "Invalid effective binding input", {
      issues: parsed.error.issues.map((issue) => issue.message),
    });
  }
  const value = parsed.data;
  if (!findEpisode(db, projectId, value.scriptEpisodeId)) {
    return bindingFailure("reference_unavailable", "Episode does not belong to project");
  }
  const character = findProjectCharacter(db, projectId, value.characterAssetId);
  if (!character) {
    return bindingFailure("reference_unavailable", "Base character does not belong to project");
  }

  if (value.storyboardId) {
    const storyboard = db
      .select({ id: storyboards.id, scriptEpisodeId: storyboards.scriptEpisodeId })
      .from(storyboards)
      .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, value.storyboardId)))
      .get();
    if (!storyboard || storyboard.scriptEpisodeId !== value.scriptEpisodeId) {
      return bindingFailure(
        "reference_unavailable",
        "Storyboard does not belong to the requested episode and project",
      );
    }
    const overrideRefs = db
      .select({ assetId: storyboardAssets.assetId })
      .from(storyboardAssets)
      .where(
        and(
          eq(storyboardAssets.projectId, projectId),
          eq(storyboardAssets.storyboardId, value.storyboardId),
          eq(storyboardAssets.assetKind, "derived_asset"),
        ),
      )
      .all();
    // 故事板覆盖只看显式关联行里 kind 为 derived_asset 的那些，再逐个确认它确实派生自
    // 这个角色；关联到别的角色的行在这里被淘汰，不参与歧义判定。
    const overrides = overrideRefs.flatMap((reference) => {
      const derived = db
        .select()
        .from(derivedAssets)
        .where(
          and(
            eq(derivedAssets.projectId, projectId),
            eq(derivedAssets.id, reference.assetId),
            eq(derivedAssets.baseAssetId, character.id),
          ),
        )
        .get();
      return derived ? [derived] : [];
    });
    if (overrides.length > 1) {
      return bindingFailure(
        "ambiguous_binding",
        "Storyboard declares multiple derived overrides for one base character",
        { candidateAssetIds: overrides.map((override) => override.id).sort() },
      );
    }
    const override = overrides[0];
    if (override) {
      return effectiveBindingSuccess(db, {
        scriptEpisodeId: value.scriptEpisodeId,
        characterAssetId: character.id,
        effectiveAssetKind: "derived_asset",
        effectiveAssetId: override.id,
        source: "storyboard_override",
        imagePath: override.generatedImagePath ?? override.referenceImagePath,
      });
    }
  }

  const bindings = db
    .select()
    .from(episodeCharacterBindings)
    .where(
      and(
        eq(episodeCharacterBindings.projectId, projectId),
        eq(episodeCharacterBindings.scriptEpisodeId, value.scriptEpisodeId),
        eq(episodeCharacterBindings.characterAssetId, character.id),
      ),
    )
    .all();
  if (bindings.length > 1) {
    return bindingFailure(
      "ambiguous_binding",
      "Episode has multiple bindings for one base character",
      { bindingIds: bindings.map((binding) => binding.id).sort() },
    );
  }
  const binding = bindings[0];
  // 剧集绑定的目标同样要确认派生关系与项目归属，写坏的行按「取不到图」处理。
  if (binding?.boundAssetKind === "derived_asset") {
    const derived = db
      .select()
      .from(derivedAssets)
      .where(
        and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, binding.boundAssetId)),
      )
      .get();
    if (!derived || derived.baseAssetId !== character.id) {
      return bindingFailure(
        "reference_unavailable",
        "Episode derived binding does not belong to the base character and project",
        { boundAssetId: binding.boundAssetId },
      );
    }
    return effectiveBindingSuccess(db, {
      scriptEpisodeId: value.scriptEpisodeId,
      characterAssetId: character.id,
      effectiveAssetKind: "derived_asset",
      effectiveAssetId: derived.id,
      source: "episode_binding",
      imagePath: derived.generatedImagePath ?? derived.referenceImagePath,
    });
  }
  if (binding && (binding.boundAssetKind !== "asset" || binding.boundAssetId !== character.id)) {
    return bindingFailure(
      "reference_unavailable",
      "Episode base binding does not point to the requested character",
      { boundAssetId: binding.boundAssetId },
    );
  }
  return effectiveBindingSuccess(db, {
    scriptEpisodeId: value.scriptEpisodeId,
    characterAssetId: character.id,
    effectiveAssetKind: "asset",
    effectiveAssetId: character.id,
    source: binding ? "episode_binding" : "base_asset",
    imagePath: character.generatedImagePath ?? character.referenceImagePath ?? character.filePath,
  });
}

/**
 * 兜底建一条「基础角色指向自己」的剧集绑定，只在没有现成绑定时才动手。
 *
 * 只认保守结果：给名字时先做别名解析，命中多个角色返回 `ambiguous_binding`，一个都没命中
 * 返回 `reference_unavailable`——不会为了「看起来像」而自动建资产。
 * 已有绑定（多半是用户自己设的）一律保留，只在确实缺行时才补；返回值里
 * `reused: true` 表示原本就有绑定。
 */
export function bootstrapEpisodeCharacterBinding(
  db: MarkArtLandDb,
  context: OperationContext,
  input: z.input<typeof BootstrapEpisodeCharacterBindingInputSchema>,
): EffectiveCharacterBindingResult {
  const projectId = projectIdFrom(context);
  if (typeof projectId !== "string") {
    return bindingFailure("reference_unavailable", "projectId is required");
  }
  const parsed = BootstrapEpisodeCharacterBindingInputSchema.safeParse(input);
  if (!parsed.success) {
    return bindingFailure("reference_unavailable", "Invalid binding bootstrap input", {
      issues: parsed.error.issues.map((issue) => issue.message),
    });
  }
  const value = parsed.data;
  if (!findEpisode(db, projectId, value.scriptEpisodeId)) {
    return bindingFailure("reference_unavailable", "Episode does not belong to project");
  }

  let characterAssetId = value.characterAssetId;
  if (value.characterName) {
    const candidates = db
      .select()
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.type, "character")))
      .all();
    const resolution = resolveAssetIdentity({
      type: "character",
      name: value.characterName,
      candidates,
    });
    if (resolution.decision === "ambiguous") {
      return bindingFailure(
        "ambiguous_binding",
        `Character name ${value.characterName} resolves to multiple base assets`,
        { candidateAssetIds: resolution.candidates.map((candidate) => candidate.assetId) },
      );
    }
    if (resolution.decision === "create") {
      return bindingFailure(
        "reference_unavailable",
        `Character name ${value.characterName} has no project asset`,
      );
    }
    characterAssetId = resolution.assetId;
  }
  if (!characterAssetId || !findProjectCharacter(db, projectId, characterAssetId)) {
    return bindingFailure("reference_unavailable", "Base character does not belong to project");
  }

  const existing = db
    .select()
    .from(episodeCharacterBindings)
    .where(
      and(
        eq(episodeCharacterBindings.projectId, projectId),
        eq(episodeCharacterBindings.scriptEpisodeId, value.scriptEpisodeId),
        eq(episodeCharacterBindings.characterAssetId, characterAssetId),
      ),
    )
    .get();
  if (!existing) {
    db.insert(episodeCharacterBindings)
      .values({
        id: newId("ecb"),
        projectId,
        scriptEpisodeId: value.scriptEpisodeId,
        characterAssetId,
        boundAssetKind: "asset",
        boundAssetId: characterAssetId,
      })
      .onConflictDoNothing()
      .run();
  }
  const resolved = resolveEffectiveCharacterBinding(db, context, {
    scriptEpisodeId: value.scriptEpisodeId,
    characterAssetId,
  });
  return resolved.ok ? { ...resolved, reused: existing !== undefined } : resolved;
}

/** {@link writeEpisodeContinuityAck} 的入参；指纹由调用方按实时审计算好，分集 id 由路由路径提供。 */
export const WriteEpisodeContinuityAckInputSchema = z
  .object({
    scriptEpisodeId: IdSchema,
    fingerprint: IdSchema,
  })
  .strict();

/**
 * 记录一次「用户看过并接受当前连贯性 finding」的确认记忆（2026-10-09 确认记忆设计 D-01/D-02）。
 *
 * 刻意是纯写命令：`fingerprint` 由调用方（ack 路由 / 自动修复执行）用实时审计算好传入，
 * 本模块不 import `continuityAudit`——审计 → 绑定解析 → 本模块已是依赖链，再反向引用审计
 * 会成环（命令会绑到环上的另一份模块实例，见 continuityAudit 文件头的环规避说明）。
 * 同指纹重复写入返回 `reused: true` 不再落库；刻意不 bump `version`——ack 不是内容变更，
 * 涨版本会制造面板保存的假版本冲突。失效是隐式的：finding 变化改指纹、改档位使
 * `ack.enforcement` 失配，准入侧据此放行或要求重新确认。
 */
export function writeEpisodeContinuityAck(
  db: MarkArtLandDb,
  context: OperationContext,
  input: z.input<typeof WriteEpisodeContinuityAckInputSchema>,
): DomainResult<ContinuityAck> {
  const projectId = projectIdFrom(context);
  if (typeof projectId !== "string") return projectId;
  const parsed = WriteEpisodeContinuityAckInputSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const episode = findEpisode(db, projectId, parsed.data.scriptEpisodeId);
  if (!episode) return domainFailure("not_found", "Script episode not found");
  const enforcement = ContinuityEnforcement.safeParse(episode.continuityEnforcement);
  if (!enforcement.success) {
    return domainFailure("operation_failed", "Episode continuity enforcement is invalid");
  }

  const value: ContinuityAck = {
    fingerprint: parsed.data.fingerprint,
    enforcement: enforcement.data,
    confirmedAt: now(),
  };
  const existingAck = ContinuityAckSchema.safeParse(episode.continuityAck);
  if (existingAck.success && existingAck.data.fingerprint === value.fingerprint) {
    return domainSuccess(value, [], { reused: true });
  }
  db.update(scriptEpisodes)
    .set({ continuityAck: value, updatedAt: now() })
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episode.id)))
    .run();
  return domainSuccess(value, [
    projectChange("script_episodes", { projectId, objectId: episode.id }),
  ]);
}

/**
 * 删除一条剧集角色绑定；本来就不存在也算成功（幂等）。
 *
 * 剧集必须属于当前项目（否则 `invalid_relation`）；删除条件带 `projectId`，
 * 删不到行时 `count: 0` 且不做变更通知。
 */
export function deleteEpisodeCharacterBinding(
  db: MarkArtLandDb,
  context: OperationContext,
  input: Pick<EpisodeCharacterBindingInput, "scriptEpisodeId" | "characterAssetId">,
): DomainResult<{ count: number }> {
  const projectId = projectIdFrom(context);
  if (typeof projectId !== "string") return projectId;
  const parsed = EpisodeCharacterBindingInputSchema.pick({
    scriptEpisodeId: true,
    characterAssetId: true,
  })
    .strict()
    .safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  if (!findEpisode(db, projectId, parsed.data.scriptEpisodeId)) {
    return domainFailure("invalid_relation", "Episode does not belong to project");
  }
  const result = db
    .delete(episodeCharacterBindings)
    .where(
      and(
        eq(episodeCharacterBindings.projectId, projectId),
        eq(episodeCharacterBindings.scriptEpisodeId, parsed.data.scriptEpisodeId),
        eq(episodeCharacterBindings.characterAssetId, parsed.data.characterAssetId),
      ),
    )
    .run();
  return domainSuccess(
    { count: result.changes },
    result.changes === 0
      ? []
      : [
          projectChange("script_episodes", {
            projectId,
            scriptEpisodeId: parsed.data.scriptEpisodeId,
            objectId: parsed.data.characterAssetId,
          }),
        ],
    { reused: result.changes === 0 },
  );
}
