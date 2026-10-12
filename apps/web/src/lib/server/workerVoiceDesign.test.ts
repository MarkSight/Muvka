/**
 * 音色设计 worker（D-404）：描述 → 若干试听候选，每个候选是一个草稿 profile 加一条待选锚点候选。
 *
 * 规格：
 *   1. 按候选数各合成一次 `design` 模式试听：请求带音色描述；试听文本 = 固定试听脚本 + 本角色台词里最长的一句，
 *      同时就是锚点转写。
 *   2. 每个候选落一条草稿设计音色（带描述、性别来自角色设定）与一条待选锚点候选；资产回到 `idle`，等用户选定。
 *   3. 没给描述时用模板让文本模型生成并校验；两次都含模仿真人的表述 → `voice_description_invalid`，不合成。
 *   4. 模型不支持 `design` → 请求前以 `tts_mode_unsupported` 失败；质检不达标的候选记失败原因而不是待选。
 * 替身：出站（记录请求体）、时长 / 质检 / 描述生成走 `deps`。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assets, mediaCandidates, storyboards, voiceProfiles } from "@markartland/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeVoiceDb, voiceTask } from "./__fixtures__/voiceWorkerKit";
import { encodeModelRef } from "./llm";
import { VOICE_AUDITION_SCRIPT } from "./voiceProfileRuntime";

const fakeProvider = vi.hoisted(() => ({ speech: [] as Record<string, unknown>[] }));

vi.mock("./outboundPolicy", () => {
  const fake = async (url: string, init?: RequestInit): Promise<Response> => {
    if ((init?.method ?? "GET") === "POST" && String(url).endsWith("/v1/audio/speech")) {
      fakeProvider.speech.push(JSON.parse(String(init?.body)));
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        headers: { "content-type": "audio/wav" },
      });
    }
    return new Response("not found", { status: 404 });
  };
  return {
    providerPolicyFetch: (url: string, init?: RequestInit) => fake(String(url), init),
    fetchWithOutboundPolicy: (url: string, init?: RequestInit) => fake(String(url), init),
  };
});

import { runVoiceDesign } from "./workers";

const dataRoot = mkdtempSync(join(tmpdir(), "worker-voice-design-"));
const previousDataRoot = process.env.MARKARTLAND_DATA_DIR;
const DESIGN_MODEL = encodeModelRef(
  "qwen3-tts-voicedesign-local",
  "Qwen3-TTS-12Hz-1.7B-VoiceDesign",
);
const PRESET_MODEL = encodeModelRef(
  "qwen3-tts-customvoice-local",
  "Qwen3-TTS-12Hz-1.7B-CustomVoice",
);
beforeAll(() => {
  process.env.MARKARTLAND_DATA_DIR = dataRoot;
});
afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataRoot;
  rmSync(dataRoot, { recursive: true, force: true });
});
beforeEach(() => {
  fakeProvider.speech = [];
});

const makeDb = () =>
  makeVoiceDb([
    { id: "qwen3-tts-voicedesign-local", models: ["Qwen3-TTS-12Hz-1.7B-VoiceDesign"] },
    { id: "qwen3-tts-customvoice-local", models: ["Qwen3-TTS-12Hz-1.7B-CustomVoice"] },
  ]);

const goodQa = {
  durationMs: 15000,
  integratedLufs: -20,
  truePeakDb: -3,
  leadingSilenceMs: 50,
  sampleRateHz: 48000,
};

function deps(overrides: Record<string, unknown> = {}) {
  return {
    measureQa: async () => goodQa,
    describeVoice: vi.fn(
      async () => "三十岁上下的女声，音色清亮偏冷，语速适中，情绪克制，普通话。",
    ),
    ...overrides,
  };
}

const designTask = (payload: Record<string, unknown> = {}, model = DESIGN_MODEL) =>
  voiceTask("voice_design", { kind: "asset", id: "ast_lin" }, model, payload, "task_design");

describe("runVoiceDesign", () => {
  it("按候选数合成 design 试听，每个候选一条草稿设计音色与一条待选锚点候选", async () => {
    const db = makeDb();
    db.insert(storyboards)
      .values({
        id: "sb_1",
        projectId: "prj_1",
        order: 0,
        videoDesc: {
          dialogue: [
            { characterAssetId: "ast_lin", speaker: "林晚", line: "短句", kind: "dialogue" },
            {
              characterAssetId: "ast_lin",
              speaker: "林晚",
              line: "这是林晚说得最长的一句台词",
              kind: "dialogue",
            },
            {
              characterAssetId: "ast_chen",
              speaker: "陈屿",
              line: "陈屿的一句特别特别特别长的台词不该被选中",
              kind: "dialogue",
            },
          ],
        },
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    await runVoiceDesign(
      db,
      designTask({ instructions: "温和稳重的中年女声", candidateCount: 3 }),
      undefined,
      deps(),
    );

    expect(fakeProvider.speech).toHaveLength(3);
    for (const body of fakeProvider.speech) {
      expect(body).toMatchObject({
        task_type: "VoiceDesign",
        instructions: "温和稳重的中年女声",
        response_format: "wav",
      });
      expect(String(body.input).startsWith(VOICE_AUDITION_SCRIPT)).toBe(true);
      expect(String(body.input)).toContain("这是林晚说得最长的一句台词");
      expect(String(body.input)).not.toContain("陈屿的一句");
    }
    const profiles = db.select().from(voiceProfiles).all();
    expect(profiles).toHaveLength(3);
    expect(profiles.every((p) => p.sourceKind === "designed" && p.state === "draft")).toBe(true);
    expect(profiles[0]).toMatchObject({
      designInstructions: "温和稳重的中年女声",
      gender: "female",
      sourceTtsModel: "Qwen3-TTS-12Hz-1.7B-VoiceDesign",
    });
    const candidates = db
      .select()
      .from(mediaCandidates)
      .where(eq(mediaCandidates.targetKind, "voice_profile"))
      .all();
    expect(candidates).toHaveLength(3);
    expect(candidates.every((c) => c.state === "succeeded" && c.selected === false)).toBe(true);
    expect(candidates[0]?.prompt).toBe(fakeProvider.speech[0]?.input);
    expect(db.select().from(assets).where(eq(assets.id, "ast_lin")).get()?.voiceBindState).toBe(
      "idle",
    );
  });

  it("没给描述：用模板生成并校验；两次都含模仿真人的表述 → voice_description_invalid，不合成", async () => {
    const db = makeDb();
    const describeVoice = vi.fn(async () => "模仿某位歌手的声线，低沉沙哑的女声，语速缓慢。");

    await expect(
      runVoiceDesign(db, designTask({ candidateCount: 1 }), undefined, deps({ describeVoice })),
    ).rejects.toThrow("voice_description_invalid");

    expect(describeVoice).toHaveBeenCalledTimes(2);
    expect(fakeProvider.speech).toHaveLength(0);
    expect(db.select().from(voiceProfiles).all()).toHaveLength(0);
    expect(db.select().from(assets).where(eq(assets.id, "ast_lin")).get()?.voiceBindState).toBe(
      "failed",
    );
  });

  it("没给描述：生成的描述合格就用它", async () => {
    const db = makeDb();

    await runVoiceDesign(db, designTask({ candidateCount: 1 }), undefined, deps());

    expect(fakeProvider.speech[0]?.instructions).toContain("三十岁上下的女声");
  });

  it("模型不支持 design：请求前以 tts_mode_unsupported 失败", async () => {
    const db = makeDb();

    await expect(
      runVoiceDesign(
        db,
        designTask({ instructions: "温和的女声" }, PRESET_MODEL),
        undefined,
        deps(),
      ),
    ).rejects.toThrow("tts_mode_unsupported");

    expect(fakeProvider.speech).toHaveLength(0);
  });

  it("质检不达标的候选记失败原因，不成为待选", async () => {
    const db = makeDb();

    await runVoiceDesign(
      db,
      designTask({ instructions: "温和的女声", candidateCount: 1 }),
      undefined,
      deps({ measureQa: async () => ({ ...goodQa, durationMs: 2000 }) }),
    );

    const candidate = db.select().from(mediaCandidates).get();
    expect(candidate).toMatchObject({ state: "failed", targetKind: "voice_profile" });
    expect(candidate?.errorReason).toContain("voice_sample_too_short");
  });
});
