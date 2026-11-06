/**
 * 精修受理路由（图像精修设计 D-706）：入队前的全部校验、失败不留任务也不留上传文件、成功后冻结请求。
 *
 * 跨层：路由 → 真实 sqlite 与真实 `TaskCenter`（任务行就是断言对象）→ 真实存储落盘。
 * 替身：`requireProject`（鉴权）、能力解析与默认模型（由用例控制）、像素探测与解码——本机是否装有
 * ffmpeg 不应决定这条路由的契约，因此探测 / 解码按文件内容约定返回（`img:<宽>x<高>` 开头才是图片，
 * 含 `empty` / `transparent` 的蒙版与标记层视为全空）；像素工具本身由 `ffmpegImage.test.ts` 覆盖。
 * 时间控制：无定时器；任务时间戳由 `TaskCenter` 内部时钟产生，用例不断言。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  assets,
  createDb,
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

const tempBase = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E02-refine-route";
mkdirSync(tempBase, { recursive: true });
const previousDataDir = process.env.MUVKA_DATA_DIR;
const dataDir = mkdtempSync(join(tempBase, "data-"));
process.env.MUVKA_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

type Caps = {
  modelRef: string | null;
  referenceLimit: number;
  modes: Record<string, { available: boolean; reason: string | null }>;
};

const mocks = vi.hoisted(() => ({
  db: undefined as unknown,
  taskCenter: undefined as unknown,
  defaultModel: "prov::edit-model" as string | null,
  caps: undefined as unknown as () => Caps,
}));

vi.mock("@/lib/server/guard", () => ({
  requireProject: async (projectId: string) =>
    projectId === "prj_1" ? { id: "prj_1", userId: "usr_1" } : null,
}));
vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({ db: mocks.db, taskCenter: mocks.taskCenter }),
}));
vi.mock("@/lib/server/defaultModels", () => ({ defaultModelRefForKind: () => mocks.defaultModel }));
vi.mock("@/lib/server/imageRefineCapability", () => ({
  resolveImageRefineCapabilities: () => mocks.caps(),
  refineModeUnavailableReason: (caps: Caps, mode: string) =>
    caps.modes[mode]?.available ? null : (caps.modes[mode]?.reason ?? "model_unresolved"),
}));
vi.mock("@/lib/server/ffmpeg", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/ffmpeg")>();
  const { readFileSync: read } = await import("node:fs");
  const text = (path: string) => {
    try {
      return read(path, "utf8");
    } catch {
      return "";
    }
  };
  return {
    ...actual,
    probeImageDimensions: async (path: string) => {
      const match = /^img:(\d+)x(\d+)/.exec(text(path));
      if (!match) throw new actual.ImageToolError("image_probe_failed");
      return { width: Number(match[1]), height: Number(match[2]) };
    },
    decodeImageRaw: async (path: string, opts: { pixFmt: "gray" | "rgba" | "rgb24" }) => {
      const body = text(path);
      const channels = opts.pixFmt === "gray" ? 1 : 4;
      const data = Buffer.alloc(4 * channels);
      const blank = body.includes("empty") || body.includes("transparent");
      if (!blank) {
        if (channels === 1) data[0] = 255;
        else data[3] = 255;
      }
      return { width: 2, height: 2, channels, data } as never;
    },
  };
});

import { POST } from "./route";

const LIGHTING = {
  version: 1,
  preset: "custom",
  key: { direction: "front_left", height: "high", quality: "soft" },
  rim: null,
  colorTempK: 5600,
  contrast: "low",
};

const OK_CAPS: Caps = {
  modelRef: "prov::edit-model",
  referenceLimit: 2,
  modes: {
    inpaint: { available: true, reason: null },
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

function storedImageFiles(): string[] {
  const dir = join(dataDir, "storage", "images");
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith("obj_")) : [];
}

function taskRows() {
  return db.select().from(tasks).all();
}

function refineRequest(
  spec: unknown,
  files: Record<string, string> = {},
  options: { rawSpec?: string } = {},
): Request {
  const form = new FormData();
  form.set("spec", options.rawSpec ?? JSON.stringify(spec));
  for (const [name, content] of Object.entries(files)) {
    form.set(name, new File([content], `${name}.png`, { type: "image/png" }));
  }
  return new Request("http://localhost/api/projects/prj_1/media-candidates/mcd_src/refine", {
    method: "POST",
    body: form,
  });
}

function call(request: Request, projectId = "prj_1", candidateId = "mcd_src") {
  return POST(request, { params: Promise.resolve({ projectId, candidateId }) });
}

const INPAINT = { mode: "inpaint", prompt: "把雨衣改成红色", featherPx: 4 };

beforeEach(() => {
  for (const name of storedImageFiles()) rmSync(join(dataDir, "storage", "images", name));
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
  mocks.defaultModel = "prov::edit-model";
  mocks.caps = () => OK_CAPS;
  db.insert(users).values({ id: "usr_1", name: "U", passwordHash: "h", createdAt: 1 }).run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "P", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(storyboards)
    .values({ id: "sb_1", projectId: "prj_1", order: 0, createdAt: 1, updatedAt: 1 })
    .run();
  writeSource("storage/images/src.png", "img:64x64");
  db.insert(mediaCandidates)
    .values({
      id: "mcd_src",
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: "sb_1",
      mediaKind: "image",
      filePath: "storage/images/src.png",
      state: "succeeded",
      createdAt: 1,
    })
    .run();
});

describe("D-706 精修受理路由", () => {
  it("他人项目与不存在的候选都是 404，且不建任务", async () => {
    const foreign = await call(refineRequest(INPAINT, { mask: "img:64x64|edit" }), "prj_other");
    expect(foreign.status).toBe(404);
    const missing = await call(
      refineRequest(INPAINT, { mask: "img:64x64|edit" }),
      "prj_1",
      "mcd_missing",
    );
    expect(missing.status).toBe(404);
    expect(taskRows()).toHaveLength(0);
  });

  it("schema 负例与上传文件和模式不匹配都是 400，非 multipart 是 invalid_content_type", async () => {
    const cases: Request[] = [
      refineRequest(null, {}, { rawSpec: "{not json" }),
      refineRequest({ mode: "inpaint", prompt: "" }, { mask: "img:64x64|edit" }),
      refineRequest({ mode: "inpaint", prompt: "x", extra: 1 }, { mask: "img:64x64|edit" }),
      // inpaint 必须带蒙版
      refineRequest(INPAINT),
      // 蒙版只属于局部重绘
      refineRequest({ mode: "mark_edit", instruction: "x" }, { mask: "img:64x64|edit" }),
      // 标记层只属于标记重绘
      refineRequest(INPAINT, { mask: "img:64x64|edit", markup: "img:64x64|marks" }),
      refineRequest({ mode: "view_relight", lighting: LIGHTING }, { markup: "img:64x64|marks" }),
    ];
    for (const request of cases) {
      const response = await call(request);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_input" });
    }
    const notMultipart = await call(
      new Request("http://localhost/x", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(INPAINT),
      }),
    );
    expect(notMultipart.status).toBe(400);
    expect(await notMultipart.json()).toEqual({ error: "invalid_content_type" });
    expect(taskRows()).toHaveLength(0);
    expect(storedImageFiles()).toEqual([]);
  });

  it("来源未就绪 409，来源过大 409，都不建任务", async () => {
    db.insert(mediaCandidates)
      .values({
        id: "mcd_failed",
        projectId: "prj_1",
        targetKind: "storyboard",
        targetId: "sb_1",
        mediaKind: "image",
        filePath: "storage/images/src.png",
        state: "failed",
        createdAt: 2,
      })
      .run();
    const failed = await call(
      refineRequest(INPAINT, { mask: "img:64x64|edit" }),
      "prj_1",
      "mcd_failed",
    );
    expect(failed.status).toBe(409);
    expect(await failed.json()).toEqual({ error: "refine_source_not_ready" });

    writeSource("storage/images/huge.png", "img:5000x5000");
    db.insert(mediaCandidates)
      .values({
        id: "mcd_huge",
        projectId: "prj_1",
        targetKind: "storyboard",
        targetId: "sb_1",
        mediaKind: "image",
        filePath: "storage/images/huge.png",
        state: "succeeded",
        createdAt: 3,
      })
      .run();
    const huge = await call(
      refineRequest(INPAINT, { mask: "img:5000x5000|edit" }),
      "prj_1",
      "mcd_huge",
    );
    expect(huge.status).toBe(409);
    expect(await huge.json()).toEqual({ error: "refine_source_too_large" });

    writeSource("storage/images/notimage.png", "plain text");
    db.insert(mediaCandidates)
      .values({
        id: "mcd_bad",
        projectId: "prj_1",
        targetKind: "storyboard",
        targetId: "sb_1",
        mediaKind: "image",
        filePath: "storage/images/notimage.png",
        state: "succeeded",
        createdAt: 4,
      })
      .run();
    const bad = await call(refineRequest(INPAINT, { mask: "img:64x64|edit" }), "prj_1", "mcd_bad");
    expect(bad.status).toBe(409);
    expect(taskRows()).toHaveLength(0);
  });

  it("没有模型 409 model_not_configured；能力不可用 409 refine_capability_unverified 且不建任务", async () => {
    mocks.defaultModel = null;
    const noModel = await call(refineRequest(INPAINT, { mask: "img:64x64|edit" }));
    expect(noModel.status).toBe(409);
    expect(await noModel.json()).toEqual({ error: "model_not_configured" });

    mocks.defaultModel = "prov::text-only";
    mocks.caps = () => ({
      ...OK_CAPS,
      modes: {
        ...OK_CAPS.modes,
        inpaint: { available: false, reason: "mask_edit_unverified" },
      },
    });
    const unverified = await call(refineRequest(INPAINT, { mask: "img:64x64|edit" }));
    expect(unverified.status).toBe(409);
    expect(await unverified.json()).toEqual({
      error: "refine_capability_unverified",
      mode: "inpaint",
      reason: "mask_edit_unverified",
    });
    expect(taskRows()).toHaveLength(0);
    expect(storedImageFiles()).toEqual([]);
  });

  it("蒙版尺寸不符 / 非图片 400 并删除已落盘文件；空蒙版 400；标记层同理", async () => {
    const wrongSize = await call(refineRequest(INPAINT, { mask: "img:32x32|edit" }));
    expect(wrongSize.status).toBe(400);
    expect(await wrongSize.json()).toEqual({ error: "refine_mask_invalid" });

    const notImage = await call(refineRequest(INPAINT, { mask: "this is not an image" }));
    expect(notImage.status).toBe(400);
    expect(await notImage.json()).toEqual({ error: "refine_mask_invalid" });

    const empty = await call(refineRequest(INPAINT, { mask: "img:64x64|empty" }));
    expect(empty.status).toBe(400);
    expect(await empty.json()).toEqual({ error: "refine_mask_empty" });

    const badMarkup = await call(
      refineRequest({ mode: "mark_edit", instruction: "x" }, { markup: "img:10x10|marks" }),
    );
    expect(badMarkup.status).toBe(400);
    expect(await badMarkup.json()).toEqual({ error: "refine_markup_invalid" });

    expect(storedImageFiles()).toEqual([]);
    expect(taskRows()).toHaveLength(0);
  });

  it("局部重绘成功入队：冻结请求、目标生成状态与候选都不变", async () => {
    const candidatesBefore = db.select().from(mediaCandidates).all();
    const boardBefore = db.select().from(storyboards).all();

    const response = await call(refineRequest(INPAINT, { mask: "img:64x64|edit" }));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.taskIds).toEqual([body.taskId]);
    expect(body.createdTaskIds).toEqual([body.taskId]);
    const [task] = taskRows();
    expect(task).toMatchObject({
      id: body.taskId,
      type: "image_refinement",
      model: "prov::edit-model",
      relatedObject: { kind: "storyboard", id: "sb_1" },
    });
    const refine = task?.payload.refine as Record<string, unknown>;
    expect(refine).toMatchObject({
      mode: "inpaint",
      sourceCandidateId: "mcd_src",
      sourceRef: "storage/images/src.png",
      width: 64,
      height: 64,
      prompt: "把雨衣改成红色",
      featherPx: 4,
    });
    expect(refine.sourceSha256).toEqual(expect.any(String));
    // 蒙版字节已落盘，且响应体不含 Data Root 路径。
    expect(readFileSync(resolveDataPath(refine.maskRef as string), "utf8")).toBe("img:64x64|edit");
    expect(JSON.stringify(body)).not.toContain(dataDir);
    expect(db.select().from(mediaCandidates).all()).toEqual(candidatesBefore);
    expect(db.select().from(storyboards).all()).toEqual(boardBefore);
  });

  it("标记重绘：全透明标记层按无标记处理并删除文件，有标记保留", async () => {
    const transparent = await call(
      refineRequest(
        { mode: "mark_edit", instruction: "把杯子移到左边" },
        { markup: "img:64x64|transparent" },
      ),
    );
    expect(transparent.status).toBe(200);
    const first = taskRows()[0]?.payload.refine as Record<string, unknown>;
    expect(first.markupOverlayRef).toBeUndefined();
    expect(first.instruction).toBe("把杯子移到左边");
    expect(storedImageFiles()).toEqual([]);

    const marked = await call(
      refineRequest({ mode: "mark_edit", instruction: "改成夜景" }, { markup: "img:64x64|marks" }),
    );
    expect(marked.status).toBe(200);
    const second = taskRows().find(
      (row) => (row.payload.refine as { instruction?: string }).instruction === "改成夜景",
    );
    const markupRef = (second?.payload.refine as { markupOverlayRef?: string }).markupOverlayRef;
    expect(markupRef).toBeDefined();
    expect(existsSync(resolveDataPath(markupRef as string))).toBe(true);
  });

  it("光影重生成成功入队，payload 带光影规格且不带蒙版", async () => {
    const response = await call(refineRequest({ mode: "view_relight", lighting: LIGHTING }));
    expect(response.status).toBe(200);
    const refine = taskRows()[0]?.payload.refine as Record<string, unknown>;
    expect(refine).toMatchObject({ mode: "view_relight", lighting: LIGHTING });
    expect(refine.maskRef).toBeUndefined();
  });

  it("入队不碰资产表以外的目标状态（目标是资产时同样不改）", async () => {
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "Hero",
        generationState: "succeeded",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(mediaCandidates)
      .values({
        id: "mcd_asset",
        projectId: "prj_1",
        targetKind: "asset",
        targetId: "ast_1",
        mediaKind: "image",
        filePath: "storage/images/src.png",
        state: "succeeded",
        createdAt: 5,
      })
      .run();
    const before = db.select().from(assets).all();
    const response = await call(
      refineRequest({ mode: "view_relight", lighting: LIGHTING }),
      "prj_1",
      "mcd_asset",
    );
    expect(response.status).toBe(200);
    expect(db.select().from(assets).all()).toEqual(before);
  });
});
