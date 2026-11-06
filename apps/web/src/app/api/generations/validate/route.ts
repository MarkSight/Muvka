/**
 * 生成配方的无副作用预检：作曲器在提交前问「这份配方行不行」。
 *
 * 鉴权与隔离：当前用户；项目 scope 先过 `requireProject`，给了 `threadId` 再按
 * `getCreationThreadForUser` 校验可见性，不可见一律 404。
 * 边界：绝不写库、传文件或创建生成请求——所有答案只从能力注册表推导。`availability` 刻意传空，
 * 让账号与连接健康状态影响不到预检；也不返回选定的 profile，选型归提交时的解析器
 * （T-E05-F03-028）。唯一例外（20261005）：钉选 profile 的 ComfyUI workflow 绑定按
 * `comfy_api_files` 核对存在性——只读一行，绑定缺失的草稿提交必然被拒，预检提前回答。
 * 取舍：非法控件以字段级冲突返回，不做静默修正（D-009「未经确认不静默降级」），
 * 所以 `automaticAdjustments` 恒为空数组。
 */

import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import {
  CREATION_GENERATION_PROFILE_REGISTRY,
  deriveOpenAiImageCreationProfiles,
} from "@/lib/server/creationGenerationRegistry";
import { getCreationThreadForUser } from "@/lib/server/dataObjects/creationThreadCommands";
import { comfyWorkflowRowExists } from "@/lib/server/dataObjects/generationRequestCommands";
import { requireProject } from "@/lib/server/guard";
import {
  modelParameterSpecResolverForUser,
  recipeModelParameterConflicts,
} from "@/lib/server/modelParameterSpecs";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import type { MuvkaDb } from "@muvka/db";
import { resolveGenerationProfile } from "@muvka/providers";
import {
  CreationScopeSelectionSchema,
  type GenerationCapabilityConflict,
  type GenerationCapabilityProfile,
  GenerationRecipeSchema,
  projectGenerationCapabilityForUi,
  validateGenerationRecipeCapability,
} from "@muvka/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

const ValidateBodySchema = z
  .object({
    scope: CreationScopeSelectionSchema,
    // 目前只用来读线程的 scope，给后续扩展留口（例如项目级模型覆盖）；
    // 这一步只查可见性，scope 与线程是否一致由提交 API 把关（T-E05-F03-028）。
    threadId: z.string().min(1).max(128).optional(),
    recipe: z.unknown(),
  })
  .strict();

/**
 * 与提交、目录同一份按用户的候选集（lib/server/creationGenerationRegistry）：静态注册表
 * （含 legacy 冻结重试档）+ 按用户派生的 openai_image 图片档。预检必须与提交同一口径，
 * 否则 composer 会按预检结果钉一个提交必拒的自定义模型。
 */
function generationProfileRegistryFor(
  db: MuvkaDb,
  userId: string,
): readonly GenerationCapabilityProfile[] {
  return [
    ...CREATION_GENERATION_PROFILE_REGISTRY,
    ...deriveOpenAiImageCreationProfiles(db, userId),
  ];
}

/** 与 `projectGenerationCapabilityForUi().profileRef` 同一形状，供冲突按 profile 归组。 */
function profileRef(profile: GenerationCapabilityProfile): string {
  return `${profile.providerId}:${profile.modelName}:${profile.profileVersion}`;
}

/**
 * 把冲突摊平成字段级聚合：同一 (code, path) 只留一条。
 *
 * 被折叠掉的按 profileRef 细节保留在 `profileConflicts` 里，所以聚合不会丢信息。
 */
