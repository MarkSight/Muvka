/**
 * 定义模型通过 `write_storyboard_rows` 写入单条分镜时使用的结构化契约。
 * 结构化字段会在服务端组装成 `videoDesc`，再进入与旧捕获路径相同的归一化、素材解析和写入流程。
 *
 * 资产引用按场景、角色绑定、道具的顺序投影到 `associatedAssetsIds`，并按首次出现去重；旧拼写只在入口兼容。
 * 本 schema 不查数据库，项目归属、资产类型和派生关系由写入路径校验。
 */
import { z } from "zod";
import { CameraMovement, ShotSize } from "./enums.js";
import {
  ShotContinuityStateSchema,
  SoundEffectSchema,
  StoryboardBlockingSchema,
} from "./storyboard.js";

/** 资产 ID 必须去空白且长度受限；是否存在由数据库写入路径校验。 */
const StoryboardRowAssetIdSchema = z.string().trim().min(1).max(200);

/**
 * 单个镜头中的角色与实际出镜资产绑定。未提供 `effectiveAssetId` 时使用角色基础资产，类型必须为 `asset`；
 * 派生资产必须显式提供 ID，且其归属由写入路径查询数据库确认。
 */
export const StoryboardCharacterBindingSchema = z
  .object({
    characterAssetId: StoryboardRowAssetIdSchema,
    /** 本镜头实际使用的资产；省略时回落到 `characterAssetId` 基础资产。 */
    effectiveAssetId: StoryboardRowAssetIdSchema.optional(),
    /** `effectiveAssetId` 的资产类型；回落到基础资产时必须为 `asset`。 */
    effectiveAssetKind: z.enum(["asset", "derived_asset"], {
      required_error:
        'effectiveAssetKind is required on every characterBinding ("asset" for the base asset, "derived_asset" for a variant)',
      invalid_type_error: 'effectiveAssetKind must be "asset" or "derived_asset"',
    }),
    /** 当前镜头中的服装、伤情或持物说明。 */
    stateNote: z.string().trim().max(1_000).default(""),
  })
  .strict();
/** 通过 schema 校验的单角色出镜绑定。 */
export type StoryboardCharacterBinding = z.infer<typeof StoryboardCharacterBindingSchema>;

/** `projectStoryboardRowAssociatedAssetIds` 用于生成规范资产顺序的输入字段。 */
export interface StoryboardRowStructuredAssetRefs {
  sceneAssetId?: string | undefined;
  characterBindings?: readonly StoryboardCharacterBinding[] | undefined;
  propAssetIds?: readonly string[] | undefined;
}

/**
 * 按场景资产、角色有效资产（绑定顺序）、道具列表顺序生成关联 ID。
 * 首次出现时保留并去重；不查询数据库，也不重排输入。
 */
export function projectStoryboardRowAssociatedAssetIds(
  row: StoryboardRowStructuredAssetRefs,
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const push = (assetId: string | undefined): void => {
    if (!assetId || seen.has(assetId)) return;
    seen.add(assetId);
    ids.push(assetId);
  };
  push(row.sceneAssetId);
  for (const binding of row.characterBindings ?? []) {
    push(binding.effectiveAssetId ?? binding.characterAssetId);
  }
  for (const propAssetId of row.propAssetIds ?? []) push(propAssetId);
  return ids;
}

