/**
 * 视频轨生成入口（单条或批量），每条轨建一个 `video_generation` 任务。
 *
 * 数据通道：制作页 → 本模块（连续性准入 + 任务创建）→ `taskCenter` → worker 落候选 →
 * `transitionTrackGeneration` 维护轨状态。
 * 不变量：一个请求里的所有轨先整批过连续性准入，全通过才建任务；只要有一条被拒就整批不建，
 * 以免留下半批在跑、半批没动的状态。
 * 被 `apps/web/src/lib/server/taskCreationPolicy.test.ts` 按源码文本扫描：必须保留
 * `assertTaskEntrypoint`、`resolveProjectTaskBinding` 与 `workflowBinding` 的调用形态。
 */
import { readAutomationPolicy } from "@/lib/server/automationPolicyStore";
import { serverContext } from "@/lib/server/context";
import { admitGenerationConsumer } from "@/lib/server/continuityGenerationConsumers";
import { transitionTrackGeneration } from "@/lib/server/dataObjects/generationStateTransitions";
import { clampTracksDurationToModel } from "@/lib/server/dataObjects/trackCommands";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { approveTrackKeyframesForGeneration } from "@/lib/server/mediaCandidates";
import {
  resolveModelParameterSpecsForProject,
  trackModelParameterConflicts,
} from "@/lib/server/modelParameterSpecs";
import { ensureProjectProductionMediaVersions } from "@/lib/server/projectMediaSync";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assertTaskEntrypoint, resolveProjectTaskBinding } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { syncTrackReferences } from "@/lib/server/trackReferenceSync";
import { routeTrackVideoModel } from "@/lib/server/trackVideoModelRouting";
import { resolveComfyWorkflow, resolveJobProvider } from "@/lib/server/workers";
import { storyboards, videoTracks } from "@muvka/db";
import {
  AUTOMATION_ACTOR_ID,
  type GenerationCapabilityConflict,
  ModelParameterValuesSchema,
  appliedModelParameters,
  isGateAutomated,
  newId,
} from "@muvka/shared";
import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 这次关键帧批准是否由自动生产策略代劳：命中 `keyframeApproval` 门时用固定自动化身份
 * `AUTOMATION_ACTOR_ID` 留痕，候选门证据里就能区分「策略自动批」与「用户点击生成」。
 * 策略读失败按未自动化处理（fail-safe），保持旧的人工批准路径不变。
 */
function keyframeApprovalAutomated(db: ReturnType<typeof serverContext>["db"]): boolean {
  try {
    return isGateAutomated(readAutomationPolicy(db), "keyframeApproval");
  } catch {
    return false;
  }
}

const Body = z.object({
  trackIds: z.array(z.string()).min(1),
  /** null = 按「轨自己的 model → 项目视频默认模型」逐级回退。 */
  model: z.string().nullable().default(null),
  /** 用户在连续性提示上确认过；确认后附带审计原因并把操作人记成项目所有者。 */
  confirmed: z.boolean().optional().default(false),
  /** 模型专属参数（用户显式设置的键）；非空时必须同时钉住 `model`，自动回退没有确定的规格可解释。 */
  modelParameters: ModelParameterValuesSchema.optional(),
});

/**
 * 校验并冻结轨道生成的模型专属参数。
 *
 * 规格按 `resolveJobProvider` 解出的定义与模型名取（与 worker 派发同一解析口径）；解析不出或规格
 * 不可见时返回全部键 `model_parameter_unknown` 的冲突。`nativeAudio` 取模型是否支持原生音轨，
 * 编译后是否真有原生音轨由 worker 再裁决。
 */
function checkTrackModelParameters(
  db: ReturnType<typeof serverContext>["db"],
  projectId: string,
  modelRef: string,
  values: Record<string, string | number | boolean>,
):
  | { ok: true; applied: ReturnType<typeof appliedModelParameters> }
  | { ok: false; conflicts: GenerationCapabilityConflict[] } {
  let specs: ReturnType<typeof resolveModelParameterSpecsForProject> = null;
  let nativeAudio = false;
  try {
    const resolved = resolveJobProvider(db, projectId, "video", modelRef);
    specs = resolveModelParameterSpecsForProject(
      db,
      projectId,
      resolved.def.id,
      resolved.modelName,
    );
    const model = resolved.def.models.find(
      (candidate) => candidate.kind === "video" && candidate.modelName === resolved.modelName,
    );
    nativeAudio = model?.kind === "video" && model.supportsAudio === true;
  } catch {
    specs = null;
  }
  const conflicts = trackModelParameterConflicts(values, specs, nativeAudio);
  if (conflicts.length > 0) return { ok: false, conflicts };
  return { ok: true, applied: appliedModelParameters(values, specs ?? []) };
}

