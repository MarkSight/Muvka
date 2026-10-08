/**
 * 单条个人连接的编辑、启停与删除入口。
 *
 * 鉴权与隔离：`userId` 取自会话；查不到的 id 与别人的 id 报同一个 404 `unknown_provider`，
 * 不确认他人的定义是否存在；系统层的原始行归 `/api/providers/*`（管理员），本路由不代管。
 * 两条形状共用这条路径，因为设置页把它们当一份列表（D-003）：内置 id 走原有 body 与原语义
 * （只清当前用户的个人连接，内置定义永不删除）；`personal_` 前缀 id 另带 `definition`/`capabilities`，
 * 走乐观锁更新或整体删除。
 * 不变量：编辑声明必须带 `expectedRevision`；删个人定义前先过引用保护。
 * @see docs/designs/2026-09-21-api-connections-design.md（D-003 添加与管理、D-006 生命周期、D-008 服务端边界）
 */

import { currentUserId } from "@/lib/server/auth";
import { ensureBuiltinStudioWorkflows } from "@/lib/server/comfyStudioWorkflowSeed";
import { serverContext } from "@/lib/server/context";
import {
  MissingRequiredProviderInputs,
  PersonalProviderNotFound,
  PersonalProviderRevisionConflict,
  definitionWasDeletedBy,
  deletePersonalProviderDefinition,
  deleteProviderConfig,
  updatePersonalProviderDefinition,
  upsertProviderConfig,
} from "@/lib/server/dataObjects/systemConfigCommands";
import { configRowForScope } from "@/lib/server/providerConfigResolution";
import {
  findVisibleProviderDefinition,
  visibleProviderDefinitionEntries,
} from "@/lib/server/providerDefinitions";
import { providerReferencesForConnection } from "@/lib/server/providerReferenceProtection";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { maskedProviderInputValues, providerSetKeys } from "@/lib/server/secrets";
import { and, eq, providerConfigs } from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import {
  ProviderConcurrencyOverrideSchema,
  UpdatePersonalProviderBodySchema,
  buildPersonalProviderDefinition,
  providerClearKeysSchema,
  providerInputValuesSchema,
  validatePersonalProviderDefinition,
} from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 个人连接 PUT 的 body：共享的 `UpdatePersonalProviderBodySchema`（strict）加上并发覆盖。
 * 并发只落到当前用户自己的配置行，因此在路由层扩展，不改共享 schema。
 */
const PersonalPutBody = UpdatePersonalProviderBodySchema.extend({
  concurrency: ProviderConcurrencyOverrideSchema.optional(),
});

/**
 * 按保存后的实际启用状态登记内置 studio 工作流（幂等，F-046），不要求请求重复携带 enabled。
 * 注册失败不能让启用失败，所以吞掉
 * 异常；跳过的条目由 `ensureBuiltinStudioWorkflows` 的返回值记录，界面仍可手工导入。
 */
function seedStudioWorkflowsOnEnable(
  db: ReturnType<typeof serverContext>["db"],
  def: { transport: string },
  enabled: boolean | undefined,
) {
  if (enabled !== true || def.transport !== "comfyui") return;
  try {
    ensureBuiltinStudioWorkflows(db);
  } catch {
    // 登记是尽力而为：启用连接的主流程优先。
  }
}

/** 内置连接的 body：与引入个人连接之前完全一致（D-004 保留契约）。 */
const BuiltinBody = z
  .object({
    enabled: z.boolean().optional(),
    inputValues: z.record(z.string()).optional(),
    clearKeys: z.array(z.string()).optional(),
    enabledModels: z.array(z.string()).optional(),
    /** 并发覆盖，只落到当前用户自己的行；null 回到 provider 默认。 */
    concurrency: ProviderConcurrencyOverrideSchema.optional(),
  })
  .strict();

/**
 * 改一条连接：内置 id 改当前用户的凭证行，个人 id 改声明与/或凭证行。
 *
 * 鉴权与隔离：当前用户；不可见的 id 一律 404 `unknown_provider`。
 * 输入：个人 id 用 `UpdatePersonalProviderBodySchema`（strict），内置 id 用 `BuiltinBody`。
 * 成功返回 `{ ok, revision, provider, config }`；非法输入、或不带 `expectedRevision` 的声明编辑
 * 400 `invalid_input`（带 `fields`），必填键缺失 400 `missing_required_inputs`（带 `keys`），
 * 版本过期 409 `revision_conflict`（带 `currentRevision`）。
 * 副作用：一个事务内先写定义行（乐观锁）再 upsert 凭证行，任一步失败都不留半条。
 * 幂等：声明编辑重放会因版本已变得到 409，要幂等重试请用创建接口的 `requestId`；纯启停或存 key
 * 不算编辑声明，不需要版本，重复提交同一个值结果相同。
 */
