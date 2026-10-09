/**
 * ComfyUI 工作流选择与出图重复告警（D-058）。
 *
 * 守护：没有显式工作流 id 时，同时间注册的多份工作流必须确定地选同一份（先看是否 ready，
 * 再按 createdAt 新旧，最后按 id 排序），而不是取决于 SQLite 的行顺序；同一项目短时间内
 * 两张图字节完全相同时，要在任务诊断里留下告警。
 * 真实依赖：内存库 + 真实迁移 + 临时 Data Root；不发任何网络请求。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  comfyApiFiles,
  createDb,
  projects,
  resolveDataPath,
  runMigrations,
  users,
} from "@markartland/db";
import { COMFYUI_LOCAL_WORKFLOW_IDS } from "@markartland/providers";
import { afterAll, describe, expect, it } from "vitest";
import { recordMediaCandidate } from "./mediaCandidates";
import { detectDuplicateImageOutput, resolveComfyWorkflow } from "./workers";

const previousDataDir = process.env.MARKARTLAND_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), "comfy-resolution-data-"));
process.env.MARKARTLAND_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const migrationsDirectory = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "Comfy", createdAt: 1, updatedAt: 1 })
    .run();
  return db;
}

type Db = ReturnType<typeof makeDb>;

function addWorkflow(
  db: Db,
  input: { id: string; kind?: string; createdAt: number; status?: string },
) {
  db.insert(comfyApiFiles)
    .values({
      id: input.id,
      name: input.id,
      kind: input.kind ?? "image",
      json: JSON.stringify({ workflow: input.id }),
      status: input.status ?? "ready",
      createdAt: input.createdAt,
    })
    .run();
}

describe("resolveComfyWorkflow without an explicit id", () => {
  it("picks the same workflow for several candidates registered at the same time", () => {
    const orders = [
      ["wf_b", "wf_c", "wf_a"],
      ["wf_c", "wf_a", "wf_b"],
      ["wf_a", "wf_b", "wf_c"],
    ];
    const picked = orders.map((order) => {
      const db = makeDb();
      for (const id of order) addWorkflow(db, { id, createdAt: 100 });
      return resolveComfyWorkflow(db, "image").id;
    });

    // 同时间戳时按 id 升序，与插入顺序无关。
    expect(picked).toEqual(["wf_a", "wf_a", "wf_a"]);
  });

  it("prefers a ready workflow over a newer one that is still adapting or failed", () => {
    const db = makeDb();
    addWorkflow(db, { id: "wf_ready", createdAt: 100 });
    addWorkflow(db, { id: "wf_adapting", createdAt: 200, status: "adapting" });
    addWorkflow(db, { id: "wf_failed", createdAt: 300, status: "failed" });

    expect(resolveComfyWorkflow(db, "image").id).toBe("wf_ready");
  });

  it("still takes the newest ready workflow and only looks at the requested kind", () => {
    const db = makeDb();
    addWorkflow(db, { id: "wf_old", createdAt: 100 });
    addWorkflow(db, { id: "wf_new", createdAt: 200 });
    addWorkflow(db, { id: "wf_video", kind: "video", createdAt: 300 });

    expect(resolveComfyWorkflow(db, "image").id).toBe("wf_new");
    expect(resolveComfyWorkflow(db, "video").id).toBe("wf_video");
  });

  it("falls back to a non-ready workflow when nothing else is registered, and rejects a dead id", () => {
    const db = makeDb();
    addWorkflow(db, { id: "wf_only", createdAt: 100, status: "adapting" });

    expect(resolveComfyWorkflow(db, "image").id).toBe("wf_only");
    expect(() => resolveComfyWorkflow(db, "image", "wf_gone")).toThrow("workflow_binding_missing");
    expect(resolveComfyWorkflow(db, "image", "wf_only").id).toBe("wf_only");
    expect(() => resolveComfyWorkflow(db, "video")).toThrow("No ComfyUI video workflow");
  });
});

describe("resolveComfyWorkflow with a pinned built-in id", () => {
  it("registers a missing built-in studio workflow on demand and still rejects unknown ids", () => {
    const db = makeDb();
    const id = COMFYUI_LOCAL_WORKFLOW_IDS.studioImageCompose1;
    const resolved = resolveComfyWorkflow(db, "image", id);
    expect(resolved.id).toBe(id);
    expect(resolved.json.length).toBeGreaterThan(10);
    expect(() => resolveComfyWorkflow(db, "image", "cwf_unknown")).toThrow(
      "workflow_binding_missing",
    );
  });
});

describe("resolveComfyWorkflow 按可提供的参考图数选档（2026-10-09）", () => {
  // fixlog：docs/fixlog/2026-10-09-批量生成提示词模型回落与工作流选档.md
  /** 一份可探测的最小文生图工作流；`referenceCount` 个 LoadImage 位即它需要的参考图数。 */
  function composeGraph(referenceCount: number): string {
    const graph: Record<string, { class_type: string; inputs: Record<string, unknown> }> = {
      "1": {
        class_type: "UNETLoader",
        inputs: { unet_name: "qwen_image.safetensors", weight_dtype: "default" },
      },
      "2": {
        class_type: "CLIPLoader",
        inputs: { clip_name: "qwen_vl.safetensors", type: "qwen_image" },
      },
      "3": { class_type: "CLIPTextEncode", inputs: { text: "the prompt", clip: ["2", 0] } },
      "4": {
        class_type: "KSampler",
        inputs: { model: ["1", 0], positive: ["3", 0], latent_image: ["1", 0], seed: 1 },
      },
      "5": { class_type: "VAEDecode", inputs: { samples: ["4", 0] } },
      "6": { class_type: "SaveImage", inputs: { images: ["5", 0] } },
    };
    for (let index = 0; index < referenceCount; index += 1) {
      graph[String(10 + index)] = {
        class_type: "LoadImage",
        inputs: { image: `ref_${index}.png` },
      };
    }
    return JSON.stringify(graph);
  }

  function addGraphWorkflow(db: Db, id: string, referenceCount: number, createdAt: number) {
    db.insert(comfyApiFiles)
      .values({
        id,
        name: id,
        kind: "image",
        json: composeGraph(referenceCount),
        status: "ready",
        createdAt,
      })
      .run();
  }

  it("0 参考的意图选中文生图档，而不是最新的双参考工作流", () => {
    const db = makeDb();
    addGraphWorkflow(db, "wf_t2i", 0, 100);
    addGraphWorkflow(db, "wf_ref1", 1, 200);
    addGraphWorkflow(db, "wf_ref2", 2, 300);

    expect(resolveComfyWorkflow(db, "image", undefined, 0).id).toBe("wf_t2i");
    expect(resolveComfyWorkflow(db, "image", undefined, 1).id).toBe("wf_ref1");
    expect(resolveComfyWorkflow(db, "image", undefined, 2).id).toBe("wf_ref2");
  });

  it("没有容量恰好的档位时选可行档里容量最大的，与注册先后无关", () => {
    const db = makeDb();
    addGraphWorkflow(db, "wf_t2i", 0, 100);
    addGraphWorkflow(db, "wf_ref2", 2, 200);
    addGraphWorkflow(db, "wf_ref1", 1, 300);

    // 3 张参考：没有恰好的 3 参考档，容量最大的可行档是 2 参考工作流，即使它更旧。
    expect(resolveComfyWorkflow(db, "image", undefined, 3).id).toBe("wf_ref2");
  });

  it("一个可行档都没有时维持既有最新优先，让投影门给出可行动错误", () => {
    const db = makeDb();
    addGraphWorkflow(db, "wf_ref1", 1, 100);
    addGraphWorkflow(db, "wf_ref2", 2, 300);

    expect(resolveComfyWorkflow(db, "image", undefined, 0).id).toBe("wf_ref2");
  });

  it("pin 了工作流 id 时忽略容量约束，仍然按 pin 选择", () => {
    const db = makeDb();
    addGraphWorkflow(db, "wf_t2i", 0, 100);
    addGraphWorkflow(db, "wf_ref2", 2, 300);

    expect(resolveComfyWorkflow(db, "image", "wf_ref2", 0).id).toBe("wf_ref2");
  });

  it("不传约束时行为与旧版一致（最新 ready 优先）", () => {
    const db = makeDb();
    addGraphWorkflow(db, "wf_t2i", 0, 100);
    addGraphWorkflow(db, "wf_ref2", 2, 300);

    expect(resolveComfyWorkflow(db, "image").id).toBe("wf_ref2");
  });
});

