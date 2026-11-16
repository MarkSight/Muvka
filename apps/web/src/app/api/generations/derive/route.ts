/**
 * 生成派生 API：从一条已有候选输出派生新的生成请求。
 *
 * 支持 `variant` / `extend` / `regenerate` 三种操作，复用源请求的 scope、能力解析器与线程；
 * 新请求用 `parentRequestId` 与 `sourceCandidateId` 记谱系（D-011）。
 * 边界：本路由不替换旧结果，永远新建一对请求/尝试，原候选保持可选（D-011）。
 * 副作用：派生配方由共享 owner 从源请求的冻结配方构造，并通过与普通提交同一个落库交接 owner
 * 排入恰好一个 `creation_generation` 任务——返回成功表示任务已入队，不只是记录下来了。
 * 幂等：`clientRequestId`（可选）是去重键，同键同内容重放同一条请求与任务；冻结后入队中断的
 * 那次会在重放时补齐；同键不同内容返回 409。
 */

import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import {
  CREATION_GENERATION_PROFILE_REGISTRY,
  conformLegacyCreationOutput,
  deriveOpenAiImageCreationProfiles,
  resolveCreationAvailability,
} from "@/lib/server/creationGenerationRegistry";
import { scheduleThreadTitleGeneration } from "@/lib/server/creationThreadTitle";
import {
  DeriveRecipeError,
  type GenerationRequestFailure,
  buildDerivedRecipe,
  createGenerationRequest,
  ensureCreationGenerationTask,
} from "@/lib/server/dataObjects/generationRequestCommands";
import { modelParameterSpecResolverForUser } from "@/lib/server/modelParameterSpecs";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { creationGenerationTaskInput } from "@/lib/server/taskSubmission";
import {
  type MuvkaDb,
  generationRequestOutputs,
  generationRequests,
  mediaAssetVersions,
} from "@muvka/db";
import type { GenerationRecipe } from "@muvka/shared";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const DeriveBodySchema = z
  .object({
    sourceCandidateId: z.string().min(1).max(128),
    operation: z.enum(["variant", "extend", "regenerate"]),
    recipeOverrides: z.record(z.string(), z.unknown()).optional().prefault({}),
    // 可选去重键：同键重放同一条请求与任务（网络重试，或冻结与入队之间崩溃后的重放）。
    // 不传时每次调用都是全新提交（旧客户端行为）。
    clientRequestId: z.string().min(1).max(128).optional(),
  })
  .strict();

