/**
 * 全局默认模型绑定入口：每个能力槽（`kind` + `slot`）一条默认模型记录。
 *
 * 数据通道：设置页模型选择器 → 本路由 → `upsertGlobalModelBinding` → `model_bindings` 的
 * `project_id IS NULL` 行；模型解析时由 `defaultModels` 消费。
 * 边界：本路由只管全局默认行（`projectId IS NULL`）。项目级显式覆盖（智能体面板选择）也是
 * `model_bindings` 的行，但归 `/api/projects/[projectId]/model-override` 与 `projectModelOverride`
 * 管，读写都固定带 projectId 条件，两条通道互不越界（2026-10-07「任务跟随面板选择」，
 * 见 docs/fixlog/2026-10-07-项目级模型覆盖.md）。
 * 不变量：全局行以 `projectId = NULL` 区分，读取与写入都固定带这个条件，不会碰项目行。
 */

import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { serverContext } from "@/lib/server/context";
import { upsertGlobalModelBinding } from "@/lib/server/dataObjects/systemConfigCommands";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { modelBindings } from "@muvka/db";
import { and, eq, isNull } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 列出全局模型绑定。
 *
 * 鉴权与隔离：系统管理员；只取 `projectId IS NULL` 的全局行，不泄露项目级绑定。
 * 成功返回 `{ bindings }`（直接是库行的形状）。
 * 错误：未登录 401；非管理员 403。
 * 副作用：无。
 */
export async function GET() {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { db } = serverContext();
  const bindings = db.select().from(modelBindings).where(isNull(modelBindings.projectId)).all();
  return NextResponse.json({ bindings });
}

/** PUT body：一次只写一个能力槽；`slot` 由前端按 kind 给（例如 text 的默认槽）。 */
const Body = z.object({
  kind: z.enum(["text", "image", "video", "tts", "transcription"]),
  slot: z.string().min(1),
  providerId: z.string().min(1),
  /** 模型名；ComfyUI 工作流用 `comfyui-image:<fileId>` / `comfyui-video:<fileId>` 形式。 */
  modelName: z.string().min(1),
});

/**
 * 写一个全局默认模型绑定。
 *
 * 鉴权与隔离：系统管理员；按 `(projectId IS NULL, kind, slot)` 定位，只动全局行。
 * 输入：body 为 `Body`；非法输入 400 `invalid_input` 带 `fields`。
 * 成功返回 `{ ok: true }`。
 * 错误：未登录 401；非管理员 403；非法输入 400。不校验 provider/模型是否存在，留给后续解析失败兜底。
 * 副作用：同键有行就改 provider/模型，没有就新建；调用方不用先查，重复提交幂等。
 */
export async function PUT(req: Request) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  upsertGlobalModelBinding(db, parsed.data);
  return NextResponse.json({ ok: true });
}
