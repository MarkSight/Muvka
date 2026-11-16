/**
 * 项目级脚本工作区（骨架、策略、剪辑计划三类文档）的读写出口。
 *
 * 数据通道：制作页脚本文档面板 → 本模块 → `documentCommands.saveScriptWorkspace`（写 `scriptWorkspaces`
 * 并在覆盖前把旧内容追加到 `versionSnapshots`）；版本历史由同级的 `versions/route.ts` 提供。
 * 不变量：`kind` 只认 `skeleton` / `strategy` / `clip_plan` / `branch_graph`（分支图的 JSON 文本），四类共用一张表、按 `projectId + kind` 唯一；
 * 其它 kind 一律 400，不落库。
 */
import { serverContext } from "@/lib/server/context";
import { type OperationContext, createOperationContext } from "@/lib/server/dataObjects/contracts";
import { saveScriptWorkspace } from "@/lib/server/dataObjects/documentCommands";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { scriptWorkspaces } from "@muvka/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/** 允许的工作区种类；与表里 `kind` 列的取值域一致。 */
const SCRIPT_KINDS = new Set(["skeleton", "strategy", "clip_plan", "branch_graph"]);

/** 四类工作区同表存放，按 `kind` 分派；不认识的 kind 返回 null，由调用方回 400。 */
function tableFor(kind: string) {
  if (SCRIPT_KINDS.has(kind)) return scriptWorkspaces;
  return null;
}

type Params = { params: Promise<{ projectId: string; kind: string }> };

/**
 * 读一个项目工作区。
 *
 * 鉴权与隔离：`requireProject`；行按 `projectId + kind` 查，别家项目的同 kind 文档不可见。
 * 输入：路径参数 `kind`。
 * 输出：`{ workspace }`；`workspace` 为 null 表示该项目这个 kind 还没有保存过（不是错误）。
 * 错误：项目不可见 404 `not_found`；未知 kind 400 `unknown_workspace`。
 * 副作用：无。
 */
export async function GET(_req: Request, ctx: Params) {
  const { projectId, kind } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const table = tableFor(kind);
  if (!table) return NextResponse.json({ error: "unknown_workspace" }, { status: 400 });

  const { db } = serverContext();
  const row = db
    .select()
    .from(table)
    .where(and(eq(table.projectId, projectId), eq(table.kind, kind)))
    .get();
  return NextResponse.json({ workspace: row ?? null });
}

const PutBody = z.object({
  content: z.string(),
  structured: z.record(z.string(), z.unknown()).optional(),
  /** 版本说明，只进快照记录，不参与内容比较。 */
  note: z.string().default(""),
  /** 客户端读到的版本号；带旧值时并发改动会被 `version_conflict` 挡住，省略则不做乐观锁检查。 */
  expectedVersion: z.number().int().nonnegative().optional(),
});

/**
 * 保存一个项目工作区。
 *
 * 鉴权与隔离：`requireProject`；写入上下文带 `projectId`，命令层再查一次项目是否存在。
 * 输入：body 为 `PutBody`（本文件内定义，不导出）。
 * 输出：`{ workspace, version, reused }`。首次保存写 `version = 0`；`reused: true` 表示内容与
 * `structured` 都没变，命令层直接复用现有行，不递增版本、不写快照。
 * 错误：项目不可见或项目行已消失时 404 `not_found`；400 `invalid_input`（body 不合法，附 `fields`；
 * 或命令层的领域错误）；409 `version_conflict`（`expectedVersion` 与库中版本不一致，响应带 `message`
 * 与 `details.currentVersion`）；500 `operation_failed`。状态码由 `domainErrorStatus` 统一映射。
 * 副作用：插入或更新 `scriptWorkspaces` 一行并在覆盖前追加一条 `versionSnapshots`；不建任务。
 */
export async function PUT(req: Request, ctx: Params) {
  const { projectId, kind } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (!tableFor(kind)) return NextResponse.json({ error: "unknown_workspace" }, { status: 400 });

  const parsed = PutBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const context: OperationContext = createOperationContext({
    projectId,
    actor: "user",
    source: "api",
    operationId: `put-workspace-${kind}-${crypto.randomUUID()}`,
    ...(parsed.data.expectedVersion === undefined
      ? {}
      : { expectedVersion: parsed.data.expectedVersion }),
  });
  const result = saveScriptWorkspace(db, context, {
    kind,
    content: parsed.data.content,
    ...(parsed.data.structured ? { structured: parsed.data.structured } : {}),
    note: parsed.data.note,
  });
  if (!result.ok) {
    return NextResponse.json(
      { error: result.code, message: result.message },
      { status: domainErrorStatus(result.code) },
    );
  }
  return NextResponse.json({
    workspace: result.value,
    version: result.version,
    reused: result.reused,
  });
}
