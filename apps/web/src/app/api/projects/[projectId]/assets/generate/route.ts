/**
 * 批量图像生成入口：给一批资产与衍生资产排队图片任务。
 *
 * 数据通道：资产库多选与画布 → 本路由 → 连续性准入（`admitGenerationConsumer`）→ `taskCenter` →
 * `asset_image_generation` / `derived_asset_generation` worker。
 * 隔离：`requireProject`；资产与衍生资产都按 `projectId` 读，有一个 id 不属于项目就整批 404。
 * 不变量：
 *   1. 整批目标先逐个过完准入再建任何任务；准入失败的目标进响应 `failures`（带资产名），其余照常建任务，
 *      全部不可生成才整批 409（失败体附完整 `failures`）；类型不支持仍整批 400；
 *   2. 没有启用的图像模型时直接 409，不建注定失败的任务；
 *   3. 任务命中复用时不动生成状态，免得把正在跑的状态打回 `queue`。
 * 被 `apps/web/src/lib/server/taskCreationPolicy.test.ts` 按源码文本扫描：本文件必须保留
 * `createOrReuseActive` 与 `assertTaskEntrypoint` 的调用。
 */

import type { AssetGenerationPlan } from "@/lib/server/assetGenerationPolicy";
import { serverContext } from "@/lib/server/context";
import { admitGenerationConsumer } from "@/lib/server/continuityGenerationConsumers";
import { transitionAssetGeneration } from "@/lib/server/dataObjects/generationStateTransitions";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import {
  countAssetImageReferences,
  routeImageModelByReferenceCount,
} from "@/lib/server/storyboardImageModelRouting";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { imageModelReferenceLimit } from "@/lib/server/workers";
import { assets, derivedAssets } from "@muvka/db";
import { newId } from "@muvka/shared";
import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z
  .object({
    /** 基础资产 id 列表；与 `derivedAssetIds` 一起构成这批目标。 */
    assetIds: z.array(z.string()).default([]),
    /** 衍生资产 id 列表。 */
    derivedAssetIds: z.array(z.string()).default([]),
    /** 本次用的图像模型 ref；null 表示用项目默认。 */
    model: z.string().nullable().default(null),
    // "regenerate"：派发前先按标准服务授权一条新提示词再派发
    // （见 docs/designs/2026-09-05-提示词生成与媒体生成原子化.md）。默认 "reuse" 就是派发当前
    // 已存的提示词，让还没传这个字段的调用方行为不变。
    promptMode: z.enum(["reuse", "regenerate"]).default("reuse"),
    /** 身份策略：保留或替换角色身份；缺省由连续性准入自己判。 */
    generationMode: z.enum(["preserve_identity", "replace_identity"]).optional(),
    /** 调用方上次看到的选中候选；与现状不一致时可挡住覆盖。 */
    expectedSelectedCandidateId: z.string().trim().min(1).nullable().optional(),
    /** 用户在连续性确认框里确认过；确认人取项目所有者。 */
    confirmed: z.boolean().optional(),
  })
  .strict();

/** 一个已通过基础校验的生成目标；`type` 取自资产行，衍生资产取它的基础资产行。 */
type GenerationTarget = {
  kind: "asset" | "derived_asset";
  id: string;
  name: string;
  type: "character" | "scene" | "prop";
};
/** 过了连续性准入、带上身份计划的目标。 */
type AdmittedTarget = GenerationTarget & { plan: AssetGenerationPlan };

/** 单个目标的准入失败；`name` 是资产名，客户端据此点名，文案仍由客户端按 `code` 与语言组句。 */
type AdmissionFailure = {
  assetId?: string;
  derivedAssetId?: string;
  targetId: string;
  name: string;
  code: string;
  error: string;
  message: string;
  details?: unknown;
  confirmation?: unknown;
};

/** 准入失败的统一响应：`error` 与 `code` 同值（老客户端只读 `error`）；`invalid_asset_type` 400，其余 409。 */
function admissionResponse(code: string, message: string, targetId?: string) {
  const status = code === "invalid_asset_type" ? 400 : 409;
  return NextResponse.json(
    { error: code, code, message, ...(targetId ? { targetId } : {}) },
    { status },
  );
}

