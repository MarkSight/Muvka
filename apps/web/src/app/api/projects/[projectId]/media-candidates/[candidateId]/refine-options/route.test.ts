/**
 * 精修可用性查询路由（图像精修设计 D-704）：返回内容与能力解析器一致、来源状态如实、只读。
 *
 * 替身：`requireProject`、能力解析与默认模型（用例控制）、像素探测（按文件内容约定，见 refine 路由用例）。
 * 真实依赖：sqlite 迁移与候选行。查询不写任何行，用例断言任务表为空。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createDb,
  mediaCandidates,
  projects,
  resolveDataPath,
  runMigrations,
  tasks,
  users,
} from "@muvka/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const tempBase = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E02-refine-options";
mkdirSync(tempBase, { recursive: true });
const previousDataDir = process.env.MUVKA_DATA_DIR;
const dataDir = mkdtempSync(join(tempBase, "data-"));
process.env.MUVKA_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const mocks = vi.hoisted(() => ({
  db: undefined as unknown,
  defaultModel: "prov::edit-model" as string | null,
  resolveCapabilities: vi.fn(),
}));

vi.mock("@/lib/server/guard", () => ({
  requireProject: async (projectId: string) =>
    projectId === "prj_1" ? { id: "prj_1", userId: "usr_1" } : null,
}));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: mocks.db }) }));
vi.mock("@/lib/server/defaultModels", () => ({ defaultModelRefForKind: () => mocks.defaultModel }));
vi.mock("@/lib/server/imageRefineCapability", () => ({
  resolveImageRefineCapabilities: mocks.resolveCapabilities,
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

import { GET } from "./route";

const CAPS = {
  modelRef: "prov::edit-model",
  referenceLimit: 2,
  modes: {
    inpaint: { available: false, reason: "mask_edit_unverified" },
    mark_edit: { available: true, reason: null },
    view_relight: { available: true, reason: null },
  },
};

let db: ReturnType<typeof createDb>;

function writeSource(ref: string, content: string): void {
  const file = resolveDataPath(ref);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content);
}

function insertCandidate(id: string, ref: string, state = "succeeded", targetKind = "storyboard") {
  db.insert(mediaCandidates)
    .values({
      id,
      projectId: "prj_1",
      targetKind,
      targetId: "sb_1",
      mediaKind: "image",
      filePath: ref,
      state,
      createdAt: 1,
    })
    .run();
}

function call(candidateId: string, query = "", projectId = "prj_1") {
  return GET(new Request(`http://localhost/x${query}`), {
    params: Promise.resolve({ projectId, candidateId }),
  });
}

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
  mocks.defaultModel = "prov::edit-model";
  mocks.resolveCapabilities.mockReset();
  mocks.resolveCapabilities.mockReturnValue(CAPS);
  db.insert(users).values({ id: "usr_1", name: "U", passwordHash: "h", createdAt: 1 }).run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "P", createdAt: 1, updatedAt: 1 })
    .run();
  writeSource("storage/images/src.png", "img:64x64");
  insertCandidate("mcd_src", "storage/images/src.png");
});

describe("D-704 refine-options 路由", () => {
  it("返回的能力与解析器一致，宫格切分只看来源就绪", async () => {
    const response = await call("mcd_src", "?model=prov%3A%3Aother-model");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      source: { ready: true, reason: null, width: 64, height: 64 },
      capabilities: CAPS,
      gridSplit: { available: true },
    });
    expect(mocks.resolveCapabilities).toHaveBeenCalledWith(db, "prj_1", "prov::other-model");
  });

  it("没有 model 参数时取项目默认图片模型；没有默认模型时传 null 给解析器", async () => {
    await call("mcd_src");
    expect(mocks.resolveCapabilities).toHaveBeenLastCalledWith(db, "prj_1", "prov::edit-model");
    mocks.defaultModel = null;
    await call("mcd_src");
    expect(mocks.resolveCapabilities).toHaveBeenLastCalledWith(db, "prj_1", null);
  });

  it("来源未就绪时如实报告，宫格切分不可用，能力仍由解析器给出", async () => {
    insertCandidate("mcd_failed", "storage/images/src.png", "failed");
    writeSource("storage/images/huge.png", "img:5000x5000");
    insertCandidate("mcd_huge", "storage/images/huge.png");

    const failed = await (await call("mcd_failed")).json();
    expect(failed.source).toEqual({
      ready: false,
      reason: "refine_source_not_ready",
      width: null,
      height: null,
    });
    expect(failed.gridSplit).toEqual({ available: false });
    expect(failed.capabilities).toEqual(CAPS);

    const huge = await (await call("mcd_huge")).json();
    expect(huge.source).toEqual({
      ready: false,
      reason: "refine_source_too_large",
      width: 5000,
      height: 5000,
    });
    expect(huge.gridSplit).toEqual({ available: false });
  });

  it("他人项目与不存在的候选都是 404；查询只读不建任务", async () => {
    expect((await call("mcd_src", "", "prj_other")).status).toBe(404);
    const missing = await call("mcd_missing");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not_found" });
    expect(db.select().from(tasks).all()).toHaveLength(0);
  });
});