/**
 * 所选视频模型声明的时长范围（秒），与 worker 的视频能力画像同口径：下限取最短声明时长
 * （通用异步 provider 放宽到 1 秒），上限取最长。模型解析不出或没声明时长时返回 null，
 * 此时不夹取，交给 worker 的既有校验。
 */
function videoDurationLimits(
  db: ReturnType<typeof serverContext>["db"],
  projectId: string,
  modelRef: string | null,
): { minSec: number; maxSec: number } | null {
  try {
    const resolved = resolveJobProvider(db, projectId, "video", modelRef);
    const model = resolved.def.models.find(
      (candidate) => candidate.kind === "video" && candidate.modelName === resolved.modelName,
    );
    const durations =
      model?.kind === "video"
        ? (model.durations ?? []).filter((value) => Number.isFinite(value) && value > 0)
        : [];
    if (durations.length === 0) return null;
    return {
      minSec: resolved.def.transport === "generic_async_job" ? 1 : Math.min(...durations),
      maxSec: Math.max(...durations),
    };
  } catch {
    return null;
  }
}

/**
 * 为选中的视频轨提交生成任务，一条轨一个任务。
 *
 * 鉴权与隔离：`requireProject`；轨的查询带 `projectId`，别家项目的 id 查不出行、不会建任务。
 * 输入：body 为 `Body`（本文件内定义，不导出）。
 * 输出：任务提交结构（`taskIds` / `createdTaskIds` / `reusedTaskIds` / `deduped`）外加 `failures`
 * 数组，每项含 `trackId`、`code`、`message` 与可选 `admission`；以及 `durationAdjustments`
 * （入队前被夹进模型时长范围的轨：`trackId` / `fromSec` / `toSec`，没有调整时为空数组）。
 * 时长夹取发生在连续性整批准入通过之后、建任务之前，被拒的批次不改轨道。
 * 错误：404 `not_found`；400 `invalid_input`（body 不合法，附 `fields`）；400
 * `model_parameters_require_model`（带模型参数但 `model` 为 null）；422 `model_parameter_conflict`
 * （参数与所选模型规格冲突，附 `conflicts`，整批不建任务）；409 `model_not_configured`（任一选中轨解析不出模型）。连续性拒绝不返回 HTTP 错误，而是放进 `failures`
 * 让界面按轨展示。
 * 副作用：准入前按分镜当前选中图与挂接资产重算轨道参考（`syncTrackReferences`，内容不变不写库）；
 * 点击生成通过既有候选 owner 批准当前首尾帧，已有有效批准复用；自动生产模式下该批准以
 * `AUTOMATION_ACTOR_ID` 留痕（策略命中 `keyframeApproval` 门时）；
 * 新建 `video_generation` 任务并把对应轨迁到 `queue`；`createOrReuseActive` 按轨 id 判重，
 * 命中活动任务时复用、不再迁移状态。
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const requestedParameters =
    parsed.data.modelParameters && Object.keys(parsed.data.modelParameters).length > 0
      ? parsed.data.modelParameters
      : null;
  if (requestedParameters && parsed.data.model === null) {
    return NextResponse.json({ error: "model_parameters_require_model" }, { status: 400 });
  }

  const { db, taskCenter } = serverContext();
  // 参数先于准入校验：冲突整批不建任务，也不触发批准首尾帧之类的副作用。
  let appliedParameters: ReturnType<typeof appliedModelParameters> = [];
  if (requestedParameters && parsed.data.model !== null) {
    const checked = checkTrackModelParameters(
      db,
      projectId,
      parsed.data.model,
      requestedParameters,
    );
    if (!checked.ok) {
      return NextResponse.json(
        { error: "model_parameter_conflict", conflicts: checked.conflicts },
        { status: 422 },
      );
    }
    appliedParameters = checked.applied;
  }
  // 准入读的是媒体版本里的内容哈希：先把项目现有的资产图 / 分镜图补登记（幂等），
  // 历史项目或出图时没登记的图片也能当引用与首帧关键帧。
  try {
    ensureProjectProductionMediaVersions(db, projectId);
  } catch {
    // best-effort：补登记失败只会让准入按「无哈希」处理，不拦生成请求本身
  }
  const defaultModel = defaultModelRefForKind(db, projectId, "video");
  const rows = db
    .select({
      id: videoTracks.id,
      order: videoTracks.order,
      model: videoTracks.model,
      scriptEpisodeId: videoTracks.scriptEpisodeId,
      legacyScriptEpisodeId: storyboards.scriptEpisodeId,
    })
    .from(videoTracks)
    .leftJoin(
      storyboards,
      and(
        eq(storyboards.projectId, videoTracks.projectId),
        eq(storyboards.id, videoTracks.storyboardId),
      ),
    )
    .where(and(eq(videoTracks.projectId, projectId), inArray(videoTracks.id, parsed.data.trackIds)))
    .all();

  // 预检：任一选中轨都解析不出模型来源（请求 → 轨 → 全局视频默认）时直接回 409，
  // 不排一个注定空转的任务。
  if (rows.some((row) => !(parsed.data.model ?? row.model ?? defaultModel))) {
    return NextResponse.json({ error: "model_not_configured", kind: "video" }, { status: 409 });
  }

  const submission = emptyTaskSubmission();
  const failures: Array<{
    trackId: string;
    code: string;
    message: string;
    admission?: unknown;
  }> = [];
  assertTaskEntrypoint("video_generation", "page_route");
  // 批量前提：所有选中轨解析到同一个节点（同一任务类型 + 对象种类 + provider 种类），
  // 所以只解析一次；逐轨解析会重复两次场景读取并为每条轨多写一条审计事件。
  const workflowBinding = resolveProjectTaskBinding(db, projectId, {
    type: "video_generation",
    relatedObjectKind: "video_track",
    providerKind: "video",
  });
  const admitted = new Set<string>();
  const modelsByTrack = new Map<string, string | null>();
  // 策略是全局配置，一个请求内只读一次；自动模式下关键帧批准改用自动化身份留痕。
  const automatedKeyframeApproval = keyframeApprovalAutomated(db);
  for (const row of rows) {
    // 采用 / 批准分镜图或改挂接都发生在提示词生成之后，轨道参考会过期；准入前按分镜当前状态重算（幂等）。
    // 重算失败不拦请求，由随后的连续性准入给出权威结论。
    try {
      syncTrackReferences(db, projectId, row.id);
    } catch {
      // best-effort
    }
    const approval = approveTrackKeyframesForGeneration(db, {
      projectId,
      trackId: row.id,
      reviewerId: automatedKeyframeApproval ? AUTOMATION_ACTOR_ID : project.userId,
    });
    if (!approval.ok) {
      failures.push({ trackId: row.id, code: approval.code, message: approval.code });
      continue;
    }
    modelsByTrack.set(
      row.id,
      routeTrackVideoModel(db, {
        projectId,
        trackId: row.id,
        requestedModel: parsed.data.model,
        defaultModel: row.model ?? defaultModel,
        resolveDefaultWorkflowId: () => resolveComfyWorkflow(db, "video").id,
      }),
    );
    const admission = admitGenerationConsumer(db, {
      projectId,
      target: { kind: "video_track", videoTrackId: row.id },
      episodeId: row.scriptEpisodeId ?? row.legacyScriptEpisodeId,
      confirmed: parsed.data.confirmed,
      actor: parsed.data.confirmed ? project.userId : undefined,
      reason: parsed.data.confirmed ? "Confirmed from the video generation form." : undefined,
    });
    if (!admission.ok) {
      failures.push({ trackId: row.id, code: admission.code, message: admission.message });
      continue;
    }
    if (admission.value.decision !== "ready") {
      const code = admission.value.errorCode ?? "continuity_unavailable";
      failures.push({
        trackId: row.id,
        code,
        message: code,
        admission: admission.value,
      });
      continue;
    }
    admitted.add(row.id);
  }

  // 一次请求按整体准入：后面的轨被拒时，前面的轨也不建任务，避免半批提交。
  // submission 此时恒为空，返回它只为让客户端拿到统一形状。
  if (failures.length > 0)
    return NextResponse.json({ ...submission, failures, durationAdjustments: [] });

  // 时长按每条轨最终使用的模型夹进该模型的时长范围，不再让越界时长在 worker 里以 out_of_range 失败。
  const durationAdjustments = clampTracksDurationToModel(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    rows.flatMap((row) => {
      const limits = videoDurationLimits(db, projectId, modelsByTrack.get(row.id) ?? null);
      return limits ? [{ trackId: row.id, ...limits }] : [];
    }),
  );

  for (const row of rows) {
    if (!admitted.has(row.id)) continue;

    const result = taskCenter.createOrReuseActive({
      projectId,
      type: "video_generation",
      relatedObject: { kind: "video_track", id: row.id },
      model: modelsByTrack.get(row.id) ?? null,
      description: `Generate video for track #${row.order + 1}`,
      payload: {
        desc: { key: "track_video", params: { order: row.order + 1 } },
        ...workflowBinding,
        // 空列表不写键：没设参数的任务 payload 与改动前逐字节一致。
        ...(appliedParameters.length > 0 ? { modelParameters: appliedParameters } : {}),
      },
    });
    // 复用的活动任务已经走在自己的状态流上，别把它拽回 queue。
    if (!result.reused) {
      transitionTrackGeneration(
        db,
        { projectId, actor: "user", source: "api", operationId: newId("op") },
        row.id,
        "queue",
      );
    }
    addTaskSubmission(submission, result);
  }

  return NextResponse.json({ ...submission, failures, durationAdjustments });
}
