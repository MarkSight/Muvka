import { serverContext } from "@/lib/server/context";
import { requestPromoBatchStop } from "@/lib/server/dataObjects/promoBatchCommands";
import { requireProject } from "@/lib/server/guard";
import { replayPromoBatchHandoffs } from "@/lib/server/promoBatchOrchestrator";
import { promoBatchRuns } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; batchId: string }> };
export type PromoBatchAction = "stop" | "resume" | "retry-failed";

function actionContext(projectId: string) {
  return {
    projectId,
    actor: "user" as const,
    source: "api" as const,
    operationId: `op_${crypto.randomUUID()}`,
  };
}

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

function failureResponse(result: { code: string; message: string }) {
  const status = result.code === "not_found" ? 404 : result.code === "invalid_input" ? 400 : 409;
  return NextResponse.json({ error: result.code, message: result.message }, { status });
}

/** Shared adapter for the three idempotent batch actions. */
export async function postPromoBatchAction(action: PromoBatchAction, _req: Request, ctx: Params) {
  const { projectId, batchId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db, taskCenter } = serverContext();
  if (action === "stop") {
    const result = requestPromoBatchStop(db, actionContext(projectId), batchId);
    if (!result.ok) return failureResponse(result);
    if (!result.reused) {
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
    return NextResponse.json({ batch: current, reused: true });
  }

  if (action === "resume") {
    if (current.stopRequested || current.state === "stopping") {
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
  db.$client
    .transaction(() => {
      const terminalFailure = current.state === "completed_with_failures";
      if (terminalFailure) {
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
          db.update(promoBatchRuns)
            .set({ stopRequested: false, state: "pending", updatedAt: Date.now() })
            .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
            .run();
        }
      } else if (terminalFailure) {
        db.update(promoBatchRuns)
          .set({ stopRequested: false, state: "completed_with_failures", updatedAt: Date.now() })
          .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
          .run();
      }
    })
    .immediate();
  const batch = findBatch(db, projectId, batchId);
  return NextResponse.json({
    batch,
    retriedTaskIds,
    replayedTaskIds,
    reused: !needsRun,
  });
}
