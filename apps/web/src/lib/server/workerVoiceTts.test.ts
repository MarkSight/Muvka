/**
 * 音色绑定与按句克隆合成的 worker 守卫（D-403 / D-405 / D-406 / D-407 / D-408）。
 *
 * 为何用假出站面：TTS 与计费都走真实代码，只把 `providerPolicyFetch` 换成记录请求体的假 provider，
 * 才能断言「每句一次合成、每句用哪个锚点」；时长探测、质检与预混 ffmpeg 经 `deps` 注入，不碰真实二进制。
 * 规格：
 *   1. 绑定基于项目音色库：库里没有预设条目时按 TTS 模型的预设建 `preset` profile，选中的 profile 没有锚点就用
 *      CustomVoice 预设合成试听脚本定锚点；已就绪且未被占用的 profile 直接复用（不合成）。
 *   2. 唯一与锁定：同性别角色拿到不同 profile；候选耗尽 `voice_no_unique_voice`、性别未知 `voice_gender_unknown`，
 *      都不静默复用；已锁定的角色自动匹配跳过。
 *   3. 按句合成统一用 `reference_clone`：每句带说话人锚点的 data URI 与转写；旁白用项目旁白音色；
 *      Base 模型不收语气提示，提示被丢弃而不是报错。
 *   4. 逐句候选的指纹带 profile id、锚点哈希、转写与合成模型，起止时刻可读回；预混作为被选中的分镜音频。
 *   5. 失败带码：`voice_not_bound` / `voice_profile_not_ready` / `narrator_voice_missing` /
 *      `tts_reference_clone_unsupported` / `storyboard_no_dialogue`，且一句都不合成。
 *   6. 每句按自己的字符数单独计费，请求引用带句序号。
 * fixture：内存库；林晚、周岚（女）、陈屿（男）；Qwen3 CustomVoice（预设）与 Base（克隆）两条连接。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assets,
  characterBios,
  mediaCandidates,
  projects,
  providerConfigs,
  storyboards,
  voiceProfiles,
} from "@muvka/db";
import { BUILTIN_PROVIDERS } from "@muvka/providers";
import { connectionKindsForDefinition } from "@muvka/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type VoiceTestDb,
  makeVoiceDb,
  seedReadyProfile,
  voiceTask,
} from "./__fixtures__/voiceWorkerKit";
import { balance } from "./commerce";
import { defaultModelRefForKind } from "./defaultModels";
import { encodeModelRef } from "./llm";
import { loadShotDialogueLines } from "./shotDialogueTimeline";

const fakeProvider = vi.hoisted(() => ({
  speech: [] as Record<string, unknown>[],
  failInput: null as string | null,
  comfyCalls: [] as string[],
  comfyGraph: null as Record<string, unknown> | null,
  comfyFailure: null as "execution" | "receipt" | null,
}));

vi.mock("./ffmpeg", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ffmpeg")>()),
  runFfmpeg: async (args: string[]) => {
    const output = args.at(-1);
    if (!output) throw new Error("missing ffmpeg output");
    writeFileSync(output, "RIFF....WAVE");
  },
}));

vi.mock("./outboundPolicy", () => {
  const fake = async (url: string, init?: RequestInit): Promise<Response> => {
    if ((init?.method ?? "GET") === "POST" && String(url).endsWith("/v1/audio/speech")) {
      const body = JSON.parse(String(init?.body));
      fakeProvider.speech.push(body);
      if (body.input === fakeProvider.failInput) return new Response("failed", { status: 503 });
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        headers: { "content-type": "audio/wav" },
      });
    }
    return new Response("not found", { status: 404 });
  };
  return {
    providerPolicyFetch: (url: string, init?: RequestInit) => fake(String(url), init),
    fetchWithOutboundPolicy: async (url: string, options?: { init?: RequestInit }) => {
      const path = new URL(url).pathname;
      fakeProvider.comfyCalls.push(path);
      if (path === "/system_stats") {
        return Response.json({ system: { argv: ["main.py", "--input-directory", "/gpu/input"] } });
      }
      if (path === "/upload/image") {
        const file = (options?.init?.body as FormData).get("image");
        if (!(file instanceof File) || file.type !== "audio/wav")
          return new Response(null, { status: 400 });
        return Response.json({ name: file.name, type: "input", subfolder: "" });
      }
      if (path === "/prompt") {
        fakeProvider.comfyGraph = JSON.parse(String(options?.init?.body)).prompt;
        if (fakeProvider.comfyFailure === "receipt") return new Response(null, { status: 503 });
        return Response.json({ prompt_id: "speech-123" });
      }
      if (path === "/history/speech-123") {
        if (fakeProvider.comfyFailure === "execution") {
          return Response.json({
            "speech-123": {
              status: {
                status_str: "error",
                messages: [
                  [
                    "execution_error",
                    { node_type: "Drama3TTS", exception_message: "Connection refused" },
                  ],
                ],
              },
            },
          });
        }
        return Response.json({
          "speech-123": {
            status: { status_str: "success" },
            outputs: { "2": { audio: [{ filename: "speech.flac", type: "temp", subfolder: "" }] } },
          },
        });
      }
      if (path === "/view" && new URL(url).searchParams.get("filename") === "speech.flac") {
        return new Response("fLaC", { headers: { "content-type": "audio/flac" } });
      }
      return fake(String(url), options?.init);
    },
  };
});

// 故意写在 mock 声明之后：worker 依赖上面替换掉的出站入口。
import { resolveJobProvider, runTtsGeneration, runVoiceBinding } from "./workers";

const dataRoot = mkdtempSync(join(tmpdir(), "worker-voice-tts-"));
const previousDataRoot = process.env.MUVKA_DATA_DIR;
const PRESET_MODEL = encodeModelRef(
  "qwen3-tts-customvoice-local",
  "Qwen3-TTS-12Hz-1.7B-CustomVoice",
);
const CLONE_MODEL = encodeModelRef("qwen3-tts-base-local", "Qwen3-TTS-12Hz-1.7B-Base");
const DRAMA3_MODEL = encodeModelRef("comfyui", "comfyui-drama3-tts");

beforeAll(() => {
  process.env.MUVKA_DATA_DIR = dataRoot;
  vi.stubGlobal("fetch", () => {
    throw new Error("unexpected_global_network");
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
  if (previousDataRoot === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataRoot;
  rmSync(dataRoot, { recursive: true, force: true });
});
beforeEach(() => {
  fakeProvider.speech = [];
  fakeProvider.failInput = null;
  fakeProvider.comfyCalls = [];
  fakeProvider.comfyGraph = null;
  fakeProvider.comfyFailure = null;
});

const makeDb = () =>
  makeVoiceDb([
    { id: "qwen3-tts-customvoice-local", models: ["Qwen3-TTS-12Hz-1.7B-CustomVoice"] },
    { id: "qwen3-tts-base-local", models: ["Qwen3-TTS-12Hz-1.7B-Base"] },
  ]);

/** 注入替身：时长恒 1000 ms、质检恒合格，ffmpeg 只记录参数并落占位文件。 */
function fakeDeps() {
  const ffmpegCalls: string[][] = [];
  return {
    ffmpegCalls,
    probeDurationMs: async () => 1000,
    measureQa: async () => ({
      durationMs: 14000,
      integratedLufs: -20,
      truePeakDb: -3,
      leadingSilenceMs: 50,
      sampleRateHz: 48000,
    }),
    runFfmpeg: async (args: string[]) => {
      ffmpegCalls.push(args);
      writeFileSync(args[args.length - 1] as string, "premix");
    },
  };
}