/**
 * 给一批资产与衍生资产排队图像生成任务。
 *
 * 鉴权与隔离：`requireProject`；请求里每个 id 都必须能在本项目查到，缺一个就整批 404。
 * 输入：body 由 `Body` 校验（`.strict()`，未知字段直接 400）。
 * 成功：直接返回 `TaskSubmissionResponse`（`taskIds` / `createdTaskIds` / `reusedTaskIds` /
 * `deduped`），没有外层包装。
 * 错误：body 不合法 400 `invalid_input`（带 `fields`）；id 不属于项目 404 `not_found`；资产类型不支持
 * 出图 400 `invalid_asset_type`；连续性准入逐目标分流，全部未通过才 409，code 取
 * `identityPolicyFailure` / `errorCode` / `continuity_unavailable`；没有启用的图像模型 409
 * `model_not_configured`；studio 家族下引用数放不进任何档位 / 显式模型容量不符 409
 * `too_many_references` / `reference_count_mismatch`（带 `referenceCount`、`max`，无中文文案）；
 * 目标模型定义里没有参考位（个人连接的图片模型恒为文生图）而该目标必需参考图 409
 * `reference_mode_not_declared`（带 `referenceCount`、`max: 0`，同样由客户端组句）。
 * 副作用与幂等：每个目标写一行任务；去重键是「项目 + type + model + 关联对象 + payload 排序 JSON」
 * 全等的活动任务，命中复用时不改生成状态，重复提交不会重复出图。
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

  const { db, taskCenter } = serverContext();
  const requestedAssetIds = [...new Set(parsed.data.assetIds)];
  const requestedDerivedIds = [...new Set(parsed.data.derivedAssetIds)];
  const assetRows =
    requestedAssetIds.length === 0
      ? []
      : db
          .select()
          .from(assets)
          .where(and(eq(assets.projectId, projectId), inArray(assets.id, requestedAssetIds)))
          .all();
  const derivedRows =
    requestedDerivedIds.length === 0
      ? []
      : db
          .select()
          .from(derivedAssets)
          .where(
            and(
              eq(derivedAssets.projectId, projectId),
              inArray(derivedAssets.id, requestedDerivedIds),
            ),
          )
          .all();
  if (
    assetRows.length !== requestedAssetIds.length ||
    derivedRows.length !== requestedDerivedIds.length
  ) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const baseIds = [...new Set(derivedRows.map((row) => row.baseAssetId))];
  const derivedBases =
    baseIds.length === 0
      ? []
      : db
          .select()
          .from(assets)
          .where(and(eq(assets.projectId, projectId), inArray(assets.id, baseIds)))
          .all();
  const baseById = new Map(derivedBases.map((row) => [row.id, row]));
  const targets: GenerationTarget[] = [];
  for (const row of assetRows) {
    if (row.type !== "character" && row.type !== "scene" && row.type !== "prop") {
      return admissionResponse(
        "invalid_asset_type",
        `asset ${row.id} cannot generate an image`,
        row.id,
      );
    }
    targets.push({
      kind: "asset",
      id: row.id,
      name: row.name,
      type: row.type,
    });
  }
  for (const row of derivedRows) {
    const base = baseById.get(row.baseAssetId);
    if (!base || (base.type !== "character" && base.type !== "scene" && base.type !== "prop")) {
      return admissionResponse(
        "invalid_asset_type",
        `derived asset ${row.id} has no supported base asset`,
        row.id,
      );
    }
    targets.push({
      kind: "derived_asset",
      id: row.id,
      name: row.name,
      type: base.type,
    });
  }

  // 逐目标过准入：通过的照常建任务，不通过的进 `failures`（带资产名，供客户端点名提示）；
  // 全部不通过才 409，失败体沿用首个失败的字段并附带完整 `failures`。
  const admitted: AdmittedTarget[] = [];
  const failures: AdmissionFailure[] = [];
  for (const target of targets) {
    const continuity = admitGenerationConsumer(db, {
      projectId,
      target:
        target.kind === "asset"
          ? {
              kind: "asset",
              assetId: target.id,
              requestedMode: parsed.data.generationMode,
              expectedSelectedCandidateId: parsed.data.expectedSelectedCandidateId,
            }
          : {
              kind: "derived_asset",
              derivedAssetId: target.id,
              requestedMode: parsed.data.generationMode,
              expectedSelectedCandidateId: parsed.data.expectedSelectedCandidateId,
            },
      confirmed: parsed.data.confirmed,
      actor: parsed.data.confirmed ? project.userId : undefined,
      reason: parsed.data.confirmed ? "Confirmed from the asset generation form." : undefined,
    });
    if (!continuity.ok || continuity.value.decision !== "ready") {
      const identityPolicyFailure =
        continuity.ok && typeof continuity.value.details.identityPolicyFailure === "string"
          ? continuity.value.details.identityPolicyFailure
          : null;
      const code = continuity.ok
        ? continuity.value.decision === "requires_confirmation"
          ? "continuity_confirmation_required"
          : (identityPolicyFailure ?? continuity.value.errorCode ?? "continuity_unavailable")
        : continuity.code;
      failures.push({
        ...(target.kind === "asset" ? { assetId: target.id } : { derivedAssetId: target.id }),
        targetId: target.id,
        name: target.name,
        code,
        error: code,
        message: continuity.ok ? code : continuity.message,
        ...(continuity.ok
          ? { details: continuity.value.details, confirmation: continuity.value.confirmation }
          : {}),
      });
      continue;
    }
    if (!continuity.value.identityPlan) {
      failures.push({
        ...(target.kind === "asset" ? { assetId: target.id } : { derivedAssetId: target.id }),
        targetId: target.id,
        name: target.name,
        code: "continuity_unavailable",
        error: "continuity_unavailable",
        message: "Identity plan was not admitted",
      });
      continue;
    }
    admitted.push({ ...target, plan: continuity.value.identityPlan });
  }
  if (admitted.length === 0 && failures.length > 0) {
    const first = failures[0] as AdmissionFailure;
    return NextResponse.json({ ...first, failures }, { status: 409 });
  }

  const defaultModel = parsed.data.model ? null : defaultModelRefForKind(db, projectId, "image");
  // 预检：没有启用的图像 provider 就别建注定空转失败的任务，先让用户去配模型。
  if (!parsed.data.model && !defaultModel) {
    return NextResponse.json({ error: "model_not_configured", kind: "image" }, { status: 409 });
  }
  // 与分镜入口同一套引用数路由：带身份参考的重生成不能落到 0 参考的文生图档。
  // 资产入口保持整批准入语义：任一目标放不下就整批 409，不留下半批在跑。
  // studio 之外的模型（个人连接、内置云模型）按定义声明的参考位再判一次：声明 0 个参考位的模型
  // 无法承载身份参考，必须在这里拒绝，而不是建出必然失败的 worker 任务（2026-10-12 图片参考容量准入）。
  const modelByTarget = new Map<string, string>();
  for (const target of admitted) {
    const route = routeImageModelByReferenceCount({
      requestedModel: parsed.data.model,
      defaultModel,
      refCount: countAssetImageReferences(target.plan),
      declaredReferences: (modelRef) => imageModelReferenceLimit(db, projectId, modelRef),
    });
    if (!route.ok) {
      return NextResponse.json(
        {
          error: route.code,
          code: route.code,
          targetId: target.id,
          ...(route.referenceCount === undefined ? {} : { referenceCount: route.referenceCount }),
          ...(route.max === undefined ? {} : { max: route.max }),
        },
        { status: 409 },
      );
    }
    modelByTarget.set(`${target.kind}:${target.id}`, route.model);
  }
  const submission = emptyTaskSubmission();

  const admittedAssets = admitted.filter((target) => target.kind === "asset");
  if (admittedAssets.length > 0) {
    assertTaskEntrypoint("asset_image_generation", "page_route");
    for (const row of admittedAssets) {
      const model = modelByTarget.get(`asset:${row.id}`) as string;
      const result = taskCenter.createOrReuseActive({
        projectId,
        type: "asset_image_generation",
        relatedObject: { kind: "asset", id: row.id },
        model,
        description: `Generate image: ${row.name}`,
        payload: {
          promptMode: parsed.data.promptMode,
          assetGenerationPlan: row.plan,
          desc: { key: "asset_image", params: { name: row.name } },
        },
      });
      if (!result.reused) {
        transitionAssetGeneration(
          db,
          { projectId, actor: "user", source: "api", operationId: newId("op") },
          { kind: "asset", id: row.id },
          "queue",
        );
      }
      addTaskSubmission(submission, result);
    }
  }

  const admittedDerived = admitted.filter((target) => target.kind === "derived_asset");
  if (admittedDerived.length > 0) {
    assertTaskEntrypoint("derived_asset_generation", "page_route");
    for (const row of admittedDerived) {
      const model = modelByTarget.get(`derived_asset:${row.id}`) as string;
      const result = taskCenter.createOrReuseActive({
        projectId,
        type: "derived_asset_generation",
        relatedObject: { kind: "derived_asset", id: row.id },
        model,
        description: `Generate derived image: ${row.name}`,
        payload: {
          promptMode: parsed.data.promptMode,
          assetGenerationPlan: row.plan,
          desc: { key: "derived_image", params: { name: row.name } },
        },
      });
      if (!result.reused) {
        transitionAssetGeneration(
          db,
          { projectId, actor: "user", source: "api", operationId: newId("op") },
          { kind: "derived_asset", id: row.id },
          "queue",
        );
      }
      addTaskSubmission(submission, result);
    }
  }

  return NextResponse.json(failures.length > 0 ? { ...submission, failures } : submission);
}
