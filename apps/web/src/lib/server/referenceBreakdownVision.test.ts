import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LlmCallInput } from "@muvka/agent";
import { BREAKDOWN_MAX_VISION_SHOTS } from "@muvka/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  BREAKDOWN_VISION_CONSECUTIVE_FAILURE_LIMIT,
  BREAKDOWN_VISION_PROMPT_VERSION,
  BREAKDOWN_VISION_SHORT_SHOT_MS,
  analyzeBreakdownShots,
  createBreakdownShotAnalyzer,
  resolveBreakdownVisionModel,
} from "./referenceBreakdownVision";
import { VISION_IMAGE_MAX_BYTES } from "./visionAttachment";

const tempRoot = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\e03-vision-test";
let dir = "";
let frameA = "";
let frameB = "";
let frameC = "";

beforeAll(() => {
  mkdirSync(tempRoot, { recursive: true });
  dir = mkdtempSync(join(tempRoot, "vision-"));
  frameA = join(dir, "a.jpg");
  frameB = join(dir, "b.jpg");
  frameC = join(dir, "c.jpg");
  for (const file of [frameA, frameB, frameC]) writeFileSync(file, "jpeg-bytes");
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function reply(text: string) {
  return vi.fn(async (_request: LlmCallInput) => ({ text }) as never);
}

const okJson = JSON.stringify({
  shotSize: "close_up",
  cameraMovement: "push_in",
  action: "A man opens a door.",
});

describe("resolveBreakdownVisionModel", () => {
  const providerDef = (models: unknown[]) => ({ models }) as never;

  it("默认文本模型声明了视觉才可用", () => {
    const result = resolveBreakdownVisionModel({} as never, "p1", {
      defaultTextModelName: () => "vm",
      resolveTextLlm: () =>
        ({
          providerDef: providerDef([{ kind: "text", modelName: "vm", supportsVision: true }]),
          modelName: "vm",
          providerId: "prov",
        }) as never,
    });
    expect(result).toEqual({ state: "available", modelName: "vm", providerId: "prov" });
  });

  it("未声明视觉、找不到声明、解析抛错都是 unavailable", () => {
    const base = { defaultTextModelName: () => "vm" };
    const make = (models: unknown[]) => ({
      ...base,
      resolveTextLlm: () =>
        ({ providerDef: providerDef(models), modelName: "vm", providerId: "prov" }) as never,
    });
    expect(
      resolveBreakdownVisionModel({} as never, "p1", make([{ kind: "text", modelName: "vm" }])),
    ).toEqual({ state: "unavailable", reason: "model_not_vision" });
    expect(resolveBreakdownVisionModel({} as never, "p1", make([]))).toEqual({
      state: "unavailable",
      reason: "model_not_vision",
    });
    expect(
      resolveBreakdownVisionModel({} as never, "p1", {
        ...base,
        resolveTextLlm: () => {
          throw new Error("no model");
        },
      }),
    ).toEqual({ state: "unavailable", reason: "no_text_model" });
  });
});

describe("createBreakdownShotAnalyzer", () => {
  it("system prompt 是宿主常量，不含项目标题与模型名；请求带版本号与枚举", async () => {
    const call = reply(okJson);
    const analyze = createBreakdownShotAnalyzer({ model: "secret-model-x", call });
    const vision = await analyze({ durationMs: 3000, framePaths: [frameA, frameB, frameC] });
    expect(vision).toMatchObject({ shotSize: "close_up", cameraMovement: "push_in" });
    const request = call.mock.calls[0]?.[0] as LlmCallInput;
    expect(request.system).not.toContain("secret-model-x");
    expect(request.model).toBe("secret-model-x");
    expect(request.purpose).toBe("structured_generation");
    const content = (request.messages[0] as { content: Array<{ type: string; text?: string }> })
      .content;
    const payload = JSON.parse(content[0]?.text ?? "{}");
    expect(payload.promptVersion).toBe(BREAKDOWN_VISION_PROMPT_VERSION);
    expect(payload.durationMs).toBe(3000);
    expect(payload.shotSizeOptions).toContain("wide");
    expect(payload.cameraMovementOptions).toContain("static");
    expect(content.filter((part) => part.type === "image_url")).toHaveLength(3);
  });

  it("短于 600 ms 的镜头只发一张图，运镜强制 uncertain", async () => {
    const call = reply(okJson);
    const analyze = createBreakdownShotAnalyzer({ model: "m", call });
    const vision = await analyze({
      durationMs: BREAKDOWN_VISION_SHORT_SHOT_MS - 1,
      framePaths: [frameA, frameB, frameC],
    });
    const content = (
      (call.mock.calls[0]?.[0] as LlmCallInput).messages[0] as { content: Array<{ type: string }> }
    ).content;
    expect(content.filter((part) => part.type === "image_url")).toHaveLength(1);
    expect(vision.cameraMovement).toBe("uncertain");
  });

  it("枚举外取值、多余字段、非 JSON 都被拒", async () => {
    for (const text of [
      JSON.stringify({ shotSize: "huge", cameraMovement: "static", action: "x" }),
      JSON.stringify({ shotSize: "wide", cameraMovement: "fly", action: "x" }),
      JSON.stringify({ shotSize: "wide", cameraMovement: "static", action: "x", extra: 1 }),
      "not json",
    ]) {
      const analyze = createBreakdownShotAnalyzer({ model: "m", call: reply(text) });
      await expect(analyze({ durationMs: 2000, framePaths: [frameA] })).rejects.toThrow();
    }
  });

  it("uncertain 是合法取值；单帧超预算抛错", async () => {
    const analyze = createBreakdownShotAnalyzer({
      model: "m",
      call: reply(
        JSON.stringify({ shotSize: "uncertain", cameraMovement: "uncertain", action: "" }),
      ),
    });
    await expect(analyze({ durationMs: 2000, framePaths: [frameA] })).resolves.toMatchObject({
      shotSize: "uncertain",
    });
    const big = join(dir, "big.jpg");
    writeFileSync(big, Buffer.alloc(VISION_IMAGE_MAX_BYTES + 1));
    await expect(analyze({ durationMs: 2000, framePaths: [big] })).rejects.toThrow();
  });
});

describe("analyzeBreakdownShots", () => {
  const shots = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      shotId: `s${index}`,
      durationMs: 2000,
      framePaths: [frameA],
    }));
  const vision = { shotSize: "wide", cameraMovement: "static", action: "x", notes: "" } as const;

  it("单镜失败不影响其余镜头，整体为 partial", async () => {
    let calls = 0;
    const analyze = vi.fn(async () => {
      calls += 1;
      if (calls === 2) throw new Error("boom");
      return vision;
    });
    const result = await analyzeBreakdownShots({ shots: shots(4), analyze });
    expect(result.shots.map((shot) => shot.state)).toEqual(["done", "failed", "done", "done"]);
    expect(result.visionState).toBe("partial");
    expect(analyze).toHaveBeenCalledTimes(4);
  });

  it("全部成功为 done", async () => {
    const result = await analyzeBreakdownShots({ shots: shots(3), analyze: async () => vision });
    expect(result.visionState).toBe("done");
    expect(result.shots.every((shot) => shot.state === "done")).toBe(true);
  });

  it("连续 5 镜失败后其余标 failed 且不再调用，整体 partial", async () => {
    const analyze = vi.fn(async () => {
      throw new Error("down");
    });
    const result = await analyzeBreakdownShots({ shots: shots(9), analyze });
    expect(BREAKDOWN_VISION_CONSECUTIVE_FAILURE_LIMIT).toBe(5);
    expect(analyze).toHaveBeenCalledTimes(5);
    expect(result.shots.every((shot) => shot.state === "failed")).toBe(true);
    expect(result.visionState).toBe("partial");
  });

  it("成功会清零连续失败计数", async () => {
    let n = 0;
    const analyze = vi.fn(async () => {
      n += 1;
      if (n % 5 === 0) return vision;
      throw new Error("flaky");
    });
    const result = await analyzeBreakdownShots({ shots: shots(10), analyze });
    expect(analyze).toHaveBeenCalledTimes(10);
    expect(result.shots.filter((shot) => shot.state === "done")).toHaveLength(2);
  });

  it("超过单次上限的镜头标 skipped_limit", async () => {
    const result = await analyzeBreakdownShots({
      shots: shots(BREAKDOWN_MAX_VISION_SHOTS + 2),
      analyze: async () => vision,
    });
    expect(result.shots.slice(-2).map((shot) => shot.state)).toEqual([
      "skipped_limit",
      "skipped_limit",
    ]);
    expect(result.visionState).toBe("partial");
  });

  it("取消信号中止后续镜头并抛出", async () => {
    const controller = new AbortController();
    const analyze = vi.fn(async () => {
      controller.abort();
      return vision;
    });
    await expect(
      analyzeBreakdownShots({ shots: shots(3), analyze, abortSignal: controller.signal }),
    ).rejects.toThrow();
    expect(analyze).toHaveBeenCalledTimes(1);
  });
});