const bindingTask = (assetId: string) =>
  voiceTask("voice_binding", { kind: "asset", id: assetId }, PRESET_MODEL, {}, `bind_${assetId}`);

const assetRow = (db: VoiceTestDb, id: string) =>
  db.select().from(assets).where(eq(assets.id, id)).get();

describe("runVoiceBinding（基于音色库，项目内唯一）", () => {
  it("库里没有可用 profile：按预设建 profile、用预设合成锚点并绑定；两个女性角色拿不同音色", async () => {
    const db = makeDb();
    const deps = fakeDeps();

    await runVoiceBinding(db, bindingTask("ast_lin"), deps);
    await runVoiceBinding(db, bindingTask("ast_zhou"), deps);
    await runVoiceBinding(db, bindingTask("ast_chen"), deps);

    const lin = assetRow(db, "ast_lin");
    const zhou = assetRow(db, "ast_zhou");
    const chen = assetRow(db, "ast_chen");
    expect(lin?.voiceProfileId).toBeTruthy();
    expect(zhou?.voiceProfileId).toBeTruthy();
    expect(zhou?.voiceProfileId).not.toBe(lin?.voiceProfileId);
    expect([lin, zhou, chen].map((a) => a?.voiceBindState)).toEqual([
      "succeeded",
      "succeeded",
      "succeeded",
    ]);
    const profileOf = (id: string | null | undefined) =>
      db
        .select()
        .from(voiceProfiles)
        .where(eq(voiceProfiles.id, id ?? ""))
        .get();
    expect(profileOf(lin?.voiceProfileId)).toMatchObject({
      sourceKind: "preset",
      state: "ready",
      gender: "female",
    });
    expect(profileOf(chen?.voiceProfileId)).toMatchObject({ gender: "male" });
    // 每个被选中的预设各合成一次锚点：CustomVoice 预设模式，试听脚本即转写。
    expect(fakeProvider.speech).toHaveLength(3);
    expect(fakeProvider.speech[0]).toMatchObject({
      task_type: "CustomVoice",
      response_format: "wav",
    });
    expect(profileOf(lin?.voiceProfileId)?.anchorTranscript).toBe(fakeProvider.speech[0]?.input);
  });

  it("库里已有就绪且未占用的 profile：直接绑它，不合成锚点", async () => {
    const db = makeDb();
    const ready = seedReadyProfile(db, dataRoot, { name: "设计音色", gender: "female" });

    await runVoiceBinding(db, bindingTask("ast_lin"), fakeDeps());

    expect(assetRow(db, "ast_lin")?.voiceProfileId).toBe(ready.id);
    expect(fakeProvider.speech).toHaveLength(0);
  });

  it("候选耗尽：第五个女性角色 failed 且错误带码 voice_no_unique_voice，不复用已占用音色", async () => {
    const db = makeDb();
    for (const [id, name] of [
      ["ast_f3", "苏澄"],
      ["ast_f4", "顾青"],
      ["ast_f5", "白露"],
    ] as const) {
      db.insert(assets)
        .values({ id, projectId: "prj_1", type: "character", name, createdAt: 9, updatedAt: 9 })
        .run();
      db.insert(characterBios)
        .values({ id: `bio_${id}`, projectId: "prj_1", name, gender: "女", age: "adult" })
        .run();
    }
    const deps = fakeDeps();
    for (const id of ["ast_lin", "ast_zhou", "ast_f3", "ast_f4"]) {
      await runVoiceBinding(db, bindingTask(id), deps);
    }

    await expect(runVoiceBinding(db, bindingTask("ast_f5"), deps)).rejects.toThrow(
      "voice_no_unique_voice",
    );

    expect(assetRow(db, "ast_f5")).toMatchObject({
      voiceBindState: "failed",
      voiceProfileId: null,
    });
    const bound = ["ast_lin", "ast_zhou", "ast_f3", "ast_f4"].map(
      (id) => assetRow(db, id)?.voiceProfileId,
    );
    expect(new Set(bound).size).toBe(4);
  });

  it("性别推断不出：failed 且错误带码 voice_gender_unknown，不自动绑定", async () => {
    const db = makeDb();
    db.delete(characterBios).where(eq(characterBios.name, "林晚")).run();

    await expect(runVoiceBinding(db, bindingTask("ast_lin"), fakeDeps())).rejects.toThrow(
      "voice_gender_unknown",
    );

    expect(assetRow(db, "ast_lin")).toMatchObject({
      voiceBindState: "failed",
      voiceProfileId: null,
    });
  });

  it("已锁定的角色自动匹配跳过：音色、状态都不变，也不合成", async () => {
    const db = makeDb();
    const locked = seedReadyProfile(db, dataRoot, {
      name: "锁定音色",
      gender: "female",
      assetId: "ast_lin",
      locked: true,
    });

    await runVoiceBinding(db, bindingTask("ast_lin"), fakeDeps());

    expect(assetRow(db, "ast_lin")).toMatchObject({
      voiceProfileId: locked.id,
      voiceBindState: "succeeded",
    });
    expect(fakeProvider.speech).toHaveLength(0);
  });
});