/** 比较两个资产 ID 列表是否逐项同序相等。 */
function sameAssetIdList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** 分镜写入主体契约；结构化资产引用与旧版显式 ID 列表必须一致。 */
const StoryboardRowInputSchemaBase = z
  .object({
    /** 已有镜头修订必须携带真实ID，防止原地修订退化为整集替换。 */
    id: z.string().trim().min(1).optional(),
    /** 所属场次编号。 */
    sceneNo: z.number().int().nonnegative(),
    /** 场次内从 0 开始的镜头顺序。 */
    order: z.number().int().nonnegative(),
    /** 镜头时长，单位秒。 */
    durationSec: z.number().positive().default(3),
    /** 所属视频轨；null 表示不分组。 */
    trackId: z.string().nullable().default(null),
    /**
     * 关键帧图像生成提示词。纯文本模式可为空；它与描述运动的 `videoDescription` 分开保存。
     */
    visualPrompt: z.string().default(""),
    /**
     * 提供给视频生成的运动与动作描述，写入 `videoDesc.visual`；只写可见动作，不写光线或颜色。
     */
    videoDescription: z.string().default(""),
    /** 镜头上的对白或字幕；空字符串表示没有文案。 */
    subtitle: z.string().default(""),
    /** 景别；必填，缺失会让下游回落默认 medium，抹掉导演规划的镜头意图。 */
    shotSize: ShotSize,
    /** 运镜；必填，原因同 `shotSize`。 */
    cameraMovement: CameraMovement,
    /**
     * 本镜头光照事实（时段、光源方向、室内外），依据所引场景资产与 `continuityState.timeOfDay / weather`。
     * 必填：此前该字段不在入口 schema 内，被 zod 静默丢弃，成片 183 镜全部没有光照信息。
     * 其它文本列仍禁止光影词，光照只写在这里。
     */
    lighting: z.string().trim().min(1),
    /** 机位：摄影机相对主体的位置与高度（如「与角色同高，桌子正前方偏左」）；必填。 */
    cameraPosition: z.string().trim().min(1),
    /** 轴线 / 视线方向说明（180 度线哪一侧、各角色画面朝向）；两个及以上角色同框时必填。 */
    axisNote: z.string().trim().default(""),
    /** 场景或地点名称。 */
    scene: z.string().default(""),
    /** 镜头中连续发生的可见角色动作。 */
    characterAction: z.string().default(""),
    /** 环境与动作产生的画内音效，不包含配乐。 */
    soundEffects: z.array(SoundEffectSchema).default([]),
    emotion: z.string().default(""),
    /** 可选的结构化台词；省略时由 `subtitle` 推导，提供后可绑定说话人与角色资产。 */
    dialogue: z
      .array(
        z.object({
          characterAssetId: z.string().nullable().default(null),
          speaker: z.string().default(""),
          line: z.string(),
          /** 对白、旁白或内心独白类型。 */
          kind: z.string().default("dialogue"),
        }),
      )
      .optional(),
    /**
     * 本镜头引用资产的规范 ID 列表。存在结构化引用时必须与投影结果完全同序；
     * Legacy: 只有旧行没有结构化引用时才沿用这份列表，新写入一律由结构化字段重建。
     */
    associatedAssetsIds: z.array(z.string()).optional(),
    /** 镜头发生地点对应的场景资产。 */
    sceneAssetId: StoryboardRowAssetIdSchema.optional(),
    /** 按出场顺序记录每个角色实际使用的资产。 */
    characterBindings: z.array(StoryboardCharacterBindingSchema).max(32).default([]),
    /** 按出现顺序列出镜头中实际出现的道具资产。 */
    propAssetIds: z.array(StoryboardRowAssetIdSchema).max(32).default([]),
    /**
     * 空间调度沿用分镜布局契约；空对象表示未提供调度。角色与资产的对应关系由写入路径验证。
     */
    blocking: StoryboardBlockingSchema.optional(),
    /**
     * 当前镜头的持续性事实，包括时段、天气、角色状态、前镜头与获准变化。空对象表示旧数据不可用，不代表通过。
     */
    continuityState: ShotContinuityStateSchema.optional(),
  })
  // 不允许只含元数据的空镜头行写入，避免生成链路得到没有画面信息的记录。
  .superRefine((row, ctx) => {
    const hasShotContent = [
      row.visualPrompt,
      row.videoDescription,
      row.characterAction,
      row.subtitle,
      row.scene,
    ].some((value) => value.trim().length > 0);
    if (!hasShotContent) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Storyboard row must include shot content in visualPrompt, videoDescription, characterAction, subtitle, or scene",
      });
    }
  })
  // 先检查重复引用，再检查投影列表，错误路径能指向具体绑定或道具项。
  .superRefine((row, ctx) => {
    const seenCharacters = new Set<string>();
    row.characterBindings.forEach((binding, index) => {
      if (seenCharacters.has(binding.characterAssetId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["characterBindings", index, "characterAssetId"],
          message: `duplicate characterBindings[].characterAssetId: ${binding.characterAssetId}`,
        });
      }
      seenCharacters.add(binding.characterAssetId);
      if (binding.effectiveAssetId === undefined && binding.effectiveAssetKind !== "asset") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["characterBindings", index, "effectiveAssetKind"],
          message: `characterBindings[${index}].effectiveAssetKind must be "asset" when effectiveAssetId is absent: the binding then resolves to characterAssetId itself`,
        });
      } else if (
        binding.effectiveAssetId === binding.characterAssetId &&
        binding.effectiveAssetKind !== "asset"
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["characterBindings", index, "effectiveAssetKind"],
          message: `characterBindings[${index}] names characterAssetId as its effectiveAssetId, so effectiveAssetKind must be "asset"`,
        });
      }
    });

    const seenProps = new Set<string>();
    row.propAssetIds.forEach((propAssetId, index) => {
      if (seenProps.has(propAssetId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["propAssetIds", index],
          message: `duplicate propAssetIds: ${propAssetId}`,
        });
      }
      seenProps.add(propAssetId);
    });

    if (row.characterBindings.length >= 2 && row.axisNote.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["axisNote"],
        message:
          "axisNote is required when two or more characterBindings share the shot: state which side of the 180-degree line each character is on and where they face",
      });
    }

    const projectedIds = projectStoryboardRowAssociatedAssetIds(row);
    if (
      row.associatedAssetsIds !== undefined &&
      projectedIds.length > 0 &&
      !sameAssetIdList(row.associatedAssetsIds, projectedIds)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["associatedAssetsIds"],
        message: `associatedAssetsIds conflicts with the structured references; it must be exactly [${projectedIds.join(", ")}] (order: scene, characters, props)`,
      });
    }
  })
  .transform((row) => {
    // 有结构化引用时重建规范顺序；没有引用时保留旧行自带的 ID 列表。
    const projectedIds = projectStoryboardRowAssociatedAssetIds(row);
    return {
      ...row,
      associatedAssetsIds: projectedIds.length > 0 ? projectedIds : (row.associatedAssetsIds ?? []),
    };
  });

