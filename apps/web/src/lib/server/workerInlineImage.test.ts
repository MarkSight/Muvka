/**
 * 同步图片响应的真实 worker 回归：网络返回 URL 或 base64，存储与候选登记均使用真实实现。
 * 媒体预算在测试进程缩至 128 bytes，验证超限拒绝而不分配生产级大响应。
 * 回归记录：docs/fixlog/2026-10-16-漫剧全流程故障修复.md。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assets,
  derivedAssets,
  imageFlows,
  mediaCandidates,
  providerConfigs,
  resolveDataPath,
} from "@muvka/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeVoiceDb, voiceTask } from "./__fixtures__/voiceWorkerKit";
import { encodeModelRef } from "./llm";

const replies = vi.hoisted(() => ({
  body: {} as Record<string, unknown>,
  downloads: 0,
  requests: [] as Record<string, unknown>[],
  enforceProSize: false,
}));
const png = Buffer.from("89504e470d0a1a0a0000000049454e44", "hex");

vi.mock("@muvka/shared", async () => ({
  ...(await vi.importActual<typeof import("@muvka/shared")>("@muvka/shared")),
  MAX_GENERATED_MEDIA_BYTES: 128,
}));
vi.mock("./outboundPolicy", () => {
  const fake = async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const request = JSON.parse(String(init.body)) as Record<string, unknown>;
      replies.requests.push(request);
      if (replies.enforceProSize && request.size === "4K") {
        return Response.json(
          { error: { message: "The parameter size is not valid" } },
          { status: 400 },
        );
      }
      return Response.json(replies.body);
    }
    replies.downloads++;
    return new Response(Buffer.from("89504e470d0a1a0a0000000049454e44", "hex"), {
      headers: { "content-type": "image/png" },
    });
  };
  return { providerPolicyFetch: fake, fetchWithOutboundPolicy: fake };
});
import { runImageGeneration } from "./workers";

const root = mkdtempSync(join(tmpdir(), "worker-inline-image-"));
const previousRoot = process.env.MUVKA_DATA_DIR;
beforeAll(() => {
  process.env.MUVKA_DATA_DIR = root;
  vi.stubGlobal("fetch", () => {
    throw new Error("unexpected_global_network");
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
  if (previousRoot === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousRoot;
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  replies.body = {};
  replies.downloads = 0;
  replies.requests = [];
  replies.enforceProSize = false;
});

const model = encodeModelRef("doubao-seedream", "doubao-seedream-5-0-pro-260628");
function setup() {
  const db = makeVoiceDb([{ id: "doubao-seedream", models: [] }]);
  db.update(providerConfigs).set({ userId: "usr_1" }).run();
  db.insert(imageFlows)
    .values({
      id: "flow",
      projectId: "prj_1",
      prompt: "a blue cup",
      model,
      createdAt: 1,
    })
    .run();
  return {
    db,
    task: voiceTask("image_flow_generation", { kind: "image_flow", id: "flow" }, model),
  };
}

describe("同步图片响应保存", () => {
  it("URL 回包仍下载到受管存储", async () => {
    const { db, task } = setup();
    replies.body = { data: [{ url: "https://fake.test/image.png" }] };
    await runImageGeneration(db, task, "image_flow");
    const ref = db.select().from(imageFlows).get()?.resultImagePath;
    expect(readFileSync(resolveDataPath(ref as string))).toEqual(png);
    expect(replies.downloads).toBe(1);
  });

  it("regression: 仅 base64 图片回包保存为可读 PNG（2026-10-16）", async () => {
    const { db, task } = setup();
    replies.body = { data: [{ b64_json: png.toString("base64") }] };
    await runImageGeneration(db, task, "image_flow");
    const ref = db.select().from(imageFlows).get()?.resultImagePath;
    expect(ref).toMatch(/\.png$/);
    expect(readFileSync(resolveDataPath(ref as string))).toEqual(png);
    expect(replies.downloads).toBe(0);
    expect(db.select().from(mediaCandidates).get()?.state).toBe("succeeded");
  });

  it.each([
    ["空回包", {}],
    ["非法 base64", { data: [{ b64_json: "!!!!" }] }],
    ["非图片字节", { data: [{ b64_json: Buffer.from("not an image").toString("base64") }] }],
    [
      "超限字节",
      { data: [{ b64_json: Buffer.concat([png, Buffer.alloc(129)]).toString("base64") }] },
    ],
  ])("%s 被拒绝且没有成功候选", async (_name, body) => {
    const { db, task } = setup();
    replies.body = body;
    await expect(runImageGeneration(db, task, "image_flow")).rejects.toThrow();
    expect(
      db
        .select()
        .from(mediaCandidates)
        .all()
        .filter((row) => row.state === "succeeded"),
    ).toHaveLength(0);
    expect(db.select().from(imageFlows).get()?.resultImagePath).toBeNull();
  });

  it("URL 和 base64 同时返回时沿用 URL 优先", async () => {
    const { db, task } = setup();
    replies.body = {
      data: [{ url: "https://fake.test/image.png", b64_json: png.toString("base64") }],
    };
    await runImageGeneration(db, task, "image_flow");
    expect(replies.downloads).toBe(1);
  });
});

// 原始失败：Pro 未指定尺寸时提交 4K，主图和派生图都被 HTTP 400 拒绝。
// 复盘：docs/fixlog/2026-10-20-seedream-pro-size.md。
describe("Seedream Pro 默认尺寸", () => {
  it.each(["asset", "derived_asset", "image_flow"] as const)(
    "regression: %s 默认尺寸不再被生成服务拒绝（2026-10-20）",
    async (kind) => {
      const { db } = setup();
      db.insert(assets)
        .values({
          id: "size_asset",
          projectId: "prj_1",
          type: "prop",
          name: "cup",
          prompt: "a blue cup",
          promptStatus: "authored",
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
      db.insert(derivedAssets)
        .values({
          id: "size_derived",
          projectId: "prj_1",
          baseAssetId: "size_asset",
          kind: "pose",
          name: "cup detail",
          prompt: "a close-up of a blue cup",
          promptStatus: "authored",
          createdAt: 1,
        })
        .run();
      const id =
        kind === "asset" ? "size_asset" : kind === "derived_asset" ? "size_derived" : "flow";
      const type =
        kind === "asset"
          ? "asset_image_generation"
          : kind === "derived_asset"
            ? "derived_asset_generation"
            : "image_flow_generation";
      const task = voiceTask(type, { kind, id }, model);
      replies.enforceProSize = true;
      replies.body = { data: [{ url: "https://fake.test/pro-2k.png" }] };
      await runImageGeneration(db, task, kind);
      expect(replies.requests).toHaveLength(1);
      expect(replies.requests[0]).toMatchObject({
        model: "doubao-seedream-5-0-pro-260628",
        size: "2K",
      });
      const candidate = db.select().from(mediaCandidates).get();
      expect(candidate?.state).toBe("succeeded");
      expect(readFileSync(resolveDataPath(candidate?.filePath as string))).toEqual(png);
    },
  );
});
