/**
 * 上传克隆样本的校验 worker（D-409）：授权声明、逐字转写、时长与预处理，产出草稿 profile 与待选锚点。
 *
 * 规格：
 *   1. 合格样本：预处理（单声道 48 kHz、修静音、响度归一）后质检，建一条 `uploaded` 草稿 profile（带授权声明与声明人），
 *      落一条待选锚点候选，并用 Base 克隆合成试听脚本作为试听候选。
 *   2. 拒收且带码，什么都不落：缺授权声明 / 声明人 `voice_consent_required`、缺转写 `voice_transcript_required`、
 *      样本过短 / 过长 `voice_sample_too_short` / `voice_sample_too_long`（不自动截断）。
 * 替身：出站、ffmpeg 预处理、质检。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mediaCandidates, toDataRef, voiceProfiles } from "@markartland/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeVoiceDb, voiceTask } from "./__fixtures__/voiceWorkerKit";
import { encodeModelRef } from "./llm";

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

import { runVoiceClonePrepare } from "./workers";

const dataRoot = mkdtempSync(join(tmpdir(), "worker-voice-clone-"));
const previousDataRoot = process.env.MARKARTLAND_DATA_DIR;
const CLONE_MODEL = encodeModelRef("qwen3-tts-base-local", "Qwen3-TTS-12Hz-1.7B-Base");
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
  makeVoiceDb([{ id: "qwen3-tts-base-local", models: ["Qwen3-TTS-12Hz-1.7B-Base"] }]);

const goodQa = {
  durationMs: 12000,
  integratedLufs: -20,
  truePeakDb: -3,
  leadingSilenceMs: 50,
  sampleRateHz: 48000,
};

let sampleCounter = 0;
function sampleRef(): string {
  mkdirSync(join(dataRoot, "uploads"), { recursive: true });
  sampleCounter += 1;
  const file = join(dataRoot, "uploads", `sample_${sampleCounter}.wav`);
  writeFileSync(file, "uploaded sample bytes");
  return toDataRef(file);
}

function setup(qa = goodQa) {
  const ffmpegCalls: string[][] = [];
  return {
    ffmpegCalls,
    deps: {
      measureQa: async () => qa,
      runFfmpeg: async (args: string[]) => {
        ffmpegCalls.push(args);
        writeFileSync(args[args.length - 1] as string, "processed");
      },
    },
  };
}

const payload = (overrides: Record<string, unknown> = {}) => ({
  sampleDataRef: sampleRef(),
  transcript: "这是样本里逐字说的话",
  consent: { kind: "own_voice", speakerName: "林晚的配音演员" },
  declaredByUserId: "usr_1",
  ...overrides,
});

const cloneTask = (data: Record<string, unknown>) =>
  voiceTask(
    "voice_clone_prepare",
    { kind: "asset", id: "ast_lin" },
    CLONE_MODEL,
    data,
    "task_clone",
  );

describe("runVoiceClonePrepare", () => {
  it("合格样本：预处理后建 uploaded 草稿 profile，落待选锚点与试听候选", async () => {
    const db = makeDb();
    const { deps, ffmpegCalls } = setup();

    await runVoiceClonePrepare(db, cloneTask(payload()), undefined, deps);

    const args = (ffmpegCalls[0] ?? []).join(" ");
    expect(args).toContain("-ac 1");
    expect(args).toContain("-ar 48000");
    expect(args).toContain("silenceremove");
    expect(args).toContain("loudnorm");
    const profile = db.select().from(voiceProfiles).get();
    expect(profile).toMatchObject({
      sourceKind: "uploaded",
      state: "draft",
      gender: "female",
      consent: { kind: "own_voice", declaredByUserId: "usr_1", speakerName: "林晚的配音演员" },
    });
    const candidates = db
      .select()
      .from(mediaCandidates)
      .where(eq(mediaCandidates.targetKind, "voice_profile"))
      .all();
    expect(candidates).toHaveLength(2);
    expect(candidates.some((c) => c.inputFingerprint?.startsWith("voice-anchor:"))).toBe(true);
    expect(candidates.some((c) => c.inputFingerprint?.startsWith("voice-audition:"))).toBe(true);
    // 试听：Base 克隆，以样本转写作参考。
    expect(fakeProvider.speech[0]).toMatchObject({
      task_type: "Base",
      ref_text: "这是样本里逐字说的话",
    });
  });

  it.each([
    ["缺授权声明", { consent: { kind: "none" } }, goodQa, "voice_consent_required"],
    ["缺声明人", { declaredByUserId: "" }, goodQa, "voice_consent_required"],
    ["缺转写", { transcript: "  " }, goodQa, "voice_transcript_required"],
    ["样本过短", {}, { ...goodQa, durationMs: 3000 }, "voice_sample_too_short"],
    ["样本过长", {}, { ...goodQa, durationMs: 45000 }, "voice_sample_too_long"],
  ])("%s：拒收带码，什么都不落", async (_label, override, qa, code) => {
    const db = makeDb();
    const { deps } = setup(qa);

    await expect(
      runVoiceClonePrepare(db, cloneTask(payload(override)), undefined, deps),
    ).rejects.toThrow(code);

    expect(db.select().from(voiceProfiles).all()).toHaveLength(0);
    expect(db.select().from(mediaCandidates).all()).toHaveLength(0);
    expect(fakeProvider.speech).toHaveLength(0);
  });
});
