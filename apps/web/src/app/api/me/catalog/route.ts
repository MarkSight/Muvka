/**
 * 当前登录用户的公开模型目录（设置页与作曲器模型选择器的数据源）。
 *
 * 数据通道：`providerDefinitions` + `providerConfigResolution` + 模型发现缓存 → 本路由 → 选择器。
 * 边界：只出模型与价格，凭证与输入值永不进响应（D-003/D-004）；定义按用户解析（D-005），
 * 自己登记的连接与内置连接在选择器里同等可见。手工登记的模型即使发现不支持、失败或返回空
 * 也照样列出——这正是手工登记的意义（D-003 第 3 步）。
 * 降级：发现失败按 provider 记进 `providerErrors`，不静默降级成静态清单。
 */

import { currentUserId } from "@/lib/server/auth";
import { ttsVoiceModesFor } from "@/lib/server/catalogVoiceModes";
import { SERVICE_UNITS, commerceConfig, publicCommerceContract } from "@/lib/server/commerce";
import { serverContext } from "@/lib/server/context";
import { cachedModelDiscovery, modelDiscoveryCacheKey } from "@/lib/server/modelDiscoveryCache";
import { providerPolicyFetch } from "@/lib/server/outboundPolicy";
import {
  type ProviderConfigTier,
  enabledProviderConfigsForOwner,
} from "@/lib/server/providerConfigResolution";
import {
  findVisibleProviderDefinition,
  providerDefinitionRevisionToken,
} from "@/lib/server/providerDefinitions";
import { hydrateProviderConfig } from "@/lib/server/secrets";
import {
  type DiscoveredProviderModel,
  ModelDiscoveryError,
  discoverProviderModels,
} from "@muvka/providers";
import { type ModelKind, ModelKind as ModelKindSchema, type ProviderDef } from "@muvka/shared";
import { NextResponse } from "next/server";

interface CatalogModel {
  providerId: string;
  providerName: string;
  modelName: string;
  name: string;
  kind: ModelKind;
  /** 条目来源：`remote` 来自远端发现，`static` 来自定义里静态声明（含手工登记）。 */
  source: "remote" | "static";
  /** 这条连接归属哪一层：个人连接优先，系统连接兜底。 */
  tier: ProviderConfigTier;
  /** 按声明单位计的平台积分；null = 个人连接，或官方模型没有价目。 */
  creditsPerUnit: number | null;
  /** 计费单位（配合 `creditsPerUnit`）；没有价目时为 null。 */
  unit: string | null;
  /** 用户手工登记的模型：端点没有发现 API 时的补录。 */
  manual?: boolean;
  /** TTS 模型支持的音色获取方式（preset / design / reference_clone）；非 TTS 不带。 */
  voiceModes?: string[];
}

/**
 * 读当前用户的模型目录。
 *
 * 鉴权与隔离：当前用户；只列自己可见的启用连接（个人优先、系统兜底），不含他人的个人定义。
 * 输入：query `kind`（`text`/`image`/`video`/`tts` 之一；非法 400 `invalid_kind`；缺省四类全要）；
 * `refresh=1` 跳过发现缓存重新拉取（模型选择器的手动刷新）。
 * 输出：`{ models, providerErrors, contract }`；发现失败只按 provider 记进 `providerErrors`，
 * 不拖垮整份目录。
 * 副作用：只读；发现结果进 `cachedModelDiscovery` 的缓存，按定义修订号与凭证指纹失效（D-007）。
 */