/** 将遗留拼写改为规范字段名，使旧 ID 列表也参与结构化引用一致性校验。 */
export const StoryboardRowInputSchema = z.preprocess((input) => {
  if (typeof input === "object" && input !== null) {
    const { associateAssetsIds, ...data } = input as Record<string, unknown>;
    if (associateAssetsIds !== undefined && !("associatedAssetsIds" in data)) {
      data.associatedAssetsIds = associateAssetsIds;
    }
    return data;
  }
  return input;
}, StoryboardRowInputSchemaBase);

/** 通过预处理与主体 schema 校验后的分镜写入数据。 */
export type StoryboardRowInput = z.infer<typeof StoryboardRowInputSchemaBase>;

/**
 * 将校验后的结构化行转换为分镜写入管线接受的宽松对象。
 * 枚举和连续性数据放进 `videoDesc`，绕过可能有损的中英文文本归一化；资产绑定和空间调度保留在顶层交由写入路径验证。
 * 空结构字段省略，以便下游区分旧行与没有引用的结构化行。
 */
export function storyboardRowInputToWriteRow(row: StoryboardRowInput): Record<string, unknown> {
  return {
    ...(row.id !== undefined ? { id: row.id } : {}),
    sceneNo: row.sceneNo,
    order: row.order,
    durationSec: row.durationSec,
    trackId: row.trackId,
    visualPrompt: row.visualPrompt,
    subtitle: row.subtitle,
    scene: row.scene,
    characterAction: row.characterAction,
    associatedAssetsIds: row.associatedAssetsIds,
    ...(row.sceneAssetId !== undefined ? { sceneAssetId: row.sceneAssetId } : {}),
    ...(row.characterBindings.length > 0 ? { characterBindings: row.characterBindings } : {}),
    ...(row.propAssetIds.length > 0 ? { propAssetIds: row.propAssetIds } : {}),
    ...(row.blocking !== undefined ? { blocking: row.blocking } : {}),
    videoDesc: {
      ...(row.videoDescription ? { visual: row.videoDescription } : {}),
      shotSize: row.shotSize,
      cameraMovement: row.cameraMovement,
      lighting: row.lighting,
      cameraPosition: row.cameraPosition,
      ...(row.axisNote ? { axisNote: row.axisNote } : {}),
      ...(row.dialogue && row.dialogue.length > 0 ? { dialogue: row.dialogue } : {}),
      ...(row.continuityState !== undefined ? { continuityState: row.continuityState } : {}),
      soundEffects: row.soundEffects,
      emotion: row.emotion,
    },
  };
}