/** 把命令层失败 kind 映射成稳定错误码与状态：不可见 404，能力与输入问题 422，幂等冲突 409。 */
function failureResponse(failure: GenerationRequestFailure): NextResponse {
  switch (failure.kind) {
    case "thread_not_found":
    case "thread_deleted":
    case "scope_forbidden":
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    case "invalid_recipe":
      return NextResponse.json({ error: "invalid_recipe" }, { status: 422 });
    case "capability_conflict":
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

interface SourceCandidateData {
  outputId: string;
  requestId: string;
  threadId: string;
  recipe: Record<string, unknown>;
  /** 候选背后已物化的媒体版本；还没物化时为 null。 */
  sourceVersion: { id: string; sha256: string; mediaKind: string } | null;
}

/**
 * 按 id 找源候选，返回派生所需的线程、冻结配方与已物化版本。
 *
 * 候选 id 可能来自两种情况：`generation_request_outputs.id`，或前端只暴露的媒体版本 id——
 * 先按输出行 id 找，找不到再按 `mediaVersionId` 反查。任一层（输出、请求）缺失都返回 `null`，
 * 调用方按 404 处理；`sourceVersion` 只在候选已物化时非空，`extend` 依赖它。
 */
function lookupSourceCandidate(db: MuvkaDb, candidateId: string): SourceCandidateData | null {
  // 候选可能是 generation_request_outputs.id，也可能是媒体版本 id：先按前者试。
  const output = db
    .select({
      id: generationRequestOutputs.id,
      requestId: generationRequestOutputs.requestId,
      mediaVersionId: generationRequestOutputs.mediaVersionId,
    })
    .from(generationRequestOutputs)
    .where(eq(generationRequestOutputs.id, candidateId))
    .get();
  const outputRow =
    output ??
    db
      .select({
        id: generationRequestOutputs.id,
        requestId: generationRequestOutputs.requestId,
        mediaVersionId: generationRequestOutputs.mediaVersionId,
      })
      .from(generationRequestOutputs)
      .where(eq(generationRequestOutputs.mediaVersionId, candidateId))
      .get();
  if (!outputRow) return null;

  const request = db
    .select({
      id: generationRequests.id,
      threadId: generationRequests.threadId,
      recipe: generationRequests.recipe,
    })
    .from(generationRequests)
    .where(eq(generationRequests.id, outputRow.requestId))
    .get();
  if (!request) return null;

  let sourceVersion: SourceCandidateData["sourceVersion"] = null;
  if (outputRow.mediaVersionId) {
    const version = db
      .select({
        id: mediaAssetVersions.id,
        sha256: mediaAssetVersions.sha256,
        mediaKind: mediaAssetVersions.mediaKind,
      })
      .from(mediaAssetVersions)
      .where(eq(mediaAssetVersions.id, outputRow.mediaVersionId))
      .get();
    if (version) sourceVersion = version;
  }

  return {
    outputId: outputRow.id,
    requestId: request.id,
    threadId: request.threadId,
    recipe: request.recipe as Record<string, unknown>,
    sourceVersion,
  };
}

/**
 * 从源候选派生一次新的生成提交。
 *
 * 鉴权与隔离：当前用户；源候选不可见或不存在返回 404 `source_not_found`。
 * 输入：body 为 `DeriveBodySchema`（strict）；`sourceCandidateId` 既接受输出行 id 也接受媒体版本 id。
 * 输出：`{ requestId, attemptId, threadId, operation, taskId, reused }`。
 * 错误：非法输入 400 `invalid_input`；线程不可见 404 `not_found`；配方不可执行 422
 * `invalid_recipe`/`capability_conflict`/`input_version_missing`/`input_version_forbidden`/
 * `workflow_missing`；同键不同内容 409 `idempotency_conflict`。
 * 副作用：写请求行与首条 attempt、按需补线程自动标题、排入一个 `creation_generation` 任务。
 */
export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const parsed = DeriveBodySchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { sourceCandidateId, operation, recipeOverrides, clientRequestId } = parsed.data;
  const { db, taskCenter } = serverContext();

  // 找源候选，以取得线程、配方与已物化媒体。
  const source = lookupSourceCandidate(db, sourceCandidateId);
  if (!source) {
    return NextResponse.json({ error: "source_not_found" }, { status: 404 });
  }

  // 按真实操作语义构造派生配方（D-002）：`variant`/`regenerate` 用新随机种子重采冻结配方，
  // `extend` 把源候选挂成编辑目标。下面的能力解析是唯一闸门——部署里的 profile 执行不了的
  // 操作会得到带解释的 422 且不写任何行，绝不伪装成一次普通生成。
  let derivedRecipe: Record<string, unknown>;
  try {
    derivedRecipe = buildDerivedRecipe({
      sourceRecipe: source.recipe as GenerationRecipe,
      operation,
      sourceVersion: source.sourceVersion,
      overrides: recipeOverrides,
    });
  } catch (error) {
    if (error instanceof DeriveRecipeError) {
      return NextResponse.json({ error: error.kind }, { status: 422 });
    }
    throw error;
  }

  // 用同一个线程、按当前用户建新请求。去重键是 (threadId, clientRequestId)：
  // 客户端要重放保护就自己传；不传时每次调用给一个唯一值，让重复点击仍是全新提交。
  const outcome = createGenerationRequest(db, {
    userId,
    threadId: source.threadId,
    clientRequestId: clientRequestId ?? `derive:${source.outputId}:${operation}:${Date.now()}`,
    // profile 修正之前冻结的历史配方仍要可派生。
    recipe: conformLegacyCreationOutput(derivedRecipe),
    // 与提交路由同一份候选集：静态注册表 + 按用户派生的 openai_image 图片档。
    capabilityProfiles: [
      ...CREATION_GENERATION_PROFILE_REGISTRY,
      ...deriveOpenAiImageCreationProfiles(db, userId),
    ],
    availability: resolveCreationAvailability(db, userId),
    // D-1205：源配方带 modelParameters 时，新请求按当前规格重新校验并冻结，规格已删除则被拒。
    modelParameterSpecs: modelParameterSpecResolverForUser(db, userId),
    lineage: {
      parentRequestId: source.requestId,
      sourceCandidateId: source.outputId,
      operation,
    },
  });
  if (!outcome.ok) return failureResponse(outcome);

  // 与提交路由同一套自动标题补齐：线程已有启发式或用户标题时是无副作用的空操作。
  // 发后不管——细节见 creationThreadTitle.ts。
  scheduleThreadTitleGeneration(db, outcome.threadId, {
    promptText: outcome.normalizedRecipe.prompt.text,
  });

  // D-002 的落库交接：每条冻结请求恰好一个 `creation_generation` 任务，走共享提交 owner。
  // 冻结与入队之间崩溃后的重放在这里补齐，而不是重新执行。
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
    threadId: outcome.threadId,
    operation,
    taskId: task.id,
    reused: outcome.reused,
  });
}
