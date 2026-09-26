/**
 * 审阅批注的读写入口：按目标筛选列表、新建一条、改状态。
 *
 * 数据通道：分镜表/轨道面板 → 本路由 → `dataObjects/reviewAnnotationCommands`（批注行的唯一写者）。
 * 边界：本层只做参数形状与目标归属的校验；批注内容不解析、不改写。
 * 不变量：批注必须挂在一个属于本项目的目标上（分镜或视频轨），目标不在本项目时按 `invalid_relation` 拒绝。
 * 鉴权与隔离：`requireProject`，命令层再用同一个 `projectId` 过滤与校验目标归属。
 */
import { serverContext } from "@/lib/server/context";
import {
  REVIEW_ANNOTATION_BODY_MAX_LENGTH,
  REVIEW_ANNOTATION_STATUSES,
  REVIEW_ANNOTATION_TARGET_KINDS,
  createReviewAnnotation,
  listReviewAnnotations,
  setReviewAnnotationStatus,
} from "@/lib/server/dataObjects/reviewAnnotationCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { newId } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string }> };
/** 批注可挂的目标类别，取值来自命令层常量（分镜、视频轨）。 */
const TargetKind = z.enum(REVIEW_ANNOTATION_TARGET_KINDS);
/** 批注状态；目前只有未处理与已解决两种。 */
const Status = z.enum(REVIEW_ANNOTATION_STATUSES);
/** 新建批注体；`snapshotVersion` 为 null 表示不绑定某个修订版本。 */
const CreateBody = z.object({
  targetKind: TargetKind,
  targetId: z.string().trim().min(1),
  body: z.string().trim().min(1).max(REVIEW_ANNOTATION_BODY_MAX_LENGTH),
  snapshotVersion: z.number().int().nonnegative().nullable().optional(),
});
/** 改状态体：按批注 id 直接覆盖状态，没有版本校验。 */
const PatchBody = z.object({
  annotationId: z.string().trim().min(1),
  status: Status,
});

/** 命令层错误码到 HTTP 状态：只有 `not_found` 与 `invalid_relation` 有专属状态，其余 400。 */
function statusFor(code: string) {
  if (code === "not_found") return 404;
  if (code === "invalid_relation") return 409;
  return 400;
}

/**
 * 列出批注，可按目标与状态筛选。
 *
 * 输入：query `targetKind` / `targetId` / `status`，都可省；前两者必须同时给或同时不给，只给一个按
 * 400 拒绝（避免筛到跨目标的混合结果）。
 * 输出：`{annotations}`，按创建时间与 id 倒序。
 * 错误：404 `not_found`；400 `invalid_input`（枚举外取值或只给了半个目标）；409 `invalid_relation`
 * （指定了目标，但该目标不属于本项目）。
 * 副作用：无。
 */
export async function GET(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const url = new URL(req.url);
  const targetKind = url.searchParams.get("targetKind");
  const targetId = url.searchParams.get("targetId");
  const status = url.searchParams.get("status");
  const parsed = z
    .object({
      targetKind: TargetKind.optional(),
      targetId: z.string().trim().min(1).optional(),
      status: Status.optional(),
    })
    .refine((value) => Boolean(value.targetKind) === Boolean(value.targetId))
    .safeParse({
      ...(targetKind === null ? {} : { targetKind }),
      ...(targetId === null ? {} : { targetId }),
      ...(status === null ? {} : { status }),
    });
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const result = listReviewAnnotations(
    serverContext().db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    parsed.data,
  );
  return result.ok
    ? NextResponse.json({ annotations: result.value })
    : NextResponse.json({ error: result.code }, { status: statusFor(result.code) });
}

/**
 * 新建一条批注。
 *
 * 输入：body 为上方 `CreateBody`；`body` 上限 `REVIEW_ANNOTATION_BODY_MAX_LENGTH`（10000 字符），
 * 两侧空白会被去掉。
 * 输出：201 加 `{annotation}`，是刚写入的那一行（id 与时间戳都由命令层生成）。
 * 错误：404 `not_found`；400 `invalid_input`；409 `invalid_relation`（目标分镜/轨道不属于本项目）。
 * 副作用：插入一行批注，状态固定为 `open`；不建任务、不通知 worker。
 * 幂等：没有幂等键——同一目标重复提交会各留一条批注，去重交给前端。
 */
export async function POST(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const parsed = CreateBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const result = createReviewAnnotation(
    serverContext().db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    parsed.data,
  );
  return result.ok
    ? NextResponse.json({ annotation: result.value }, { status: 201 })
    : NextResponse.json({ error: result.code }, { status: statusFor(result.code) });
}

/**
 * 改一条批注的状态。
 *
 * 输入：body 为上方 `PatchBody`。
 * 输出：`{annotation, reused}`；`reused` 为 true 表示状态本来就是目标值，本次没有写库。
 * 错误：404 `not_found`（批注不存在或不属于本项目）；409 `invalid_relation`（批注挂的目标已不在本项目）；
 * 400 `invalid_input`。
 * 副作用：只改这一行的 `status` 与 `updatedAt`；不删批注。
 * 幂等：按「批注 id + 目标状态」；状态相同即空操作并返回 `reused`。
 */
export async function PATCH(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const parsed = PatchBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const result = setReviewAnnotationStatus(
    serverContext().db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    parsed.data.annotationId,
    parsed.data.status,
  );
  return result.ok
    ? NextResponse.json({ annotation: result.value, reused: result.reused ?? false })
    : NextResponse.json({ error: result.code }, { status: statusFor(result.code) });
}