export async function GET(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const kindParam = new URL(req.url).searchParams.get("kind");
  let kinds: ModelKind[];
  if (kindParam) {
    const parsed = ModelKindSchema.safeParse(kindParam);
    if (!parsed.success) return NextResponse.json({ error: "invalid_kind" }, { status: 400 });
    kinds = [parsed.data];
  } else {
    kinds = ["text", "image", "video", "tts", "transcription"];
  }
  // `refresh=1` 跳过发现缓存但仍回写：模型选择器的手动刷新按钮用。与 per-provider 路由的
  // 同名参数同口径，只影响缓存读取，不改变目录的组装规则。
  const forceRefresh = new URL(req.url).searchParams.get("refresh") === "1";

  const { db } = serverContext();
  const commerce = commerceConfig(db);
  const tariffFor = (providerId: string, modelName: string, kind: string) =>
    commerce.tariffs.find(
      (row) => row.providerId === providerId && row.model === modelName && row.kind === kind,
    );

  const models: CatalogModel[] = [];
  const providerErrors: { providerId: string; error: string; detail: string }[] = [];

  for (const { config, tier } of enabledProviderConfigsForOwner(db, userId)) {
    const def = findVisibleProviderDefinition(db, userId, config.providerId);
    if (!def) continue;
    const hydrated = { ...hydrateProviderConfig(config), lastTestAt: null, lastTestOk: null };
    // null = 没有白名单 = 全部已声明模型都在服务中（注册表的空列表语义）。
    const whitelist = config.enabledModels.length > 0 ? new Set(config.enabledModels) : null;
    for (const kind of kinds) {
      // 只探 provider 声明过能力的 kind——远端 /models 列表没有 modality 元数据，
      // 探未声明的类别会把外部模型贴错标签。
      if (!def.models.some((model) => model.kind === kind)) continue;
      const manual = manualCatalogModels(def, config.enabledModels, kind, tier, tier === "user");
      if (manual.length > 0) models.push(...manual);
      try {
        const discovered = await cachedModelDiscovery(
          db,
          // 定义修订令牌让改过的定义不会命中过期列表（D-007）；`modelDiscoveryCacheKey`
          // 里的凭证指纹已经覆盖了换 key 的情况。
          modelDiscoveryCacheKey(
            def,
            hydrated,
            kind,
            config.userId ?? "system",
            providerDefinitionRevisionToken(db, config.providerId, config.userId ?? null),
          ),
          () => discoverProviderModels(def, hydrated, kind, providerPolicyFetch),
          { forceRefresh },
        );
        // 与生成路径口径一致：非空 `enabledModels` 白名单恰好是这条连接服务的模型集——
        // 选择器不得提供一个被逐模型开关停掉的模型。发现的静态兜底看不到白名单，所以在这里对列表补过滤。
        const inService = (modelName: string) => whitelist === null || whitelist.has(modelName);
        const discoveredNames = new Set(
          discovered.filter((model) => inService(model.modelName)).map((model) => model.modelName),
        );
        models.push(
          ...discovered
            .filter(
              (model) =>
                inService(model.modelName) &&
                !manual.some((entry) => entry.modelName === model.modelName),
            )
            .map((model) => catalogModel(def, model, tier, tariffFor)),
        );
        // 远端列表漏掉了手工登记的模型不能因此把它藏起来：用户明确声明过，就仍然出现。
        if (discoveredNames.size === 0 && manual.length > 0) {
          providerErrors.push({
            providerId: def.id,
            error: "discovery_empty",
            detail: "远端列表为空，已保留手动登记的模型",
          });
        }
      } catch (error) {
        if (error instanceof ModelDiscoveryError) {
          // 已声明的模型仍可选——发现只是辅助步骤，不得挡住生成（D-003）。
          providerErrors.push({ providerId: def.id, error: error.code, detail: error.detail });
        } else {
          throw error;
        }
      }
    }
  }

  // 带版本的公开契约：支付、服务端配置同步、官方代理的接入状态（D-009）——只出状态字段。
  return NextResponse.json({ models, providerErrors, contract: publicCommerceContract() });
}

/**
 * 用户在这条连接上手工登记的模型。
 *
 * `enabledModels` 沿用无 kind 列的裸名语义，所以名字归到定义真正声明它的那个类别，不靠猜。
 * `fallbackToDeclared`（个人层连接）把空白名单当作「已声明的模型全部启用」，好让手工登记的
 * 模型不用先动逐模型开关就能进选择器。系统层连接保持严格读法：管理员维护的目录不得长出静态条目去遮蔽有价目的
 * 远端列表。
 */
function manualCatalogModels(
  def: ProviderDef,
  enabledModels: readonly string[],
  kind: ModelKind,
  tier: ProviderConfigTier,
  fallbackToDeclared = false,
): CatalogModel[] {
  const declaredModels = def.models.filter((model) => model.kind === kind);
  const listed =
    enabledModels.length > 0
      ? enabledModels
      : fallbackToDeclared
        ? declaredModels.map((model) => model.modelName)
        : [];
  if (listed.length === 0) return [];
  const declared = new Set(declaredModels.map((model) => model.modelName));
  const out: CatalogModel[] = [];
  for (const modelName of listed) {
    if (!declared.has(modelName)) continue;
    const model = declaredModels.find((candidate) => candidate.modelName === modelName);
    out.push({
      providerId: def.id,
      providerName: def.name,
      modelName,
      name: model?.name ?? modelName,
      kind,
      source: "static",
      tier,
      creditsPerUnit: null,
      unit: null,
      manual: true,
      ...voiceModesField(def, kind, modelName),
    });
  }
  return out;
}

/**
 * 把一条发现结果转成目录条目，并按连接层级决定要不要挂价目。
 *
 * 只有系统层连接才查价目表：个人连接由用户自付，平台不报价（`creditsPerUnit`/`unit` 为 null）。
 */
function catalogModel(
  def: ProviderDef,
  model: DiscoveredProviderModel,
  tier: ProviderConfigTier,
  tariffFor: (
    providerId: string,
    modelName: string,
    kind: string,
  ) => { creditsPerUnit: number } | undefined,
): CatalogModel {
  // 识别不计费（D-809）：即使价目表里误有该 kind 的行也不挂价。
  const tariff =
    tier === "system" && model.kind !== "transcription"
      ? tariffFor(def.id, model.modelName, model.kind)
      : undefined;
  return {
    providerId: def.id,
    providerName: def.name,
    modelName: model.modelName,
    name: model.name,
    kind: model.kind,
    source: model.source,
    tier,
    creditsPerUnit: tariff ? tariff.creditsPerUnit : null,
    unit: tariff && model.kind !== "transcription" ? SERVICE_UNITS[model.kind] : null,
    ...voiceModesField(def, model.kind, model.modelName),
  };
}

function voiceModesField(def: ProviderDef, kind: ModelKind, modelName: string) {
  const voiceModes = ttsVoiceModesFor(def, kind, modelName);
  return voiceModes ? { voiceModes } : {};
}
