/**
 * 项目级显式模型覆盖的读写入口（智能体面板「任务跟随面板选择」）。
 *
 * 数据通道：`AgentConversation` 的 ModelPicker → 本路由 → `projectModelOverride` →
 * `model_bindings` 的项目行（kind=text、slot=default、projectId 非空）→ `defaultModels` /
 * `llm.ts` 的默认解析在全局链之前消费。
 * 边界：目前只开放 text；行校验在写入时做（定义可见、连接在 owner 生效层已启用、模型合法），
 * 之后连接被停用不回写——解析与预检在各入队路由与 worker 那边兜底。
 * 不变量：覆盖是显式层——面板实时回显本路由的读结果，DELETE 一键回到全局链；
 *   项目删除时行随 `projectDeletion` 清理，连接删除保护把项目绑定计为引用。
 */

import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import {
  ProjectModelOverrideError,
  clearProjectModelOverride,
  projectModelOverride,
  setProjectModelOverride,
} from "@/lib/server/projectModelOverride";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import type { ModelKind } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

const OVERRIDE_KIND: ModelKind = "text";

/**
 * 读项目的文本模型覆盖。
 *
 * 鉴权与隔离：项目归属用户（`requireProject`），他人项目 404。
 * 成功返回 `{ override }`——null 表示没设过，面板与任务侧都继续走全局解析链。
 * 无副作用。
 */
export async function GET(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db } = serverContext();
  return NextResponse.json({ override: projectModelOverride(db, projectId, OVERRIDE_KIND) });
}

const PutBody = z
  .object({
    providerId: z.string().min(1).max(128),
    modelName: z.string().min(1).max(256),
  })
  .strict();

/**
 * 保存（或替换）项目的文本模型覆盖。
 *
 * 鉴权与隔离：项目归属用户。输入：body 为 `PutBody`（strict），kind 固定 text。
 * 成功返回 `{ ok: true }`；不可见/他人的 provider 404 `unknown_provider`；连接未启用
 * 400 `connection_not_enabled`；模型在这条连接上不合法 400 `model_not_available`。
 * 副作用：同 `(projectId, kind, slot)` 上一行就改 provider/模型，没有就新建；重复提交幂等。
 */
export async function PUT(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const parsed = PutBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  try {
    setProjectModelOverride(db, projectId, { kind: OVERRIDE_KIND, ...parsed.data });
  } catch (error) {
    if (error instanceof ProjectModelOverrideError) {
      const status = error.code === "unknown_provider" ? 404 : 400;
      return NextResponse.json({ error: error.code }, { status });
    }
    throw error;
  }
  return NextResponse.json({ ok: true });
}

/**
 * 清除项目的文本模型覆盖，之后该项目回到全局解析链。
 *
 * 鉴权与隔离：项目归属用户。成功返回 204 无 body；幂等，没设过也返回 204。
 */
export async function DELETE(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db } = serverContext();
  clearProjectModelOverride(db, projectId, OVERRIDE_KIND);
  return new NextResponse(null, { status: 204 });
}