export async function PUT(req: Request, ctx: { params: Promise<{ providerId: string }> }) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { providerId } = await ctx.params;
  const { db } = serverContext();

  const visible = findVisibleProviderDefinition(db, userId, providerId);
  // 不可见（别人的、或不存在的）报同一个 404：接口不确认别人的定义存在。
  if (!visible) return NextResponse.json({ error: "unknown_provider" }, { status: 404 });

  const isPersonal = !BUILTIN_PROVIDERS.some((def) => def.id === providerId);
  if (!isPersonal) return putBuiltin(req, providerId, userId);

  // 个人定义的 revision 一定非空；`?? 1` 只是读不到元数据时的兜底初值。
  const visibleRevision =
    visibleProviderDefinitionEntries(db, userId).find((entry) => entry.def.id === providerId)
      ?.revision ?? 1;

  const parsed = PersonalPutBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }

  let nextDefinition = visible;
  if (parsed.data.definition) {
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
    nextDefinition = buildPersonalProviderDefinition(parsed.data.definition, providerId);
  }

  if (parsed.data.inputValues) {
    const values = providerInputValuesSchema(nextDefinition).safeParse(parsed.data.inputValues);
    if (!values.success) {
      return NextResponse.json(
        { error: "invalid_input", fields: values.error.flatten() },
        { status: 400 },
      );
    }
  }
  if (parsed.data.clearKeys) {
    const cleared = providerClearKeysSchema(nextDefinition).safeParse(parsed.data.clearKeys);
    if (!cleared.success) {
      return NextResponse.json(
        { error: "invalid_input", fields: cleared.error.flatten() },
        { status: 400 },
      );
    }
  }

  // 改声明是乐观锁写入，必须报出编辑时看到的版本；纯连接改动（启停、存 key、清 key）不是改声明，
  // 所以不要求版本——否则一个过期的设置页连把连接关掉都做不到。
  if (parsed.data.definition && parsed.data.expectedRevision === undefined) {
    return NextResponse.json(
      {
        error: "invalid_input",
        message: "expectedRevision is required when editing the connection definition",
        fields: { fieldErrors: { expectedRevision: ["Required"] } },
      },
      { status: 400 },
    );
  }

  try {
    const result = db.transaction((tx) => {
      let revision = visibleRevision;
      if (parsed.data.definition) {
        // 先写定义：版本过期时什么都不写，被拒的编辑不会留下改了一半的凭证行。
        const updated = updatePersonalProviderDefinition(tx as never, {
          userId,
          providerId,
          expectedRevision: parsed.data.expectedRevision as number,
          definition: nextDefinition,
          capabilities: parsed.data.definition.capabilities,
        });
        revision = updated.revision;
      }
      const writesConfig =
        parsed.data.enabled !== undefined ||
        parsed.data.inputValues !== undefined ||
        parsed.data.clearKeys !== undefined ||
        parsed.data.enabledModels !== undefined ||
        parsed.data.concurrency !== undefined;
      if (writesConfig) {
        upsertProviderConfig(
          tx as never,
          nextDefinition,
          {
            ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
            ...(parsed.data.inputValues !== undefined
              ? { inputValues: parsed.data.inputValues }
              : {}),
            ...(parsed.data.clearKeys !== undefined ? { clearKeys: parsed.data.clearKeys } : {}),
            ...(parsed.data.enabledModels !== undefined
              ? { enabledModels: parsed.data.enabledModels }
              : {}),
            ...(parsed.data.concurrency !== undefined
              ? { concurrency: parsed.data.concurrency }
              : {}),
          },
          userId,
        );
      }
      return { revision };
    });

    seedStudioWorkflowsOnEnable(
      db,
      nextDefinition,
      configRowForScope(db, providerId, userId)?.enabled,
    );
    const config = db
      .select()
      .from(providerConfigs)
      .where(and(eq(providerConfigs.providerId, providerId), eq(providerConfigs.userId, userId)))
      .get();
    return NextResponse.json({
      ok: true,
      revision: result.revision,
      provider: nextDefinition,
      config: config
        ? {
            ...config,
            inputValues: maskedProviderInputValues(config, nextDefinition),
            setKeys: providerSetKeys(config, nextDefinition),
          }
        : null,
    });
  } catch (error) {
    if (error instanceof PersonalProviderRevisionConflict) {
      // 让用户重新载入再提交，已经写的行没有被覆盖。
      return NextResponse.json(
        { error: "revision_conflict", currentRevision: error.currentRevision },
        { status: 409 },
      );
    }
    if (error instanceof PersonalProviderNotFound) {
      return NextResponse.json({ error: "unknown_provider" }, { status: 404 });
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

/** 内置连接路径：沿用改造前的行为，只是 owner 换成当前会话用户。 */
async function putBuiltin(req: Request, providerId: string, userId: string): Promise<Response> {
  const provider = BUILTIN_PROVIDERS.find((def) => def.id === providerId);
  if (!provider) return NextResponse.json({ error: "unknown_provider" }, { status: 404 });

  const parsed = BuiltinBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }
  if (parsed.data.inputValues) {
    const inputValues = providerInputValuesSchema(provider).safeParse(parsed.data.inputValues);
    if (!inputValues.success) {
      return NextResponse.json(
        { error: "invalid_input", fields: inputValues.error.flatten() },
        { status: 400 },
      );
    }
  }
  if (parsed.data.clearKeys) {
    const clearKeys = providerClearKeysSchema(provider).safeParse(parsed.data.clearKeys);
    if (!clearKeys.success) {
      return NextResponse.json(
        { error: "invalid_input", fields: clearKeys.error.flatten() },
        { status: 400 },
      );
    }
  }

  const { db } = serverContext();
  try {
    upsertProviderConfig(db, provider, parsed.data, userId);
  } catch (error) {
    if (error instanceof MissingRequiredProviderInputs) {
      return NextResponse.json(
        { error: "missing_required_inputs", keys: error.keys },
        { status: 400 },
      );
    }
    throw error;
  }
  seedStudioWorkflowsOnEnable(db, provider, configRowForScope(db, providerId, userId)?.enabled);
  // 与个人路径返回同一份掩码 config：设置页保存成功后靠它把表单里的明文重置成掩码，
  // 否则刚输入的值和刷新后的掩码恒不相等，凭证 dirty 永远卡 true，「测试连接」被
  // 一直禁用（2026-10-03 用户报告：内置连接保存后点测试无反应）。
  const config = db
    .select()
    .from(providerConfigs)
    .where(and(eq(providerConfigs.providerId, providerId), eq(providerConfigs.userId, userId)))
    .get();
  return NextResponse.json({
    ok: true,
    config: config
      ? {
          ...config,
          inputValues: maskedProviderInputValues(config, provider),
          setKeys: providerSetKeys(config, provider),
        }
      : null,
  });
}

/**
 * 清空或删除一条连接。
 *
 * 鉴权与隔离：当前用户；别人的 id（或从未铸出过的 id）在动任何行之前就 404 `unknown_provider`。
 * 成功一律 204 无 body；内置 id 清当前用户的凭证行；个人 id 先过引用保护，被默认值、项目绑定、
 * 活动任务或外部文件引用时 409 `provider_in_use`（带 `references`）。
 * 幂等：自己的对象重复删仍是 204，并顺带清掉上一次中断留下的凭证行。
 */
export async function DELETE(_req: Request, ctx: { params: Promise<{ providerId: string }> }) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { providerId } = await ctx.params;
  const { db } = serverContext();

  const isBuiltin = BUILTIN_PROVIDERS.some((def) => def.id === providerId);
  if (isBuiltin) {
    deleteProviderConfig(db, providerId, userId);
    return new NextResponse(null, { status: 204 });
  }

  // 个人 id：别人的（或我们从未铸出的）先报 404，跨用户删除因此永远碰不到行。本用户已经删过的
  // 仍是自己的对象——重复删除幂等 204，与内置路径一致。
  if (!findVisibleProviderDefinition(db, userId, providerId)) {
    const known =
      definitionWasDeletedBy(db, providerId, userId) ||
      Boolean(
        db
          .select({ id: providerConfigs.id })
          .from(providerConfigs)
          .where(
            and(eq(providerConfigs.providerId, providerId), eq(providerConfigs.userId, userId)),
          )
          .get(),
      );
    if (!known) return NextResponse.json({ error: "unknown_provider" }, { status: 404 });
    // 清掉上一次删除中断时残留的凭证行。
    deleteProviderConfig(db, providerId, userId);
    return new NextResponse(null, { status: 204 });
  }

  const summary = providerReferencesForConnection(db, { ownerId: userId, providerId });
  if (summary.references.length > 0) {
    return NextResponse.json(
      { error: "provider_in_use", references: summary.references },
      { status: 409 },
    );
  }

  try {
    deletePersonalProviderDefinition(db, { userId, providerId });
  } catch (error) {
    if (error instanceof PersonalProviderNotFound) {
      return NextResponse.json({ error: "unknown_provider" }, { status: 404 });
    }
    throw error;
  }
  return new NextResponse(null, { status: 204 });
}
