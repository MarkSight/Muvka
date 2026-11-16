/**
 * 系统层单个 provider 连接的读取与保存（设置页「模型服务」的系统标签）。
 *
 * 鉴权与隔离：全部 handler 走 `requireSystemAdmin`；读写都固定落在 `userId IS NULL` 的系统行，
 * 个人连接由 `me/providers/*` 负责，两条路由共用 `upsertProviderConfig` 这一个写 owner（D-024）。
 * 边界：本路由不发现模型（见 `models`），也不做连通性测试（见 `test`）。
 * 不变量：
 *   1. 写入前先按 provider 定义校验输入键与必填项，缺失抛 `MissingRequiredProviderInputs` → 400；
 *   2. `nativeAvModes` 存在 `input_values.__nativeAvModes` 键，与普通输入共用同一列；脱敏视图只回
 *      定义声明过的键，所以它不出现在 GET 的 `inputValues` 里；
 *   3. 凭证或启用开关一变，`upsertProviderConfig` 会作废已存的连通性测试结论。
 * 被 `scripts/security-policy.test.mjs` 按源码文本扫描：文件里必须保留 `upsertProviderConfig` 调用，
 * 且不得出现凭证形态字面量（`sk-` 前缀或带长 token 的 `Bearer` 头）。
 */

import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { restoreEnabledBuiltinStudioWorkflows } from "@/lib/server/comfyStudioWorkflowSeed";
import { serverContext } from "@/lib/server/context";
import {
  MissingRequiredProviderInputs,
  upsertProviderConfig,
} from "@/lib/server/dataObjects/systemConfigCommands";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { maskedProviderInputValues } from "@/lib/server/secrets";
import { BUILTIN_PROVIDERS } from "@muvka/providers";
import { providerClearKeysSchema, providerInputValuesSchema } from "@muvka/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 支持原生音视频生成的模式：(FL2VA / Ref2VA) 这类新工作流模式，区别于旧的 TTS/lipsync 流水线。
 */
const NATIVE_AV_MODES = ["fl2va", "ref2va"] as const;
type NativeAvMode = (typeof NATIVE_AV_MODES)[number];

/** PUT body：所有字段可选，只覆盖传了的字段；`nativeAvModes` 的取值与能力校验见 {@link PUT}。 */
const PutBody = z.object({
  enabled: z.boolean().optional(),
  inputValues: z.record(z.string(), z.string()).optional(),
  clearKeys: z.array(z.string()).optional(),
  enabledModels: z.array(z.string()).optional(),
  /** 并发池覆盖值；null 表示清掉覆盖，回落到 provider 定义里的默认值。 */
  concurrency: z.number().int().positive().nullable().optional(),
  rateLimitPerMin: z.number().int().nonnegative().nullable().optional(),
  /**
   * 为该 provider 启用的原生音视频模式。缺省或空数组都视为不支持原生 AV。
   * 只对声明了原生 AV 能力的 provider 有效（如 comfyui-local 的 minimax-h3、minimax-h3 云端、seedance 2.5）。
   */
  nativeAvModes: z.array(z.enum(NATIVE_AV_MODES)).optional(),
});

/**
 * 读取系统层一个 provider 的定义与已存配置。
 *
 * 鉴权与隔离：系统管理员；只读 `userId IS NULL` 的系统行，不会回显个人行。
 * 成功返回定义字段（`id`/`label`/`kind`/`builtin`）与配置（`enabled`、`enabledModels`、并发与限流、
 * 脱敏的 `inputValues`），外加 `nativeAvCapable`/`nativeAvModes`。
 * 错误：未登录 401；非管理员 403；`providerId` 不在内置定义里 404 `unknown_provider`。
 * 副作用：无。
 */
export async function GET(
  _req: Request,
  ctx: { params: Promise<{ providerId: string }> },
): Promise<Response> {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { providerId } = await ctx.params;
  const provider = BUILTIN_PROVIDERS.find((p) => p.id === providerId);
  if (!provider) {
    return NextResponse.json({ error: "unknown_provider" }, { status: 404 });
  }

  const { db } = serverContext();
  const config = db.$client
    .prepare(
      "SELECT enabled, enabled_models, concurrency, rate_limit_per_min, input_values FROM provider_configs WHERE provider_id = ?",
    )
    .get(providerId) as
    | {
        enabled: number;
        enabled_models: string | null;
        concurrency: number | null;
        rate_limit_per_min: number | null;
        input_values: string | null;
      }
    | undefined;

  return NextResponse.json({
    id: provider.id,
    label: provider.name,
    // ProviderDef 没有标量 `kind`——一个 provider 的模型可以混多种 kind（例如 `comfyui` 同时带图片
    // 与视频模型）。这里取第一个模型的 kind 仅供展示；下面的原生 AV 判定改用 `transport`，语义明确。
    kind: provider.models[0]?.kind ?? null,
    builtin: true,
    enabled: config ? Boolean(config.enabled) : false,
    enabledModels: config?.enabled_models ? JSON.parse(config.enabled_models) : [],
    concurrency: config?.concurrency ?? null,
    rateLimitPerMin: config?.rate_limit_per_min ?? null,
    inputValues: maskedProviderInputValues(
      { inputValues: config?.input_values ? JSON.parse(config.input_values) : {} },
      provider,
    ),
    // 暴露原生 AV 能力——由 provider 元数据与配置推出。
    nativeAvCapable:
      provider.transport === "comfyui" || provider.models.some((m) => m.kind === "video"),
    nativeAvModes:
      provider.transport === "comfyui" || provider.models.some((m) => m.kind === "video")
        ? (["fl2va", "ref2va"] satisfies NativeAvMode[])
        : [],
  });
}

