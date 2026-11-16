/**
 * 个人连接试生成的创建与历史（模型参数设计 D-1212）：用用户自己的密钥发一次最小真实请求。
 *
 * 数据通道：设置页 → 本路由 → `providerTrialCommands`（建行，同连接单活动）→ 任务中心 `provider_trial`
 * → `runProviderTrial`（见 `providerTrialWorker.ts`）。
 * 鉴权与隔离：当前用户；他人的、系统层的、不存在的连接一律 404 `not_found`，不泄露存在性。只读连接上已保存的
 * 凭证——客户端永远传不了凭证，响应也不回显凭证与凭证指纹。
 * 门槛（fail-closed）：必须显式确认供应商可能收费、连接最近一次测试通过、模型已启用且属于可试范围。
 */
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { resolveCreationScope } from "@/lib/server/dataObjects/creationThreadCommands";
import {
  attachTrialTask,
  createProviderTrial,
  listTrialsForConfig,
  settleTrial,
} from "@/lib/server/dataObjects/providerTrialCommands";
import { configRowForScope } from "@/lib/server/providerConfigResolution";
import { findVisibleProviderDefinition } from "@/lib/server/providerDefinitions";
import {
  buildTrialRequestParams,
  trialCredentialFingerprint,
  trialModelSupport,
} from "@/lib/server/providerTrialWorker";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { NextResponse } from "next/server";
import { z } from "zod";

const TrialBodySchema = z
  .object({
    modelName: z.string().min(1).max(256),
    prompt: z.string().min(1).max(500).optional(),
    // 刻意放宽成 unknown：缺失与非 true 都要回 `trial_confirmation_required`，而不是笼统的 invalid_input。
    // zod 4 的 `z.unknown()` 是「非可选」的（缺键会报 invalid_type），必须显式 `.optional()` 才等同 v3 行为。
    acknowledgedProviderCharge: z.unknown().optional(),
    requestId: z.string().min(8).max(64),
  })
  .strict();

/**
 * 创建一次试生成。
 *
 * 输入：body 为 `TrialBodySchema`（strict）。
 * 成功 202 `{ trialId, taskId, reused }`；同用户同 `requestId` 直接复用已有行（`reused: true`）。
 * 错误：401 `unauthorized`；400 `invalid_input` / `trial_confirmation_required`；404 `not_found`；
 * 409 `trial_connection_untested` / `trial_active`；422 `trial_model_unsupported`（文本模型、未声明、
 * 未启用、传输不在白名单、TTS 无声明音色）。
 * 副作用：写一条 `provider_trials` 行与一个 `provider_trial` 任务（`maxRetries: 0`，归属用户私有创建域）。
 */
export async function POST(req: Request, ctx: { params: Promise<{ providerId: string }> }) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { providerId } = await ctx.params;

  const parsed = TrialBodySchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }
  if (parsed.data.acknowledgedProviderCharge !== true) {
    return NextResponse.json({ error: "trial_confirmation_required" }, { status: 400 });
  }

  const { db, taskCenter } = serverContext();
  const def = findVisibleProviderDefinition(db, userId, providerId);
  const config = def ? configRowForScope(db, providerId, userId) : undefined;
  if (!def || !config) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (config.lastTestOk !== true) {
    return NextResponse.json({ error: "trial_connection_untested" }, { status: 409 });
  }
  const { modelName } = parsed.data;
  const support = trialModelSupport(def, modelName);
  const enabled = config.enabledModels.length === 0 || config.enabledModels.includes(modelName);
  const requestParams = support
    ? buildTrialRequestParams(def, modelName, parsed.data.prompt)
    : null;
  if (!support || !enabled || !requestParams) {
    return NextResponse.json({ error: "trial_model_unsupported" }, { status: 422 });
  }

  const created = createProviderTrial(db, {
    userId,
    requestId: parsed.data.requestId,
    providerConfigId: config.id,
    providerId,
    modelName,
    kind: support.kind,
    credentialFingerprint: trialCredentialFingerprint(config),
    requestParams,
  });
  if (!created.ok) return NextResponse.json({ error: "trial_active" }, { status: 409 });
  const trial = created.value;
  if (created.reused && (trial.taskId || trial.state !== "queued")) {
    return NextResponse.json(
      { trialId: trial.id, taskId: trial.taskId ?? "", reused: true },
      { status: 202 },
    );
  }

  const scope = resolveCreationScope(db, userId, { kind: "private" });
  if (!scope.ok) return NextResponse.json({ error: "not_found" }, { status: 404 });
  try {
    assertTaskEntrypoint("provider_trial", "page_route");
    const task = taskCenter.create({
      projectId: "",
      scopeId: scope.value.id,
      type: "provider_trial",
      relatedObject: { kind: "provider_trial", id: trial.id },
      model: `${providerId}::${modelName}`,
      description: `Trial run for ${modelName}`,
      payload: {},
      // 真实付费请求不可重放：失败后由用户重新发起，不由任务中心自动重试。
      maxRetries: 0,
    });
    attachTrialTask(db, trial.id, task.id);
    return NextResponse.json(
      { trialId: trial.id, taskId: task.id, reused: created.reused === true },
      { status: 202 },
    );
  } catch (error) {
    // 任务没建出来：把行结算掉，别留一个永远排队、还占着「同连接单活动」名额的行。
    settleTrial(db, trial.id, {
      state: "failed",
      exchanges: [],
      omittedExchanges: 0,
      errorCode: "trial_failed",
    });
    throw error;
  }
}

/**
 * 某条连接最近的试生成（新在前，至多 20 条）。
 *
 * 鉴权与隔离：同 POST；他人的、系统层的、不存在的连接 404 `not_found`。
 * 成功 200 `{ trials: ProviderTrialView[] }`，视图不含凭证指纹与结果文件的内部引用。
 */
export async function GET(_req: Request, ctx: { params: Promise<{ providerId: string }> }) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { providerId } = await ctx.params;
  const { db } = serverContext();
  const def = findVisibleProviderDefinition(db, userId, providerId);
  const config = def ? configRowForScope(db, providerId, userId) : undefined;
  if (!def || !config) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({ trials: listTrialsForConfig(db, userId, config.id) });
}
