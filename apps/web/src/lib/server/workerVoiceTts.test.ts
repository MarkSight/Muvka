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
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assets,
  characterBios,
  mediaCandidates,
  projects,
  storyboards,
  voiceProfiles,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type VoiceTestDb,
  makeVoiceDb,
  seedReadyProfile,
  voiceTask,
} from "./__fixtures__/voiceWorkerKit";
import { balance } from "./commerce";
import { encodeModelRef } from "./llm";
import { loadShotDialogueLines } from "./shotDialogueTimeline";

const fakeProvider = vi.hoisted(() => ({
  speech: [] as Record<string, unknown>[],
}));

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

// 故意写在 mock 声明之后：worker 依赖上面替换掉的出站入口。
import { runTtsGeneration, runVoiceBinding } from "./workers";

const dataRoot = mkdtempSync(join(tmpdir(), "worker-voice-tts-"));
const previousDataRoot = process.env.MARKARTLAND_DATA_DIR;
const PRESET_MODEL = encodeModelRef(
  "qwen3-tts-customvoice-local",
  "Qwen3-TTS-12Hz-1.7B-CustomVoice",
);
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
      "tts:task_tts:sb_1:l1:reserve",
      "tts:task_tts:sb_1:l2:reserve",
    ]);
  });
});
