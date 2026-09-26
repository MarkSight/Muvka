/**
 * 单集连续性的读写入口：策略/执行档位的更新、角色视觉绑定的增删，以及它们的读取投影。
 *
 * 数据通道：制作页连续性面板 → 本路由 → `dataObjects/continuityCommands`（`episodeCharacterBindings`
 * 与剧集行的连续性列，是该聚合的唯一命令 owner）。
 * 边界：本路由不写业务表，只建 `OperationContext`、校验 body 并把领域错误码翻成 HTTP 状态。
 * 不变量：更新必须带 `expectedVersion`（乐观并发），不一致返回 409；删除不存在的绑定算成功（幂等）。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 *   连续性绑定的写入必须留在 `continuityCommands`，本文件不得直接写表。
 */
import { serverContext } from "@/lib/server/context";
import {
  EpisodeCharacterBindingInputSchema,
  deleteEpisodeCharacterBinding,
  getEpisodeContinuity,
  updateEpisodeContinuity,
  upsertEpisodeCharacterBinding,
} from "@/lib/server/dataObjects/continuityCommands";
import { type OperationContext, createOperationContext } from "@/lib/server/dataObjects/contracts";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { ContinuityEnforcement, ContinuityPolicy } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; episodeId: string }> };

/**
 * 更新请求体：`policy`/`enforcement` 至少给一个（refine 保证），`expectedVersion` 必填且非负，
 * 用来挡并发覆盖。多余字段被 `strict` 拒绝。
 */
const UpdateBody = z
  .object({
    policy: ContinuityPolicy.optional(),
    enforcement: ContinuityEnforcement.optional(),
    expectedVersion: z.number().int().nonnegative(),
  })
  .strict()
  .refine((input) => input.policy !== undefined || input.enforcement !== undefined, {
    message: "policy or enforcement is required",
  });

/** 绑定请求体：剧集 id 从路径取，因此从共享 schema 里去掉 `scriptEpisodeId`。 */
const BindingBody = EpisodeCharacterBindingInputSchema.omit({ scriptEpisodeId: true });

/** 删除绑定只需要角色资产 id，其余字段由路径与命令层决定。 */
const DeleteBindingBody = EpisodeCharacterBindingInputSchema.pick({
  characterAssetId: true,
});

/**
 * 构造命令层上下文。`operationId` 每次唯一，便于审计串起一次面板操作；
 * `expectedVersion` 只在调用方给出时才放进上下文（读取路径不带版本检查）。
 */
function context(projectId: string, episodeId: string, expectedVersion?: number): OperationContext {
  return createOperationContext({
    projectId,
    actor: "user",
    source: "api",
    operationId: `episode-continuity-${episodeId}-${crypto.randomUUID()}`,
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
  });
}

/** 把命令层的领域失败按 {@link domainErrorStatus} 的固定映射翻成响应，message 原样透出。 */
function failureResponse(result: {
  code: Parameters<typeof domainErrorStatus>[0];
  message: string;
}) {
  return NextResponse.json(
    { error: result.code, message: result.message },
    { status: domainErrorStatus(result.code) },
  );
}

/** 项目归属闸门；抽出来是为了让四个 handler 的鉴权写法一致（失败一律 404）。 */
async function authorize(projectId: string) {
  return requireProject(projectId);
}

/**
 * 读某集的连续性策略、执行档位与规范化后的绑定集合。
 *
 * 鉴权：`requireProject`，不可见即 404；命令层再按项目校验剧集。
 * 输出：`{ continuity, version }`；`version` 是剧集行的乐观并发版本号。
 * 错误：400 `invalid_input`、404 `not_found`、500 `operation_failed`（库里存的策略解析不了）。
 */
export async function GET(_req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  if (!(await authorize(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const { db } = serverContext();
  const result = getEpisodeContinuity(db, context(projectId, episodeId), episodeId);
  if (!result.ok) return failureResponse(result);
  return NextResponse.json({ continuity: result.value, version: result.version });
}

/**
 * 更新单集的连续性策略与执行档位。
 *
 * 鉴权：`requireProject`；命令层再校验剧集归属并按 `expectedVersion` 做 compare-and-set。
 * 输入：`UpdateBody`。输出：`{ continuity, version, reused }`；两个字段都没变时 `reused: true`，
 * 不写库也不涨版本。
 * 错误：400 `invalid_input`、404 `not_found`、409 `version_conflict`（版本不一致，可重试）、
 * 500 `operation_failed`。
 */
export async function PATCH(req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  if (!(await authorize(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const parsed = UpdateBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const result = updateEpisodeContinuity(
    db,
    context(projectId, episodeId, parsed.data.expectedVersion),
    {
      scriptEpisodeId: episodeId,
      policy: parsed.data.policy,
      enforcement: parsed.data.enforcement,
    },
  );
  if (!result.ok) return failureResponse(result);
  return NextResponse.json({
    continuity: result.value,
    version: result.version,
    reused: result.reused,
  });
}

/**
 * 写入一条剧集角色绑定（同「剧集 + 角色」只有一行，重复命令原地更新）。
 *
 * 鉴权：`requireProject`；命令层校验剧集、角色资产与绑定目标同属本项目——基础角色只能绑自己，
 * 衍生资产必须由该角色派生（跨角色借用返回 `invalid_relation`）。
 * 输入：`BindingBody`（`boundAssetKind` 决定 `boundAssetId` 指向哪张表）。
 * 输出：`{ binding, reused }`；`reused` 表示命令没产生新行。
 * 错误：400 `invalid_input`/`invalid_relation`、404 `not_found`、409 `already_exists`。
 */
export async function POST(req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  if (!(await authorize(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const parsed = BindingBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const result = upsertEpisodeCharacterBinding(db, context(projectId, episodeId), {
    scriptEpisodeId: episodeId,
    ...parsed.data,
  });
  if (!result.ok) return failureResponse(result);
  return NextResponse.json({ binding: result.value, reused: result.reused });
}

/**
 * 删除一条剧集角色绑定。
 *
 * 鉴权：`requireProject`；命令层校验剧集归属，删除条件带 `projectId`。
 * 输入：`DeleteBindingBody`。输出：`{ count, reused }`；绑定本来就不存在时 `count: 0` 且算成功
 * （幂等），删不存在的绑定不是错误。
 * 错误：400 `invalid_input`/`invalid_relation`、404 `not_found`。
 */
export async function DELETE(req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  if (!(await authorize(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const parsed = DeleteBindingBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const result = deleteEpisodeCharacterBinding(db, context(projectId, episodeId), {
    scriptEpisodeId: episodeId,
    characterAssetId: parsed.data.characterAssetId,
  });
  if (!result.ok) return failureResponse(result);
  return NextResponse.json({ count: result.value.count, reused: result.reused });
}