/**
 * 保存系统层一个 provider 的配置（部分字段更新）。
 *
 * 鉴权与隔离：系统管理员；`upsertProviderConfig` 不传 ownerId，只写系统行（`userId IS NULL`），
 * 个人行不受影响。
 * 输入：body 为 `PutBody`（宽松对象，多传字段会被忽略），`inputValues`/`clearKeys` 再按该 provider 的
 * 定义过 `providerInputValuesSchema`/`providerClearKeysSchema`。
 * 成功返回 `{ ok: true }`。
 * 错误：未登录 401；非管理员 403；`providerId` 未知 404 `unknown_provider`；schema 不过 400 `invalid_input`
 * （带 `fields`）；给不支持原生 AV 的 provider 传模式 400 `native_av_not_supported`；
 * 合并后仍缺必填输入 400 `missing_required_inputs`（带 `keys`）。
 * 副作用：写 `provider_configs` 系统行；凭证或启用开关变化时同时清掉已存的测试结论（`lastTestAt`/
 * `lastTestOk`）。整体在一个 `BEGIN IMMEDIATE` 事务里，配置与原生 AV 模式不会只写一半。
 */
export async function PUT(
  req: Request,
  ctx: { params: Promise<{ providerId: string }> },
): Promise<Response> {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { providerId } = await ctx.params;
  const provider = BUILTIN_PROVIDERS.find((p) => p.id === providerId);
  if (!provider) {
    return NextResponse.json({ error: "unknown_provider" }, { status: 404 });
  }

  const parsed = PutBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  if (parsed.data.inputValues) {
    const inputValues = providerInputValuesSchema(provider).safeParse(parsed.data.inputValues);
    if (!inputValues.success)
      return NextResponse.json(
        { error: "invalid_input", fields: inputValues.error.flatten() },
        { status: 400 },
      );
  }
  if (parsed.data.clearKeys) {
    const clearKeys = providerClearKeysSchema(provider).safeParse(parsed.data.clearKeys);
    if (!clearKeys.success)
      return NextResponse.json(
        { error: "invalid_input", fields: clearKeys.error.flatten() },
        { status: 400 },
      );
  }

  // 按 provider 能力校验 nativeAvModes：只有 comfyui 传输或带视频模型的 provider 才认这两个模式，
  // 给其他 provider 传值一律 400。
  if (parsed.data.nativeAvModes && parsed.data.nativeAvModes.length > 0) {
    if (provider.transport !== "comfyui" && !provider.models.some((m) => m.kind === "video")) {
      return NextResponse.json(
        {
          error: "native_av_not_supported",
          detail: `${provider.id} provider does not support native AV modes`,
        },
        { status: 400 },
      );
    }
  }

  const { db } = serverContext();
  try {
    db.$client
      .transaction(() => {
        upsertProviderConfig(db, provider, parsed.data);

        // 原生 AV 模式与普通配置存在同一列：读回旧 JSON 后加 `__nativeAvModes` 再整列写回。
        if (parsed.data.nativeAvModes !== undefined) {
          const existingConfig = db.$client
            .prepare("SELECT input_values FROM provider_configs WHERE provider_id = ?")
            .get(providerId) as { input_values: string | null } | undefined;

          const currentInputValues = existingConfig?.input_values
            ? JSON.parse(existingConfig.input_values)
            : {};
          currentInputValues.__nativeAvModes = parsed.data.nativeAvModes;

          db.$client
            .prepare("UPDATE provider_configs SET input_values = ? WHERE provider_id = ?")
            .run(JSON.stringify(currentInputValues), providerId);
        }
      })
      // 进事务就取写锁，避开先读后写（读旧 input_values 再整列更新）的锁升级冲突。
      .immediate();
  } catch (error) {
    if (error instanceof MissingRequiredProviderInputs) {
      return NextResponse.json(
        { error: "missing_required_inputs", keys: error.keys },
        { status: 400 },
      );
    }
    throw error;
  }

  if (provider.transport === "comfyui") restoreEnabledBuiltinStudioWorkflows(db);
  return NextResponse.json({ ok: true });
}