describe("detectDuplicateImageOutput", () => {
  function candidate(db: Db, targetId: string, name: string, bytes: string, createdAt: number) {
    const filePath = `storage/images/${name}.png`;
    const fullPath = resolveDataPath(filePath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, bytes);
    return recordMediaCandidate(db, {
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId,
      mediaKind: "image",
      filePath,
      state: "succeeded",
      select: false,
      createdAt,
    });
  }

  it("reports another target whose recent image has identical bytes", () => {
    const db = makeDb();
    const other = candidate(db, "sb_1", "dup-a", "same bytes", 1_000);
    const current = candidate(db, "sb_2", "dup-b", "same bytes", 2_000);

    const result = detectDuplicateImageOutput(db, {
      projectId: "prj_1",
      candidateId: current.id,
      nowMs: 3_000,
    });

    expect(result).toMatchObject({
      duplicates: [{ candidateId: other.id, targetKind: "storyboard", targetId: "sb_1" }],
    });
    expect(result?.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("stays silent for different bytes, the same target, or images outside the batch window", () => {
    const db = makeDb();
    candidate(db, "sb_1", "diff-a", "bytes one", 2_000);
    candidate(db, "sb_2", "same-target-old", "bytes two", 2_000);
    const current = candidate(db, "sb_2", "diff-b", "bytes two", 2_500);
    candidate(db, "sb_3", "old-batch", "bytes two", 1_000);

    expect(
      detectDuplicateImageOutput(db, {
        projectId: "prj_1",
        candidateId: current.id,
        nowMs: 3_000,
        windowMs: 1_500,
      }),
    ).toBeNull();
  });
});
