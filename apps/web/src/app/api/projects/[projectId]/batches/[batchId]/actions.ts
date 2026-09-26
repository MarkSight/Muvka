/**
 * 推广批次三个动作（停止、恢复、重试失败）的共享实现；三个 `route.ts` 只是它的端点壳。
 *
 * 数据通道：批次控制台 → `batches/[batchId]/{stop,resume,retry-failed}/route.ts` → 本文件 →
 * `promoBatchCommands` / `promoBatchOrchestrator` / `taskCenter`。
 * 隔离：`requireProject`；每次读写都带 `projectId`。
 * 不变量：
 *   1. 三个动作都幂等：批次已是终态就直接返回现状（`reused: true`），不重复改状态；
 *   2. `retry-failed` 的状态改写、任务重试与交接重放必须在同一个事务里，否则重放会基于旧状态；
 *   3. 「停止」是请求停止——置停止位并取消该批次的活动任务，真正收尾由 worker 负责。
 * 边界：批次状态机与执行编排在 `promoBatchCommands` / `promoBatchOrchestrator`，本文件只组合动作。
 */

import { serverContext } from "@/lib/server/context";
import { requestPromoBatchStop } from "@/lib/server/dataObjects/promoBatchCommands";
import { requireProject } from "@/lib/server/guard";
import { replayPromoBatchHandoffs } from "@/lib/server/promoBatchOrchestrator";
import { promoBatchRuns } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; batchId: string }> };
/** 批次动作，与三个子路由一一对应。 */
export type PromoBatchAction = "stop" | "resume" | "retry-failed";

/** 三个动作共用的操作上下文：actor 恒为 `user`（控制台只有人工操作），operationId 每次新生成。 */
function actionContext(projectId: string) {
  return {
    projectId,
    actor: "user" as const,
    source: "api" as const,
    operationId: `op_${crypto.randomUUID()}`,
  };
}

/** 按项目 + 批次读当前行；不存在或不属于本项目都返回 undefined。 */
function findBatch(
  db: Parameters<typeof requestPromoBatchStop>[0],
  projectId: string,
  batchId: string,
) {
  return db
    .select()
    .from(promoBatchRuns)
    .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
    .get();
}

/** 批次命令失败的统一响应：`not_found` 404、`invalid_input` 400，其余 409。 */
function failureResponse(result: { code: string; message: string }) {
  const status = result.code === "not_found" ? 404 : result.code === "invalid_input" ? 400 : 409;
  return NextResponse.json({ error: result.code, message: result.message }, { status });
}

/**
 * 三个幂等批次动作的共享适配层。
 *
 * 鉴权与隔离：`requireProject`；所有命令与查询都带 `projectId`。
 * 输入：动作由调用它的 route 通过 `action` 参数决定，不读 body。
 * 成功：`{batch, reused}`；`retry-failed` 另外带 `retriedTaskIds` 与 `replayedTaskIds`。
 * 错误：项目或批次不可见 404 `not_found`；命令失败按 `failureResponse` 映射状态并原样返回 code。
 * 副作用与幂等：`stop` 置停止位并取消该批次的活动任务；`resume` 清停止位；`retry-failed` 重置终态
 * 批次、重试失败任务并重放已成功的交接。重复调用返回现状，不重复动作。
 */
export async function postPromoBatchAction(action: PromoBatchAction, _req: Request, ctx: Params) {
  const { projectId, batchId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db, taskCenter } = serverContext();
  if (action === "stop") {
    const result = requestPromoBatchStop(db, actionContext(projectId), batchId);
    if (!result.ok) return failureResponse(result);
    if (!result.reused) {
      // 只有这次真的下了停止位才去取消任务，重复点停止不必再扫一遍任务表。
      const tasks = taskCenter.list(projectId, ["pending", "running"]);
      for (const task of tasks) {
        if (task.payload?.batchId === batchId) taskCenter.cancel(task.id);
      }
    }
    return NextResponse.json({ batch: result.value, reused: result.reused ?? false });
  }

  const current = findBatch(db, projectId, batchId);
  if (!current) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (
    current.state === "completed" ||
    (current.state === "completed_with_failures" && action !== "retry-failed")
  ) {
    // 终态批次不再动状态；只有 `retry-failed` 有权把「有失败的完成」拉回运行。
    return NextResponse.json({ batch: current, reused: true });
  }

  if (action === "resume") {
    if (current.stopRequested || current.state === "stopping") {
      // 从停止位回退：清掉 stopRequested 并回到 pending，让编排器重新接手。
      db.update(promoBatchRuns)
        .set({ stopRequested: false, state: "pending", updatedAt: Date.now() })
        .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
        .run();
    }
    const batch = findBatch(db, projectId, batchId);
    return NextResponse.json({
      batch,
      reused: !current.stopRequested && current.state !== "stopping",
    });
  }

  let retriedTaskIds: string[] = [];
  let replayedTaskIds: string[] = [];
  let needsRun = false;
  // 状态改写、任务重试与交接重放共用一个事务：拆开做的话，重放会读到改到一半的状态。
  db.$client
    .transaction(() => {
      const terminalFailure = current.state === "completed_with_failures";
      if (terminalFailure) {
        // 先把终态位清掉再重试，免得多出来的重试任务挂在「已完成」的批次上。
        db.update(promoBatchRuns)
          .set({ stopRequested: false, state: "pending", updatedAt: Date.now() })
          .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
          .run();
      }

      const failed = taskCenter
        .list(projectId, ["failed"])
        .filter((task) => task.payload?.batchId === batchId);
      retriedTaskIds = [];
      for (const task of failed) {
        if (taskCenter.retry(task.id)) retriedTaskIds.push(task.id);
      }
      replayedTaskIds = terminalFailure
        ? replayPromoBatchHandoffs(db, taskCenter, projectId, batchId)
        : [];
      needsRun = retriedTaskIds.length > 0 || replayedTaskIds.length > 0;
      const latest = findBatch(db, projectId, batchId);
      if (needsRun) {
        if (latest?.state !== "completed_with_failures" && !terminalFailure) {
          // 确实排出了新工作，把批次拉回 pending 让编排器接着跑。
          db.update(promoBatchRuns)
            .set({ stopRequested: false, state: "pending", updatedAt: Date.now() })
            .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
            .run();
        }
      } else if (terminalFailure) {
        // 什么都没重试出来，把状态还原成 completed_with_failures，别停在 pending 上骗人。
        db.update(promoBatchRuns)
          .set({ stopRequested: false, state: "completed_with_failures", updatedAt: Date.now() })
          .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
          .run();
      }
    })
    .immediate(); // 进事务就取写锁，避开先读后写的锁升级冲突
  const batch = findBatch(db, projectId, batchId);
  return NextResponse.json({
    batch,
    retriedTaskIds,
    replayedTaskIds,
    reused: !needsRun,
  });
}