function seedShot(db: VoiceTestDb, dialogue: unknown[]) {
  db.insert(storyboards)
    .values({
      id: "sb_1",
      projectId: "prj_1",
      order: 0,
      videoDesc: { dialogue },
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

const line = (
  characterAssetId: string | null,
  speaker: string,
  text: string,
  kind = "dialogue",
) => ({
  characterAssetId,
  speaker,
  line: text,
  kind,
});

const ttsTask = (model = CLONE_MODEL) =>
  voiceTask("tts_generation", { kind: "storyboard", id: "sb_1" }, model, {}, "task_tts");

function seedDrama3Shot() {
  const db = makeVoiceDb([
    { id: "comfyui", models: ["comfyui-drama3-tts"] },
    { id: "qwen3-tts-base-local", models: ["Qwen3-TTS-12Hz-1.7B-Base"] },
  ]);
  const profile = seedReadyProfile(db, dataRoot, {
    name: "林晚音色",
    gender: "female",
    transcript: "林晚的锚点",
    assetId: "ast_lin",
  });
  writeFileSync(join(dataRoot, "audio", `${profile.id}.wav`), "RIFF....WAVE");
  seedShot(db, [line("ast_lin", "林晚", "你来了")]);
  return { db, profile };
}

describe("runTtsGeneration（按句克隆合成）", () => {
  it("每句一次 reference_clone：同角色同锚点、不同角色不同锚点，旁白用项目旁白音色", async () => {
    const db = makeDb();
    seedReadyProfile(db, dataRoot, {
      name: "林晚音色",
      gender: "female",
      transcript: "林晚的锚点",
      assetId: "ast_lin",
    });
    seedReadyProfile(db, dataRoot, {
      name: "陈屿音色",
      gender: "male",
      transcript: "陈屿的锚点",
      assetId: "ast_chen",
    });
    const narrator = seedReadyProfile(db, dataRoot, {
      name: "旁白",
      gender: "male",
      transcript: "旁白的锚点",
    });
    db.update(projects)
      .set({ narratorVoiceProfileId: narrator.id })
      .where(eq(projects.id, "prj_1"))
      .run();
    seedShot(db, [
      line("ast_lin", "林晚", "你来了"),
      line("ast_chen", "陈屿（低声）", "我来了"),
      line("ast_lin", "林晚", "坐吧"),
      line(null, "", "夜很深", "narration"),
    ]);

    await runTtsGeneration(db, ttsTask(), undefined, fakeDeps());

    expect(fakeProvider.speech.map((s) => [s.input, s.ref_text])).toEqual([
      ["你来了", "林晚的锚点"],
      ["我来了", "陈屿的锚点"],
      ["坐吧", "林晚的锚点"],
      ["夜很深", "旁白的锚点"],
    ]);
    for (const body of fakeProvider.speech) {
      expect(body.task_type).toBe("Base");
      expect(String(body.ref_audio)).toMatch(/^data:audio\/wav;base64,/);
      expect(body.response_format).toBe("wav");
      // Base 未声明支持语气提示：「低声」被丢弃，不发 instructions。
      expect(body.instructions).toBeUndefined();
    }
  });

  it("逐句候选的指纹带 profile、锚点哈希、转写与模型；预混作为被选中的分镜音频", async () => {
    const db = makeDb();
    const lin = seedReadyProfile(db, dataRoot, {
      name: "林晚音色",
      gender: "female",
      assetId: "ast_lin",
    });
    const chen = seedReadyProfile(db, dataRoot, {
      name: "陈屿音色",
      gender: "male",
      assetId: "ast_chen",
    });
    seedShot(db, [line("ast_lin", "林晚", "你来了"), line("ast_chen", "陈屿", "我来了")]);
    const deps = fakeDeps();

    await runTtsGeneration(db, ttsTask(), undefined, deps);

    const board = db.select().from(storyboards).get();
    expect(board?.audioState).toBe("succeeded");
    expect(board?.audioPath).toMatch(/\.wav$/);
    expect(deps.ffmpegCalls[0]?.filter((a) => a === "-i")).toHaveLength(2);
    const lines = loadShotDialogueLines(db, "prj_1", "sb_1");
    expect(lines.map((l) => [l.text, l.startMs, l.endMs])).toEqual([
      ["你来了", 300, 1300],
      ["我来了", 1700, 2700],
    ]);
    expect(lines.map((l) => l.voiceProfileId)).toEqual([lin.id, chen.id]);
    expect(lines[0]).toMatchObject({
      anchorSha256: `sha_${lin.id}`,
      anchorTranscript: "这是锚点转写",
      model: "Qwen3-TTS-12Hz-1.7B-Base",
    });
    const selected = db
      .select()
      .from(mediaCandidates)
      .where(eq(mediaCandidates.selected, true))
      .all();
    expect(selected).toHaveLength(1);
  });

  it("选择 Drama3 时用角色已有音色生成并保存分镜配音", async () => {
    const { db, profile } = seedDrama3Shot();

    await runTtsGeneration(db, ttsTask(DRAMA3_MODEL), undefined, fakeDeps());

    expect(fakeProvider.comfyCalls).toEqual([
      "/system_stats",
      "/upload/image",
      "/prompt",
      "/history/speech-123",
      "/view",
    ]);
    expect(fakeProvider.comfyGraph).toEqual({
      "1": {
        class_type: "Drama3TTS",
        inputs: {
          text: "你来了",
          reference_audio_path: expect.stringMatching(
            /^\/gpu\/input\/muvka-drama3-[a-f0-9]+\.wav$/,
          ),
          reference_text: "林晚的锚点",
          language: "auto",
          seed: 0,
        },
      },
      "2": { class_type: "PreviewAudio", inputs: { audio: ["1", 0] } },
    });
    expect(db.select().from(storyboards).get()).toMatchObject({
      audioState: "succeeded",
      audioPath: expect.stringMatching(/\.wav$/),
    });
    expect(loadShotDialogueLines(db, "prj_1", "sb_1")).toMatchObject([
      { text: "你来了", model: "comfyui-drama3-tts", voiceProfileId: profile.id },
    ]);
  });

  it("已启用的 ComfyUI 提供 Drama3，原语音回退仍选择已有模型", () => {
    const { db } = seedDrama3Shot();
    const def = BUILTIN_PROVIDERS.find((provider) => provider.id === "comfyui");
    if (!def) throw new Error("missing ComfyUI definition");
    expect(connectionKindsForDefinition(def)).toContain("tts");
    expect(defaultModelRefForKind(db, "prj_1", "tts")).toBe(CLONE_MODEL);
    expect(resolveJobProvider(db, "prj_1", "tts").modelName).toBe("Qwen3-TTS-12Hz-1.7B-Base");
  });

  it.each(["execution", "receipt"] as const)("Drama3 %s 失败时不重复提交", async (failure) => {
    const { db } = seedDrama3Shot();
    fakeProvider.comfyFailure = failure;

    await expect(
      runTtsGeneration(db, ttsTask(DRAMA3_MODEL), undefined, fakeDeps()),
    ).rejects.toMatchObject({
      message: expect.stringContaining(failure === "execution" ? "Connection refused" : "503"),
      retry: { retry: false },
    });
    expect(fakeProvider.comfyCalls.filter((path) => path === "/prompt")).toHaveLength(1);
    expect(fakeProvider.comfyCalls).not.toContain("/view");
    expect(db.select().from(storyboards).get()?.audioState).toBe("failed");
  });

  it("旁白句没有项目旁白音色：failed，错误带码 narrator_voice_missing，一句都不合成", async () => {
    const db = makeDb();
    seedShot(db, [line(null, "", "夜很深", "narration")]);

    await expect(runTtsGeneration(db, ttsTask(), undefined, fakeDeps())).rejects.toThrow(
      "narrator_voice_missing",
    );

    expect(db.select().from(storyboards).get()?.audioState).toBe("failed");
    expect(fakeProvider.speech).toHaveLength(0);
  });

  it("说话人没绑定音色：voice_not_bound；绑的是草稿 profile：voice_profile_not_ready", async () => {
    const db = makeDb();
    seedShot(db, [line("ast_lin", "林晚", "你来了")]);

    await expect(runTtsGeneration(db, ttsTask(), undefined, fakeDeps())).rejects.toThrow(
      "voice_not_bound",
    );

    const draft = db
      .insert(voiceProfiles)
      .values({
        id: "vp_draft",
        projectId: "prj_1",
        name: "草稿",
        sourceKind: "designed",
        state: "draft",
        designInstructions: "x",
        consent: { kind: "synthetic" },
        createdAt: 1,
        updatedAt: 1,
      })
      .returning()
      .get();
    db.update(assets).set({ voiceProfileId: draft.id }).where(eq(assets.id, "ast_lin")).run();
    db.update(storyboards).set({ audioState: "idle" }).run();

    await expect(runTtsGeneration(db, ttsTask(), undefined, fakeDeps())).rejects.toThrow(
      "voice_profile_not_ready",
    );
    expect(fakeProvider.speech).toHaveLength(0);
  });

  it("默认 TTS 模型不支持克隆：整镜 failed，错误带码 tts_reference_clone_unsupported", async () => {
    const db = makeDb();
    seedReadyProfile(db, dataRoot, { name: "林晚音色", gender: "female", assetId: "ast_lin" });
    seedShot(db, [line("ast_lin", "林晚", "你来了")]);

    await expect(
      runTtsGeneration(db, ttsTask(PRESET_MODEL), undefined, fakeDeps()),
    ).rejects.toThrow("tts_reference_clone_unsupported");

    expect(db.select().from(storyboards).get()?.audioState).toBe("failed");
    expect(fakeProvider.speech).toHaveLength(0);
  });

  it("分镜没有台词：错误带码 storyboard_no_dialogue", async () => {
    const db = makeDb();
    seedShot(db, []);

    await expect(runTtsGeneration(db, ttsTask(), undefined, fakeDeps())).rejects.toThrow(
      "storyboard_no_dialogue",
    );
  });

  it("每句按自己的字符数单独计费，请求引用带句序号", async () => {
    const db = makeDb();
    seedReadyProfile(db, dataRoot, { name: "林晚音色", gender: "female", assetId: "ast_lin" });
    seedShot(db, [line("ast_lin", "林晚", "你来了"), line("ast_lin", "林晚", "请坐下吧")]);

    await runTtsGeneration(db, ttsTask(), undefined, fakeDeps());

    expect(100000 - balance(db, "usr_1")).toBe(7);
    const references = db.$client
      .prepare("SELECT reference FROM credit_ledger WHERE kind = 'reserve' ORDER BY rowid")
      .all() as { reference: string }[];
    expect(references.map((r) => r.reference)).toEqual([
      expect.stringMatching(/^tts:task_tts:sb_1:l1:[a-f0-9]{64}:reserve$/),
      expect.stringMatching(/^tts:task_tts:sb_1:l2:[a-f0-9]{64}:reserve$/),
    ]);
  });

  // 回归记录：docs/fixlog/2026-10-16-漫剧全流程故障修复.md。
  it("regression: 官方配音落盘失败不结算成功（2026-10-16）", async () => {
    const isolatedRoot = mkdtempSync(join(tmpdir(), "tts-write-failure-"));
    process.env.MUVKA_DATA_DIR = isolatedRoot;
    try {
      const db = makeDb();
      seedReadyProfile(db, isolatedRoot, {
        name: "林晚音色",
        gender: "female",
        assetId: "ast_lin",
      });
      seedShot(db, [line("ast_lin", "林晚", "你来了")]);
      mkdirSync(join(isolatedRoot, "storage"), { recursive: true });
      writeFileSync(join(isolatedRoot, "storage", "audio"), "blocked directory");

      await expect(runTtsGeneration(db, ttsTask(), undefined, fakeDeps())).rejects.toThrow();

      const receipts = db.$client
        .prepare("SELECT kind FROM credit_ledger WHERE reference LIKE 'tts:%'")
        .all();
      expect(receipts).toEqual(
        expect.arrayContaining([{ kind: "reserve" }, { kind: "uncertain" }]),
      );
      expect(receipts).not.toContainEqual({ kind: "settle" });
      expect(
        db
          .select()
          .from(mediaCandidates)
          .all()
          .filter((row) => row.state === "succeeded"),
      ).toHaveLength(0);
    } finally {
      process.env.MUVKA_DATA_DIR = dataRoot;
      rmSync(isolatedRoot, { recursive: true, force: true });
    }
  });

  it("regression: 官方配音已结算重放复用文件且不再次合成（2026-10-16）", async () => {
    const db = makeDb();
    seedReadyProfile(db, dataRoot, { name: "林晚音色", gender: "female", assetId: "ast_lin" });
    seedShot(db, [line("ast_lin", "林晚", "你来了")]);
    await runTtsGeneration(db, ttsTask(), undefined, fakeDeps());

    await runTtsGeneration(db, ttsTask(), undefined, fakeDeps());

    expect(fakeProvider.speech).toHaveLength(1);
    expect(100000 - balance(db, "usr_1")).toBe(3);
    expect(db.select().from(storyboards).get()?.audioState).toBe("succeeded");
    expect(loadShotDialogueLines(db, "prj_1", "sb_1")).toHaveLength(1);
  });

  it("regression: 个人配音连接重放不写扣费凭证也不重复合成（2026-10-16）", async () => {
    const db = makeDb();
    db.update(providerConfigs).set({ userId: "usr_1" }).run();
    seedReadyProfile(db, dataRoot, { name: "林晚音色", gender: "female", assetId: "ast_lin" });
    seedShot(db, [line("ast_lin", "林晚", "你来了")]);
    await runTtsGeneration(db, ttsTask(), undefined, fakeDeps());
    await runTtsGeneration(db, ttsTask(), undefined, fakeDeps());

    expect(fakeProvider.speech).toHaveLength(1);
    expect(balance(db, "usr_1")).toBe(100000);
    expect(
      db.$client.prepare("SELECT kind FROM credit_ledger WHERE reference LIKE 'tts:%'").all(),
    ).toEqual([]);
  });

  it("regression: 后句失败保留前句检查点重试仅合成缺句（2026-10-16）", async () => {
    const db = makeDb();
    db.update(providerConfigs).set({ userId: "usr_1" }).run();
    seedReadyProfile(db, dataRoot, { name: "林晚音色", gender: "female", assetId: "ast_lin" });
    seedShot(db, [line("ast_lin", "林晚", "第一句"), line("ast_lin", "林晚", "第二句")]);
    fakeProvider.failInput = "第二句";

    await expect(runTtsGeneration(db, ttsTask(), undefined, fakeDeps())).rejects.toThrow();

    expect(
      loadShotDialogueLines(db, "prj_1", "sb_1", "task_tts").map((entry) => entry.text),
    ).toEqual(["第一句"]);
    fakeProvider.failInput = null;
    await runTtsGeneration(db, ttsTask(), undefined, fakeDeps());
    expect(fakeProvider.speech.map((body) => body.input)).toEqual(["第一句", "第二句", "第二句"]);
    expect(loadShotDialogueLines(db, "prj_1", "sb_1").map((entry) => entry.text)).toEqual([
      "第一句",
      "第二句",
    ]);
  });

  it("regression: 预混取消保留旧选中配音和完成句检查点（2026-10-16）", async () => {
    const db = makeDb();
    seedReadyProfile(db, dataRoot, { name: "林晚音色", gender: "female", assetId: "ast_lin" });
    seedShot(db, [line("ast_lin", "林晚", "你来了")]);
    db.update(storyboards).set({ audioPath: "storage/audio/previous.wav" }).run();
    db.insert(mediaCandidates)
      .values({
        id: "old_audio",
        projectId: "prj_1",
        targetKind: "storyboard",
        targetId: "sb_1",
        mediaKind: "audio",
        state: "succeeded",
        filePath: "storage/audio/previous.wav",
        selected: true,
        createdAt: 1,
      })
      .run();
    const controller = new AbortController();
    let forwardedSignal: AbortSignal | undefined;
    const deps = fakeDeps();
    deps.runFfmpeg = async (args: string[], options?: { signal?: AbortSignal }) => {
      forwardedSignal = options?.signal;
      writeFileSync(args.at(-1) as string, "premix");
      controller.abort();
    };

    await expect(runTtsGeneration(db, ttsTask(), controller.signal, deps)).rejects.toThrow();

    expect(forwardedSignal).toBe(controller.signal);
    expect(db.select().from(storyboards).get()?.audioPath).toBe("storage/audio/previous.wav");
    expect(
      db
        .select()
        .from(mediaCandidates)
        .all()
        .filter((row) => row.selected)
        .map((row) => row.id),
    ).toEqual(["old_audio"]);
    expect(loadShotDialogueLines(db, "prj_1", "sb_1", "task_tts")).toHaveLength(1);
    expect(loadShotDialogueLines(db, "prj_1", "sb_1")).toEqual([]);
  });

  it("regression: 官方已结算文件在候选登记缺失时仍可重放恢复（2026-10-16）", async () => {
    const db = makeDb();
    seedReadyProfile(db, dataRoot, { name: "林晚音色", gender: "female", assetId: "ast_lin" });
    seedShot(db, [line("ast_lin", "林晚", "你来了")]);
    await runTtsGeneration(db, ttsTask(), undefined, fakeDeps());
    db.delete(mediaCandidates).run();

    await runTtsGeneration(db, ttsTask(), undefined, fakeDeps());

    expect(fakeProvider.speech).toHaveLength(1);
    expect(loadShotDialogueLines(db, "prj_1", "sb_1")).toHaveLength(1);
    expect(100000 - balance(db, "usr_1")).toBe(3);
  });

  it("regression: 预混失败后重试复用全部完成句（2026-10-16）", async () => {
    const db = makeDb();
    db.update(providerConfigs).set({ userId: "usr_1" }).run();
    seedReadyProfile(db, dataRoot, { name: "林晚音色", gender: "female", assetId: "ast_lin" });
    seedShot(db, [line("ast_lin", "林晚", "第一句"), line("ast_lin", "林晚", "第二句")]);
    const deps = fakeDeps();
    deps.runFfmpeg = async () => {
      throw new Error("premix_failed");
    };
    await expect(runTtsGeneration(db, ttsTask(), undefined, deps)).rejects.toThrow("premix_failed");
    expect(loadShotDialogueLines(db, "prj_1", "sb_1")).toEqual([]);
    expect(loadShotDialogueLines(db, "prj_1", "sb_1", "task_tts")).toHaveLength(2);

    await runTtsGeneration(db, ttsTask(), undefined, fakeDeps());

    expect(fakeProvider.speech).toHaveLength(2);
    expect(loadShotDialogueLines(db, "prj_1", "sb_1")).toHaveLength(2);
  });

  it("discards a mix if the dialogue changes during rendering and resumes only the remaining lines", async () => {
    const db = makeDb();
    seedReadyProfile(db, dataRoot, { name: "林晚音色", gender: "female", assetId: "ast_lin" });
    const first = line("ast_lin", "林晚", "第一句");
    seedShot(db, [first, line("ast_lin", "林晚", "第二句")]);
    const deps = fakeDeps();
    const render = deps.runFfmpeg;
    deps.runFfmpeg = async (args) => {
      await render(args);
      db.update(storyboards)
        .set({ videoDesc: { dialogue: [first] } })
        .where(eq(storyboards.id, "sb_1"))
        .run();
    };
    await expect(runTtsGeneration(db, ttsTask(), undefined, deps)).rejects.toThrow(
      "dialogue_audio_stale",
    );
    expect(db.select().from(storyboards).get()?.audioPath).toBeNull();
    await runTtsGeneration(db, ttsTask(), undefined, fakeDeps());
    expect(fakeProvider.speech).toHaveLength(2);
    expect(loadShotDialogueLines(db, "prj_1", "sb_1").map((entry) => entry.text)).toEqual([
      "第一句",
    ]);
  });

  it.each(["台词", "锚点转写", "连接"] as const)(
    "regression: %s变化后同任务不误用旧句（2026-10-16）",
    async (changed) => {
      const db = makeDb();
      db.update(providerConfigs).set({ userId: "usr_1" }).run();
      const profile = seedReadyProfile(db, dataRoot, {
        name: "林晚音色",
        gender: "female",
        assetId: "ast_lin",
      });
      seedShot(db, [line("ast_lin", "林晚", "第一句"), line("ast_lin", "林晚", "第二句")]);
      fakeProvider.failInput = "第二句";
      await expect(runTtsGeneration(db, ttsTask(), undefined, fakeDeps())).rejects.toThrow();
      if (changed === "台词") {
        db.update(storyboards)
          .set({
            videoDesc: {
              dialogue: [line("ast_lin", "林晚", "已修改"), line("ast_lin", "林晚", "第二句")],
            },
          })
          .run();
      } else if (changed === "锚点转写") {
        db.update(voiceProfiles)
          .set({ anchorTranscript: "已修改锚点" })
          .where(eq(voiceProfiles.id, profile.id))
          .run();
      } else {
        db.update(providerConfigs)
          .set({ id: "replacement_connection" })
          .where(eq(providerConfigs.id, "pcf_qwen3-tts-base-local"))
          .run();
      }
      fakeProvider.failInput = null;

      await runTtsGeneration(db, ttsTask(), undefined, fakeDeps());

      expect(fakeProvider.speech).toHaveLength(4);
      expect(loadShotDialogueLines(db, "prj_1", "sb_1")).toHaveLength(2);
    },
  );

  it("regression: 新任务半批失败不污染旧选中配音的时间轴（2026-10-16）", async () => {
    const db = makeDb();
    db.update(providerConfigs).set({ userId: "usr_1" }).run();
    seedReadyProfile(db, dataRoot, { name: "林晚音色", gender: "female", assetId: "ast_lin" });
    seedShot(db, [line("ast_lin", "林晚", "旧台词")]);
    await runTtsGeneration(db, ttsTask(), undefined, fakeDeps());
    const oldPath = db.select().from(storyboards).get()?.audioPath;
    db.update(storyboards)
      .set({
        videoDesc: {
          dialogue: [line("ast_lin", "林晚", "新第一句"), line("ast_lin", "林晚", "新第二句")],
        },
      })
      .run();
    fakeProvider.failInput = "新第二句";
    const nextTask = { ...ttsTask(), id: "task_next" };

    await expect(runTtsGeneration(db, nextTask, undefined, fakeDeps())).rejects.toThrow();

    expect(db.select().from(storyboards).get()?.audioPath).toBe(oldPath);
    expect(loadShotDialogueLines(db, "prj_1", "sb_1").map((entry) => entry.text)).toEqual([
      "旧台词",
    ]);
    expect(
      loadShotDialogueLines(db, "prj_1", "sb_1", "task_next").map((entry) => entry.text),
    ).toEqual(["新第一句"]);
  });
});
