/**
 * 一条可见连接的模型发现：设置页「模型」面板按分类拉取远端清单。
 *
 * 数据通道：连接抽屉 → 本路由 → `providerDefinitions`（按用户解析定义）/ `configRowForScope`
 * （该用户自己的凭证行）→ `cachedModelDiscovery` → 远端模型列表。
 * 鉴权与隔离：当前用户；不可见的 `providerId`（他人的、不存在的）404 `unknown_provider`。发现用的
 * 是这条连接自己那份定义与凭证——个人定义因此用自己声明的 baseUrl 与 key 去发现。
 * 降级：协议上没有发现端点的连接返回稳定的 `discovery_not_supported`，界面据此提示手工添加模型，
 * 绝不能表现成一次成功的空列表（D-003/D-008）。
 * @see docs/designs/2026-09-21-api-connections-design.md（D-007 缓存与状态更新）
 */

import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import {
  cachedModelDiscovery,
  discoveryFailureResponse,
  modelDiscoveryCacheKey,
} from "@/lib/server/modelDiscoveryCache";
import { providerPolicyFetch } from "@/lib/server/outboundPolicy";
import { configRowForScope } from "@/lib/server/providerConfigResolution";
import {
  findVisibleProviderDefinition,
  providerDefinitionRevisionToken,
} from "@/lib/server/providerDefinitions";
import { hydrateProviderConfig } from "@/lib/server/secrets";
import {
  discoverProviderModels,
  probeProviderModel,
  resolveModelMetadata,
  specializeDefForModel,
} from "@markartland/providers";
import {
  ConnectionModelNameSchema,
  ModelKind,
  TransportKind,
  transportAllowsKind,
} from "@markartland/shared";
import { NextResponse } from "next/server";

/**
 * 发现一条连接在某个分类下的可用模型。
 *
 * 鉴权与隔离：当前用户；不可见 404 `unknown_provider`。
 * 输入：query `kind`（`ModelKind`，缺省 `text`；非法 400 `invalid_kind`）、`refresh=1` 时跳过缓存、
 * `verify=<modelName>` 时只探该 id、`metadata=<modelName>` 时只查该 id 的长度元数据。
 * 成功返回 `{ models, offeredKinds, revision }`；连接没声明该分类时 400 `unsupported_kind`（带 `kind`），
 * 发现失败按 `discoveryFailureResponse` 的形状返回（含 `discovery_not_supported`）。
 * `metadata` 分支是唯一不要求模型已声明的入口——它服务于「添加模型」表单，此时模型还不存在。
 * 副作用：只读；含 `remote` 来源的结果进 `cachedModelDiscovery` 的缓存（`metadata` 分支不写缓存）。
 */
export async function GET(req: Request, ctx: { params: Promise<{ providerId: string }> }) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { providerId } = await ctx.params;
  const { db } = serverContext();
  const def = findVisibleProviderDefinition(db, userId, providerId);
  if (!def) return NextResponse.json({ error: "unknown_provider" }, { status: 404 });

  const url = new URL(req.url);
  const kind = ModelKind.safeParse(url.searchParams.get("kind") ?? "text");
  if (!kind.success) return NextResponse.json({ error: "invalid_kind" }, { status: 400 });
  const forceRefresh = url.searchParams.get("refresh") === "1";

  const config = configRowForScope(db, providerId, userId);
  const providerConfig = config
    ? { ...hydrateProviderConfig(config), lastTestAt: null, lastTestOk: null }
    : null;

  // 模型长度元数据查询：设置页输入模型名后回填上下文长度与输出上限。它必须排在「该分类已声明模型」
  // 检查之前——用户正是要在「还没有任何模型」的草稿连接上添加第一个模型。也不要求模型已被声明，
  // 因为这一问发生在保存之前。查不到不是错误：返回 source `unknown` 与两个 null，界面留空让用户填。
  if (url.searchParams.has("metadata")) {
    const target = ConnectionModelNameSchema.safeParse(url.searchParams.get("metadata"));
    if (!target.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
    // 表单知道这个模型会用哪个协议（多模态连接里文本模型靠模型级覆盖接出去），所以由它显式传入；
    // 缺省退回这条连接自身的协议。只认枚举内的值，不接受任意字符串。
    const requestedTransport = url.searchParams.get("transport");
    const transport = requestedTransport ? TransportKind.safeParse(requestedTransport) : null;
    if (transport && !transport.success) {
      return NextResponse.json({ error: "invalid_input" }, { status: 400 });
    }
    const effective = transport?.success
      ? { ...def, transport: transport.data }
      : specializeDefForModel(def, target.data.trim());
    const metadata = await resolveModelMetadata(
      effective,
      providerConfig,
      target.data.trim(),
      providerPolicyFetch,
    );
    return NextResponse.json({ metadata });
  }

  // 定义没声明的分类要显式报错，不回空列表：错误分类显示「没有模型」会被读成发现成功。
  if (!def.models.some((model) => model.kind === kind.data)) {
    return NextResponse.json(
      {
        error: "unsupported_kind",
        detail: `${def.id} declares no ${kind.data} model`,
        kind: kind.data,
      },
      { status: 400 },
    );
  }

  // 模型测试必须询问远端，不能用静态登记清单给自己发成功结论。
  if (url.searchParams.has("verify")) {
    const target = ConnectionModelNameSchema.safeParse(url.searchParams.get("verify"));
    if (!target.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
    const model = def.models.find(
      (entry) => entry.kind === kind.data && entry.modelName === target.data.trim(),
    );
    if (!model) return NextResponse.json({ error: "model_not_available" }, { status: 400 });
    if (!providerConfig) return NextResponse.json({ error: "not_configured" }, { status: 400 });
    const effective = specializeDefForModel({ ...def, models: [model] }, model.modelName);
    const probe = await probeProviderModel(
      effective,
      providerConfig,
      model.modelName,
      providerPolicyFetch,
    );
    return NextResponse.json({ probe });
  }

  try {
    const models = await cachedModelDiscovery(
      db,
      // 定义修订令牌让改过的定义落到冷 key 上，过期清单不会被算成新模型集的结果（D-007）。
      modelDiscoveryCacheKey(
        def,
        providerConfig,
        kind.data,
        userId,
        providerDefinitionRevisionToken(db, providerId, userId),
      ),
      () => discoverProviderModels(def, providerConfig, kind.data, providerPolicyFetch),
      { forceRefresh },
    );
    return NextResponse.json({
      models,
      // 已声明的分类即使还没有模型也列出来，抽屉才能显示「添加模型」而不是空选择器。
      offeredKinds: def.models
        .filter((model) => transportAllowsKind(model.transport ?? def.transport, model.kind))
        .map((model) => model.kind),
      revision: providerDefinitionRevisionToken(db, providerId, userId),
    });
  } catch (error) {
    return discoveryFailureResponse(error);
  }
}
