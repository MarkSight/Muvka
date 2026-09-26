/**
 * 当前用户自己的 provider 连接：列出可见定义与掩码后的凭证，并登记新的个人连接。
 *
 * 数据通道：设置页连接面板 → 本路由 → `providerDefinitions`（可见定义）/ `providerConfigResolution`
 * （凭证行）/ `systemConfigCommands`（写），出线前经 `secrets` 掩码。
 * 鉴权与隔离：只读写 `userId` 取自会话的本人行；系统层的原始行归 `/api/providers/*`（管理员），
 * 本路由不代管它。body 里没有 `userId` 字段，伪造不进来。
 * 兼容口径：读响应保留旧的 `providers`/`configs` 字段给既有调用方，另加 `definitions`，带上分类视图
 * 要的 origin、capabilities 与 revision。
 * @see docs/designs/2026-09-21-api-connections-design.md（D-002 分类、D-006 持久化、D-008 服务端边界）
 */

import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import {
  MissingRequiredProviderInputs,
  PersonalProviderModelConflict,
  PersonalProviderRequestConflict,
  createPersonalProviderDefinition,
} from "@/lib/server/dataObjects/systemConfigCommands";
import {
  type ProviderDefinitionOrigin,
  visibleProviderDefinitionEntries,
} from "@/lib/server/providerDefinitions";
import { maskedProviderInputValues, providerSetKeys } from "@/lib/server/secrets";
import { and, eq, personalProviderDefinitions, providerConfigs } from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import {
  CONNECTION_KINDS,
  type ConnectionKind,
  CreatePersonalProviderBodySchema,
  type ProviderDef,
  auditConnectionInputValues,
  buildPersonalProviderDefinition,
  connectionKindsForDefinition,
  personalProviderInputs,
  transportAllowsKind,
  validatePersonalProviderDefinition,
  validatePersonalProviderInputValues,
} from "@markartland/shared";
import { NextResponse } from "next/server";

interface ConnectionDefinitionDto {
  /** 服务端铸出的 `personal_` 前缀 id，或内置定义的 id。 */
  id: string;
  name: string;
  description: string;
  /** 协议标识；单个模型可以用 `model.transport` 覆盖它。 */
  transport: string;
  /** 定义来源：`builtin` = 发行内置，`personal` = 当前用户自己登记的。 */
  origin: ProviderDefinitionOrigin;
  /** 这条连接当前声明服务的分类集合。 */
  capabilities: ConnectionKind[];
  /** 至少声明过一个模型的分类；草稿可以声明得比它多。 */
  offeredKindList: ConnectionKind[];
  /** 各分类下已声明的模型 id，界面据此渲染「待添加模型」。 */
  modelsByKind: Partial<Record<ConnectionKind, string[]>>;
  /** 个人定义的乐观锁版本；内置定义为 null。 */
  revision: number | null;
  /** 建立这条定义时提交的重试键；内置定义为 null。 */
  requestId: string | null;
}

/**
 * 列出当前用户可见的连接定义与凭证行。
 *
 * 鉴权与隔离：当前用户；未登录 401 `unauthorized`。个人定义按 `userId` 过滤，内置定义对所有用户可见。
 * 成功返回 `{ providers, definitions, configs }`；`configs` 里的 `inputValues`/`setKeys` 已过
 * `maskedProviderInputValues` 与 `providerSetKeys`，密钥原文永不出线。
 * 无副作用。
 */
export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { db } = serverContext();

  const entries = visibleProviderDefinitionEntries(db, userId);
  const byId = new Map(entries.map((entry) => [entry.def.id, entry]));
  const personalRows = db
    .select({
      id: personalProviderDefinitions.id,
      capabilities: personalProviderDefinitions.capabilities,
    })
    .from(personalProviderDefinitions)
    .where(eq(personalProviderDefinitions.userId, userId))
    .all();
  const declaredById = new Map(personalRows.map((row) => [row.id, row.capabilities]));

  const definitions: ConnectionDefinitionDto[] = entries.map((entry) => {
    const declared = declaredById.get(entry.def.id);
    return {
      id: entry.def.id,
      name: entry.def.name,
      description: entry.def.description,
      transport: entry.def.transport,
      origin: entry.origin,
      capabilities: declared
        ? CONNECTION_KINDS.filter((kind) => declared.includes(kind))
        : connectionKindsForDefinition(entry.def),
      offeredKindList: connectionKindsForDefinition(entry.def),
      modelsByKind: modelsByKindForDefinition(entry.def),
      revision: entry.revision,
      requestId: entry.requestId,
    };
  });

  const configs = db.select().from(providerConfigs).where(eq(providerConfigs.userId, userId)).all();
  // 凭证行的出线形状：行字段原样保留，密钥换成掩码，另附已设置的键名给界面显示「已保存」。
  const safeConfigs = configs.map((c) => {
    const def = byId.get(c.providerId)?.def ?? BUILTIN_PROVIDERS.find((p) => p.id === c.providerId);
    return {
      ...c,
      inputValues: maskedProviderInputValues(c, def),
      setKeys: providerSetKeys(c, def),
    };
  });

  return NextResponse.json({
    providers: entries.map((entry) => entry.def),
    definitions,
    configs: safeConfigs,
  });
}

