/**
 * 创作首页的统一生成提交入口。
 *
 * 数据通道：作曲器 → 本路由 → `createGenerationRequest`（单事务冻结归一化配方、能力快照、
 * 解析轨迹与首条 attempt）→ `ensureCreationGenerationTask` 排入一个 `creation_generation` 任务。
 * 边界：这是唯一提交入口，没有第二条派发路径；旧生成 worker 走的就是同一任务类型与队列。
 * 不变量：归属与 scope 永远由服务端推导——body 只有 `{threadId, recipe, requestId}`，
 * 伪造的 `userId`/`projectId`/`scopeId` 被 strict schema 拒绝（D-022）。
 * 幂等：去重键是 (threadId, clientRequestId)。同键同配方指纹重放已冻结的请求（`reused: true`），
 * 同键不同内容返回 409，不静默覆盖（D-024）。
 */

import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import {
  CREATION_GENERATION_PROFILE_REGISTRY,
  deriveOpenAiImageCreationProfiles,
  resolveCreationAvailability,
} from "@/lib/server/creationGenerationRegistry";
import { scheduleThreadTitleGeneration } from "@/lib/server/creationThreadTitle";
import {
  type GenerationRequestFailure,
  createGenerationRequest,
  ensureCreationGenerationTask,
} from "@/lib/server/dataObjects/generationRequestCommands";
import { modelParameterSpecResolverForUser } from "@/lib/server/modelParameterSpecs";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { creationGenerationTaskInput } from "@/lib/server/taskSubmission";
import { NextResponse } from "next/server";
import { z } from "zod";

const SubmitBodySchema = z
  .object({
    threadId: z.string().min(1).max(128),
    recipe: z.unknown(),
    requestId: z.string().min(1).max(128),
  })
  .strict();

/** 把命令层失败 kind 映射成稳定错误码与状态：不可见 404，能力与输入问题 422，幂等冲突 409。 */
function failureResponse(failure: GenerationRequestFailure): NextResponse {
  switch (failure.kind) {
    case "thread_not_found":
    case "thread_deleted":
    case "scope_forbidden":
      // 他人的、不存在的与已软删的线程不可区分，一律 404。
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    case "invalid_recipe":
      return NextResponse.json({ error: "invalid_recipe" }, { status: 422 });
    case "capability_conflict":
      // 原样透传：解析器的失败形状（按 profileRef 的冲突 + 轨迹 + normalizedRecipe）
      // 正是作曲器要渲染的内容。
      return NextResponse.json(
        { error: "capability_conflict", conflicts: failure.conflicts },
        { status: 422 },
      );
    case "input_version_missing":
    case "input_version_forbidden":
      return NextResponse.json(
        { error: failure.kind, mediaVersionId: failure.mediaVersionId },
        { status: 422 },
      );
    case "workflow_missing":
      // D-004：profile 钉住的 workflow 行没了——让用户重新登记或重选，不静默换一个 workflow 派发。
      return NextResponse.json(
        { error: "workflow_missing", modelName: failure.modelName },
        { status: 422 },
      );
    case "idempotency_conflict":
      return NextResponse.json({ error: "idempotency_conflict" }, { status: 409 });
  }
}

/**
 * 提交一次创作生成。
 *
 * 鉴权与隔离：当前用户；body 为 `SubmitBodySchema`（strict）。
 * 错误：未登录 401 `unauthorized`；非法输入 400 `invalid_input`；线程不可见或已删 404 `not_found`；
 * 配方非法 422 `invalid_recipe`；能力冲突 422 `capability_conflict`（带 `conflicts`）；输入版本
 * 缺失或无权 422 `input_version_missing`/`input_version_forbidden`（带 `mediaVersionId`）；
 * profile 钉住的 workflow 丢失 422 `workflow_missing`（带 `modelName`）；同键不同内容 409
 * `idempotency_conflict`。
 * 成功返回 `{ requestId, attemptId, taskId, threadId, reused, normalizedRecipe, chosenProfile,
 * resolverTrace }`。
 * 副作用：写请求与 attempt 行、按需补线程自动标题、排入一个 `creation_generation` 任务；
 * scope 取自冻结请求，不取客户端。
 */
export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = SubmitBodySchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db, taskCenter } = serverContext();
  const outcome = createGenerationRequest(db, {
    userId,
    threadId: parsed.data.threadId,
    clientRequestId: parsed.data.requestId,
    recipe: parsed.data.recipe,
    // 20261007：静态注册表（含 legacy 冻结重试档）+ 按用户派生的 openai_image 图片档——
    // 与目录、预检同一份候选集，composer 钉得住的自定义连接模型提交也必须被接受。
    capabilityProfiles: [
      ...CREATION_GENERATION_PROFILE_REGISTRY,
      ...deriveOpenAiImageCreationProfiles(db, userId),
    ],
    availability: resolveCreationAvailability(db, userId),
    // D-1204：提交再校验模型专属参数，口径与预检路由相同；冲突走 `capability_conflict`。
    modelParameterSpecs: modelParameterSpecResolverForUser(db, userId),
  });
  if (!outcome.ok) return failureResponse(outcome);

  // 同步启发式没找到可用主题（例如提示词只是一段 hex）时补自动标题槽位。发后不管，
  // 服务端按 `titleSource` 为 `auto` 且标题为空守卫——见 creationThreadTitle.ts。
  scheduleThreadTitleGeneration(db, outcome.threadId, {
    promptText: outcome.normalizedRecipe.prompt.text,
  });

  // scope 真相取自冻结请求，不取客户端；私有 scope 用空串 projectId 哨兵（NOT NULL 列，D-022）。
  const task = ensureCreationGenerationTask(
    db,
    taskCenter,
    outcome.requestId,
    creationGenerationTaskInput(
      {
        id: outcome.scopeId,
        kind: outcome.thread.scopeKind,
        projectId: outcome.thread.projectId,
      },
      { requestId: outcome.requestId, attemptId: outcome.attemptId },
    ),
  );

  return NextResponse.json({
    requestId: outcome.requestId,
    attemptId: outcome.attemptId,
    taskId: task.id,
    threadId: outcome.threadId,
    // 请求级重放标记：同一个 (threadId, clientRequestId) 键之前冻结过就是 true；
    // 上面的 taskId 仍然是那条唯一任务。
    reused: outcome.reused,
    normalizedRecipe: outcome.normalizedRecipe,
    chosenProfile: outcome.chosenProfile,
    resolverTrace: outcome.resolverTrace,
  });
}