function dedupeConflicts(
  conflicts: readonly GenerationCapabilityConflict[],
): GenerationCapabilityConflict[] {
  // 按 (code, path) 去重；被折叠的 profileRef 明细在 profileConflicts 里完整保留。
  const seen = new Set<string>();
  const unique: GenerationCapabilityConflict[] = [];
  for (const conflict of conflicts) {
    const key = `${conflict.code}:${conflict.path.join("|")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(conflict);
  }
  return unique;
}

/**
 * 预检一份生成配方：给出合法 profile、归一化配方与整张能力矩阵。
 *
 * 鉴权与隔离：当前用户；项目 scope 过 `requireProject`，给了线程再查线程可见性，
 * 不可见一律 404 `not_found`。输入：body 为 `ValidateBodySchema`（strict）。
 * 输出与错误：非法输入 400 `invalid_input`；非对象的 recipe 400 `invalid_recipe`；
 * 结构不完整的草稿对象（未填写的空状态草稿）是正常 UI 状态，返回 200 且 `valid: false` 加
 * `recipe_incomplete` 冲突与 `allCapabilities`；配方合法性与 capability 全部不合法都返回 200，
 * 不出现 422——「校验没过」是对配方的有效回答，不是畸形请求。
 * 无副作用：不写库、不建任务、不选 profile。
 */
export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsedBody = ValidateBodySchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsedBody.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsedBody.error.flatten() },
      { status: 400 },
    );

  // 先授权：他人的、不存在的项目与不可见线程一律 404，与其它带作用域的路由同一口径。
  const { scope, threadId } = parsedBody.data;
  if (scope.kind === "project") {
    const project = await requireProject(scope.projectId);
    if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const { db } = serverContext();
  if (threadId !== undefined) {
    const thread = getCreationThreadForUser(db, userId, threadId);
    if (!thread.ok) return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const GENERATION_PROFILE_REGISTRY = generationProfileRegistryFor(db, userId);

  const parsedRecipe = GenerationRecipeSchema.safeParse(parsedBody.data.recipe);
  if (!parsedRecipe.success) {
    // D-009：结构不完整的草稿对象（例如未填写的空状态草稿）是正常 UI 状态，不是畸形请求——
    // 回 200 加能力矩阵，让规格栏先能启动。非对象才是真垃圾输入，仍按 400。
    if (typeof parsedBody.data.recipe !== "object" || parsedBody.data.recipe === null) {
      return NextResponse.json({ error: "invalid_recipe" }, { status: 400 });
    }
    return NextResponse.json({
      valid: false,
      conflicts: [
        {
          code: "recipe_incomplete",
          path: [],
          messageKey: "generation.capability.recipe_incomplete",
        },
      ],
      allCapabilities: GENERATION_PROFILE_REGISTRY.map((profile) =>
        projectGenerationCapabilityForUi(profile),
      ),
    });
  }

  // D-1204：钉住模型的专属参数与提交同一口径校验（规格由服务端按用户可见定义解析，客户端不可信）。
  // 冲突并入既有响应的 `conflicts`，形状不变；没有参数时恒为空数组。
  const parameterConflicts = recipeModelParameterConflicts(
    parsedRecipe.data,
    modelParameterSpecResolverForUser(db, userId),
  );

  // 预检即使全不合法也回 200——「校验没过」是对配方的有效回答，不是畸形请求（这里没有 422）。
  const perProfile = GENERATION_PROFILE_REGISTRY.map((profile) => ({
    profile,
    conflicts: validateGenerationRecipeCapability({
      recipe: parsedRecipe.data,
      profile,
    }),
  }));
  const legalProfiles = perProfile
    .filter((entry) => entry.conflicts.length === 0)
    .map((entry) => entry.profile);

  // 对同一份注册表再跑一次解析器：让归一化配方的形状与提交时解析产出的完全一致
  // （纯能力比较——availability 传空的契约见文件头注释）。
  const resolution = resolveGenerationProfile({
    recipe: parsedRecipe.data,
    profiles: GENERATION_PROFILE_REGISTRY,
    availability: [],
  });

  // D-017 的共享 UI 投影覆盖每一个可选 profile：当前草稿不合法时，规格栏也要能渲染真实能力
  // 矩阵（D-009「非法控件不隐藏问题」），否则一个矩阵外的默认值永远无法启动成合法组合。
  const allCapabilities = GENERATION_PROFILE_REGISTRY.map((profile) =>
    projectGenerationCapabilityForUi(profile),
  );

  // 20261005：草稿钉选的 profile 钉绑的 ComfyUI workflow 行已被删除时，提交必定被
  // `workflow_missing` 拒掉——预检直接按冲突回答，冲突指到 `selection` 让模型 chip 描边。
  // 只看 pinned：auto 草稿的选型归提交时的解析器（可用性在预检刻意不参与，这里的
  // resolution 结果不代表提交会选谁），不在这里替它做决定。只读查询，仍不写库、不建任务
  // （文件头的「无副作用」边界不变）。
  const pinnedSelection =
    parsedRecipe.data.selection.policy === "pinned" ? parsedRecipe.data.selection : null;
  if (pinnedSelection && !comfyWorkflowRowExists(db, pinnedSelection.modelName)) {
    return NextResponse.json({
      valid: false,
      normalizedRecipe: resolution.normalizedRecipe,
      conflicts: [
        {
          code: "workflow_missing",
          path: ["selection"],
          messageKey: "generation.capability.workflow_missing",
        },
        ...parameterConflicts,
      ],
      allCapabilities,
    });
  }

  if (legalProfiles.length === 0) {
    // 摊平后的冲突列表要解释草稿真正瞄准的那些 profile：先看钉住的，再看支持草稿
    // modality+mode 的；只是没有这个 mode 的同类 workflow（本地 H3 I2V 与 Ref2VA）
    // 不该把「mode 不支持」的抱怨漏进作曲器。
    const selection = parsedRecipe.data.selection;
    const pinned =
      selection.policy === "pinned" && "providerId" in selection
        ? perProfile.filter(
            (entry) =>
              entry.profile.providerId === selection.providerId &&
              entry.profile.modelName === selection.modelName,
          )
        : [];
    const aimed = perProfile.filter(
      (entry) =>
        !entry.conflicts.some(
          (conflict) =>
            conflict.code === "mode_unsupported" || conflict.code === "modality_unsupported",
        ),
    );
    const explained = pinned.length > 0 ? pinned : aimed.length > 0 ? aimed : perProfile;
    return NextResponse.json({
      valid: false,
      normalizedRecipe: resolution.normalizedRecipe,
      // 摊平后的字段级聚合（跨 profile 去重）＋按 profileRef 的明细，界面据此解释每个被拒的模型。
      conflicts: dedupeConflicts([
        ...explained.flatMap((entry) => entry.conflicts),
        ...parameterConflicts,
      ]),
      profileConflicts: perProfile
        .filter((entry) => entry.conflicts.length > 0)
        .map((entry) => ({ profileRef: profileRef(entry.profile), conflicts: entry.conflicts })),
      allCapabilities,
    });
  }

  if (parameterConflicts.length > 0) {
    return NextResponse.json({
      valid: false,
      normalizedRecipe: resolution.normalizedRecipe,
      conflicts: parameterConflicts,
      allCapabilities,
    });
  }

  return NextResponse.json({
    valid: true,
    normalizedRecipe: resolution.normalizedRecipe,
    capabilities: legalProfiles.map((profile) => projectGenerationCapabilityForUi(profile)),
    allCapabilities,
    automaticAdjustments: [],
  });
}
