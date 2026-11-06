/**
 * 克隆入口（D-1112）：202 并入队、他人项目 404、名称缺省与自定义、非法体 400。
 * 内存库 + 真实任务中心，鉴权用可切换用户的 mock；任务只入队不执行（worker 由后续节点注册）。
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ userId: "usr_a" as string | null }));
const shared = await vi.hoisted(async () => {
  const { createDb, projects, runMigrations, users } = await import("@muvka/db");
  const { TaskCenter } = await import("@muvka/tasks");
  const db = createDb(":memory:");
  runMigrations(db);
  for (const id of ["usr_a", "usr_b"]) {
    db.insert(users).values({ id, name: id, passwordHash: "h", createdAt: 1 }).run();
  }
  db.insert(projects)
    .values({ id: "prj_a1", userId: "usr_a", name: "Drama A", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_b1", userId: "usr_b", name: "Drama B", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_a_importing",
      userId: "usr_a",
      name: "Half way",
      importState: "importing",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return { db, taskCenter: new TaskCenter(db, { pollMs: 100000 }) };
});

vi.mock("@/lib/server/auth", () => ({ currentUserId: async () => fixture.userId }));
vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({ db: shared.db, taskCenter: shared.taskCenter }),
}));

const { POST } = await import("./route");
const { eq, projects, tasks } = await import("@muvka/db");

beforeEach(() => {
  fixture.userId = "usr_a";
});

afterAll(() => {
  shared.db.$client.close();
});

const params = (projectId: string) => ({ params: Promise.resolve({ projectId }) });

function request(body?: unknown) {
  return new Request("http://localhost/api/projects/x/clone", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("POST /api/projects/[projectId]/clone", () => {
  it("202：建 importing 项目壳并入队 clone 载荷，名称缺省为「<源名> copy」", async () => {
    const response = await POST(request({}), params("prj_a1"));
    expect(response.status).toBe(202);
    const body = (await response.json()) as { projectId: string; taskId: string };
    expect(body.projectId).toMatch(/^prj_/);
    expect(body.projectId).not.toBe("prj_a1");

    const shell = shared.db.select().from(projects).where(eq(projects.id, body.projectId)).get();
    expect(shell).toMatchObject({
      userId: "usr_a",
      name: "Drama A copy",
      importState: "importing",
    });
    const task = shared.db.select().from(tasks).where(eq(tasks.id, body.taskId)).get();
    expect(task).toMatchObject({ type: "project_archive_import", projectId: body.projectId });
    expect(task?.payload).toMatchObject({
      ownerUserId: "usr_a",
      source: { kind: "clone", sourceProjectId: "prj_a1" },
    });
  });

  it("传 name 时用自定义名称；空 body 也可以", async () => {
    const named = await POST(request({ name: "  My copy  " }), params("prj_a1"));
    const namedBody = (await named.json()) as { projectId: string };
    expect(
      shared.db.select().from(projects).where(eq(projects.id, namedBody.projectId)).get()?.name,
    ).toBe("My copy");
    const bare = await POST(
      new Request("http://localhost/x", { method: "POST" }),
      params("prj_a1"),
    );
    expect(bare.status).toBe(202);
  });

  it("他人项目与不存在的项目 404，未登录 404；导入中的源项目 409；非法 name 400", async () => {
    expect((await POST(request({}), params("prj_b1"))).status).toBe(404);
    expect((await POST(request({}), params("prj_missing"))).status).toBe(404);
    expect((await POST(request({ name: "" }), params("prj_a1"))).status).toBe(400);
    expect((await POST(request({ name: 5 }), params("prj_a1"))).status).toBe(400);
    expect((await POST(request({}), params("prj_a_importing"))).status).toBe(409);
    fixture.userId = null;
    expect((await POST(request({}), params("prj_a1"))).status).toBe(404);
  });

  it("入队失败：项目壳标 failed 并返回错误码", async () => {
    const spy = vi.spyOn(shared.taskCenter, "create").mockImplementationOnce(() => {
      throw new Error("queue_down");
    });
    const before = shared.db.select().from(projects).all().length;
    const response = await POST(request({}), params("prj_a1"));
    spy.mockRestore();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "import_enqueue_failed" });
    const created = shared.db.select().from(projects).all();
    expect(created).toHaveLength(before + 1);
    expect(created.filter((row) => row.importState === "failed")).toHaveLength(1);
  });
});
