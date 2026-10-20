/**
 * 衍生资产的尺寸与主图参考验收：真实 worker 编译、参考图内联和候选落盘，只替换 HTTP 边界。
 * 使用临时 Data Root 与内存库，不读取正式密钥或消耗真实生成配额。
 * 同因修复与红绿证据见 docs/fixlog/2026-10-20-seedream-pro-size.md。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assets,
  derivedAssets,
  mediaCandidates,
  providerConfigs,
  resolveDataPath,
} from "@muvka/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeVoiceDb, voiceTask } from "./__fixtures__/voiceWorkerKit";
import { encodeModelRef } from "./llm";

const transport = vi.hoisted(() => ({ requests: [] as Record<string, unknown>[] }));
const png = Buffer.from("89504e470d0a1a0a0000000049454e44", "hex");
vi.mock("./outboundPolicy", () => {
  const fake = async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      transport.requests.push(body);
      if (body.size !== "1K" && body.size !== "2K") {
        return Response.json(
          { error: { message: "The parameter size is not valid" } },
          { status: 400 },
        );
      }
      return Response.json({ data: [{ url: "https://fake.test/derived.png" }] });
    }
    return new Response(Buffer.from("89504e470d0a1a0a0000000049454e44", "hex"), {
      headers: { "content-type": "image/png" },
    });
  };
  return { providerPolicyFetch: fake, fetchWithOutboundPolicy: fake };
});
import { runImageGeneration } from "./workers";

const root = mkdtempSync(join(tmpdir(), "derived-image-size-"));
const previousRoot = process.env.MUVKA_DATA_DIR;
beforeAll(() => {
  process.env.MUVKA_DATA_DIR = root;
  writeFileSync(join(root, "primary.png"), png);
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
  transport.requests = [];
});

describe("带基础主图的 Seedream Pro 衍生资产", () => {
  it.each(["scene", "character", "prop"] as const)(
    "regression: %s 衍生图使用有效尺寸并保留主图参考（2026-10-20）",
    async (type) => {
      const model = encodeModelRef("doubao-seedream", "doubao-seedream-5-0-pro-260628");
      const db = makeVoiceDb([{ id: "doubao-seedream", models: [] }]);
      db.update(providerConfigs).set({ userId: "usr_1" }).run();
      db.insert(assets)
        .values({
          id: "base",
          projectId: "prj_1",
          type,
          name: "Primary",
          generatedImagePath: "primary.png",
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
      db.insert(derivedAssets)
        .values({
          id: "derived",
          projectId: "prj_1",
          baseAssetId: "base",
          kind: "other",
          name: "Corridor view",
          prompt: "A corridor view preserving the primary design",
          promptStatus: "authored",
          createdAt: 1,
        })
        .run();
      const task = voiceTask(
        "derived_asset_generation",
        { kind: "derived_asset", id: "derived" },
        model,
      );

      await runImageGeneration(db, task, "derived_asset");

      expect(transport.requests).toHaveLength(1);
      expect(transport.requests[0]).toMatchObject({
        model: "doubao-seedream-5-0-pro-260628",
        size: "2K",
        image: `data:image/png;base64,${png.toString("base64")}`,
      });
      const candidate = db.select().from(mediaCandidates).get();
      expect(candidate).toMatchObject({
        targetKind: "derived_asset",
        targetId: "derived",
        state: "succeeded",
      });
      expect(readFileSync(resolveDataPath(candidate?.filePath as string))).toEqual(png);
      expect(db.select().from(derivedAssets).get()).toMatchObject({
        generationState: "idle",
        errorReason: null,
      });
      expect(db.select().from(assets).where(eq(assets.id, "base")).get()?.generatedImagePath).toBe(
        "primary.png",
      );
      expect(readFileSync(join(root, "primary.png"))).toEqual(png);
    },
  );
});
