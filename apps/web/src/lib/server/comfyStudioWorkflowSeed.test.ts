import { join } from "node:path";
import { comfyApiFiles, createDb, eq, runMigrations } from "@markartland/db";
import { COMFYUI_LOCAL_WORKFLOW_FILES, COMFYUI_LOCAL_WORKFLOW_IDS } from "@markartland/providers";
import { describe, expect, it, vi } from "vitest";
import { ensureBuiltinStudioWorkflows } from "./comfyStudioWorkflowSeed";

/**
 * 内置 studio 工作流的幂等注册（F-046）：空库启用 ComfyUI 后行齐全且 id 与钉住值一致，
 * 重复调用不增行、不重置已适配的状态。用临时内存库，不碰真实数据根。
 */

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

const STUDIO_FILES = COMFYUI_LOCAL_WORKFLOW_FILES.filter((entry) => entry.key.startsWith("studio"));
const noAdapt = () => vi.fn(async () => undefined);

describe("ensureBuiltinStudioWorkflows", () => {
  it("空库注册全部 studio 工作流，id 与 COMFYUI_LOCAL_WORKFLOW_IDS 一致，且不碰 H3 Config A", () => {
    const db = makeDb();
    const adapt = noAdapt();
    const result = ensureBuiltinStudioWorkflows(db, { adapt });

    expect(STUDIO_FILES).toHaveLength(7);
    const expectedIds = STUDIO_FILES.map((entry) => COMFYUI_LOCAL_WORKFLOW_IDS[entry.key]).sort();
    expect(result.skipped).toEqual([]);
    expect([...result.created].sort()).toEqual(expectedIds);
    const rows = db.select().from(comfyApiFiles).all();
    expect(rows.map((row) => row.id).sort()).toEqual(expectedIds);
    for (const entry of STUDIO_FILES) {
      const row = rows.find((candidate) => candidate.id === COMFYUI_LOCAL_WORKFLOW_IDS[entry.key]);
      expect(row).toMatchObject({ name: entry.name, kind: entry.kind });
      expect(row?.json.length).toBeGreaterThan(2);
    }
    // 新行各触发一次适配（与导入入口同一后台流程）。
    expect(adapt).toHaveBeenCalledTimes(7);
  });

  it("二次调用不增行，也不把已适配的行重置回 adapting", () => {
    const db = makeDb();
    ensureBuiltinStudioWorkflows(db, { adapt: noAdapt() });
    const id = COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i;
    db.update(comfyApiFiles)
      .set({ status: "ready", meta: "{}" })
      .where(eq(comfyApiFiles.id, id))
      .run();

    const adapt = noAdapt();
    const second = ensureBuiltinStudioWorkflows(db, { adapt });

    expect(second.created).toEqual([]);
    expect([...second.existing].sort()).toEqual(
      STUDIO_FILES.map((entry) => COMFYUI_LOCAL_WORKFLOW_IDS[entry.key]).sort(),
    );
    expect(db.select().from(comfyApiFiles).all()).toHaveLength(7);
    expect(db.select().from(comfyApiFiles).where(eq(comfyApiFiles.id, id)).get()?.status).toBe(
      "ready",
    );
    expect(adapt).not.toHaveBeenCalled();
  });

  it("文件缺失或内容与钉住 id 不符时跳过并记录原因，不抛错也不写错误 id", () => {
    const db = makeDb();
    const result = ensureBuiltinStudioWorkflows(db, {
      adapt: noAdapt(),
      readWorkflowJson: (file) =>
        file === "studio_image_t2i_qwenimage21.json"
          ? null
          : file === "studio_image_ref1_qwenimage21.json"
            ? '{"tampered":true}'
            : undefined,
    });
    const reasons = Object.fromEntries(result.skipped.map((item) => [item.key, item.reason]));
    expect(reasons.studioImageT2i).toBe("file_missing");
    expect(reasons.studioImageRef1).toBe("id_mismatch");
    expect(db.select().from(comfyApiFiles).where(eq(comfyApiFiles.name, "x")).all()).toEqual([]);
    expect(
      db
        .select()
        .from(comfyApiFiles)
        .all()
        .some((row) => row.id === COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i),
    ).toBe(false);
  });

  it("适配崩溃只把该行标 failed，不影响注册结果", async () => {
    const db = makeDb();
    const adapt = vi.fn(async () => {
      throw new Error("boom");
    });
    const result = ensureBuiltinStudioWorkflows(db, { adapt });
    expect(result.created).toHaveLength(7);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const rows = db.select().from(comfyApiFiles).all();
    expect(rows.every((row) => row.status === "failed")).toBe(true);
  });
});
