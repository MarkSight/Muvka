/**
 * 项目术语搜索 / 替换预览：只读，返回每个对象的命中、上下文、`sourceHash` 与阻塞 / 警告标记。
 *
 * 数据通道：术语替换对话框 → 本路由 → `searchProjectText`（各对象表与任务中心只读）。
 * 鉴权与隔离：`requireProject`，不可见一律 404；输入 `zod.strict()`。
 * 错误：400 `invalid_input`；422 `replace_too_many_matches` / `replace_noop`（给了 `replace` 且与 `find` 相同）。
 * 副作用：无。
 * @see docs/designs/2026-11-05-书稿导入与术语替换.md D-613 / D-617
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { REPLACEABLE_TEXT_FIELDS } from "@/lib/server/projectTextFields";
import { isNoopReplacement } from "@/lib/server/projectTextMatch";
import {
  type TextGroup,
  TextReplaceError,
  searchProjectText,
} from "@/lib/server/projectTextSearch";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

const GROUPS = new Set<string>(REPLACEABLE_TEXT_FIELDS.map((spec) => spec.group));

const Body = z
  .object({
    find: z.string().min(1).max(200),
    replace: z.string().max(200).optional(),
    options: z
      .object({
        caseSensitive: z.boolean().default(true),
        wholeWord: z.boolean().default(false),
        groups: z
          .array(z.string().refine((group) => GROUPS.has(group)))
          .max(GROUPS.size)
          .optional(),
      })
      .strict()
      .prefault({}),
  })
  .strict();

export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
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
  const { find, replace, options } = parsed.data;
  if (replace !== undefined && isNoopReplacement(find, replace)) {
    return NextResponse.json({ error: "replace_noop" }, { status: 422 });
  }
  try {
    const result = searchProjectText(serverContext().db, projectId, {
      find,
      options: { caseSensitive: options.caseSensitive, wholeWord: options.wholeWord },
      groups: options.groups as TextGroup[] | undefined,
    });
    return NextResponse.json({ items: result.items, totals: result.totals });
  } catch (error) {
    if (error instanceof TextReplaceError) {
      return NextResponse.json({ error: error.code, details: error.details }, { status: 422 });
    }
    throw error;
  }
}