/**
 * 登记一条个人 provider 连接。
 *
 * 鉴权与隔离：当前用户；未登录 401 `unauthorized`。`userId` 取自会话，`requestId` 不当 provider id 用。
 * 输入：body 为 `CreatePersonalProviderBodySchema`（strict）；定义先过
 * `validatePersonalProviderDefinition`，输入值再过按该定义生成的封闭 schema。
 * 成功返回 201，重放同 `(userId, requestId)` 且内容一致时 200 并带 `reused: true`；非法输入
 * 400 `invalid_input`（带 `fields`），必填键缺失 400 `missing_required_inputs`（带 `keys`），
 * 同键不同内容 409 `request_conflict`，模型名与该用户另一条定义撞车 409 `provider_in_use`。
 * 副作用：一个事务里写 `personal_provider_definitions` 与一条默认禁用的 `provider_configs` 行；
 * 幂等键 `(userId, requestId)`。
 */
export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const parsed = CreatePersonalProviderBodySchema.safeParse(await readJson(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const validation = validatePersonalProviderDefinition(parsed.data.definition);
  if (!validation.ok) {
    const first = validation.errors[0];
    return NextResponse.json(
      {
        error: first?.code ?? "invalid_input",
        message: first?.message ?? "",
        fields: validation.errors,
      },
      { status: 400 },
    );
  }

  // 按声明的输入键构造运行时定义，让提交走与内置连接同一套封闭输入 schema。
  const profile = {
    inputs: personalProviderInputs(parsed.data.definition),
    models: parsed.data.definition.models,
  };
  const values = validatePersonalProviderInputValues(profile, parsed.data.inputValues);
  if (!values.ok) {
    return NextResponse.json(
      { error: "invalid_input", fields: values.error.flatten() },
      { status: 400 },
    );
  }

  // Naming the two mis-fills that produce a misleading vendor 401/404 (a URL in
  // the API key field, or a base URL that already contains the submit path) is
  // returned WITH the created connection, not as a rejection: the connection is
  // legitimately saved, but the card can now explain why its test will fail
  // instead of showing a bare "credentials rejected".
  const inputAdvice = auditConnectionInputValues(parsed.data.definition, parsed.data.inputValues);

  const { db } = serverContext();
  try {
    const result = createPersonalProviderDefinition(db, {
      userId,
      requestId: parsed.data.requestId,
      definition: buildPersonalProviderDefinition(parsed.data.definition, "personal_pending"),
      capabilities: parsed.data.definition.capabilities,
      inputValues: parsed.data.inputValues,
      enabled: parsed.data.enabled,
    });
    // 落库的定义带着服务端铸出的真实 id：回这一份具体定义，客户端不用猜 id。
    const stored = db
      .select({
        definition: personalProviderDefinitions.definition,
        capabilities: personalProviderDefinitions.capabilities,
      })
      .from(personalProviderDefinitions)
      .where(eq(personalProviderDefinitions.id, result.providerId))
      .get();
    const config = db
      .select()
      .from(providerConfigs)
      .where(
        and(eq(providerConfigs.providerId, result.providerId), eq(providerConfigs.userId, userId)),
      )
      .get();
    const definition = buildPersonalProviderDefinition(parsed.data.definition, result.providerId);
    return NextResponse.json(
      {
        provider: definition,
        enabled: config?.enabled ?? false,
        capabilities: stored?.capabilities ?? parsed.data.definition.capabilities,
        revision: result.revision,
        reused: result.reused,
        ...(inputAdvice.length > 0 ? { inputAdvice } : {}),
        config: config
          ? {
              ...config,
              inputValues: maskedProviderInputValues(config, definition),
              setKeys: providerSetKeys(config, definition),
            }
          : null,
      },
      // 同一份表单重试用 200 回原行；真正的新建才是 201。
      { status: result.reused ? 200 : 201 },
    );
  } catch (error) {
    if (error instanceof PersonalProviderRequestConflict) {
      return NextResponse.json(
        { error: "request_conflict", providerId: error.providerId },
        { status: 409 },
      );
    }
    if (error instanceof PersonalProviderModelConflict) {
      // 同一个模型名落到该用户两条连接的不同分类上，裸模型名引用就无法判定归属（D-002）。
      return NextResponse.json(
        {
          error: "provider_in_use",
          message: `${error.modelName} is already declared for ${error.kind} by another connection`,
          providerId: error.providerId,
        },
        { status: 409 },
      );
    }
    if (error instanceof MissingRequiredProviderInputs) {
      return NextResponse.json(
        { error: "missing_required_inputs", keys: error.keys },
        { status: 400 },
      );
    }
    throw error;
  }
}

/**
 * 按分类归集已声明的模型 id，只收协议上真能服务该分类的模型。
 *
 * 分类视图靠它区分「已声明但还没模型」（待添加模型）与「这个分类不支持」，不必在客户端再推一遍
 * 协议矩阵。
 */
function modelsByKindForDefinition(def: ProviderDef): Partial<Record<ConnectionKind, string[]>> {
  const grouped: Partial<Record<ConnectionKind, string[]>> = {};
  for (const kind of CONNECTION_KINDS) grouped[kind] = [];
  for (const model of def.models) {
    if (!transportAllowsKind(model.transport ?? def.transport, model.kind)) continue;
    grouped[model.kind]?.push(model.modelName);
  }
  return grouped;
}

/**
 * 容错读取 JSON：解析失败返回 null，由调用方的 schema 报 `invalid_input`。
 *
 * 变更中间件已经校验过 content type 与体积上限，这里不再重复拒绝。
 */
async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}
