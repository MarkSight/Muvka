/**
 * 项目术语批量替换：应用一次替换，以及列出最近的替换批次。
 *
 * 数据通道：术语替换对话框 → 本路由 → `applyProjectTextReplacement` / `listProjectTextReplacements`；
 * 字段写入全部由命令层委托既有领域命令，批次记录追加进版本记录。
 * 鉴权与隔离：`requireProject`，不可见一律 404；输入 `zod.strict()`，错误体 `{ error, details? }`，不透出内部异常。
 * 不变量：替换属高危，必须显式 `confirmDestructive: true`，否则 400 `confirmation_required`。
 * 错误：400 `invalid_input` / `confirmation_required`；409 `replace_source_changed` / `replace_targets_busy` /
 * `replace_target_blocked`；422 `replace_no_selection` / `replace_noop` / `replace_target_rejected` /
 * `replace_batch_too_large`。
 * 副作用：写各对象字段与一条批次记录；成功后推送各命令上报的项目变更。
 * @see docs/designs/2026-11-05-书稿导入与术语替换.md D-614 / D-617
 */
import { serverContext } from "@/lib/server/context";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import {
  applyProjectTextReplacement,
  listProjectTextReplacements,
} from "@/lib/server/dataObjects/projectTextReplace";
import { requireProject } from "@/lib/server/guard";
import { publishProjectChanges } from "@/lib/server/projectChangeEvents";
import { TextReplaceError, type TextReplaceErrorCode } from "@/lib/server/projectTextSearch";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { newId } from "@muvka/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string }> };

/** 冲突类失败（预览之后内容变了、对象忙碌、被阻塞）按 409，其余按 422。 */
const CONFLICT_CODES = new Set<TextReplaceErrorCode>([
  "replace_source_changed",
  "replace_targets_busy",
  "replace_target_blocked",
]);

const PathSegment = z.union([z.string(), z.number().int().nonnegative()]);
const Ref = z
  .object({
    objectKind: z.string().min(1),
    objectId: z.string().min(1),
    fieldId: z.string().min(1),
    path: z.array(PathSegment).max(32).optional(),
  })
  .strict();
const Selection = z
  .object({
    objectKind: z.string().min(1),
    objectId: z.string().min(1),
    sourceHash: z.string().min(1),
    fields: z
      .array(
        z
          .object({
            ref: Ref,
            matchIndexes: z.union([
              z.literal("all"),
              z.array(z.number().int().nonnegative()).max(5000),
            ]),
          })
          .strict(),
      )
      .min(1)
      .max(5000),
  })
  .strict();
const Body = z
  .object({
    find: z.string().min(1).max(200),
    replace: z.string().max(200),
    options: z
      .object({
        caseSensitive: z.boolean().default(true),
        wholeWord: z.boolean().default(false),
      })
      .strict()
      .prefault({}),
    selections: z.array(Selection).max(2000),
    confirmDestructive: z.boolean().optional(),
  })
  .strict();

/** 最近的替换批次（新的在前）；不含被替换字段的原文。 */
export async function GET(_req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  return NextResponse.json({ batches: listProjectTextReplacements(serverContext().db, projectId) });
}

/** 应用一次替换：全有或全无，成功返回批次号、对象与匹配数、下游影响报告。 */
export async function POST(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", details: parsed.error.flatten() },
      { status: 400 },
    );
  }
  if (parsed.data.confirmDestructive !== true) {
    return NextResponse.json({ error: "confirmation_required" }, { status: 400 });
  }
  const { find, replace, options, selections } = parsed.data;
  try {
    const result = applyProjectTextReplacement(
      serverContext().db,
      { projectId, actor: "user", source: "api", operationId: newId("op") },
      { find, replace, options, selections },
    );
    if (!result.ok) {
      return NextResponse.json(
        { error: result.code, details: result.details },
        { status: domainErrorStatus(result.code) },
      );
    }
    publishProjectChanges({ projectId, changes: result.changes });
    return NextResponse.json(result.value);
  } catch (error) {
    if (error instanceof TextReplaceError) {
      return NextResponse.json(
        { error: error.code, details: error.details },
        { status: CONFLICT_CODES.has(error.code) ? 409 : 422 },
      );
    }
    throw error;
  }
}
