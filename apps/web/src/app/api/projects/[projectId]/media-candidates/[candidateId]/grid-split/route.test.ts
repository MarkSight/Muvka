/**
 * 宫格切分受理路由（图像精修设计 D-711）：格子与目的地校验在入队前完成，失败不留任务，成功冻结提交者。
 *
 * 跨层：路由 → 真实 sqlite 与真实 `TaskCenter`（任务行就是断言对象）。
 * 替身：`requireProject`、像素探测（按文件内容约定 `img:<宽>x<高>`，见 refine 路由用例）。
 * 本路由不调模型、不落盘，因此不需要能力解析与存储替身。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  assets,
  createDb,
  derivedAssets,
  mediaCandidates,
  projects,
  resolveDataPath,
  runMigrations,
  storyboards,
  tasks,
  users,
} from "@muvka/db";
import { TaskCenter } from "@muvka/tasks";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const tempBase = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E02-grid-split-route";
mkdirSync(tempBase, { recursive: true });
const previousDataDir = process.env.MUVKA_DATA_DIR;
const dataDir = mkdtempSync(join(tempBase, "data-"));
process.env.MUVKA_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const mocks = vi.hoisted(() => ({ db: undefined as unknown, taskCenter: undefined as unknown }));

vi.mock("@/lib/server/guard", () => ({
  requireProject: async (projectId: string) =>
    projectId === "prj_1" ? { id: "prj_1", userId: "usr_1" } : null,
}));
vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({ db: mocks.db, taskCenter: mocks.taskCenter }),
}));
vi.mock("@/lib/server/ffmpeg", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/ffmpeg")>();
  const { readFileSync } = await import("node:fs");
  return {
    ...actual,
    probeImageDimensions: async (path: string) => {
      let text = "";
      try {
        text = readFileSync(path, "utf8");
      } catch {
        // 文件不存在按非图片处理。
      }
      const match = /^img:(\d+)x(\d+)/.exec(text);
      if (!match) throw new actual.ImageToolError("image_probe_failed");
      return { width: Number(match[1]), height: Number(match[2]) };
    },
  };
});

import { POST } from "./route";

const LAYOUT = {
  rows: 2,
  cols: 2,
  margin: { top: 0, right: 0, bottom: 0, left: 0 },
  gutter: { x: 0, y: 0 },
  insetPx: 0,
};

let db: ReturnType<typeof createDb>;

function writeSource(ref: string, content: string): void {
  const file = resolveDataPath(ref);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content);
}

function call(body: unknown, projectId = "prj_1", candidateId = "mcd_src", raw?: string) {
  return POST(
    new Request("http://localhost/x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw ?? JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId, candidateId }) },
  );
}

const assign = (row: number, col: number, destination: unknown, adopt = false) => ({
  cell: { row, col },
  destination,
  adopt,
});

beforeEach(() => {
  db = createDb(":memory:");
  runMigrations(
    db,
    join(
      __dirname,
      "..",
      "..",
      "..",
      "..",
      "..",
      "..",
      "..",
      "..",
      "..",
      "..",
      "packages",
      "db",
      "drizzle",
    ),
  );
  mocks.db = db;
  mocks.taskCenter = new TaskCenter(db);
  db.insert(users).values({ id: "usr_1", name: "U", passwordHash: "h", createdAt: 1 }).run();
  db.insert(projects)
    .values([
      { id: "prj_1", userId: "usr_1", name: "P", createdAt: 1, updatedAt: 1 },
      { id: "prj_other", userId: "usr_1", name: "O", createdAt: 1, updatedAt: 1 },
    ])
    .run();
  db.insert(assets)
    .values([
      {
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "Hero",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "ast_foreign",
        projectId: "prj_other",
        type: "character",
        name: "X",
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    .run();
  db.insert(derivedAssets)
    .values({
      id: "drv_1",
      projectId: "prj_1",
      baseAssetId: "ast_1",
      kind: "pose",
      name: "Pose",
      createdAt: 1,
    })
    .run();
  db.insert(storyboards)
    .values({ id: "sb_1", projectId: "prj_1", order: 0, createdAt: 1, updatedAt: 1 })
    .run();
  writeSource("storage/images/grid.png", "img:200x200");
  db.insert(mediaCandidates)
    .values({
      id: "mcd_src",
      projectId: "prj_1",
      targetKind: "asset",
      targetId: "ast_1",
      mediaKind: "image",
      filePath: "storage/images/grid.png",
      state: "succeeded",
      createdAt: 1,
    })
    .run();
});

describe("D-711 grid-split 受理路由", () => {
  it("成功入队：冻结版式、指派与提交者，relatedObject 是来源候选所属目标", async () => {
    const assignments = [
      assign(0, 0, { kind: "asset", id: "ast_1" }, true),
      assign(0, 1, { kind: "derived_asset", id: "drv_1" }),
      assign(1, 0, { kind: "storyboard", id: "sb_1" }),
      assign(1, 1, {
        kind: "new_derived",
        baseAssetId: "ast_1",
        derivedKind: "expression",
        name: "笑",
      }),
    ];

    const response = await call({ layout: LAYOUT, assignments });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.createdTaskIds).toEqual([body.taskId]);
    const [task] = db.select().from(tasks).all();
    expect(task).toMatchObject({
      id: body.taskId,
      type: "image_grid_split",
      relatedObject: { kind: "asset", id: "ast_1" },
    });
    expect(task?.payload.gridSplit).toMatchObject({
      sourceCandidateId: "mcd_src",
      sourceRef: "storage/images/grid.png",
      layout: LAYOUT,
      actorId: "usr_1",
    });
    expect((task?.payload.gridSplit as { assignments: unknown[] }).assignments).toEqual(
      assignments,
    );
  });

  it("格子越界或重复 400 grid_assignment_invalid，不建任务", async () => {
    const dest = { kind: "asset", id: "ast_1" };
    const outOfRange = await call({ layout: LAYOUT, assignments: [assign(2, 0, dest)] });
    expect(outOfRange.status).toBe(400);
    expect(await outOfRange.json()).toEqual({ error: "grid_assignment_invalid" });
    const duplicate = await call({
      layout: LAYOUT,
      assignments: [assign(0, 0, dest), assign(0, 0, { kind: "storyboard", id: "sb_1" })],
    });
    expect(duplicate.status).toBe(400);
    expect(await duplicate.json()).toEqual({ error: "grid_assignment_invalid" });
    expect(db.select().from(tasks).all()).toHaveLength(0);
  });

  it("版式不可用：格子太小 400 grid_cell_too_small", async () => {
    const response = await call({
      layout: { ...LAYOUT, rows: 6, cols: 6, insetPx: 8 },
      assignments: [assign(0, 0, { kind: "asset", id: "ast_1" })],
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "grid_cell_too_small" });
  });

  it("目的地不存在或属于别的项目 404 grid_destination_not_found，不区分原因", async () => {
    for (const destination of [
      { kind: "asset", id: "ast_foreign" },
      { kind: "asset", id: "ast_missing" },
      { kind: "storyboard", id: "sb_missing" },
      { kind: "new_derived", baseAssetId: "ast_foreign", derivedKind: "pose", name: "x" },
    ]) {
      const response = await call({ layout: LAYOUT, assignments: [assign(0, 0, destination)] });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "grid_destination_not_found" });
    }
    expect(db.select().from(tasks).all()).toHaveLength(0);
  });

  it("schema 负例 400 invalid_input：空指派、超过 36 个、多余字段、坏 JSON", async () => {
    const dest = { kind: "asset", id: "ast_1" };
    const cases: Array<[unknown, string | undefined]> = [
      [{ layout: LAYOUT, assignments: [] }, undefined],
      [
        { layout: LAYOUT, assignments: Array.from({ length: 37 }, (_, i) => assign(0, i, dest)) },
        undefined,
      ],
      [{ layout: LAYOUT, assignments: [assign(0, 0, dest)], extra: 1 }, undefined],
      [{ layout: { ...LAYOUT, rows: 7 }, assignments: [assign(0, 0, dest)] }, undefined],
      [null, "{not json"],
    ];
    for (const [body, raw] of cases) {
      const response = await call(body, "prj_1", "mcd_src", raw);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_input" });
    }
    expect(db.select().from(tasks).all()).toHaveLength(0);
  });

  it("他人项目与不存在的候选 404；来源未就绪 409", async () => {
    const body = { layout: LAYOUT, assignments: [assign(0, 0, { kind: "asset", id: "ast_1" })] };
    expect((await call(body, "prj_other")).status).toBe(404);
    expect((await call(body, "prj_1", "mcd_missing")).status).toBe(404);
    db.insert(mediaCandidates)
      .values({
        id: "mcd_pending",
        projectId: "prj_1",
        targetKind: "asset",
        targetId: "ast_1",
        mediaKind: "image",
        filePath: "storage/images/grid.png",
        state: "failed",
        createdAt: 2,
      })
      .run();
    const notReady = await call(body, "prj_1", "mcd_pending");
    expect(notReady.status).toBe(409);
    expect(await notReady.json()).toEqual({ error: "refine_source_not_ready" });
    expect(db.select().from(tasks).all()).toHaveLength(0);
  });
});
