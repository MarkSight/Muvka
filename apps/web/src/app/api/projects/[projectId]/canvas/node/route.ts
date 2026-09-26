/**
 * 画布节点的建与删：画布是业务行之上的图视图，两种操作都落到真实业务行。
 *
 * 数据通道：无限画布的拖拽建点/删除 → 本路由 → `createConnectedCanvasNode`（建，一个事务写完
 * 业务行、join 行与画布位置）与 `mediaMutations` 的行级删除 owner（删）。
 * 删除会连带清掉 join 行与候选行，并先取消对象上还在排队或运行的任务，不留孤儿引用。
 * 边界：本路由只做鉴权、schema 校验与错误码翻译；提示词自动生成放在建节点事务提交之后，尽力而为。
 * 不变量：删除必须经 `deleteAssets`/`deleteDerivedAssets`/`deleteStoryboardRows`/`deleteVideoTrackRows`
 *   进入统一的项目边界。
 * 被 `apps/web/src/lib/server/mediaMutationArchitecture.test.ts` 与
 *   `apps/web/src/lib/server/promptEntryPolicy.test.ts` 按源码文本扫描：前者要求上述四个删除入口都在，
 *   后者要求画布建点后仍调 `autoEnqueueObjectPrompt`。
 */
import { CanvasNodeCreationError, createConnectedCanvasNode } from "@/lib/server/canvasNodes";
import { serverContext } from "@/lib/server/context";
import { deleteAssets, deleteDerivedAssets } from "@/lib/server/dataObjects/assetCommands";
import { requireProject } from "@/lib/server/guard";
import { deleteStoryboardRows, deleteVideoTrackRows } from "@/lib/server/mediaMutations";
import { autoEnqueueObjectPrompt } from "@/lib/server/promptGeneration";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { type PromptTargetKind, newId } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 删除画布节点的请求体；`kind` 决定走哪条级联删除路径。
 */
const DeleteBody = z.object({
  kind: z.enum(["asset", "derived", "storyboard", "track"]),
  id: z.string(),
});

/**
 * 建节点请求体。连接方向必须合法：`asset` → 派生/分镜，`derived` → 分镜，`storyboard` → 视频轨。
 */
const CreateBody = z.object({
  episodeId: z.string(),
  source: z.object({
    kind: z.enum(["asset", "derived", "storyboard"]),
    id: z.string(),
  }),
  nodeType: z.enum(["derived", "storyboard", "track"]),
  /** 画布坐标，单位 px，左上原点；只落进工作区布局。 */
  position: z.object({ x: z.number().finite(), y: z.number().finite() }),
  name: z.string().optional(),
  /** 仅派生节点：变体类别，缺省由命令层按 `other` 落库。 */
  variationKind: z
    .enum(["outfit", "expression", "injured", "age", "time_of_day", "damaged", "pose", "other"])
    .optional(),
});

/**
 * 从画布上的一个上游节点拖出新节点。
 *
 * 鉴权：`requireProject`；剧集归属在 `createConnectedCanvasNode` 的事务里校验，不属于本项目按
 * `episode_not_found` 处理。
 * 输入：`CreateBody`。输出：201 + `{ nodeId, nodeKind, positions }`，`positions` 是本次新增的位置表。
 * 错误：`CanvasNodeCreationError` 的 code 以 `not_found` 结尾（`source_not_found`/`episode_not_found`）
 * 返回 404，`invalid_connection` 返回 400；其他异常原样抛出。
 * 副作用：事务内新增业务行、join 行与画布位置；提交后对该节点调 `autoEnqueueObjectPrompt` 注入首次
 * 提示词，失败不影响节点已建成的事实。
 * 幂等：不幂等，每次调用都新建一组行。
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = CreateBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  try {
    const { db, taskCenter } = serverContext();
    const created = createConnectedCanvasNode(db, { projectId, ...parsed.data });
    // 首次建对象时的提示词注入：画布建的衍生资产会复制基础资产的提示词，分镜/轨则是空白，
    // 所以每个新作者对象都交给标准服务补风格段与参考闭包。尽力而为——建节点事务已提交，
    // 这里失败不会回滚节点。
    const targetKind: PromptTargetKind | null =
      created.nodeKind === "derived"
        ? "derived_asset"
        : created.nodeKind === "track"
          ? "video_track"
          : created.nodeKind === "storyboard"
            ? "storyboard"
            : null;
    if (targetKind) {
      autoEnqueueObjectPrompt(
        db,
        taskCenter,
        projectId,
        { kind: targetKind, id: created.nodeId },
        { hasPrompt: created.nodeKind === "derived" },
      );
    }
    return NextResponse.json(created, { status: 201 });
  } catch (error) {
    if (error instanceof CanvasNodeCreationError) {
      return NextResponse.json(
        { error: error.code },
        { status: error.code.endsWith("not_found") ? 404 : 400 },
      );
    }
    throw error;
  }
}

/**
 * 删除画布节点，连带删掉只为它存在的行；`asset` 还会带走它的衍生资产。
 *
 * 鉴权：`requireProject`；删除函数一律按 `projectId` 收窄，别的项目的 id 匹配不到（count 为 0）。
 * 输入：`DeleteBody`。输出：`{ ok: true, count }`，`count` 是实际删除的业务行数。
 * 副作用：删除 join 行与候选行，并先取消对象上的活动任务；删不存在的节点也算成功。
 */
export async function DELETE(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = DeleteBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { db, taskCenter } = serverContext();
  const { kind, id } = parsed.data;

  switch (kind) {
    case "asset": {
      const result = deleteAssets(
        db,
        { projectId, actor: "user", source: "canvas", operationId: newId("op") },
        [id],
        taskCenter,
      );
      return NextResponse.json({
        ok: true,
        count: result.ok ? result.value.count : 0,
      });
    }
    case "derived": {
      const result = deleteDerivedAssets(
        db,
        { projectId, actor: "user", source: "canvas", operationId: newId("op") },
        [id],
        taskCenter,
      );
      return NextResponse.json({
        ok: true,
        count: result.ok ? result.value.count : 0,
      });
    }
    case "storyboard": {
      return NextResponse.json({
        ok: true,
        count: deleteStoryboardRows(db, projectId, [id], taskCenter),
      });
    }
    case "track": {
      return NextResponse.json({
        ok: true,
        count: deleteVideoTrackRows(db, projectId, [id], taskCenter),
      });
    }
  }
}
