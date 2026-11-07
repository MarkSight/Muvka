import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import {
  approvalEvents,
  createDb,
  creationScopes,
  creationThreads,
  generationEvents,
  generationRequests,
  operationCommandReceipts,
  operationEdges,
  operationNodeRevisions,
  projects,
  runMigrations,
  users,
  workflowDefinitions,
} from "@muvka/db";
import { TaskCenter } from "@muvka/tasks";
import { eq } from "drizzle-orm";
import { afterEach, expect, it } from "vitest";
import { purgeProject } from "./projectDeletion";

// 临时根取仓库标准回退链：CALLIOPE_TEMP_ROOT → TEMP（vitest 配置已把 TEMP 指向受控临时根），不硬编码内存盘路径。
const root = join(
  process.env.CALLIOPE_TEMP_ROOT ?? process.env.TEMP ?? ".",
  "codex-tmp/fu-g12-purge-fix",
);
const previousDataDir = process.env.MUVKA_DATA_DIR;
afterEach(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
});
function fixture(workflow: boolean) {
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "case-"));
  process.env.MUVKA_DATA_DIR = dir;
  const db = createDb(join(dir, "test.sqlite"));
  runMigrations(db, join(__dirname, "../../../../../packages/db/drizzle"));
  db.insert(users)
    .values({ id: "u", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  for (const id of ["target", "other"]) {
    db.insert(projects).values({ id, userId: "u", name: id, createdAt: 1, updatedAt: 1 }).run();
    db.insert(creationScopes)
      .values({ id: `scope-${id}`, kind: "project", ownerUserId: "u", projectId: id, createdAt: 1 })
      .run();
    db.insert(creationThreads)
      .values({ id: `thread-${id}`, scopeId: `scope-${id}`, createdAt: 1, updatedAt: 1 })
      .run();
    db.insert(generationRequests)
      .values({
        id: `request-${id}`,
        scopeId: `scope-${id}`,
        threadId: `thread-${id}`,
        clientRequestId: id,
        modality: "image",
        recipe: {},
        recipeHash: id,
        capabilitySnapshot: {},
        resolverTrace: {},
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(generationEvents)
      .values({
        id: `event-${id}`,
        requestId: `request-${id}`,
        seq: 0,
        type: "created",
        payload: {},
        createdAt: 1,
      })
      .run();
    db.insert(approvalEvents)
      .values({
        id: `approval-${id}`,
        requestId: `approval-request-${id}`,
        projectId: id,
        sessionId: id,
        turnId: id,
        toolCallId: id,
        toolName: "test",
        toolArgsHash: "hash",
        status: "requested",
        expiresAt: 100,
        policyVersion: "1",
        signature: id,
        actor: "system",
        createdAt: 1,
      })
      .run();
    if (workflow) {
      db.insert(workflowDefinitions)
        .values({ id: `workflow-${id}`, projectId: id, createdAt: 1, updatedAt: 1 })
        .run();
      db.insert(operationNodeRevisions)
        .values({
          id: `node-${id}`,
          operationId: `op-${id}`,
          workflowId: `workflow-${id}`,
          projectId: id,
          revision: 1,
          category: "test",
          createdAt: 1,
        })
        .run();
      db.insert(operationEdges)
        .values({
          id: `edge-${id}`,
          workflowId: `workflow-${id}`,
          projectId: id,
          type: "data",
          sourceNodeId: "a",
          targetNodeId: "b",
          createdAt: 1,
        })
        .run();
      db.insert(operationCommandReceipts)
        .values({
          projectId: id,
          requestId: id,
          command: "test",
          requestHash: "hash",
          result: {},
          createdAt: 1,
        })
        .run();
    }
  }
  return db;
}
function counts(db: ReturnType<typeof createDb>, id: string) {
  return {
    project: db.select().from(projects).where(eq(projects.id, id)).all().length,
    workflow: db
      .select()
      .from(workflowDefinitions)
      .where(eq(workflowDefinitions.projectId, id))
      .all().length,
    nodes: db
      .select()
      .from(operationNodeRevisions)
      .where(eq(operationNodeRevisions.projectId, id))
      .all().length,
    edges: db.select().from(operationEdges).where(eq(operationEdges.projectId, id)).all().length,
    receipts: db
      .select()
      .from(operationCommandReceipts)
      .where(eq(operationCommandReceipts.projectId, id))
      .all().length,
    approval: db.select().from(approvalEvents).where(eq(approvalEvents.projectId, id)).all().length,
    generation: db
      .select()
      .from(generationEvents)
      .where(eq(generationEvents.requestId, `request-${id}`))
      .all().length,
  };
}
it("完整工作流可彻底清除且其他项目与审批事件保留", () => {
  const db = fixture(true);
  const before = counts(db, "target");
  expect(before).toEqual({
    project: 1,
    workflow: 1,
    nodes: 1,
    edges: 1,
    receipts: 1,
    approval: 1,
    generation: 1,
  });
  expect(purgeProject(db, new TaskCenter(db), "target", [])).toMatchObject({ ok: true });
  expect(counts(db, "target")).toEqual({
    project: 0,
    workflow: 0,
    nodes: 0,
    edges: 0,
    receipts: 0,
    approval: 1,
    generation: 0,
  });
  expect(counts(db, "other")).toEqual(before);
  db.$client.close();
});
it("无工作流时生成事件级联删除（现状：随项目彻底清除级联删除，INV-4 已修订），审批事件保留", () => {
  const db = fixture(false);
  expect(purgeProject(db, new TaskCenter(db), "target", [])).toMatchObject({ ok: true });
  expect(counts(db, "target")).toEqual({
    project: 0,
    workflow: 0,
    nodes: 0,
    edges: 0,
    receipts: 0,
    approval: 1,
    generation: 0,
  });
  expect(counts(db, "other")).toEqual({
    project: 1,
    workflow: 0,
    nodes: 0,
    edges: 0,
    receipts: 0,
    approval: 1,
    generation: 1,
  });
  db.$client.close();
});
