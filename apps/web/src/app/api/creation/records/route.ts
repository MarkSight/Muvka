/**
 * 「我的空间 · 记录」的读出口：当前用户私有创作空间里的全部生成，跨会话、新的在前。
 *
 * 数据通道：记录页 → 本模块 → `generationRequestCommands.listPrivateGenerationRecords`
 * （归属由私有范围行的 owner 推导，接口不接受客户端传的 userId）。
 * 边界：只读；不做 SSE、不触发任何生成。
 */
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { listPrivateGenerationRecords } from "@/lib/server/dataObjects/generationRequestCommands";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 记录页查询参数；`.strict()` 会拒绝未列出的 query 参数。
 *
 * `status` 是粗粒度分组（`active` = 排队与执行中，`failed` 含用户取消）；`limit` 上限 50、
 * 默认 30。
 */
const QuerySchema = z
  .object({
    status: z.enum(["all", "active", "succeeded", "failed"]).default("all"),
    q: z.string().max(200).optional(),
    cursor: z.string().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(30),
  })
  .strict();

/**
 * 列出私有空间里的生成记录。
 *
 * 鉴权与隔离：`currentUserId`，未登录 401 `unauthorized`；列表 owner 只按调用方自己的私有范围
 * 查询，别人的记录不可见。
 * 输入：query 由 `QuerySchema` 校验（`status` / `q` / `cursor` / `limit`）；因为 schema 是
 * `.strict()`，多带任何参数都会 400。
 * 输出：`{ items, nextCursor }`（`GenerationRecordPage`）；`nextCursor` 为 null 表示没有下一页；
 * 用户还没有私有范围时返回空页而不是错误。
 * 错误：401 `unauthorized`；400 `invalid_input`（query 不合法附 `fields`；游标无法解析时只有
 * `error`，没有 `fields`）。
 * 副作用：无，只读。
 */
export async function GET(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const url = new URL(req.url);
  const parsed = QuerySchema.safeParse(Object.fromEntries(url.searchParams));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const { db } = serverContext();
  const result = listPrivateGenerationRecords(db, userId, {
    status: parsed.data.status,
    query: parsed.data.q,
    cursor: parsed.data.cursor,
    limit: parsed.data.limit,
  });
  if (!result.ok) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  return NextResponse.json(result.page);
}
